import manifest from "./model.json" with { type: "json" };
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { join, resolve } from "node:path";

export const EMBEDDING_DIMENSIONS = 384;
export const MODEL_FINGERPRINT = manifest.model + "@" + manifest.revision + ":q8:" +
  manifest.files.find(({ file }) => file.endsWith(".onnx"))!.sha256;
export interface Embedder {
  embed(texts: string[], kind: 'query' | 'passage'): Promise<Float32Array[]>;
  tokenLengths(texts: string[], kind: 'query' | 'passage'): Promise<number[]>;
}
async function verify(path: string, expected: string): Promise<void> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  if (hash.digest('hex') !== expected) throw new Error(`Semantic model hash mismatch: ${path}`);
}
export async function openEmbedder(modelDir: string): Promise<Embedder> {
  const dir = resolve(modelDir);
  await Promise.all(manifest.files.map(({ file, sha256 }) => verify(join(dir, file), sha256)));
  const { env, pipeline } = await import("@huggingface/transformers");
  env.allowRemoteModels = false;
  const extractor = await pipeline("feature-extraction", dir, {
    dtype: "q8",
    device: "cpu",
    local_files_only: true,
    session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 },
  });
  return {
    async embed(texts, kind) {
      if (!texts.length) return [];
      const output = await extractor(texts.map((text) => `${kind}: ${text}`), { pooling: "mean", normalize: true });
      const data = output.data;
      if (!(data instanceof Float32Array) || output.dims.length !== 2 ||
          output.dims[0] !== texts.length || output.dims[1] !== EMBEDDING_DIMENSIONS) {
        throw new Error("Invalid embedding shape or type");
      }
      return texts.map((_, i) => {
        const vector = Float32Array.from(data.subarray(i * EMBEDDING_DIMENSIONS, (i + 1) * EMBEDDING_DIMENSIONS));
        const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
        if (!Number.isFinite(norm) || Math.abs(norm - 1) > 0.001) throw new Error("Invalid embedding values or norm");
        return vector;
      });
    },
    async tokenLengths(texts, kind) {
      return texts.map((text) => extractor.tokenizer(`${kind}: ${text}`, { truncation: false }).input_ids.size);
    },
  };
}
