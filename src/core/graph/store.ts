import { VaultPaths } from "../paths.js";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { VaultCore } from "../vault-core.js";
import { CoreError } from "../errors.js";
import type { CodeKind, Confidence } from "./types.js";

/**
 * Semantic edge store — the persisted half of the graph.
 *
 * Format: _system/graph-edges.md, a markdown container whose payload lines are JSONL
 * (one edge object per line, lines starting with '{'). Using .md keeps the file inside
 * the existing write allowlist and security envelope — no new extensions, no new write
 * surface. Append-only by convention: a wrong edge is retracted by appending the same
 * src/tgt with relation "retracted", never by rewriting history (mirrors _raw/).
 */

export const EDGES_FILE = "_system/graph-edges.md";
export const RETRACTED = "retracted";

const EDGES_HEADER =
  "# graph-edges\n\n" +
  "Append-only semantic edge store (written by `graph_upsert`, read by the graph layer and lint).\n" +
  "One JSON object per line below. Do not edit lines by hand; retract a wrong edge by\n" +
  `appending the same src/tgt with relation "${RETRACTED}".\n\n`;

export const SemanticEdgeSchema = z.object({
  src: z.string().min(1).max(300),
  tgt: z.string().min(1).max(300),
  relation: z.string().min(1).max(120),
  confidence: z.enum(["extracted", "inferred", "ambiguous"]).default("extracted"),
  source_note: z.string().max(300).optional(),
  created: z.string().max(40).optional(),
});

export type SemanticEdge = z.infer<typeof SemanticEdgeSchema>;

/** Cap the store so unbounded appends cannot bloat the vault (≈ tens of thousands of edges). */
const MAX_EDGES_BYTES = 8 * 1024 * 1024;

export interface SemanticLoad {
  edges: SemanticEdge[];
  /** Lines that failed JSON/schema validation — counted, never fatal (content is data). */
  skipped: number;
}

export function loadSemantic(vaultRoot: string): SemanticLoad {
  if (!existsSync(path.join(vaultRoot, EDGES_FILE))) return { edges: [], skipped: 0 };
  let body: string;
  try {
    body = readFileSync(new VaultPaths(vaultRoot).resolveExisting(EDGES_FILE), "utf8");
  } catch {
    return { edges: [], skipped: 0 };
  }
  const edges: SemanticEdge[] = [];
  let skipped = 0;
  for (const line of body.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const parsed = SemanticEdgeSchema.safeParse(JSON.parse(t));
      if (parsed.success) edges.push(parsed.data);
      else skipped++;
    } catch {
      skipped++;
    }
  }
  return { edges, skipped };
}

/**
 * Append validated edges through the normal mutation pipeline (atomic, locked,
 * journaled, committed). Callers pass already-schema-checked edges; this re-serializes
 * them (never raw caller text), so a payload cannot break the line format.
 */
export async function appendSemantic(core: VaultCore, edges: SemanticEdge[]): Promise<string> {
  const lines = edges.map((e) => JSON.stringify(e)).join("\n") + "\n";
  await core.mutate({
    op: "graph_upsert",
    message: `graph_upsert: ${edges.length} edge(s)`,
    journal: { count: edges.length },
    body: async (tx) => {
      const prior = tx.exists(EDGES_FILE) ? tx.read(EDGES_FILE) : EDGES_HEADER;
      if (prior.length + lines.length > MAX_EDGES_BYTES) {
        throw new CoreError("INVALID_NAME", "graph edge store exceeds its size cap; compact it before appending");
      }
      const base = prior.endsWith("\n") ? prior : prior + "\n";
      tx.writeFile(EDGES_FILE, base + lines);
    },
  });
  return `appended ${edges.length} semantic edge(s) to ${EDGES_FILE}`;
}

/* ------------------------------------------------------------------------- *
 * Code namespaces (GRAPH-PLAN-CODE.md)
 *
 * A code namespace is a SNAPSHOT of one project's code graph, produced outside the server
 * (graphify / codegraph-sync on the host) and dropped at _system/graph/code/<project>.jsonl.
 * The server only ever READS these files — it never writes them, so the write allowlist is
 * untouched and the "no new write surface" invariant holds. The file is a whole-file
 * snapshot (replaced on every rescan), not an append journal like the semantic store, so
 * there is no retraction model: a stale graph is fixed by re-running the sync.
 * ------------------------------------------------------------------------- */

export const CODE_DIR = "_system/graph/code";
/** Project names are part of a filesystem path; keep them to a strict, traversal-proof set. */
const PROJECT_RE = /^[a-z0-9][a-z0-9-]*$/;
/** Per-namespace size cap (snapshots are machine-generated; guard against a runaway file). */
export const MAX_CODE_BYTES = 16 * 1024 * 1024;

export function isValidProject(project: string): boolean {
  return PROJECT_RE.test(project);
}

/** Vault-relative path for a project's code-namespace snapshot. */
export function codeNsRel(project: string): string {
  if (!isValidProject(project)) throw new CoreError("INVALID_NAME", `invalid code project name: ${project}`);
  return `${CODE_DIR}/${project}.jsonl`;
}

export const CodeMetaSchema = z.object({
  t: z.literal("meta"),
  project: z.string().min(1).max(80),
  repo: z.string().max(300).optional(),
  commit: z.string().max(80).optional(),
  scanned: z.string().max(40).optional(),
  generator: z.string().max(120).optional(),
});

export const CodeNodeSchema = z.object({
  t: z.literal("node"),
  id: z.string().min(1).max(400),
  kind: z.enum(["module", "class", "function", "method", "note"]),
  file: z.string().max(400).optional(),
  line: z.number().int().nonnegative().max(10_000_000).optional(),
  sig: z.string().max(400).optional(),
});

export const CodeEdgeSchema = z.object({
  t: z.literal("edge"),
  src: z.string().min(1).max(400),
  tgt: z.string().min(1).max(400),
  rel: z.string().min(1).max(60),
  conf: z.enum(["extracted", "inferred", "ambiguous"]).default("extracted"),
});

export interface CodeNodeRow {
  id: string;
  kind: CodeKind;
  file?: string;
  line?: number;
  sig?: string;
}
export interface CodeEdgeRow {
  src: string;
  tgt: string;
  rel: string;
  conf: Confidence;
}
export interface CodeNamespaceMeta {
  project: string;
  repo?: string;
  commit?: string;
  scanned?: string;
  generator?: string;
  nodes: number;
  edges: number;
  /** Lines that failed JSON/schema validation — counted, never fatal. */
  skipped: number;
  /** File mtime in ms — drives the index's "reload when the sync overwrote it" check. */
  mtimeMs: number;
}
export interface CodeNamespaceLoad extends CodeNamespaceMeta {
  ino: number;
  size: number;
  nodeRows: CodeNodeRow[];
  edgeRows: CodeEdgeRow[];
}

/** Parse one namespace .jsonl into rows + meta. Malformed lines are skipped, never fatal. */
export function loadCodeNamespace(vaultRoot: string, project: string): CodeNamespaceLoad | null {
  const rel = codeNsRel(project);
  let abs: string;
  try { abs = new VaultPaths(vaultRoot).resolveExisting(rel); } catch { return null; }
  let mtimeMs = 0, ino = 0, size = 0;
  try {
    const st = statSync(abs);
    if (!st.isFile()) return null;
    if (st.size > MAX_CODE_BYTES) {
      throw new CoreError("INVALID_NAME", `code namespace ${project} exceeds its size cap`);
    }
    ({ mtimeMs, ino, size } = st);
  } catch (err) {
    if (err instanceof CoreError) throw err;
    return null;
  }
  let body: string;
  try {
    body = readFileSync(abs, "utf8");
  } catch {
    return null;
  }

  const base: CodeNamespaceMeta = { project, nodes: 0, edges: 0, skipped: 0, mtimeMs };
  const nodeRows: CodeNodeRow[] = [];
  const edgeRows: CodeEdgeRow[] = [];
  for (const line of body.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(t);
    } catch {
      base.skipped++;
      continue;
    }
    const tag = (obj as { t?: unknown }).t;
    if (tag === "meta") {
      const m = CodeMetaSchema.safeParse(obj);
      if (m.success) {
        base.repo = m.data.repo;
        base.commit = m.data.commit;
        base.scanned = m.data.scanned;
        base.generator = m.data.generator;
      } else base.skipped++;
    } else if (tag === "node") {
      const n = CodeNodeSchema.safeParse(obj);
      if (n.success) nodeRows.push({ id: n.data.id, kind: n.data.kind, file: n.data.file, line: n.data.line, sig: n.data.sig });
      else base.skipped++;
    } else if (tag === "edge") {
      const e = CodeEdgeSchema.safeParse(obj);
      if (e.success) edgeRows.push({ src: e.data.src, tgt: e.data.tgt, rel: e.data.rel, conf: e.data.conf });
      else base.skipped++;
    } else {
      base.skipped++;
    }
  }
  base.nodes = nodeRows.length;
  base.edges = edgeRows.length;
  return { ...base, ino, size, nodeRows, edgeRows };
}

/** Light scan of the code-namespace directory: per-project counts + freshness, no graph build. */
export function listCodeNamespaces(vaultRoot: string): CodeNamespaceMeta[] {
  const dirAbs = path.join(vaultRoot, CODE_DIR);
  if (!existsSync(dirAbs)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dirAbs);
  } catch {
    return [];
  }
  const out: CodeNamespaceMeta[] = [];
  for (const name of entries) {
    if (!name.endsWith(".jsonl")) continue;
    const project = name.slice(0, -".jsonl".length);
    if (!isValidProject(project)) continue;
    try {
      const load = loadCodeNamespace(vaultRoot, project);
      if (load) {
        const { nodeRows: _n, edgeRows: _e, ino: _ino, size: _size, ...meta } = load;
        out.push(meta);
      }
    } catch {
      // a single broken/oversized namespace must not break the listing
    }
  }
  return out.sort((a, b) => a.project.localeCompare(b.project));
}

export interface CodeSnapshotPayload {
  project: string;
  meta: Omit<z.infer<typeof CodeMetaSchema>, "t" | "project">;
  nodes: Array<Omit<z.infer<typeof CodeNodeSchema>, "t">>;
  edges: Array<Omit<z.infer<typeof CodeEdgeSchema>, "t">>;
}

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const res = schema.safeParse(input);
  if (!res.success) {
    const issue = res.error.issues[0];
    throw new CoreError("INVALID_NAME", `invalid ${label}: ${issue?.message ?? "schema validation failed"}`);
  }
  return res.data;
}

/**
 * Validate, re-serialize to JSONL, and atomically write a project's code-graph snapshot
 * through the normal mutation pipeline (locked, journaled, committed).
 */
export async function writeCodeSnapshot(core: VaultCore, payload: CodeSnapshotPayload): Promise<string> {
  const { project } = payload;
  if (!isValidProject(project)) {
    throw new CoreError("INVALID_NAME", `invalid code project name: ${project}`);
  }
  const metaLine = parseOrThrow(CodeMetaSchema, { t: "meta", project, ...payload.meta }, "code meta");
  const nodeLines = payload.nodes.map((n) => parseOrThrow(CodeNodeSchema, { t: "node", ...n }, "code node"));
  const edgeLines = payload.edges.map((e) => parseOrThrow(CodeEdgeSchema, { t: "edge", ...e }, "code edge"));

  const jsonl =
    [
      JSON.stringify(metaLine),
      ...nodeLines.map((n) => JSON.stringify(n)),
      ...edgeLines.map((e) => JSON.stringify(e)),
    ].join("\n") + "\n";

  const bytes = Buffer.byteLength(jsonl, "utf8");
  if (bytes > MAX_CODE_BYTES) {
    throw new CoreError("INVALID_NAME", `code snapshot for ${project} exceeds MAX_CODE_BYTES (${bytes} > ${MAX_CODE_BYTES})`);
  }

  const commit = metaLine.commit;
  await core.mutate({
    op: "graph_code_sync",
    message: `codegraph: ${project}${commit ? " @ " + commit.slice(0, 8) : ""}`,
    journal: {
      project,
      nodes: nodeLines.length,
      edges: edgeLines.length,
      ...(commit ? { commit: commit.slice(0, 12) } : {}),
    },
    body: async (tx) => tx.writeCodeSnapshot(project, jsonl),
  });

  return `codegraph: ${project} — ${nodeLines.length} nodes, ${edgeLines.length} edges, ${bytes} bytes${commit ? ` @ ${commit.slice(0, 8)}` : ""}`;
}

interface StagedCodeUpload {
  uploadId: string;
  project: string;
  meta: Omit<z.infer<typeof CodeMetaSchema>, "t" | "project">;
  nodes: Array<Omit<z.infer<typeof CodeNodeSchema>, "t">>;
  edges: Array<Omit<z.infer<typeof CodeEdgeSchema>, "t">>;
  approxBytes: number;
  updatedAt: number;
}

/**
 * In-memory staging for chunked code-graph uploads (stays well below HTTP body limits
 * while assembling snapshots up to MAX_CODE_BYTES).
 */
export class CodeUploadStaging {
  private readonly sessions = new Map<string, StagedCodeUpload>();

  constructor(
    private readonly ttlMs: number = 5 * 60 * 1000,
    private readonly maxSessions: number = 8,
    private readonly maxBytes: number = MAX_CODE_BYTES,
  ) {}

  private prune(now = Date.now()): void {
    for (const [id, s] of this.sessions) {
      if (now - s.updatedAt > this.ttlMs) this.sessions.delete(id);
    }
  }

  private measure(lines: unknown[]): number {
    let bytes = 0;
    for (const line of lines) {
      bytes += Buffer.byteLength(JSON.stringify(line), "utf8") + 1;
    }
    return bytes;
  }

  begin(
    project: string,
    meta: Omit<z.infer<typeof CodeMetaSchema>, "t" | "project">,
    initialNodes: Array<Omit<z.infer<typeof CodeNodeSchema>, "t">> = [],
    initialEdges: Array<Omit<z.infer<typeof CodeEdgeSchema>, "t">> = [],
  ): string {
    const now = Date.now();
    this.prune(now);
    if (!isValidProject(project)) {
      throw new CoreError("INVALID_NAME", `invalid code project name: ${project}`);
    }
    if (this.sessions.size >= this.maxSessions) {
      throw new CoreError("LOCK_TIMEOUT", "too many active code upload sessions");
    }
    parseOrThrow(CodeMetaSchema, { t: "meta", project, ...meta }, "code meta");
    for (const n of initialNodes) parseOrThrow(CodeNodeSchema, { t: "node", ...n }, "code node");
    for (const e of initialEdges) parseOrThrow(CodeEdgeSchema, { t: "edge", ...e }, "code edge");

    const approxBytes =
      this.measure([{ t: "meta", project, ...meta }]) +
      this.measure(initialNodes.map((n) => ({ t: "node", ...n }))) +
      this.measure(initialEdges.map((e) => ({ t: "edge", ...e })));
    if (approxBytes > this.maxBytes) {
      throw new CoreError("INVALID_NAME", `staged code snapshot exceeds MAX_CODE_BYTES (${approxBytes} > ${this.maxBytes})`);
    }

    const uploadId = randomUUID();
    this.sessions.set(uploadId, {
      uploadId,
      project,
      meta,
      nodes: [...initialNodes],
      edges: [...initialEdges],
      approxBytes,
      updatedAt: now,
    });
    return uploadId;
  }

  append(
    uploadId: string,
    project: string,
    nodes: Array<Omit<z.infer<typeof CodeNodeSchema>, "t">> = [],
    edges: Array<Omit<z.infer<typeof CodeEdgeSchema>, "t">> = [],
  ): { nodes: number; edges: number; bytes: number } {
    const now = Date.now();
    this.prune(now);
    const session = this.sessions.get(uploadId);
    if (!session) {
      throw new CoreError("NOT_FOUND", `unknown or expired upload_id: ${uploadId}`);
    }
    if (session.project !== project) {
      throw new CoreError("CONFLICT", `upload_id ${uploadId} belongs to project ${session.project}`);
    }
    for (const n of nodes) parseOrThrow(CodeNodeSchema, { t: "node", ...n }, "code node");
    for (const e of edges) parseOrThrow(CodeEdgeSchema, { t: "edge", ...e }, "code edge");

    const addedBytes =
      this.measure(nodes.map((n) => ({ t: "node", ...n }))) +
      this.measure(edges.map((e) => ({ t: "edge", ...e })));
    if (session.approxBytes + addedBytes > this.maxBytes) {
      throw new CoreError("INVALID_NAME", `staged code snapshot exceeds MAX_CODE_BYTES`);
    }

    session.nodes.push(...nodes);
    session.edges.push(...edges);
    session.approxBytes += addedBytes;
    session.updatedAt = now;
    return { nodes: session.nodes.length, edges: session.edges.length, bytes: session.approxBytes };
  }

  take(uploadId: string, project: string): CodeSnapshotPayload {
    this.prune();
    const session = this.sessions.get(uploadId);
    if (!session) {
      throw new CoreError("NOT_FOUND", `unknown or expired upload_id: ${uploadId}`);
    }
    if (session.project !== project) {
      throw new CoreError("CONFLICT", `upload_id ${uploadId} belongs to project ${session.project}`);
    }
    this.sessions.delete(uploadId);
    return {
      project: session.project,
      meta: session.meta,
      nodes: session.nodes,
      edges: session.edges,
    };
  }
}
