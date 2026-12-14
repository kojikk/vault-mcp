import { realpath, stat } from "node:fs/promises";
import { SemanticIndex } from "./core/semantic/index.js";
import { semanticSettings } from "./core/semantic/settings.js";

async function main(): Promise<void> {
  const requestedRoot = process.env.VAULT_ROOT?.trim();
  if (!requestedRoot) throw new Error("VAULT_ROOT is required");
  const root = await realpath(requestedRoot);
  if (!(await stat(root)).isDirectory()) throw new Error("VAULT_ROOT must be a directory");
  const { options } = semanticSettings(root, { ...process.env, VAULT_SEMANTIC_MODE: "semantic" });
  if (!options) throw new Error("VAULT_SEMANTIC_MODEL_DIR and VAULT_SEMANTIC_CACHE_DIR are required");
  const index = await SemanticIndex.open(options);
  process.stdout.write(JSON.stringify(await index.reconcile()) + "\n");
}

main().catch((error: Error) => {
  process.stderr.write(`[semantic-index] ${error.message}\n`);
  process.exitCode = 1;
});
