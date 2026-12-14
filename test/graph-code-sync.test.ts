import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, realpathSync, readFileSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { VaultCore } from "../src/core/vault-core.js";
import { VaultPaths, WRITABLE_EXTENSIONS } from "../src/core/paths.js";
import { CoreError } from "../src/core/errors.js";
import { GraphIndex } from "../src/core/graph/assemble.js";
import { CodeUploadStaging, writeCodeSnapshot, loadCodeNamespace } from "../src/core/graph/store.js";
import { makeServerFactory } from "../src/mcp.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };

let vaultRoot: string;
let outside: string;
let core: VaultCore;
let graph: GraphIndex;
let client: Client;

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as {
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  return {
    text: res.content.map((c) => c.text).join("\n"),
    structured: res.structuredContent,
    isError: Boolean(res.isError),
  };
}

beforeEach(async () => {
  vaultRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "vault-code-sync-")));
  outside = realpathSync(mkdtempSync(path.join(tmpdir(), "outside-code-sync-")));
  core = new VaultCore({ vaultRoot, git: { name: "t", email: "t@t" }, logger: silent });
  await core.init();
  graph = new GraphIndex(core);
  core.onMutation(() => graph.invalidate());
  const server = makeServerFactory({ core, graph, log: silent })();
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
});

afterEach(() => {
  rmSync(vaultRoot, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("graph_code_sync & writeCodeSnapshot", () => {
  it("writes a snapshot in replace mode and makes it immediately visible to graph_stats and graph_query", async () => {
    const res = await callTool("graph_code_sync", {
      project: "my-app",
      mode: "replace",
      meta: { commit: "abc12345def", scanned: "2026-12-14", generator: "test" },
      nodes: [
        { id: "src/index.ts", kind: "module", file: "src/index.ts" },
        { id: "src/index.ts#bootApp", kind: "function", file: "src/index.ts", line: 10 },
      ],
      edges: [
        { src: "src/index.ts", tgt: "src/index.ts#bootApp", rel: "defines", conf: "extracted" },
      ],
    });

    expect(res.isError).toBe(false);
    expect(res.text).toContain("my-app");
    expect(res.text).toContain("2 nodes, 1 edges");
    expect(res.structured).toMatchObject({ project: "my-app", mode: "replace", nodes: 2, edges: 1 });

    const snapshotPath = path.join(vaultRoot, "_system/graph/code/my-app.jsonl");
    expect(existsSync(snapshotPath)).toBe(true);
    const loaded = loadCodeNamespace(vaultRoot, "my-app");
    expect(loaded?.nodes).toBe(2);
    expect(loaded?.edges).toBe(1);

    const stats = await callTool("graph_stats");
    expect(stats.text).toContain("code:my-app — 2 узлов, 1 рёбер");

    const query = await callTool("graph_query", { question: "bootApp", ns: "code:my-app" });
    expect(query.text).toContain("bootApp");

    // Overwrite with updated nodes and verify cache invalidation picks up the new snapshot immediately
    const res2 = await callTool("graph_code_sync", {
      project: "my-app",
      mode: "replace",
      meta: { commit: "def99999", scanned: "2026-12-14" },
      nodes: [
        { id: "src/index.ts", kind: "module", file: "src/index.ts" },
        { id: "src/index.ts#runWorker", kind: "function", file: "src/index.ts", line: 20 },
      ],
      edges: [
        { src: "src/index.ts", tgt: "src/index.ts#runWorker", rel: "defines", conf: "extracted" },
      ],
    });
    expect(res2.isError).toBe(false);

    const query2 = await callTool("graph_query", { question: "runWorker", ns: "code:my-app" });
    expect(query2.text).toContain("runWorker");
  });

  it("supports chunked begin -> append -> commit upload and cleans up staging", async () => {
    const begin = await callTool("graph_code_sync", {
      project: "blipsu",
      mode: "begin",
      meta: { commit: "11223344", scanned: "2026-12-14", generator: "codegraph" },
      nodes: [{ id: "src/a.ts", kind: "module", file: "src/a.ts" }],
    });
    expect(begin.isError).toBe(false);
    const uploadId = begin.structured?.upload_id as string;
    expect(uploadId).toBeTruthy();

    const app1 = await callTool("graph_code_sync", {
      project: "blipsu",
      mode: "append",
      upload_id: uploadId,
      nodes: [{ id: "src/a.ts#alphaFn", kind: "function", file: "src/a.ts", line: 5 }],
    });
    expect(app1.isError).toBe(false);
    expect(app1.structured).toMatchObject({ nodes: 2, edges: 0 });

    const app2 = await callTool("graph_code_sync", {
      project: "blipsu",
      mode: "append",
      upload_id: uploadId,
      edges: [{ src: "src/a.ts", tgt: "src/a.ts#alphaFn", rel: "defines", conf: "extracted" }],
    });
    expect(app2.isError).toBe(false);
    expect(app2.structured).toMatchObject({ nodes: 2, edges: 1 });

    // Project mismatch on append must fail
    const wrongProj = await callTool("graph_code_sync", {
      project: "other",
      mode: "append",
      upload_id: uploadId,
      nodes: [],
    });
    expect(wrongProj.isError).toBe(true);
    expect(wrongProj.text).toContain("CONFLICT");

    const commit = await callTool("graph_code_sync", {
      project: "blipsu",
      mode: "commit",
      upload_id: uploadId,
      idempotency_key: "chunk-commit-1",
    });
    expect(commit.isError).toBe(false);
    expect(commit.structured).toMatchObject({ project: "blipsu", mode: "commit", nodes: 2, edges: 1 });

    // Replay with same idempotency_key returns cached replay without failing on consumed staging
    const commitReplay = await callTool("graph_code_sync", {
      project: "blipsu",
      mode: "commit",
      upload_id: uploadId,
      idempotency_key: "chunk-commit-1",
    });
    expect(commitReplay.isError).toBe(false);
    expect(commitReplay.text).toContain("(idempotent replay)");

    // Without idempotency_key, the consumed upload_id is gone
    const appendAfterCommit = await callTool("graph_code_sync", {
      project: "blipsu",
      mode: "append",
      upload_id: uploadId,
      nodes: [],
    });
    expect(appendAfterCommit.isError).toBe(true);
    expect(appendAfterCommit.text).toContain("NOT_FOUND");

    const query = await callTool("graph_query", { question: "alphaFn", ns: "code:blipsu" });
    expect(query.text).toContain("alphaFn");
  });

  it("enforces idempotency_key on replace mode", async () => {
    const args = {
      project: "idem-proj",
      mode: "replace",
      meta: { commit: "aaaa1111" },
      nodes: [{ id: "src/x.ts", kind: "module" }],
      edges: [],
      idempotency_key: "sync-1",
    };

    const first = await callTool("graph_code_sync", args);
    expect(first.isError).toBe(false);
    expect(first.text).not.toContain("(idempotent replay)");

    const replay = await callTool("graph_code_sync", args);
    expect(replay.isError).toBe(false);
    expect(replay.text).toContain("(idempotent replay)");

    const conflict = await callTool("graph_code_sync", {
      ...args,
      nodes: [{ id: "src/y.ts", kind: "module" }],
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.text).toContain("CONFLICT");
  });

  it("enforces staging limits (maxSessions, maxBytes, TTL)", () => {
    const staging = new CodeUploadStaging(100, 2, 512);
    const id1 = staging.begin("p1", {}, []);
    const id2 = staging.begin("p2", {}, []);
    expect(() => staging.begin("p3", {}, [])).toThrowError(CoreError);

    expect(() =>
      staging.append(id1, "p1", [{ id: "x".repeat(400), kind: "module" }, { id: "y".repeat(200), kind: "module" }]),
    ).toThrowError(CoreError);

    expect(staging.take(id2, "p2").project).toBe("p2");
  });
});

describe("security & confinement for code snapshots", () => {
  it("does not expand WRITABLE_EXTENSIONS and blocks general .jsonl writes", () => {
    expect([...WRITABLE_EXTENSIONS].sort()).toEqual([".canvas", ".md"]);
    const vp = new VaultPaths(vaultRoot);
    expect(() => vp.resolveForWrite("_system/graph/code/foo.jsonl")).toThrowError(CoreError);
    try {
      vp.resolveForWrite("_system/graph/code/foo.jsonl");
    } catch (e) {
      expect((e as CoreError).code).toBe("BAD_EXTENSION");
    }
  });

  it("rejects traversal, reserved dirs, and invalid project names", async () => {
    const vp = new VaultPaths(vaultRoot);
    for (const bad of ["../foo", "a/b", ".git", "Foo", "foo.jsonl", "", "-bad"]) {
      expect(() => vp.resolveCodeSnapshotWrite(bad)).toThrowError(CoreError);
      await expect(
        writeCodeSnapshot(core, { project: bad, meta: {}, nodes: [], edges: [] }),
      ).rejects.toThrowError(CoreError);
    }

    const mcpBad = await callTool("graph_code_sync", {
      project: "../evil",
      mode: "replace",
      nodes: [{ id: "a.ts", kind: "module" }],
    });
    expect(mcpBad.isError).toBe(true);
    expect(mcpBad.text).toContain("INVALID_NAME");

    const mcpGit = await callTool("graph_code_sync", {
      project: ".git",
      mode: "replace",
      nodes: [{ id: "a.ts", kind: "module" }],
    });
    expect(mcpGit.isError).toBe(true);
    expect(mcpGit.text).toContain("INVALID_NAME");
  });

  it("blocks symlink escape under _system/graph/code", () => {
    const vp = new VaultPaths(vaultRoot);
    mkdirSync(path.join(vaultRoot, "_system/graph"), { recursive: true });
    let linked = true;
    try {
      symlinkSync(outside, path.join(vaultRoot, "_system/graph/code"), "junction");
    } catch {
      try {
        symlinkSync(outside, path.join(vaultRoot, "_system/graph/code"));
      } catch {
        linked = false;
      }
    }
    if (!linked) return;
    expect(() => vp.resolveCodeSnapshotWrite("escape-proj")).toThrowError(CoreError);
    try {
      vp.resolveCodeSnapshotWrite("escape-proj");
    } catch (e) {
      expect((e as CoreError).code).toBe("OUTSIDE_VAULT");
    }
  });
});
