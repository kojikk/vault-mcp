import { createHash } from "node:crypto";
import path from "node:path";
import type { Embedder } from "./embedder.js";

export const CHUNK_VERSION = 1;
const TARGET_TOKENS = 320;
const OVERLAP_TOKENS = 40;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/u;

interface SourceLine {
  text: string;
  line: number;
  offset: number;
}

interface Section {
  headings: string[];
  lines: SourceLine[];
}

export interface ChunkLocation {
  line: number;
  endLine: number;
  offset: number;
  headings: string[];
  inputHash: string;
}

interface Chunk extends ChunkLocation {
  text: string;
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function sections(body: string): Section[] {
  const lines = body.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const yamlEnd = lines[0]?.trim() === "---"
    ? lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)$/u.test(line.trim()))
    : -1;
  const headings: { level: number; text: string }[] = [];
  const found: Section[] = [];
  let section: Section = { headings: [], lines: [] };
  let fence: string | undefined;
  for (let i = yamlEnd + 1; i < lines.length; i++) {
    const text = lines[i]!;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(text);
    if (marker) {
      const signature = marker[1]!;
      if (!fence) fence = signature;
      else if (signature[0] === fence[0] && signature.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      section.lines.push({ text, line: i + 1, offset: 0 });
      continue;
    }
    const atx = !fence && /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(text);
    const setext = !fence && !atx && text.trim() && !/^\s/u.test(text) &&
      /^ {0,3}(=+|-+)\s*$/u.exec(lines[i + 1] ?? "");
    if (atx || setext) {
      const level = atx ? atx[1]!.length : setext && setext[1]![0] === "=" ? 1 : 2;
      const label = atx ? atx[2]! : text.trim();
      while (headings.length && headings.at(-1)!.level >= level) headings.pop();
      headings.push({ level, text: label });
      found.push(section);
      section = { headings: headings.map((heading) => heading.text), lines: [] };
      if (setext) i++;
      continue;
    }
    section.lines.push({ text, line: i + 1, offset: 0 });
  }
  found.push(section);
  return found;
}

async function largestFit<T>(items: readonly T[], fits: (prefix: readonly T[]) => Promise<boolean>): Promise<number> {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (await fits(items.slice(0, mid))) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export async function chunkNote(
  relativePath: string,
  body: string,
  tokenizer: Pick<Embedder, "tokenLengths">,
): Promise<Chunk[]> {
  const titlePath = /\/(?:_home|_memory)\.md$/u.test(relativePath)
    ? path.posix.dirname(relativePath)
    : relativePath;
  const title = path.posix.basename(titlePath, ".md").slice(0, 100);
  const output: Chunk[] = [];
  const length = async (text: string) => (await tokenizer.tokenLengths([text], "passage"))[0]!;
  for (const section of sections(body)) {
    const headings = section.headings.map((heading) => heading.slice(0, 100));
    const label = [title, headings.join(" › ").slice(-160)].filter(Boolean).join(" › ");
    const labelChars = Array.from(label);
    const labelSize = await largestFit(labelChars, async (prefix) => await length(prefix.join("")) <= 96);
    const prefix = labelChars.slice(0, labelSize).join("") + "\n";

    async function pack(lines: SourceLine[], table: SourceLine[] = []): Promise<void> {
      while (lines[0] && !lines[0].text.trim()) lines = lines.slice(1);
      while (lines.at(-1) && !lines.at(-1)!.text.trim()) lines = lines.slice(0, -1);
      let carried = "";
      let from = 0;
      const tableText = table.length ? table.map((line) => line.text).join("\n") + "\n" : "";
      // A malformed or exceptionally wide table header must leave room for a row.
      const tableChars = Array.from(tableText);
      const headerSize = table.length
        ? await largestFit(tableChars, async (text) => await length(prefix + text.join("")) <= TARGET_TOKENS - 100)
        : 0;
      const context = prefix + tableChars.slice(0, headerSize).join("") + (table.length ? "\n" : "");
      while (from < lines.length) {
        const remaining = lines.slice(from, from + TARGET_TOKENS);
        const render = (items: readonly SourceLine[]) => context + carried + items.map((item) => item.text).join("\n");
        let count = await largestFit(remaining, async (items) => await length(render(items)) <= TARGET_TOKENS);
        if (count === 0) {
          const current = remaining[0]!;
          const characters = Array.from(current.text.slice(0, 2000));
          const keep = await largestFit(characters, async (part) => await length(context + carried + part.join("")) <= TARGET_TOKENS);
          if (keep === 0) throw new Error("cannot fit Markdown line in the model input");
          const first = characters.slice(0, keep).join("");
          const rest = current.text.slice(first.length);
          lines[from] = { ...current, text: first };
          if (rest) lines.splice(from + 1, 0, { ...current, text: rest, offset: current.offset + first.length });
          count = 1;
        } else if (!table.length && from + count < lines.length) {
          const boundary = remaining.slice(Math.ceil(count / 2), count).findLastIndex((item) => !item.text.trim());
          if (boundary >= 0) count = Math.ceil(count / 2) + boundary + 1;
        }
        const items = lines.slice(from, from + count);
        const text = render(items);
        if (items.some((item) => item.text.trim())) {
          output.push({
            line: items[0]!.line,
            endLine: items.at(-1)!.line,
            offset: items[0]!.offset,
            headings,
            inputHash: sha256(text),
            text,
          });
        }
        from += count;
        if (!table.length && from < lines.length) {
          const tail = Array.from(items.map((item) => item.text).join("\n")).slice(-240).reverse();
          const overlap = await largestFit(tail, async (part) => await length(part.slice().reverse().join("")) <= OVERLAP_TOKENS);
          carried = tail.slice(0, overlap).reverse().join("").trimStart() + "\n";
        }
      }
    }

    const lines = section.lines;
    let start = 0;
    for (let i = 0; i + 2 < lines.length; i++) {
      if (!lines[i]!.text.includes("|") || !TABLE_SEPARATOR.test(lines[i + 1]!.text) || !lines[i + 2]!.text.includes("|")) continue;
      await pack(lines.slice(start, i));
      let end = i + 2;
      while (lines[end]?.text.includes("|")) end++;
      await pack(lines.slice(i + 2, end), lines.slice(i, i + 2));
      start = end;
      i = end - 1;
    }
    await pack(lines.slice(start));
  }
  return output;
}
