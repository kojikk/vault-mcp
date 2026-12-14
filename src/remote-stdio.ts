import { existsSync, readFileSync } from "node:fs";
import { Agent, request } from "node:https";
import type { TLSSocket } from "node:tls";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const schema = z.object({
  root: z.string().min(1),
  url: z.string().url(),
  tokenFile: z.string().min(1),
  lanIp: z.ipv4().optional(),
  lanPort: z.number().int().min(1).max(65535).default(443),
});

type Route = { hostname: string; port: number; servername: string };

const agent = new Agent({ keepAlive: true, maxCachedSessions: 0 });
class BeforeSendError extends Error {}

function exchange(route: Route, requestBody: string, token: string, connectMs: number): Promise<string> {
  return new Promise((complete, reject) => {
    let submitted = false;
    const req = request({
      ...route,
      agent,
      path: "/mcp",
      method: "POST",
      rejectUnauthorized: true,
      signal: AbortSignal.timeout(50_000),
      headers: {
        Host: route.servername,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer " + token,
      },
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("error", reject);
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > 32 * 1024 * 1024) res.destroy(new Error("MCP reply too large"));
      });
      res.on("end", () => {
        if (res.statusCode === 200 || res.statusCode === 202) complete(body);
        else reject(new Error("MCP HTTP " + res.statusCode));
      });
    });
    const timer = setTimeout(() => req.destroy(new Error("TLS connect timeout")), connectMs);
    req.once("error", (err) => {
      clearTimeout(timer);
      reject(submitted ? err : new BeforeSendError("TLS connection unavailable"));
    });
    req.once("socket", (sock) => {
      const socket = sock as TLSSocket;
      const submit = () => {
        clearTimeout(timer);
        if (req.destroyed || submitted) return;
        if (!socket.authorized) return void req.destroy(new Error("Untrusted peer"));
        // No headers or body have been flushed before this point, even on a cold connection.
        submitted = true;
        req.end(requestBody);
      };
      if (socket.authorized) submit();
      else socket.once("secureConnect", submit);
    });
  });
}

export async function forward(direct: Route, local: Route | undefined, body: string, token: string): Promise<string> {
  // Try LAN first, then bound new public handshakes. Never replay an ambiguous write.
  for (const candidate of local ? [local, direct, direct, direct] : [direct, direct, direct]) {
    try {
      return await exchange(candidate, body, token, candidate === local ? 1200 : 2400);
    } catch (error) {
      if (!(error instanceof BeforeSendError)) throw error;
    }
  }
  throw new BeforeSendError("No authenticated route to Vault MCP");
}

/** Keep the existing stdio contract. An unconfigured installation stays fully local. */
export async function startRemoteIfConfigured(): Promise<boolean> {
  const config = process.env.VAULT_REMOTE_CONFIG ?? fileURLToPath(new URL("../secrets/remote.json", import.meta.url));
  if (!process.env.VAULT_REMOTE_CONFIG && !existsSync(config)) return false;
  const settings = schema.parse(JSON.parse(readFileSync(config, "utf8")));
  if (!process.env.VAULT_ROOT || resolve(settings.root) !== resolve(process.env.VAULT_ROOT)) {
    if (process.env.VAULT_REMOTE_CONFIG) throw new Error("Remote vault binding mismatch");
    return false;
  }
  const url = new URL(settings.url);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/mcp" || url.search || url.hash) {
    throw new Error("Expected a credential-free HTTPS /mcp URL");
  }
  const token = readFileSync(settings.tokenFile, "utf8").trim();
  if (token.length < 32) throw new Error("Invalid remote credential");
  const direct: Route = { hostname: url.hostname, port: Number(url.port || 443), servername: url.hostname };
  const local = settings.lanIp ? { ...direct, hostname: settings.lanIp, port: settings.lanPort } : undefined;
  const pipe = new StdioServerTransport();
  pipe.onmessage = async (message) => {
    try {
      const body = await forward(direct, local, JSON.stringify(message), token);
      if ("id" in message) {
        const reply = JSON.parse(body) as JSONRPCMessage;
        if (!("id" in reply) || reply.id !== message.id) throw new Error("Mismatched RPC response");
        await pipe.send(reply);
      }
    } catch (err) {
      if ("id" in message) {
        await pipe.send({ jsonrpc: "2.0", id: message.id, error: {
          code: -32000,
          message: err instanceof BeforeSendError ? "Vault MCP unavailable. Request was not sent."
            : "Vault MCP connection failed. Check write outcome before retrying.",
        } });
      }
    }
  };
  await pipe.start();
  return true;
}
