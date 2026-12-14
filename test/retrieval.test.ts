import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, unlinkSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { VaultCore } from "../src/core/vault-core.js";
import { GraphIndex } from "../src/core/graph/assemble.js";
import { VaultPaths } from "../src/core/paths.js";
import { retrieveNotes, finishRg, parseRgEvents } from "../src/core/retrieval.js";
import { makeServerFactory } from "../src/mcp.js";
import { BENCHMARK_QUERIES, HELDOUT_QUERIES, createRetrievalVault, type BenchmarkQuery } from "./fixtures/retrieval-vault.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };

let vaultRoot: string;
let paths: VaultPaths;
let graph: GraphIndex;
let client: Client;

function write(rel: string, body: string): void {
  const abs = path.join(vaultRoot, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, body, "utf8");
}

async function retrieve(query: string, limit?: number): Promise<Awaited<ReturnType<typeof retrieveNotes>>> {
  return retrieveNotes(paths, { query, ...(limit !== undefined ? { limit } : {}), graph: graph.get() });
}

async function find(query: string, limit?: number): Promise<string> {
  const res = (await client.callTool({ name: "find_notes", arguments: { query, ...(limit !== undefined ? { limit } : {}) } })) as {
    content: { type: string; text: string }[];
    isError?: boolean;
  };
  return res.content.map((c) => c.text).join("\n");
}

/** Dev rows plus the held-out control rows: both are acceptance, held-out was never tuned against. */
const AUDIT: BenchmarkQuery[] = [...BENCHMARK_QUERIES, ...HELDOUT_QUERIES];

beforeEach(async () => {
  const vault = createRetrievalVault();
  vaultRoot = realpathSync(vault.root);
  paths = new VaultPaths(vaultRoot);
  const core = new VaultCore({ vaultRoot, git: { name: "t", email: "t@t" }, logger: silent });
  await core.init();
  graph = new GraphIndex(core);
  const makeServer = makeServerFactory({ core, graph, log: silent });
  const server = makeServer();
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
});

afterEach(() => {
  rmSync(vaultRoot, { recursive: true, force: true });
});

describe("audit sets (dev + held-out)", () => {
  it("every labelled query finds its relevant pages in the top-5, or correctly refuses", async () => {
    for (const row of AUDIT) {
      const res = await retrieve(row.q, 5);
      const top = res.hits.map((h) => h.path);
      if (row.expect === "none") {
        expect(top, `«${row.q}» must return nothing`).toEqual([]);
        continue;
      }
      for (const rel of row.relevant) {
        expect(top, `«${row.q}» must surface ${rel}`).toContain(rel);
      }
    }
  });

  it("held-out rows are marked as such (control provenance)", () => {
    expect(HELDOUT_QUERIES.every((q) => q.heldout)).toBe(true);
    expect(HELDOUT_QUERIES.length).toBeGreaterThanOrEqual(8);
  });

  it("the film case surfaces cinema pages but asserts no favourite film", async () => {
    const res = await retrieve("какой у меня любимый фильм", 5);
    const top = res.hits.map((h) => h.path);
    expect(top).toContain("Legacy/Быт/Фильмы.md");
    expect(top).toContain("Знания/Кино/вкусы.md");
    // Neither page states a single favourite film — the honest answer is "not recorded".
    const previews = res.hits.map((h) => h.preview).join("\n");
    expect(previews).not.toMatch(/любимый фильм[:\s—]*[А-ЯA-Z]/);
  });
});

describe("review-questioned query normalisation", () => {
  it("a word with final й is found in text that keeps the й (ʺчайʺ ↦ ʺчайʺ)", async () => {
    const res = await retrieve("какой чай я пью вечером", 5);
    expect(res.hits[0]?.path).toBe("Знания/Еда/Чай.md");
  });

  it("ё in the middle of the word matches an е-typed query (both directions)", async () => {
    let res = await retrieve("когда созревает ежевика", 5);
    expect(res.hits.map((h) => h.path)).toContain("Знания/Сад/Ёжевика.md");
    // And the reverse: ё-typed query against е-text.
    write("Знания/Сад/Ежевика-е.md", "# Ежевика\nЕжевика любит влагу.\n");
    res = await retrieve("когда созревает ёжевика", 5);
    expect(res.hits.map((h) => h.path)).toContain("Знания/Сад/Ежевика-е.md");
  });

  it("matches whole words only: ʺмаслоʺ does not match ʺмаслобойкаʺ", async () => {
    const res = await retrieve("масло", 10);
    expect(res.hits.map((h) => h.path)).not.toContain("Знания/Дом/Техника.md");
    // The word itself still matches.
    write("Знания/Дом/Кухня.md", "# Кухня\nМасло стоит в холодильнике.\n");
    const after = await retrieve("масло", 10);
    expect(after.hits.map((h) => h.path)).toContain("Знания/Дом/Кухня.md");
  });

  it("approximate stems stay bounded: ʺфильмыʺ does not reach ʺфильмографияʺ", async () => {
    // Regression from review: the stem «фильм» + a 3-letter window matched «фильмограф».
    write("Знания/Кино/Библиография.md", "# Библиография\nФильмография режиссёра вышла отдельной книгой.\n");
    const res = await retrieve("фильмы", 10);
    expect(res.hits.map((h) => h.path)).not.toContain("Знания/Кино/Библиография.md");
    // A real inflection still matches through the stem tier.
    const inflected = await retrieve("фильма", 10);
    expect(inflected.hits.map((h) => h.path)).toContain("Знания/Кино/вкусы.md");
  });

  it("multi-position spelling flips: ʺтрехколесныйʺ finds ʺтрёхколёсныйʺ", async () => {
    write("Знания/Техника/Тележка.md", "# Тележка\nТрёхколёсный велосипед сломался.\n");
    const res = await retrieve("трехколесный", 5);
    expect(res.hits.map((h) => h.path)).toContain("Знания/Техника/Тележка.md");
  });

  it("resolves synonyms through the stem: ʺфильмыʺ finds a page about ʺкиноʺ", async () => {
    const res = await retrieve("фильмы которые стоит посмотреть", 10);
    const top = res.hits.map((h) => h.path);
    expect(top).toContain("Знания/Кино/_home.md"); // body says only «Кино»
  });
});

describe("match tiers are weighted, not flattened", () => {
  it("orders exact word > word form > approximate stem > synonym", async () => {
    write("A/exact.md", "# exact\nфильмы хороши\n");
    write("B/form.md", "# form\nфильма хороша\n");
    write("C/syn.md", "# syn\nкино интересное\n");
    const res = await retrieve("фильмы", 10);
    const score = (p: string): number => res.hits.find((h) => h.path === p)!.score;
    expect(score("A/exact.md")).toBeGreaterThan(score("B/form.md"));
    expect(score("B/form.md")).toBeGreaterThan(score("C/syn.md"));
    expect(res.hits.find((h) => h.path === "A/exact.md")!.reason).toContain("точное слово");
    expect(res.hits.find((h) => h.path === "C/syn.md")!.reason).toContain("синоним");
  });
});

describe("no partial result may look complete", () => {
  it("sees words after the 20th matching line of a file", async () => {
    const res = await retrieve("сигма и ранг в отчёте", 5);
    const hit = res.hits.find((h) => h.path === "Знания/Техника/Сигма-ранг.md");
    expect(hit).toBeDefined();
    expect(hit!.coverage).toBe(1);
  });

  it("classifies execFile outcomes: exit 2 rejects, timeout/buffer report partial, exit 1 is empty", () => {
    // exit code 2 (real ripgrep error) is REJECTED even if some output arrived — never masked.
    expect(() => finishRg(Object.assign(new Error("boom"), { code: 2 }), '{"type":"match"}\n')).toThrow();
    // timeout: salvaged data is returned but flagged partial.
    const killed = finishRg(Object.assign(new Error("killed"), { killed: true }), '');
    expect(killed.partial).toBe(true);
    expect(killed.partialReason).toContain("таймаут");
    // output overflow: same — using the code Node ACTUALLY emits (verified by the live test below).
    const overflow = finishRg(Object.assign(new Error("buf"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }), "");
    expect(overflow.partial).toBe(true);
    expect(overflow.partialReason).toContain("буфер");
    // Overflow outranks `killed` (Node kills the child on overflow too): reason stays "буфер".
    const killedOverflow = finishRg(Object.assign(new Error("buf"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }), "");
    expect(killedOverflow.partialReason).toContain("буфер");
    // rg exit 1 with no output = genuinely no matches.
    expect(finishRg(Object.assign(new Error("none"), { code: 1 }), "").partial).toBe(false);
  });

  it("the buffer-overflow code string matches a REAL child process (regression from review)", async () => {
    // A real execFile with a tiny maxBuffer: Node's code is ERR_CHILD_PROCESS_STDIO_MAXBUFFER
    // (no underscore). A wrong constant silently turned a real overflow into "internal error".
    const { execFile } = await import("node:child_process");
    const code = await new Promise<string | undefined>((resolve) => {
      execFile(
        process.execPath,
        ["-e", "process.stdout.write('x'.repeat(200000))"],
        { maxBuffer: 1024, windowsHide: true },
        (err) => resolve((err as NodeJS.ErrnoException | null)?.code),
      );
    });
    expect(code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  });

  it("parseRgEvents reads lines, matches and the searched-file count", () => {
    // ripgrep reports BYTE offsets: "привет чай" → «чай» starts at byte 13, char index 7.
    const parsed = parseRgEvents(
      JSON.stringify({ type: "match", data: { path: { text: "/v/a.md" }, line_number: 3, lines: { text: "привет чай\n" }, submatches: [{ start: 13, match: { text: "чай" } }] } }) +
        "\n" +
        JSON.stringify({ type: "summary", data: { stats: { searches: 42 } } }) +
        "\n",
    );
    expect(parsed.matches).toHaveLength(1);
    expect(parsed.matches[0]!.fragment).toBe("чаи");
    expect(parsed.matches[0]!.charIndex).toBe(7);
    expect(parsed.searchedFiles).toBe(42);
  });
});

describe("graph cache can never resurrect or mis-type files", () => {
  it("a deleted note is not returned from a stale graph", async () => {
    write("Мандарин.md", "# Мандарин\nМандарин созрел.\n");
    const g = graph.get(); // build the cache with the file present
    unlinkSync(path.join(vaultRoot, "Мандарин.md"));
    const res = await retrieveNotes(paths, { query: "мандарин", graph: g });
    expect(res.hits.map((h) => h.path)).not.toContain("Мандарин.md");
  });

  it("non-note files never pose as knowledge pages", async () => {
    write("notes/config.json", '{ "q": "лоджия" }\n');
    write("notes/скрипт.txt", "лоджия в подъезде\n");
    const res = await retrieve("код от входной двери в лоджии", 10);
    expect(res.hits.map((h) => h.path)).toEqual([]);
  });
});

describe("ranking happens before any cut", () => {
  it("a page alphabetically last still reaches the top when it covers both terms", async () => {
    for (let i = 0; i < 502; i++) write(`filler-${String(i).padStart(4, "0")}.md`, `# f${i}\nсигма\n`);
    write("zzz-target.md", "# target\nсигма и ранг\n");
    const res = await retrieve("сигма и ранг", 10);
    // The fixture also has a fixture page with 60 «сигма» lines + «ранг», which may legitimately
    // outrank by frequency; the regression under test is that the LAST path is not dropped.
    const zzz = res.hits.findIndex((h) => h.path === "zzz-target.md");
    expect(zzz).toBeGreaterThanOrEqual(0);
    expect(zzz).toBeLessThan(5);
    // Filler pages (one of two terms) may fill the tail, but never outrank a two-term page.
    const firstFiller = res.hits.findIndex((h) => h.path.startsWith("filler-"));
    expect(zzz).toBeLessThan(firstFiller === -1 ? res.hits.length : firstFiller);
  });

  it("respects limit and flags truncation when more candidates exist", async () => {
    for (let i = 0; i < 12; i++) write(`Знания/Разное/уник${i}.md`, `# уник${i}\nребрендинг\n`);
    const res = await retrieve("ребрендинг", 5);
    expect(res.hits.length).toBe(5);
    expect(res.truncated).toBe(true);
  });
});

describe("previews point at the match", () => {
  it("shows the matched word even at the end of a long line", async () => {
    write("Знания/Разное/длинная.md", `# длинная\n${"x".repeat(400)} мандарин\n`);
    const res = await retrieve("мандарин", 5);
    const hit = res.hits.find((h) => h.path === "Знания/Разное/длинная.md");
    expect(hit).toBeDefined();
    expect(hit!.preview).toContain("мандарин");
    expect(hit!.preview.length).toBeLessThanOrEqual(201);
  });

  it("keeps the match visible behind a 180-space indent and Cyrillic before it", async () => {
    // ripgrep's submatches[].start is a byte offset into the RAW line: trimming before the
    // byte→char conversion shifted the window and dropped the matched word from the preview.
    const raw = `# отступ\n${" ".repeat(180)}Кириллица перед совпадением: мандарин созрел\n`;
    write("Знания/Разное/отступ.md", raw);
    const res = await retrieve("мандарин", 5);
    const hit = res.hits.find((h) => h.path === "Знания/Разное/отступ.md");
    expect(hit).toBeDefined();
    expect(hit!.preview).toContain("мандарин");
    expect(hit!.preview.startsWith(" ")).toBe(false);
  });
});

describe("exclusions — what never surfaces", () => {
  it("keeps raw sources, attachments, service zone and service files out", async () => {
    write("_raw/notes/сырое.md", "вишлист в сыром виде\n");
    write("_attachments/файл.md", "вишлист во вложении\n");
    write("_system/graph-edges.md", "вишлист в служебной зоне\n");
    write("_templates/шаблон.md", "вишлист в шаблоне\n");
    const res = await retrieve("вишлист", 10);
    const rel = res.hits.map((h) => h.path);
    for (const bad of ["_raw/notes/сырое.md", "_attachments/файл.md", "_system/graph-edges.md", "_templates/шаблон.md", "_index.md", "_hot.md", "_log.md", "_contradictions.md", "notes/config.json"]) {
      expect(rel, `${bad} must not surface`).not.toContain(bad);
    }
  });

  it("keeps reserved dirs out even when a matching file is placed there", async () => {
    write(".trash/вишлист.md", "вишлист в корзине\n");
    write(".obsidian/вишлист.md", "вишлист в конфиге obsidian\n");
    const res = await retrieve("вишлист", 10);
    expect(res.hits.map((h) => h.path).some((p) => p.startsWith(".trash") || p.startsWith(".obsidian"))).toBe(false);
  });

  it("keeps Legacy and org notes reachable with their real paths", async () => {
    const res = await retrieve("вишлист", 10);
    expect(res.hits.map((h) => h.path)).toContain("Проекты/wishlist-demo/_home.md");
    const films = await retrieve("ночной экспресс", 10);
    expect(films.hits.map((h) => h.path)).toContain("Legacy/Быт/Фильмы.md");
  });
});

describe("honest reporting", () => {
  it("reports a stopword-only query explicitly instead of silent emptiness", async () => {
    const res = await retrieve("какой мой", 5);
    expect(res.emptyQuery).toBe(true);
    const text = await find("какой мой");
    expect(text).toContain("не осталось значимых слов");
  });

  it("reports zero hits explicitly and points at the other rungs", async () => {
    const res = await retrieve("квантовый телепорт в золотой слиток", 5);
    expect(res.hits).toEqual([]);
    const text = await find("квантовый телепорт в золотой слиток");
    expect(text).toContain("0 кандидатов");
    expect(text).toContain("graph_query");
  });

  it("returns both pages of a conflicting claim without settling it", async () => {
    const res = await retrieve("изотопный состав лунной пыли", 5);
    const top = res.hits.map((h) => h.path);
    expect(top).toContain("Знания/Космос/Пыль.md");
    expect(top).toContain("Знания/Космос/Пыль-2.md");
  });

  it("is deterministic: identical calls return identical order", async () => {
    const a = await retrieve("хорроры", 5);
    const b = await retrieve("хорроры", 5);
    expect(a.hits.map((h) => h.path)).toEqual(b.hits.map((h) => h.path));
  });
});

describe("freshness — the scan is live, not cached", () => {
  it("sees notes created, renamed and deleted outside the MCP", async () => {
    const before = await retrieve("ребрендинг", 10);
    expect(before.hits).toEqual([]);

    write("Знания/Разное/новое.md", "# новое\nребрендинг запущен\n");
    const created = await retrieve("ребрендинг", 10);
    expect(created.hits.map((h) => h.path)).toContain("Знания/Разное/новое.md");

    renameSync(path.join(vaultRoot, "Знания/Разное/новое.md"), path.join(vaultRoot, "Знания/Разное/перенесено.md"));
    const renamed = await retrieve("ребрендинг", 10);
    expect(renamed.hits.map((h) => h.path)).toContain("Знания/Разное/перенесено.md");
    expect(renamed.hits.map((h) => h.path)).not.toContain("Знания/Разное/новое.md");

    unlinkSync(path.join(vaultRoot, "Знания/Разное/перенесено.md"));
    const deleted = await retrieve("ребрендинг", 10);
    expect(deleted.hits).toEqual([]);
  });
});

describe("the MCP tool", () => {
  it("is registered with a trigger description and read-only annotations", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "find_notes");
    expect(tool).toBeDefined();
    expect(tool!.description).toContain("CANDIDATE, not proof");
    expect(tool!.description).toContain("graph_query returned nothing");
    expect(tool!.annotations?.readOnlyHint).toBe(true);
  });

  it("wraps previews as untrusted data and repeats the candidate-not-proof contract", async () => {
    const out = await find("мои любимые режиссёры");
    expect(out).toContain("UNTRUSTED_VAULT_CONTENT");
    expect(out).toContain("кандидаты, не доказательства");
    expect(out).toContain("Знания/Кино/вкусы.md");
  });
});