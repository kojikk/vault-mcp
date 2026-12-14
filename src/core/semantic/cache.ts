import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isWithin } from "../paths.js";
import { CHUNK_VERSION, sha256 } from "./chunks.js";
import { EMBEDDING_DIMENSIONS, MODEL_FINGERPRINT } from "./embedder.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const chunk = z.object({
  line: z.number().int().positive(),
  endLine: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  headings: z.array(z.string()),
  inputHash: hash,
}).refine((value) => value.line <= value.endLine);
const note = z.object({ path: z.string(), hash, chunks: z.array(chunk) });
const manifest = z.object({
  version: z.literal(CHUNK_VERSION),
  model: z.literal(MODEL_FINGERPRINT),
  vault: hash,
  notes: z.array(note),
});

export interface Snapshot {
  notes: z.infer<typeof note>[];
  vectors: Float32Array[];
}

async function canonicalPath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch (error) {
    const parent = path.dirname(target);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === target) throw error;
    return path.join(await canonicalPath(parent), path.basename(target));
  }
}

export async function cacheFile(cacheDir: string, vaultRoot: string): Promise<string> {
  const directory = await canonicalPath(path.resolve(cacheDir));
  if (isWithin(vaultRoot, directory)) throw new Error("semantic cache must be outside the vault");
  for (let ancestor = directory;; ancestor = path.dirname(ancestor)) {
    const isGit = await stat(path.join(ancestor, ".git")).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
    if (isGit) throw new Error("semantic cache must be outside Git worktrees");
    if (path.dirname(ancestor) === ancestor) break;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (path.relative(directory, await realpath(directory))) throw new Error("semantic cache directory changed");
  return path.join(directory, `${sha256(vaultRoot)}.index`);
}

export async function loadSnapshot(file: string, vaultRoot: string): Promise<Snapshot | undefined> {
  try {
    const raw = await readFile(file);
    if (raw.length < 36) return undefined;
    const data = raw.subarray(0, -32);
    if (sha256(data) !== raw.subarray(-32).toString("hex")) return undefined;
    const manifestSize = data.readUInt32LE(0);
    const manifestEnd = 4 + manifestSize;
    const meta = manifest.parse(JSON.parse(data.toString("utf8", 4, manifestEnd)));
    const dataStart = Math.ceil(manifestEnd / 4) * 4;
    const bytes = data.subarray(dataStart);
    const count = meta.notes.reduce((sum, item) => sum + item.chunks.length, 0);
    if (meta.vault !== sha256(vaultRoot) || bytes.length !== count * EMBEDDING_DIMENSIONS * 4) return undefined;
    const vectors: Float32Array[] = [];
    let offset = 0;
    for (let i = 0; i < count; i++) {
      const vector = new Float32Array(EMBEDDING_DIMENSIONS);
      for (let j = 0; j < EMBEDDING_DIMENSIONS; j++, offset += 4) vector[j] = bytes.readFloatLE(offset);
      vectors.push(vector);
    }
    return { notes: meta.notes, vectors };
  } catch {
    return undefined;
  }
}

export async function saveSnapshot(file: string, vaultRoot: string, snapshot: Snapshot): Promise<void> {
  const bytes = Buffer.alloc(snapshot.vectors.length * EMBEDDING_DIMENSIONS * 4);
  let offset = 0;
  for (const vector of snapshot.vectors) {
    for (const value of vector) {
      bytes.writeFloatLE(value, offset);
      offset += 4;
    }
  }
  const metadata = Buffer.from(JSON.stringify({
    version: CHUNK_VERSION,
    model: MODEL_FINGERPRINT,
    vault: sha256(vaultRoot),
    notes: snapshot.notes,
  }));
  const framed = Buffer.alloc(Math.ceil((4 + metadata.length) / 4) * 4);
  framed.writeUInt32LE(metadata.length);
  metadata.copy(framed, 4);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const data = Buffer.concat([framed, bytes]);
    await writeFile(temp, Buffer.concat([data, Buffer.from(sha256(data), "hex")]), { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}
