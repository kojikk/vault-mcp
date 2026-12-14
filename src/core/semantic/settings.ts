import type { IndexOptions } from "./index.js";
import type { SemanticMode } from "./search.js";

export interface SemanticSettings {
  mode: SemanticMode;
  options?: IndexOptions;
}

export function semanticSettings(root: string, env: NodeJS.ProcessEnv): SemanticSettings {
  const mode = env.VAULT_SEMANTIC_MODE?.trim() || "off";
  if (mode !== "off" && mode !== "hybrid" && mode !== "semantic") throw new Error("invalid VAULT_SEMANTIC_MODE");
  if (mode === "off") return { mode };
  const modelDir = env.VAULT_SEMANTIC_MODEL_DIR?.trim();
  const cacheDir = env.VAULT_SEMANTIC_CACHE_DIR?.trim();
  const minScore = Number(env.VAULT_SEMANTIC_MIN_SCORE?.trim() || "0.75");
  if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) throw new Error("invalid VAULT_SEMANTIC_MIN_SCORE");
  return { mode, options: modelDir && cacheDir ? { root, modelDir, cacheDir, minScore } : undefined };
}
