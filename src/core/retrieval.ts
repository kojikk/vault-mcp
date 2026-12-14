import { execFile } from "node:child_process";
import path from "node:path";
import { rgPath } from "@vscode/ripgrep";
import type { VaultPaths } from "./paths.js";
import type { Graph, GraphNode } from "./graph/types.js";
import { normalizeLabel, matchNodes, nodeTokens } from "./graph/match.js";
import { listRetrievalNotes, resolveRetrievalNote, retrievalGlobs } from "./retrieval-corpus.js";

/**
 * Ranked content retrieval over vault notes (retrieval plan, stages 2–4).
 *
 * Problem this solves: `graph_query` seeds on NAMES/aliases only, so questions whose answer
 * lives in a page's TEXT (favourites, lists, specifics) return nothing or an irrelevant
 * seed; the literal `search` tool returns ripgrep order with no ranking, no morphological
 * tolerance and service-file noise. This module finds candidate PAGES by content and ranks
 * them — deliberately NO LLM, no new dependencies, no network. The only child process is
 * the same ripgrep the project already spawns (GRAPH-PLAN §1: no new processes).
 *
 * Honesty contract:
 *  - a hit is a CANDIDATE, not evidence: the caller reads the original page and decides;
 *  - the score is a ranking heuristic, NOT a probability that the claim is true;
 *  - errors and truncation are reported explicitly, never masked as "0 hits" or "complete".
 *
 * Russian handling is a small, testable approximation (retrieval plan, stage 3), refined in
 * the defect round of 2026-12:
 *  - the query is analysed in TWO spellings: the surface form as typed (keeps й/ё) and the
 *    normalised form (й→и, ё→е); both get patterns, because ripgrep matches RAW TEXT while
 *    tokens/stoplists compare normalised text ("чай" ↦ "чаи" must still find text "чай");
 *  - е/ё and и/й flips are generated at EVERY position, not only the last one
 *    ("ежевика" must find "ёжевика");
 *  - whole words first: a full form only matches with an explicit inflectional ending and a
 *    word boundary ("фильм" matches "фильмы" but NOT "фильмография"); approximate stem
 *    matches are kept but down-weighted;
 *  - synonyms resolve through the stem too ("фильмы" → "кино"), still at lower weight.
 * This is NOT lemmatisation and does not promise to understand paraphrases.
 */

export interface RetrievalHit {
  /** Vault-relative POSIX path (the REAL file that matched — org nodes point at _home.md). */
  path: string;
  /** 1-based line of the representative match; 0 for name/alias-only hits. */
  line: number;
  /** Trimmed fragment AROUND the match (not just the line start); length-capped. */
  preview: string;
  /** Ranking score — heuristic only, see the module contract above. */
  score: number;
  /** Short human-readable explanation of WHY this page is a candidate. */
  reason: string;
  /** Significant query terms this page covers (0–1). */
  coverage: number;
  /** Unique full path, filename, title or alias match. Used by hybrid ranking. */
  exactMatch?: boolean;
}

export interface RetrievalResult {
  hits: RetrievalHit[];
  /** True when more candidate pages existed than were returned. */
  truncated: boolean;
  /** Why the output was cut, when it was (so "partial" never masquerades as "complete"). */
  truncatedReason?: string;
  /** True when the scan itself did NOT complete (timeout, output overflow). */
  partial: boolean;
  partialReason?: string;
  /** Files ripgrep searched (from its summary; 0 if the summary was unavailable). */
  scannedFiles: number;
  elapsedMs: number;
  /** Set when the query had no significant words at all (explicit, not a silent empty). */
  emptyQuery?: boolean;
}

export interface RetrieveOptions {
  query: string;
  /** Max hits to return (default 10). */
  limit?: number;
  /** Optional knowledge graph: adds name/path/alias candidates and IDF statistics. */
  graph?: Graph;
}

const MAX_PREVIEW = 200;
/** Chars of context kept on each side of a match. */
const PREVIEW_CONTEXT = 80;
const MAX_QUERY_TOKENS = 12;
/** Hard safety cap: scoring happens for every real candidate; only beyond this do we drop paths. */
const MAX_CANDIDATES = 50_000;
/** Spelling variants per term (positional е/ё, и/й flips, bounded combinations). */
const MAX_VARIANTS = 16;
const RG_TIMEOUT_MS = 10_000;
const RG_MAX_BUFFER = 16 * 1024 * 1024;
/** Suffix letters tolerated after a REDUCED stem for tokens ≥ 4 chars ("фильм" → "фильмы"). */
const SUFFIX_WINDOW = 3;

/**
 * Inflectional endings used for whole-word matching and as the whitelist both the word
 * family and the approximate stem tier accept as a continuation. Verb forms are included so
 * "работы" can still reach "работает", while arbitrary continuations ("фильмогра") are
 * rejected — that is the boundary that kept "фильмы" from matching "фильмография".
 */
const ENDINGS = [
  "ами", "ями", "ах", "ях", "ам", "ям", "ого", "ому", "ыми", "ыми", "ым", "им", "ом", "ем",
  "ой", "ей", "ов", "ев", "ью", "ья", "ье", "ы", "и", "а", "я", "у", "ю", "е", "ь",
  // frequent verb endings (работает, читаешь, пишется, прочитал…)
  "ает", "яет", "ует", "ите", "уют", "ются", "ется", "ать", "ять", "еть", "ить",
  "ился", "илась", "илось", "ились",
];
const ENDING_SET = new Set(ENDINGS);
const ENDINGS_REGEX = [...new Set(ENDINGS)].sort((a, b) => b.length - a.length).join("|");

/** Match tiers: whole word, word+ending, reduced stem, synonym. Approximations get less weight. */
const TIER_WEIGHT = { exact: 1, form: 0.85, stem: 0.7, syn: 0.5 } as const;
const TIER_LABEL: Record<keyof typeof TIER_WEIGHT, string> = {
  exact: "точное слово",
  form: "словоформа",
  stem: "основа (приблизительно)",
  syn: "синоним",
};
type Tier = keyof typeof TIER_WEIGHT;

/**
 * Question grammar, not content: dropped before scoring so "какой мой любимый фильм" runs on
 * "любимый фильм". Entries are normalised through the SAME pipeline as query tokens
 * (lowercase, ё→е, й→и) — otherwise "какой" would never match its tokenised form "какои".
 */
const STOPWORDS = new Set(
  [
    // ru — question/function words
    "какой", "какая", "какое", "какие", "какого", "мой", "моя", "моё", "мои", "меня", "мне",
    "что", "чего", "чему", "чем", "кто", "кого", "где", "куда", "когда", "зачем", "почему",
    "откуда", "сколько", "как", "это", "эти", "этот", "та", "тот", "те", "все", "всё", "всей",
    "про", "для", "при", "из", "об", "обо", "над", "под", "или", "если", "чтобы", "был", "была", "у",
    "было", "были", "есть", "надо", "нужно", "нужен", "нужна", "можно", "могу", "мог", "ли",
    "же", "бы", "уже", "ещё", "еще", "там", "тут", "здесь", "без", "до", "после",
    // en — question/function words
    "the", "and", "for", "with", "what", "which", "where", "when", "how", "who", "why",
    "is", "are", "was", "were", "my", "me", "of", "in", "on", "about", "do", "does", "did",
    "any", "all", "that", "this",
  ].map(normalizeLabel),
);

/** Small, checked synonym groups (tier `syn`, weight 0.5). One concept per group; extend only with tests. */
const SYNONYM_GROUPS: string[][] = [
  ["кино", "фильм"],
  ["финансы", "деньги"],
  ["машина", "авто", "автомобиль"],
  ["овощ", "баклажан"],
];
const SYNONYMS = new Map<string, string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const word of group) SYNONYMS.set(word, group.filter((w) => w !== word));
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Frequent Russian inflectional endings. A token ending in one also gets a REDUCED stem
 * pattern ("любимый" → "любим" catches "любимые"/"любимого"; "фильмы" → "фильм"). This is
 * a checked approximation, not lemmatisation: anything it fails on must surface as a miss
 * in tests, not as a silent claim of understanding.
 */
const INFLECT_ENDINGS = ["ый", "ий", "ой", "ые", "ое", "ая", "яя", "ого", "ому", "ыми", "ым", "ом", "им", "ем", "ами", "ями", "ах", "ях", "ам", "ям", "ов", "ев", "ия", "ка", "а", "я", "ы", "и", "е", "у", "ю"];

/** Token plus, when reducible, its stem without a frequent inflectional ending. */
function stemForms(token: string): string[] {
  const forms = [token];
  for (const ending of INFLECT_ENDINGS) {
    if (token.length >= ending.length + 3 && token.endsWith(ending)) {
      const stem = token.slice(0, token.length - ending.length);
      if (!forms.includes(stem)) forms.push(stem);
    }
  }
  return forms;
}

/**
 * Spelling flips at е/ё and и/й positions so the query meets the text regardless of which
 * letter was typed: the normalised token collapses й/ё, the raw text keeps them.
 * Single-е words need only one flip, but "трехколесный" ↔ "трёхколёсный" needs the pair, so
 * up to 4 flippable positions produce ALL combinations; above that only singles plus the
 * all-flipped form (bounded by MAX_VARIANTS).
 */
function spellingVariants(s: string): string[] {
  const positions: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "е" || c === "ё" || c === "и" || c === "й") positions.push(i);
  }
  const flipAt = (idx: number): string => {
    const c = s[idx]!;
    const f = c === "е" ? "ё" : c === "ё" ? "е" : c === "и" ? "й" : "и";
    return s.slice(0, idx) + f + s.slice(idx + 1);
  };
  const out = [s];
  if (positions.length >= 1 && positions.length <= 4) {
    for (let mask = 1; mask < 1 << positions.length && out.length < MAX_VARIANTS; mask++) {
      // Compose flips through the accumulator: flipping two positions means applying both.
      out.push(positions.reduce((acc, p, bit) => (mask & (1 << bit) ? flipAtInto(acc, p!) : acc), s));
    }
  } else {
    for (const p of positions) {
      if (out.length >= MAX_VARIANTS) break;
      out.push(flipAtInto(s, p));
    }
    if (out.length < MAX_VARIANTS && positions.length > 0) {
      out.push(positions.reduce((acc, p) => flipAtInto(acc, p), s));
    }
  }
  return [...new Set(out)];
}

/** flipAt for an accumulating string (used by the all-flip variant above). */
function flipAtInto(s: string, idx: number): string {
  const c = s[idx]!;
  const f = c === "е" ? "ё" : c === "ё" ? "е" : c === "и" ? "й" : "и";
  return s.slice(0, idx) + f + s.slice(idx + 1);
}

/** One analysed query term: surface spelling as typed + normalised form. */
interface QueryTerm {
  /** Normalised (й→и, ё→е): stoplist, synonym and attribution comparisons use this. */
  norm: string;
  /** Raw lowercase surface as typed: patterns must also match the text as written. */
  surface: string;
}

function analyzeQuery(query: string): QueryTerm[] {
  const raw = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1);
  const out: QueryTerm[] = [];
  const seen = new Set<string>();
  for (const surface of raw) {
    const norm = normalizeLabel(surface);
    if (seen.has(norm)) continue;
    seen.add(norm);
    if (STOPWORDS.has(norm)) continue;
    out.push({ norm, surface });
    if (out.length >= MAX_QUERY_TOKENS) break;
  }
  return out;
}

/** Whole-word family: the word, or the word plus one known ending. Bounded by \b both sides. */
function wordFamilyPattern(base: string): string {
  const variants = [...new Set([...spellingVariants(base), ...spellingVariants(normalizeLabel(base))])];
  const alt = variants.map((v) => escapeRegex(v)).join("|");
  return `\\b(?:${alt})(?:${ENDINGS_REGEX})?\\b`;
}

/** Reduced-stem family: approximate, heavier suffix window, no trailing boundary. */
function stemFamilyPattern(stem: string): string {
  const variants = spellingVariants(stem);
  const alt = variants.map((v) => escapeRegex(v)).join("|");
  return `\\b(?:${alt})\\p{L}{0,${SUFFIX_WINDOW}}`;
}

/** All ripgrep patterns for one term: whole words (incl. synonyms) + reduced stems. */
function termPatterns(term: QueryTerm): string[] {
  const patterns = [wordFamilyPattern(term.surface), wordFamilyPattern(term.norm)];
  const stems = [...stemForms(term.surface), ...stemForms(term.norm)].filter((s) => s !== term.norm && s !== term.surface);
  for (const stem of stems) patterns.push(stemFamilyPattern(stem));
  for (const syn of synonymsOf(term)) patterns.push(wordFamilyPattern(syn));
  return [...new Set(patterns)];
}

/** Synonym group resolved through the term AND its reduced stem ("фильмы" → "кино"). */
function synonymsOf(term: QueryTerm): string[] {
  const out = new Set<string>();
  for (const key of [term.norm, ...stemForms(term.norm), ...stemForms(term.surface)]) {
    for (const syn of SYNONYMS.get(key) ?? []) out.add(syn);
  }
  return [...out];
}

/**
 * Which tier a NORMALISED fragment reaches for one term, best first. Whole-word checks run
 * against the normalised term and its reduced stems; synonym checks against the group.
 */
function attribute(fragment: string, term: QueryTerm): { tier: Tier; } | null {
  if (!fragment) return null;
  const best = (base: string): Tier | null => {
    if (fragment === base) return "exact";
    if (fragment.startsWith(base)) {
      const rest = fragment.slice(base.length);
      if (rest.length <= SUFFIX_WINDOW && ENDING_SET.has(rest)) return "form";
    }
    for (const stem of stemForms(base)) {
      if (stem === base) continue;
      if (!fragment.startsWith(stem)) continue;
      const rest = fragment.slice(stem.length);
      // The approximate tier is BOUNDED: the remainder must be a known ending (or nothing),
      // otherwise a longer unrelated word ("фильмогра") looks like a form of the query.
      if (rest.length <= SUFFIX_WINDOW && (rest === "" || ENDING_SET.has(rest))) return "stem";
    }
    return null;
  };
  const own = best(term.norm);
  if (own) return { tier: own };
  for (const syn of synonymsOf(term)) {
    const s = best(syn);
    if (s) return { tier: "syn" };
  }
  return null;
}

/** Byte offset (ripgrep reports bytes) → JS character index, for preview windows. */
function byteToChar(line: string, byteOffset: number): number {
  if (!Number.isFinite(byteOffset) || byteOffset <= 0) return 0;
  const buf = Buffer.from(line, "utf8");
  if (byteOffset >= buf.length) return line.length;
  return buf.subarray(0, byteOffset).toString("utf8").length;
}

/**
 * Keep the line as ripgrep reported it: its submatches[].start is a byte offset into the
 * ORIGINAL line, so trimming before the byte→char conversion shifts the window. Indentation
 * is dropped only after the preview fragment is cut out.
 */
function previewWindow(rawLine: string, charIndex: number): string {
  const from = Math.max(0, charIndex - PREVIEW_CONTEXT);
  const to = Math.min(rawLine.length, charIndex + PREVIEW_CONTEXT * 2);
  const win = rawLine.slice(from, to).trim();
  return `${from > 0 ? "…" : ""}${win}${to < rawLine.length ? "…" : ""}`;
}

interface RgMatch {
  path: string;
  line: number;
  /** Normalized matched fragment — the attribution evidence. */
  fragment: string;
  /** Full matching line, for previews. */
  lineText: string;
  /** Character offset of the match inside lineText. */
  charIndex: number;
}

interface RgRun {
  matches: RgMatch[];
  searchedFiles: number;
  partial: boolean;
  partialReason?: string;
}

export function parseRgEvents(stdout: string): { matches: RgMatch[]; searchedFiles: number } {
  const matches: RgMatch[] = [];
  let searchedFiles = 0;
  for (const raw of stdout.split("\n")) {
    if (!raw.trim()) continue;
    let evt: {
      type?: string;
      data?: {
        path?: { text?: string };
        line_number?: number;
        lines?: { text?: string };
        submatches?: { start?: number; match?: { text?: string } }[];
        stats?: Record<string, number>;
      };
    };
    try {
      evt = JSON.parse(raw);
    } catch {
      continue;
    }
    // ripgrep builds differ: newer JSON emits "searched_files", the bundled build "searches".
    if (evt.type === "summary") searchedFiles = evt.data?.stats?.searched_files ?? evt.data?.stats?.searches ?? 0;
    if (evt.type !== "match" || !evt.data?.path?.text) continue;
    // RAW line (newline stripped, no trimming): ripgrep offsets refer to it as reported.
    const lineText = (evt.data.lines?.text ?? "").replace(/\r?\n$/, "");
    for (const sub of evt.data.submatches ?? []) {
      const fragment = normalizeLabel(sub.match?.text ?? "");
      if (!fragment) continue;
      matches.push({
        path: evt.data.path.text,
        line: evt.data.line_number ?? 0,
        fragment,
        lineText,
        charIndex: byteToChar(lineText, sub.start ?? 0),
      });
    }
  }
  return { matches, searchedFiles };
}

/**
 * Node's real error code for a stdout/stderr buffer overflow (verified against a live child
 * process in the tests). The underscore variant is a tolerated legacy spelling.
 */
const MAXBUFFER_CODES = new Set(["ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "ERR_CHILD_PROCESS_STDIO_MAX_BUFFER"]);

/**
 * Map an execFile outcome to a result. Exit code 1 with no output = "no matches" (success).
 * Timeout/output-overflow = a PARTIAL scan, reported as such with whatever was salvaged.
 * Anything else (spawn failure, exit 2) is a real error and is REJECTED — never masked.
 * Overflow is checked BEFORE `killed`: Node kills the child on overflow too, and reporting a
 * timeout for a buffer overflow would point the operator at the wrong limit.
 */
export function finishRg(err: unknown, stdout: string): RgRun {
  const parsed = parseRgEvents(stdout);
  const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
  if (!e) return { matches: parsed.matches, searchedFiles: parsed.searchedFiles, partial: false };
  const code = String(e.code);
  if (code === "1" && parsed.matches.length === 0) {
    return { matches: [], searchedFiles: 0, partial: false };
  }
  if (MAXBUFFER_CODES.has(code)) {
    return {
      matches: parsed.matches,
      searchedFiles: parsed.searchedFiles,
      partial: true,
      partialReason: "вывод ripgrep превысил буфер — выдача неполная",
    };
  }
  if (e.killed) {
    return {
      matches: parsed.matches,
      searchedFiles: parsed.searchedFiles,
      partial: true,
      partialReason: `поиск прерван по таймауту (${RG_TIMEOUT_MS / 1000} с)`,
    };
  }
  throw err;
}

function runRipgrep(root: string, patterns: string[]): Promise<RgRun> {
  const args = [
    "--no-config",
    "--json",
    "--stats",
    "--ignore-case",
    "--max-columns",
    "2000",
    // Corpus boundary: notes are markdown; JSON/canvas/binary never pose as knowledge pages.
    ...retrievalGlobs,
    ...patterns.flatMap((p) => ["-e", p]),
    "--",
    root,
  ];
  return new Promise<RgRun>((resolve, reject) => {
    execFile(
      rgPath,
      args,
      { maxBuffer: RG_MAX_BUFFER, windowsHide: true, timeout: RG_TIMEOUT_MS },
      (err, stdout) => {
        try {
          resolve(finishRg(err, stdout));
        } catch (e) {
          reject(e);
        }
      },
    );
  });
}

/** Prefix tolerance for a token against a token set (same cheap stand-in for stemming as match.ts). */
function tokenInSet(hay: Set<string>, token: string): boolean {
  if (hay.has(token)) return true;
  if (token.length < 4) return false;
  for (const h of hay) {
    if (h.length >= 4 && (h.startsWith(token) || token.startsWith(h))) return true;
  }
  return false;
}

function isNoteLike(node: GraphNode): boolean {
  return node.kind === "note" || node.kind === "org";
}

/** Name/path/alias candidates, reusing the graph matcher's token logic (match.ts). */
function nameCandidates(graph: Graph, terms: QueryTerm[]): Map<string, { label: string; terms: Set<string> }> {
  const out = new Map<string, { label: string; terms: Set<string> }>();
  const matchQuery = terms.map((t) => t.surface).join(" ");
  for (const hit of matchNodes(graph, matchQuery, 25)) {
    const node: GraphNode = hit.node;
    if (!isNoteLike(node)) continue;
    const hay = new Set(nodeTokens(node, false));
    const covered = terms.filter((t) => tokenInSet(hay, t.norm) || tokenInSet(hay, t.surface)).map((t) => t.norm);
    if (!covered.length) continue;
    out.set(node.id, { label: normalizeLabel(node.label), terms: new Set(covered) });
  }
  return out;
}

/** Real file behind a graph node — existence re-checked so stale caches can't resurrect files. */
function nodePath(corpus: ReadonlySet<string>, nodeId: string, kind: GraphNode["kind"]): string | null {
  if (kind === "note") {
    return corpus.has(nodeId) ? nodeId : null;
  }
  const home = path.posix.join(nodeId, "_home.md");
  if (corpus.has(home)) return home;
  const mem = path.posix.join(nodeId, "_memory.md");
  if (corpus.has(mem)) return mem;
  return null;
}

interface PageHit {
  tier: Tier;
  hits: number;
  firstLine: number;
  lineText: string;
  charIndex: number;
}

export async function retrieveNotes(paths: VaultPaths, opts: RetrieveOptions): Promise<RetrievalResult> {
  const started = Date.now();
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  const terms = analyzeQuery(opts.query);

  if (terms.length === 0) {
    return { hits: [], truncated: false, partial: false, scannedFiles: 0, elapsedMs: Date.now() - started, emptyQuery: true };
  }

  const names = opts.graph ? nameCandidates(opts.graph, terms) : new Map<string, { label: string; terms: Set<string> }>();
  const [rg, corpus] = await Promise.all([
    runRipgrep(paths.root, terms.flatMap((t) => termPatterns(t))),
    names.size > 0 ? listRetrievalNotes(paths).then((files) => new Set(files), () => null) : new Set<string>(),
  ]);

  // Per-page term coverage from body hits.
  const pages = new Map<string, Map<string, PageHit>>();
  for (const m of rg.matches) {
    const rel = path.isAbsolute(m.path) ? paths.toRel(m.path) : m.path.split(path.sep).join("/");
    let page = pages.get(rel);
    if (!page) {
      page = new Map();
      pages.set(rel, page);
    }
    for (let i = 0; i < terms.length; i++) {
      const term = terms[i]!;
      const hit = attribute(m.fragment, term);
      if (!hit) continue;
      const prev = page.get(term.norm);
      if (!prev) {
        page.set(term.norm, { tier: hit.tier, hits: 1, firstLine: m.line, lineText: m.lineText, charIndex: m.charIndex });
      } else {
        // Keep the strongest tier; first line stays the representative for previews.
        if (TIER_WEIGHT[hit.tier] > TIER_WEIGHT[prev.tier]) prev.tier = hit.tier;
        prev.hits += 1;
        if (m.line > 0 && (prev.firstLine === 0 || m.line < prev.firstLine)) {
          prev.firstLine = m.line;
          prev.lineText = m.lineText;
          prev.charIndex = m.charIndex;
        }
      }
    }
  }

  // Document frequency: pages containing each term in body (any tier) or name/alias (graph).
  const df = new Map<string, number>();
  for (const term of terms) df.set(term.norm, 0);
  for (const page of pages.values()) {
    for (const norm of page.keys()) df.set(norm, (df.get(norm) ?? 0) + 1);
  }
  if (opts.graph) {
    const graphDf = new Map<string, number>();
    for (const node of opts.graph.nodes.values()) {
      if (!isNoteLike(node)) continue;
      const hay = new Set(nodeTokens(node, false));
      for (const term of terms) if (tokenInSet(hay, term.norm)) graphDf.set(term.norm, (graphDf.get(term.norm) ?? 0) + 1);
    }
    for (const term of terms) df.set(term.norm, (df.get(term.norm) ?? 0) + (graphDf.get(term.norm) ?? 0));
  }
  const noteCount = opts.graph ? [...opts.graph.nodes.values()].filter(isNoteLike).length : 0;
  const N = Math.max(noteCount, rg.searchedFiles, pages.size + names.size, 1);
  const idf = (norm: string): number => Math.log(1 + N / (1 + (df.get(norm) ?? 0)));

  // Candidate universe: body pages ∪ verified name/alias pages (org ids resolve to a real file).
  const candidates = new Map<string, { body?: Map<string, PageHit>; name?: { label: string; terms: Set<string> } }>();
  const exact = new Set<string>();
  const queryName = normalizeLabel(opts.query.replace(/\\/g, "/"));
  for (const [rel, page] of pages) candidates.set(rel, { body: page });
  for (const [nodeId, name] of names) {
    const node = opts.graph?.nodes.get(nodeId);
    const rel = corpus && nodePath(corpus, nodeId, node?.kind ?? "note");
    if (!rel) continue;
    if (node && [node.label, ...node.aliases].some((label) => normalizeLabel(label) === queryName)) exact.add(rel);
    const existing = candidates.get(rel);
    if (existing) existing.name = name;
    else candidates.set(rel, { name });
  }

  // Rank EVERY candidate; the safety cap only guards pathological input and is reported as such.
  const allPaths = [...candidates.keys()].sort();
  const filesTruncated = allPaths.length > MAX_CANDIDATES;
  if (filesTruncated) allPaths.length = MAX_CANDIDATES;

  const scored = allPaths
    .map((rel) => {
      const acc = candidates.get(rel)!;
      let score = 0;
      let covered = 0;
      const kinds = new Set<string>();
      let bestLine = 0;
      let bestText = "";
      let bestChar = 0;
      for (const term of terms) {
        const body = acc.body?.get(term.norm);
        const named = acc.name?.terms.has(term.norm) ?? false;
        if (!body && !named) continue;
        covered += 1;
      if (body) {
        const w = TIER_WEIGHT[body.tier];
        const freq = 1 + 0.15 * Math.min(body.hits, 10);
        score += w * idf(term.norm) * freq;
        kinds.add(TIER_LABEL[body.tier]);
        if (bestLine === 0 || (body.firstLine > 0 && body.firstLine < bestLine)) {
          bestLine = body.firstLine;
          bestText = body.lineText;
          bestChar = body.charIndex;
        }
      }
      if (named) {
        // A page whose NAME/path carries the term is a strong signal (match.ts weights whole
        // label matches x3): without it, name-only pages like the film list drop out of the
        // top-5 against lower-coverage body hits.
        const inPath = rel.toLowerCase().includes(term.norm) || rel.toLowerCase().includes(term.surface) ? 3 : 0;
        score += TIER_WEIGHT.exact * idf(term.norm) * (inPath || 3.5);
        kinds.add(inPath ? "путь" : "название/алиас");
      }
    }
    const coverage = covered / terms.length;
    score += 2.5 * coverage * coverage;

    // Preview: a window AROUND the match in the RAW line, indentation trimmed after cutting.
    let preview = acc.name ? `(совпало название: ${acc.name.label})` : "";
    if (bestLine > 0) preview = previewWindow(bestText, bestChar);
    const previewCapped = preview.length > MAX_PREVIEW ? preview.slice(0, MAX_PREVIEW) + "…" : preview;
    const reasonParts = [...kinds];
    if (terms.length > 1) reasonParts.push(`покрыто ${covered} из ${terms.length} значимых слов`);
    return {
      path: rel,
      line: bestLine,
      preview: previewCapped,
      score: Math.round(score * 1000) / 1000,
      reason: reasonParts.join("; "),
      coverage,
    };
    })
    // A candidate with zero covered terms (a ripgrep pattern hit that attribution rejected)
    // is noise, not a candidate: drop it instead of returning an empty row.
    .filter((h) => h.score > 0);

  scored.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const valid: RetrievalHit[] = [];
  for (const hit of scored) {
    if (!resolveRetrievalNote(paths, hit.path)) continue;
    valid.push(hit);
    const stem = hit.path.replace(/\.md$/, "");
    if ([hit.path, stem, path.posix.basename(stem)].some((name) => normalizeLabel(name) === queryName)) exact.add(hit.path);
  }
  const exactHit = exact.size === 1 ? valid.find((hit) => exact.has(hit.path)) : undefined;
  if (exactHit) exactHit.exactMatch = true;
  const hits = valid.slice(0, limit);

  const truncated = filesTruncated || valid.length > hits.length;
  return {
    hits,
    truncated,
    ...(truncated
      ? {
          truncatedReason: filesTruncated
            ? `часть кандидатов (свыше ${MAX_CANDIDATES}) не оценена — уточни запрос`
            : `показаны только первые ${limit} кандидатов по баллу — увеличь limit или уточни запрос`,
        }
      : {}),
    partial: rg.partial || corpus === null,
    ...(rg.partialReason ? { partialReason: rg.partialReason } : corpus === null
      ? { partialReason: "не удалось проверить допустимость совпадений по названию" }
      : {}),
    scannedFiles: rg.searchedFiles,
    elapsedMs: Date.now() - started,
  };
}
