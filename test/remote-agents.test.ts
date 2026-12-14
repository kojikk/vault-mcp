import { mkdtempSync, realpathSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { VaultCore } from "../src/core/vault-core.js";
import { GraphIndex } from "../src/core/graph/assemble.js";
import { makeServerFactory } from "../src/mcp.js";
import { startServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { randomBytes } from "node:crypto";

it("shares one write gate, retry ledger and revision check between independent HTTP clients", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vault-agents-")));
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const token = randomBytes(32).toString("hex");
  const core = new VaultCore({ vaultRoot: root, git: { name: "test", email: "test@localhost" }, logger: log });
  await core.init();
  const makeServer = makeServerFactory({ core, graph: new GraphIndex(core), log });
  const config = { ...loadConfig({ VAULT_ROOT: root, MCP_TOKEN: token }), port: 0 };
  const http = startServer({ config, makeServer, log });
  const clients = ["one", "two"].map((name) => new Client({ name, version: "1" }));
  try {
    await once(http, "listening");
    const url = new URL("http://127.0.0.1:" + (http.address() as AddressInfo).port + "/mcp");
    expect((await fetch(url, { method: "POST" })).status).toBe(401);
    expect((await fetch(url, { method: "POST", headers: { origin: "https://example.org" } })).status).toBe(403);
    const requestInit = { headers: { Authorization: "Bearer " + token } };
    await Promise.all(clients.map((c) => c.connect(new StreamableHTTPClientTransport(url, { requestInit }))));
    const call = async (i: number, name: string, args: Record<string, unknown>) => {
      const r = await clients[i]!.callTool({ name, arguments: args });
      return (r.content as { text: string }[])[0]!.text;
    };
    const path = "p/_home.md";
    await call(0, "create_note", { path, content: "A=old B=old\n" });
    const edits = await Promise.all(["A", "B"].map((x, i) => call(i, "edit_note", {
      path, old_string: x + "=old", new_string: x + "=new", confirm: true,
    })));
    expect(edits.every((s) => s.includes("edited"))).toBe(true);
    const append = { node: "p", text: "once", idempotency_key: "shared" };
    const results = await Promise.all(clients.map((_, i) => call(i, "append_to_home", append)));
    expect(results.filter((s) => s.includes("replay"))).toHaveLength(1);
    expect(await call(0, "append_to_home", { ...append, text: "different" })).toContain("CONFLICT");
    expect(readFileSync(join(root, path), "utf8")).toBe("A=new B=new\nonce\n");
    await call(0, "update_hot", { content: "seed" });
    const expected_revision = (await call(1, "read_hot", {})).match(/expected_revision: ([a-f0-9]{64})/)?.[1];
    expect(expected_revision).toBeTruthy();
    const writes = await Promise.all(clients.map((_, i) => call(i, "update_hot", {
      content: "client " + i, expected_revision,
    })));
    expect(writes.filter((s) => s.includes("CONFLICT"))).toHaveLength(1);
    expect(writes.filter((s) => s.includes("updated"))).toHaveLength(1);
    expect(await call(0, "update_hot", { content: "blind" })).toContain("CONFLICT");
    expect(await call(1, "read_file", { path: ".git/config" })).toContain("RESERVED_PATH");
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    http.close();
    http.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
  }
});
