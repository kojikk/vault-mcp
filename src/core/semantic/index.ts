import { readFile } from "node:fs/promises";
import { VaultPaths } from "../paths.js";
import { listRetrievalNotes, resolveRetrievalNote } from "../retrieval-corpus.js";
import { cacheFile, loadSnapshot, saveSnapshot, type Snapshot } from "./cache.js";
import { chunkNote, sha256, type ChunkLocation } from "./chunks.js";
import { EMBEDDING_DIMENSIONS, openEmbedder, type Embedder } from "./embedder.js";
import type { SemanticHit, SemanticResponse } from "./search.js";

export interface IndexOptions {
  root: string;
  modelDir: string;
  cacheDir: string;
  minScore: number;
}

interface IndexMetrics {
  elapsedMs: number;
  files: number;
  chunks: number;
  embedded: number;
  reused: number;
  rssBytes: number;
  peakRssBytes: number;
}

const BATCH_SIZE = 8;
const EMPTY_SNAPSHOT: Snapshot = { notes: [], vectors: [] };

function numberedLines(body: Buffer): string[] {
  return body.toString("utf8").replace(/^\uFEFF/u, "").split(/\r?\n/u);
}

export class SemanticIndex {
  private snapshot: Snapshot;

  private constructor(
    private readonly paths: VaultPaths,
    private readonly file: string,
    private readonly model: Embedder,
    private readonly minScore: number,
    previous?: Snapshot,
  ) {
    this.snapshot = previous ?? EMPTY_SNAPSHOT;
  }

  static async open(options: IndexOptions): Promise<SemanticIndex> {
    const paths = new VaultPaths(options.root);
    const file = await cacheFile(options.cacheDir, paths.root);
    const [model, snapshot] = await Promise.all([openEmbedder(options.modelDir), loadSnapshot(file, paths.root)]);
    return new SemanticIndex(paths, file, model, options.minScore, snapshot);
  }

  async reconcile(): Promise<IndexMetrics> {
    const started = performance.now();
    const files = await listRetrievalNotes(this.paths);
    const previous = new Map(this.snapshot.notes.map((note) => [note.path, note]));
    const available = new Map<string, Float32Array>();
    let ordinal = 0;
    for (const note of this.snapshot.notes) {
      for (const chunk of note.chunks) available.set(chunk.inputHash, this.snapshot.vectors[ordinal++]!);
    }

    const next: Snapshot = { notes: [], vectors: [] };
    let changed = this.snapshot === EMPTY_SNAPSHOT;
    let embedded = 0;
    for (const relative of files) {
      const file = resolveRetrievalNote(this.paths, relative);
      if (!file) continue;
      const data = await readFile(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!data || data.includes(0)) continue;
      const hash = sha256(data);
      const old = previous.get(relative);
      if (old?.hash === hash) {
        next.notes.push(old);
        continue;
      }

      changed = true;
      const chunks = await chunkNote(relative, data.toString("utf8"), this.model);
      const needed = new Map(chunks.filter((chunk) => !available.has(chunk.inputHash)).map((chunk) => [chunk.inputHash, chunk.text]));
      const missing = [...needed];
      for (let start = 0; start < missing.length; start += BATCH_SIZE) {
        const batch = missing.slice(start, start + BATCH_SIZE);
        const vectors = await this.model.embed(batch.map(([, content]) => content), "passage");
        for (const [i, [key]] of batch.entries()) {
          const vector = vectors[i];
          if (!vector || vector.length !== EMBEDDING_DIMENSIONS || !vector.every(Number.isFinite)) throw new Error("invalid model vector");
          available.set(key, vector);
          embedded++;
        }
      }
      next.notes.push({ path: relative, hash, chunks: chunks.map(({ text: _text, ...location }) => location) });
    }
    for (const note of next.notes) {
      for (const chunk of note.chunks) next.vectors.push(available.get(chunk.inputHash)!);
    }
    if (changed || next.notes.length !== this.snapshot.notes.length) await saveSnapshot(this.file, this.paths.root, next);
    this.snapshot = next;
    return {
      elapsedMs: Math.round(performance.now() - started),
      files: next.notes.length,
      chunks: next.vectors.length,
      embedded,
      reused: next.vectors.length - embedded,
      rssBytes: process.memoryUsage.rss(),
      peakRssBytes: process.resourceUsage().maxRSS * 1024,
    };
  }

  async search(query: string, limit: number): Promise<SemanticResponse> {
    if (!query.trim() || this.snapshot.vectors.length === 0) return { status: "ready", hits: [] };
    const vector = (await this.model.embed([query], "query"))[0];
    if (!vector || vector.length !== EMBEDDING_DIMENSIONS || !vector.every(Number.isFinite)) throw new Error("invalid query vector");
    const candidates: { note: Snapshot["notes"][number]; score: number; chunk: ChunkLocation }[] = [];
    let ordinal = 0;
    for (const note of this.snapshot.notes) {
      let best: { score: number; chunk: ChunkLocation } | undefined;
      for (const chunk of note.chunks) {
        const row = this.snapshot.vectors[ordinal++]!;
        let score = 0;
        for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) score += vector[i]! * row[i]!;
        if (score >= this.minScore && (!best || score > best.score)) best = { score, chunk };
      }
      if (best) candidates.push({ note, ...best });
    }
    candidates.sort((a, b) => b.score - a.score || (a.note.path < b.note.path ? -1 : 1));
    const hits: SemanticHit[] = [];
    let stale = false;
    for (const { note, chunk } of candidates) {
      const file = resolveRetrievalNote(this.paths, note.path);
      const data = file ? await readFile(file).catch(() => undefined) : undefined;
      if (!data || sha256(data) !== note.hash) {
        stale = true;
        continue;
      }
      const lines = numberedLines(data);
      if (chunk.endLine > lines.length) {
        stale = true;
        continue;
      }
      const preview = lines.slice(chunk.line - 1, chunk.endLine).join("\n").slice(chunk.offset).trim();
      hits.push({
        path: note.path, line: chunk.line, endLine: chunk.endLine,
        headings: chunk.headings, preview: preview.length > 200 ? preview.slice(0, 200) + "…" : preview,
      });
      if (hits.length === limit) break;
    }
    return { status: stale ? "stale" : "ready", hits };
  }
}
