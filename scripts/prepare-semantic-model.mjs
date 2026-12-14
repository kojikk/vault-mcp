// Download immutable public model files outside the repository: node scripts/prepare-semantic-model.mjs <directory>
import { createHash } from 'node:crypto';
import { mkdir, writeFile, rename, rm, readFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
const { model, revision, files } = JSON.parse(await readFile(new URL("../src/core/semantic/model.json", import.meta.url), "utf8"));
if (!process.argv[2]) throw new Error('Provide a model directory outside the repository');
const root = resolve(process.argv[2]);
for (const { file, sha256: hash } of files) {
  const target = join(root, file);
  await mkdir(dirname(target), { recursive: true });
  try {
    const existing = await readFile(target);
    if (createHash('sha256').update(existing).digest('hex') === hash) { console.log(`Verified existing ${file}`); continue; }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const response = await fetch(`https://huggingface.co/${model}/resolve/${revision}/${file}`);
  if (!response.ok) throw new Error(`Download failed: ${file} (${response.status})`);
  const data = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(data).digest('hex') !== hash) throw new Error(`Hash mismatch: ${file}`);
  const tmp = `${target}.tmp-${process.pid}`;
  try { await writeFile(tmp, data); await rename(tmp, target); } finally { await rm(tmp, { force: true }); }
  console.log(`Verified ${file} (${data.length} bytes)`);
}
