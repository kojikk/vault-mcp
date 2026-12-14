import { retrieveNotes, type RetrievalHit, type RetrievalResult, type RetrieveOptions } from "../retrieval.js";
import type { VaultPaths } from "../paths.js";

export type SemanticMode = "off" | "hybrid" | "semantic";
export type SemanticStatus = "disabled" | "building" | "ready" | "unavailable" | "stale";

export interface SemanticHit {
  path: string;
  line: number;
  endLine: number;
  headings: string[];
  preview: string;
}

export interface SemanticResponse {
  status: SemanticStatus;
  hits: SemanticHit[];
}

export interface SemanticSearch {
  readonly mode: Exclude<SemanticMode, "off">;
  search(query: string, limit: number): Promise<SemanticResponse>;
}

interface SearchHit extends Pick<RetrievalHit, "path" | "line" | "preview" | "reason"> {
  channels: "lexical" | "semantic" | "both";
  endLine?: number;
  headings?: string[];
}

export interface FindNotesResult extends Omit<RetrievalResult, "hits"> {
  hits: SearchHit[];
  semanticStatus: SemanticStatus;
}

const CHANNEL_LIMIT = 20;
// Keep strong single-channel matches competitive with weaker dual-channel hits.
const RRF_K = 5;

/**
 * Name/path/alias-only lexical hits carry line 0 and a placeholder preview; a real body
 * match has line > 0 and an actual preview. The placeholder marker is kept as a guard
 * against future changes to that convention.
 */
const NAME_ONLY_PREVIEW = "(совпало название";

/** True when the lexical hit points at an actual line inside the note. */
function lexicalInBody(hit: RetrievalHit | undefined): boolean {
  return !!hit && hit.line > 0 && !hit.preview.startsWith(NAME_ONLY_PREVIEW);
}

function combine(lexical: RetrievalHit[], semantic: SemanticHit[]): SearchHit[] {
  const rows = new Map<string, { lexical?: RetrievalHit; semantic?: SemanticHit; score: number }>();
  lexical.forEach((hit, rank) => rows.set(hit.path, { lexical: hit, score: 1 / (RRF_K + rank + 1) }));
  semantic.forEach((hit, rank) => {
    const row = rows.get(hit.path);
    rows.set(hit.path, { ...row, semantic: hit, score: (row?.score ?? 0) + 1 / (RRF_K + rank + 1) });
  });
  return [...rows.values()]
    .sort((a, b) => Number(!!b.lexical?.exactMatch) - Number(!!a.lexical?.exactMatch) || b.score - a.score)
    .map(({ lexical, semantic }) => {
      if (!semantic) return { ...lexical!, channels: "lexical" as const };
      // Fragment source (fix 2026-12-08): with `both`, a lexical BODY match contributes the
      // line/preview — showing the semantic section next to a lexical reason sent the agent
      // to a different part of the file (measured: P04 showed "Запуск на текущем ПК" for a
      // question about the IV of the cipher). When the lexical channel only matched the
      // name/path/alias, the semantic fragment is the only content there is, so it wins.
      if (lexicalInBody(lexical)) {
        return { ...lexical!, channels: "both" as const };
      }
      return { ...semantic, reason: lexical?.reason ?? "", channels: lexical ? "both" : "semantic" };
    });
}

export async function findNotes(
  paths: VaultPaths,
  options: RetrieveOptions,
  semantic?: SemanticSearch,
): Promise<FindNotesResult> {
  const started = Date.now();
  const limit = options.limit ?? 10;
  const lexical = () => retrieveNotes(paths, options);
  const semanticSearch = () => semantic!.search(options.query, CHANNEL_LIMIT);
  let base: RetrievalResult | undefined;
  let vector: SemanticResponse | undefined;
  if (semantic?.mode === "hybrid") {
    [base, vector] = await Promise.all([
      retrieveNotes(paths, { ...options, limit: Math.max(CHANNEL_LIMIT, limit) }),
      semanticSearch(),
    ]);
  } else if (semantic?.mode === "semantic") {
    vector = await semanticSearch();
  }
  const useVector = vector?.status === "ready" || vector?.status === "stale";
  if (!base && (!useVector || !options.query.trim())) base = await lexical();

  const lexicalHits = base?.hits ?? [];
  const hits = useVector
    ? combine(lexicalHits.slice(0, CHANNEL_LIMIT), vector?.hits ?? [])
    : lexicalHits.map((hit): SearchHit => ({ ...hit, channels: "lexical" }));
  const truncated = !!base?.truncated || hits.length > limit || (useVector && lexicalHits.length > CHANNEL_LIMIT);
  return {
    partial: !!base?.partial || vector?.status === "stale",
    partialReason: base?.partialReason ?? (vector?.status === "stale" ? "индекс ожидает сверки с заметками" : undefined),
    truncated,
    truncatedReason: truncated ? base?.truncatedReason ?? `показаны первые ${limit} кандидатов` : undefined,
    scannedFiles: base?.scannedFiles ?? 0,
    elapsedMs: Date.now() - started,
    emptyQuery: !!base?.emptyQuery && hits.length === 0,
    hits: hits.slice(0, limit),
    semanticStatus: vector?.status ?? "disabled",
  };
}
