import path from "node:path";
import { statSync } from "node:fs";
import type { VaultCore } from "../vault-core.js";
import type { Graph, GraphEdge, GraphNode } from "./types.js";
import { buildDerived } from "./builder.js";
import {
  loadSemantic,
  RETRACTED,
  type SemanticEdge,
  codeNsRel,
  loadCodeNamespace,
  listCodeNamespaces,
  isValidProject,
  type CodeNamespaceLoad,
  type CodeNamespaceMeta,
} from "./store.js";
import { normalizeLabel } from "./match.js";

/**
 * A bridge endpoint "code:<project>/<nodeId>" recorded in the KB semantic store points
 * into a code namespace. Parse it into its parts; null if it is not a code reference.
 */
export function parseCodeRef(raw: string): { project: string; nodeId: string; codeId: string } | null {
  const m = /^code:([^/]+)\/(.+)$/.exec(raw.trim());
  if (!m) return null;
  const project = m[1]!;
  const nodeId = m[2]!.replace(/\\/g, "/").trim();
  if (!isValidProject(project) || nodeId.length === 0) return null;
  return { project, nodeId, codeId: `code:${project}/${nodeId}` };
}

/**
 * GraphIndex — the assembled, queryable graph, cached per process.
 *
 * The HTTP transport is stateless per request, but ToolContext (and thus this index) is
 * shared for the process lifetime. Rebuilds are cheap at personal scale (one tree walk +
 * one read per .md), so there is no incremental update to keep correct: the cache is
 * dropped on every successful mutation (vault-core's mutation listener) and on a short
 * TTL, which also covers edits arriving outside the MCP (Obsidian, OneDrive sync).
 */

const CACHE_TTL_MS = 60_000;
/** Hub damping floor — below this degree nothing is ever treated as a hub. */
const HUB_FLOOR = 30;

const noExt = (rel: string): string => rel.replace(/\.md$/i, "");

function p99Degree(adjacency: Map<string, { edge: GraphEdge; other: string }[]>): number {
  const degrees = [...adjacency.values()].map((l) => l.length).sort((a, b) => a - b);
  if (degrees.length === 0) return HUB_FLOOR;
  const p99 = degrees[Math.min(degrees.length - 1, Math.floor(degrees.length * 0.99))] ?? HUB_FLOOR;
  return Math.max(p99, HUB_FLOOR);
}

export class GraphIndex {
  private cache: { at: number; graph: Graph } | null = null;

  constructor(private readonly core: VaultCore) {}

  invalidate(): void {
    this.cache = null;
    this.codeCache.clear();
  }

  get(): Graph {
    const now = Date.now();
    if (this.cache && now - this.cache.at < CACHE_TTL_MS) return this.cache.graph;
    const graph = this.build();
    this.cache = { at: now, graph };
    return graph;
  }

  private build(): Graph {
    const derived = buildDerived(this.core);
    const { edges: semantic, skipped } = loadSemantic(this.core.root);

    const nodes = new Map<string, GraphNode>(derived.nodes);
    const edges: GraphEdge[] = [...derived.edges];

    // Resolve a semantic endpoint: a note path (with/without .md), a unique basename,
    // an alias, or — failing all — a concept node (an entity-page candidate; lint counts these).
    const aliasIndex = new Map<string, string>();
    for (const n of derived.nodes.values()) {
      for (const a of n.aliases) {
        const key = normalizeLabel(a);
        if (key && !aliasIndex.has(key)) aliasIndex.set(key, n.id);
      }
    }
    const resolveEndpoint = (raw: string): string => {
      // A "code:<project>/..." endpoint is a bridge into a code namespace: it becomes a
      // codelink STUB node (never a concept, never expanded). This is what keeps code out
      // of the knowledge graph while still letting a note link to a function.
      const bridge = parseCodeRef(raw);
      if (bridge) {
        if (!nodes.has(bridge.codeId)) {
          const label = bridge.nodeId.includes("#")
            ? bridge.nodeId.slice(bridge.nodeId.lastIndexOf("/") + 1)
            : path.posix.basename(bridge.nodeId);
          nodes.set(bridge.codeId, {
            id: bridge.codeId,
            kind: "codelink",
            label: `${bridge.project}: ${label}`,
            entity: false,
            aliases: [],
          });
        }
        return bridge.codeId;
      }
      const t = raw.replace(/\\/g, "/").replace(/^\.\//, "").trim();
      const withExt = /\.md$/i.test(t) ? t : `${t}.md`;
      if (nodes.has(withExt)) return withExt;
      if (nodes.has(t)) return t;
      const byBase = derived.basenames.get(path.posix.basename(noExt(t)).toLowerCase());
      if (byBase && byBase.length === 1) return byBase[0]!;
      const byAlias = aliasIndex.get(normalizeLabel(t));
      if (byAlias) return byAlias;
      const conceptId = `concept:${normalizeLabel(t)}`;
      if (!nodes.has(conceptId)) {
        nodes.set(conceptId, { id: conceptId, kind: "concept", label: raw.trim(), entity: false, aliases: [] });
      }
      return conceptId;
    };

    // Retraction: an appended {src, tgt, relation: "retracted"} hides every earlier
    // semantic edge between those endpoints (append-only history, mutable view).
    const retracted = new Set<string>();
    const pairKey = (e: SemanticEdge): string =>
      `${resolveEndpoint(e.src)}\u0000${resolveEndpoint(e.tgt)}`;
    for (const e of semantic) {
      if (e.relation === RETRACTED) retracted.add(pairKey(e));
    }
    for (const e of semantic) {
      if (e.relation === RETRACTED) continue;
      const src = resolveEndpoint(e.src);
      const tgt = resolveEndpoint(e.tgt);
      if (src === tgt || retracted.has(`${src}\u0000${tgt}`) || retracted.has(`${tgt}\u0000${src}`)) continue;
      edges.push({
        src,
        tgt,
        relation: e.relation,
        confidence: e.confidence,
        layer: "semantic",
        ...(e.source_note ? { sourceNote: e.source_note } : {}),
        ...(e.created ? { created: e.created } : {}),
      });
    }

    const adjacency = new Map<string, { edge: GraphEdge; other: string }[]>();
    const incident = (id: string) => {
      let list = adjacency.get(id);
      if (!list) {
        list = [];
        adjacency.set(id, list);
      }
      return list;
    };
    for (const id of nodes.keys()) incident(id);
    for (const edge of edges) {
      incident(edge.src).push({ edge, other: edge.tgt });
      incident(edge.tgt).push({ edge, other: edge.src });
    }

    return { nodes, edges, adjacency, hubThreshold: p99Degree(adjacency), semanticSkipped: skipped };
  }

  // --------------------------- code namespaces ---------------------------
  // GRAPH-PLAN-CODE.md: each project's code graph is an isolated, lazily-loaded snapshot.
  // It is built into its OWN Graph (separate nodes/edges/adjacency and — crucially — its
  // own IDF corpus in match.ts), so it can never bleed into KB results.

  private codeCache = new Map<string, { mtimeMs: number; ino: number; size: number; graph: Graph; meta: CodeNamespaceMeta }>();

  /** Assembled graph + meta for one code namespace, or null if the project has no snapshot. */
  getCode(project: string): { graph: Graph; meta: CodeNamespaceMeta } | null {
    if (!isValidProject(project)) return null;
    const cached = this.codeCache.get(project);
    if (cached) {
      try {
        const st = statSync(this.core.paths.resolveExisting(codeNsRel(project)));
        if (st.mtimeMs === cached.mtimeMs && st.ino === cached.ino && st.size === cached.size) {
          return { graph: cached.graph, meta: cached.meta };
        }
      } catch { this.codeCache.delete(project); }
    }
    const load = loadCodeNamespace(this.core.root, project);
    if (!load) {
      this.codeCache.delete(project);
      return null;
    }
    const graph = buildCodeGraph(load);
    const { nodeRows: _n, edgeRows: _e, ino: _ino, size: _size, ...meta } = load;
    this.codeCache.set(project, { mtimeMs: load.mtimeMs, ino: load.ino, size: load.size, graph, meta });
    return { graph, meta };
  }

  /** Light listing of all code namespaces (counts + freshness), no graph build. */
  listCode(): CodeNamespaceMeta[] {
    return listCodeNamespaces(this.core.root);
  }
}

/** Assemble one code namespace's snapshot into a queryable Graph (mirrors build()). */
export function buildCodeGraph(load: CodeNamespaceLoad): Graph {
  const nodes = new Map<string, GraphNode>();
  for (const r of load.nodeRows) {
    nodes.set(r.id, {
      id: r.id,
      kind: "code",
      // Module label is its path; a symbol's label is the part after '#'.
      label: r.id.includes("#") ? r.id.slice(r.id.indexOf("#") + 1) : r.id,
      entity: false,
      aliases: [],
      codeKind: r.kind,
      ...(r.file ? { file: r.file } : {}),
      ...(r.line !== undefined ? { line: r.line } : {}),
      ...(r.sig ? { sig: r.sig } : {}),
    });
  }
  // Edges referencing an unknown endpoint are dropped (a partial snapshot must not crash):
  // synthesize a bare module node only when an endpoint looks like a file path, else skip.
  const edges: GraphEdge[] = [];
  const seen = new Set<string>();
  const ensure = (id: string): boolean => {
    if (nodes.has(id)) return true;
    if (/\.[a-z0-9]+(#|$)/i.test(id)) {
      nodes.set(id, {
        id,
        kind: "code",
        label: id.includes("#") ? id.slice(id.indexOf("#") + 1) : id,
        entity: false,
        aliases: [],
        codeKind: id.includes("#") ? "function" : "module",
      });
      return true;
    }
    return false;
  };
  for (const r of load.edgeRows) {
    if (r.src === r.tgt) continue;
    if (!ensure(r.src) || !ensure(r.tgt)) continue;
    const key = `${r.src}\u0000${r.tgt}\u0000${r.rel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ src: r.src, tgt: r.tgt, relation: r.rel, confidence: r.conf, layer: "code" });
  }

  const adjacency = new Map<string, { edge: GraphEdge; other: string }[]>();
  const incident = (id: string) => {
    let list = adjacency.get(id);
    if (!list) {
      list = [];
      adjacency.set(id, list);
    }
    return list;
  };
  for (const id of nodes.keys()) incident(id);
  for (const edge of edges) {
    incident(edge.src).push({ edge, other: edge.tgt });
    incident(edge.tgt).push({ edge, other: edge.src });
  }

  return { nodes, edges, adjacency, hubThreshold: p99Degree(adjacency), semanticSkipped: load.skipped };
}
