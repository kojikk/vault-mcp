import { mkdtemp, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { VaultPaths } from "../src/core/paths.js";
import { listRetrievalNotes, resolveRetrievalNote } from "../src/core/retrieval-corpus.js";
import { chunkNote } from "../src/core/semantic/chunks.js";
import { findNotes } from "../src/core/semantic/search.js";

const tokenizer = { tokenLengths: async (texts: string[]) => texts.map((text) => text.trim().split(/\s+/u).length + 3) };

it("keeps Markdown source coordinates, heading hierarchy and table headers when splitting", async () => {
  const rows = Array.from({ length: 80 }, (_, i) => `| позиция ${i} | ${"описание ".repeat(15)} |`);
  const body = ["---", "title: метаданные", "---", "# Книги", "## Любимые", "| Название | Примечание |", "| --- | --- |", ...rows].join("\r\n");
  const chunks = await chunkNote("Legacy/Чтение.md", body, tokenizer);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks[0]?.line).toBe(8);
  expect(chunks.at(-1)?.endLine).toBe(7 + rows.length);
  expect(chunks.every(({ text, headings }) =>
    text.includes("| Название | Примечание |") && !text.includes("метаданные") && headings.join("/") === "Книги/Любимые",
  )).toBe(true);
  expect(Math.max(...await tokenizer.tokenLengths(chunks.map((chunk) => chunk.text)))).toBeLessThanOrEqual(320);
});

it("splits a single long source line without breaking the model budget", async () => {
  const chunks = await chunkNote("Заметка.md", `# Раздел\n${"необычная строка ".repeat(500)}`, tokenizer);
  expect(chunks.length).toBeGreaterThan(2);
  expect(chunks.every((chunk) => chunk.line === 2 && chunk.endLine === 2)).toBe(true);
  expect(chunks[0]?.offset).toBe(0);
  expect(chunks.at(-1)?.offset).toBeGreaterThan(0);
  expect(Math.max(...await tokenizer.tokenLengths(chunks.map((chunk) => chunk.text)))).toBeLessThanOrEqual(320);
});

it("uses the same note boundaries and preserves B while the vector index builds", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "vault-semantic-test-")));
  try {
    await mkdir(path.join(root, "_raw"));
    await mkdir(path.join(root, "Legacy"));
    await writeFile(path.join(root, "_raw", "private.md"), "центрифуга");
    await writeFile(path.join(root, "_hot.md"), "центрифуга");
    await writeFile(path.join(root, "Legacy", "_home.md"), "центрифуга");
    await writeFile(path.join(root, "Legacy", "Аппарат.md"), "разделение смесей");
    const paths = new VaultPaths(root);
    expect(await listRetrievalNotes(paths)).toEqual(["Legacy/_home.md", "Legacy/Аппарат.md"]);
    expect(resolveRetrievalNote(paths, "_raw/private.md")).toBeNull();
    const base = await findNotes(paths, { query: "центрифуга" });
    const building = await findNotes(paths, { query: "центрифуга" }, {
      mode: "hybrid",
      search: async () => ({ status: "building", hits: [] }),
    });
    expect(building.hits).toEqual(base.hits);
    expect(building.hits.map((hit) => hit.path)).toEqual(["Legacy/_home.md"]);

    const hybrid = await findNotes(paths, { query: "центрифуга" }, {
      mode: "hybrid",
      search: async () => ({
        status: "ready",
        hits: [
          { path: "Legacy/Аппарат.md", line: 1, endLine: 1, headings: [], preview: "разделение смесей" },
          { path: "Legacy/_home.md", line: 1, endLine: 1, headings: [], preview: "центрифуга" },
        ],
      }),
    });
    expect(hybrid.hits.map((hit) => [hit.path, hit.channels])).toEqual([
      ["Legacy/_home.md", "both"],
      ["Legacy/Аппарат.md", "semantic"],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
