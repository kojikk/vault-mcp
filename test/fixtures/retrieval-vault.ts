import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Synthetic vault for retrieval tests/bench.
 *
 * IMPORTANT: this fixture mirrors the SHAPE of real problem cases (a film-list note with no
 * "favourite" claim, a tastes note where favourites are directors, a knowledge zone + raw +
 * attachments + org nodes) but every title, name and number is invented. No personal vault
 * content is copied into this repository (retrieval plan, stage 1).
 */

export const FIXTURE_FILES: Record<string, string> = {
  // Service zone — must never surface as retrieval candidates (agent.md §4).
  "_index.md": ["# index", "", "- [[Знания/Кино/вкусы]] — Кино: режиссёры, жанры", "- [[Legacy/Быт/Фильмы]] — список фильмов", ""].join("\n"),
  "_hot.md": ["# hot", "", "- недавно думали про кино и гелий-3", ""].join("\n"),
  "_log.md": ["- 2026-01-01T00:00:00.000Z · create_note · Знания/Кино/вкусы.md", ""].join("\n"),
  "_contradictions.md": ["| Дата | Концепт | Утверждение A | Источник A | Утверждение B | Источник B | Статус |", "| 2026-01-01 | Гелий-3 | 0.01 ppm | A | 1 ppm | B | open |"].join("\n"),

  // Raw + attachments — excluded by zone, not by scope luck.
  "_raw/notes/2026-01-02-mysl.md": "сырая мысль: любимый фильм — Ночной экспресс (не переработано)\n",
  "_attachments/резюме.pdf": "not-a-real-pdf ТТЛок любимый фильм\n",

  // The trap: a film LIST with no "favourite" claim (real vault: Legacy/Быт/Фильмы.md shape).
  "Legacy/Быт/Фильмы.md": ["Ночной экспресс", "Тихий маяк", "Сталкер на Луне", ""].join("\n"),

  // The answer-holder for "любимые режиссёры" (real vault: Знания/Кино/вкусы.md shape).
  "Знания/Кино/_home.md": ["# Кино", "", "## Дети", "- [[Знания/Кино/вкусы]] — любимые режиссёры, жанры, хорроры", ""].join("\n"),
  "Знания/Кино/вкусы.md": [
    "---",
    "type: entity",
    "domain: Кино",
    "aliases: [Кинематографические вкусы]",
    "---",
    "",
    "# Кинематографические вкусы",
    "",
    "## Общее",
    "- Артхаус >> блокбастеры",
    "- Студия A24 — почти каждый фильм хорош, одна из лучших",
    "- Старые хорроры — за атмосферу наивности и топорный CGI",
    "",
    "## Режиссёры",
    "",
    "### Любимые",
    "| Режиссёр | Что видел | Статус |",
    "| Альфа Режиссёров | Тихий маяк | 🔥 любимый |",
    "| Бета Оператор | Ночной экспресс | 🔥 любимый |",
    "| Гамма Монтер | Сталкер на Луне | 👍 нравится |",
    "",
  ].join("\n"),
  "Знания/Кино/Хорроры.md": [
    "---",
    "type: entity",
    "domain: Кино",
    "---",
    "",
    "# Хорроры",
    "- Понравились старые хорроры: наивность и топорный CGI",
    "- Задача: посмотреть части 2 и 3",
    "",
  ].join("\n"),

  // Exact Latin name + protocol vocabulary (real vault: Знания/Техника/TTLock V3 BLE.md shape).
  "Знания/Техника/TTLock V3 BLE.md": [
    "---",
    "type: entity",
    "domain: Техника",
    "aliases: [TTLock протокол]",
    "---",
    "",
    "# TTLock V3 BLE",
    "Протокол замка: авторизация, CRC, кэш BLEDevice, границы аппаратных проверок.",
    "",
  ].join("\n"),

  // Content-only answer: the query word appears only in the body, not the filename.
  "Знания/Техника/Морфология.md": [
    "---",
    "type: entity",
    "domain: Техника",
    "---",
    "",
    "# Морфология в поиске",
    "Стемминг — обрезание окончаний слова; лемматизация — приведение к нормальной форме.",
    "Ё-нормализация: «режисёры» и «режиссеры» сводятся к одному написанию.",
    "",
  ].join("\n"),

  "Знания/AI-агенты/RRF.md": [
    "---",
    "type: entity",
    "domain: AI-агенты",
    "---",
    "",
    "# RRF",
    "Reciprocal Rank Fusion — слияние нескольких списков ранжирования: score = Σ 1/(k + rank + 1).",
    "",
  ].join("\n"),

  "Знания/Финансы/161-ФЗ.md": [
    "---",
    "type: entity",
    "domain: Финансы",
    "---",
    "",
    "# 161-ФЗ",
    "Сроки исключения из базы Банка России: с 01.03.2027, переходный расчёт не оговорён.",
    "",
  ].join("\n"),

  // Conflicting statements about one fact — both pages must surface, conflict is NOT ours to settle.
  "Знания/Техника/Гелий-3.md": [
    "---",
    "type: entity",
    "domain: Техника",
    "---",
    "",
    "# Гелий-3",
    "Лунный реголит содержит 0.01 ppm гелия-3 по пробе А.",
    "",
  ].join("\n"),
  "Знания/Техника/Лунный реголит.md": [
    "---",
    "type: entity",
    "domain: Техника",
    "---",
    "",
    "# Лунный реголит",
    "По замерам станции Б лунный реголит содержит около 1 ppm гелия-3.",
    "",
  ].join("\n"),

  // Organisational node with useful content — must stay reachable with its REAL path.
  "Проекты/wishlist-demo/_home.md": [
    "# wishlist-demo",
    "Вишлист — список желаний группы: shared item, booking, allowlist, owner suspend.",
    "Связан с [[Проекты/wishlist-example]].",
    "",
  ].join("\n"),

  // ---- Held-out fixture pages (control set: NOT used during tuning) ----
  // й-spelling: the query word keeps its й, and must match the text as written.
  "Знания/Еда/Чай.md": [
    "---",
    "type: entity",
    "domain: Еда",
    "---",
    "",
    "# Чай",
    "Пуэр пьём вечером; зелёный чай — утром.",
    "",
  ].join("\n"),
  // ё in the middle of the word: text «ёжевика», query «ежевика».
  "Знания/Сад/Ёжевика.md": [
    "---",
    "type: entity",
    "domain: Сад",
    "---",
    "",
    "# Ёжевика",
    "Ёжевика созревает в июле, малина — раньше.",
    "",
  ].join("\n"),
  "Знания/Спорт/Бассейн.md": [
    "---",
    "type: entity",
    "domain: Спорт",
    "---",
    "",
    "# Бассейн",
    "Бассейн работает с 7 утра до 22:00 по будням, в выходные — с 9.",
    "",
  ].join("\n"),
  // 60 matching lines with the answer word only at the end (defect: per-file line cap).
  "Знания/Техника/Сигма-ранг.md": (() => {
    const lines = ["---", "type: entity", "domain: Техника", "---", "", "# Сигма и ранг", "Отчёт:"];
    for (let i = 0; i < 60; i++) lines.push(`сигма ${i}`);
    lines.push("ранг вырос после пересчёта", "");
    return lines.join("\n");
  })(),
  // Conflicting pair #2 (independent from the dev pair).
  "Знания/Космос/Пыль.md": [
    "---",
    "type: entity",
    "domain: Космос",
    "---",
    "",
    "# Лунная пыль",
    "Изотопный состав лунной пыли: 0.4 ppm гелия по пробе А.",
    "",
  ].join("\n"),
  "Знания/Космос/Пыль-2.md": [
    "---",
    "type: entity",
    "domain: Космос",
    "---",
    "",
    "# Пыль с обратной стороны",
    "По пробе Б изотопный состав лунной пыли — 1.8 ppm гелия.",
    "",
  ].join("\n"),
  "Знания/Техника/API-rate-limit.md": [
    "---",
    "type: entity",
    "domain: Техника",
    "---",
    "",
    "# API rate limit",
    "Лимит API: 40 запросов в минуту, при превышении — 429.",
    "",
  ].join("\n"),
  // Word-boundary case: only «маслобойка» exists — «масло» must NOT match it (name deliberately unrelated).
  "Знания/Дом/Техника.md": [
    "---",
    "type: entity",
    "domain: Дом",
    "---",
    "",
    "# Кухонная техника",
    "Маслобойка сломалась в субботу.",
    "",
  ].join("\n"),
  "Знания/Дом/Кот.md": [
    "---",
    "type: entity",
    "domain: Дом",
    "---",
    "",
    "# Кот",
    "Кот спит на диване с 14:00.",
    "",
  ].join("\n"),
  // Synonym through the stem: «овощ» → «баклажан» (the page says only «баклажан»).
  "Знания/Сад/Огород.md": [
    "---",
    "type: entity",
    "domain: Сад",
    "---",
    "",
    "# Огород",
    "Баклажан посажен в теплице в мае.",
    "",
  ].join("\n"),
  // Non-note file inside a knowledge-looking folder — must never surface as a page.
  "notes/config.json": '{ "q": "код от лоджии" }\n',
};

export type QueryExpectation = "candidates" | "none";

export interface BenchmarkQuery {
  /** Natural-language question, as an agent would phrase it. */
  q: string;
  /** Pages that SHOULD appear in the top-5 for the call to count as a pass. */
  relevant: string[];
  expect: QueryExpectation;
  /** Free-text note for the report (case shape this row covers). */
  case: string;
  /** Retro-marking: true only for synthetic fixtures added for the defect round. */
  heldout?: boolean;
}

/**
 * Dev set — used while building/tuning retrieval (retrieval plan, stage 1). Labels mark PAGE
 * relevance only; whether the evidence on the page actually answers the question is a
 * separate judgement the brain makes after reading (the film row has no answer on purpose).
 */
export const BENCHMARK_QUERIES: BenchmarkQuery[] = [
  { q: "протокол TTLock V3 BLE", relevant: ["Знания/Техника/TTLock V3 BLE.md"], expect: "candidates", case: "точное имя" },
  { q: "мои любимые режиссёры", relevant: ["Знания/Кино/вкусы.md"], expect: "candidates", case: "содержимое без совпадения имени (таблица «Любимые»)" },
  { q: "какой у меня любимый фильм", relevant: ["Legacy/Быт/Фильмы.md", "Знания/Кино/вкусы.md"], expect: "candidates", case: "ловушка фильма: страницы-кандидаты есть, подтверждения «любимый фильм» нет ни на одной" },
  { q: "что такое стемминг", relevant: ["Знания/Техника/Морфология.md"], expect: "candidates", case: "слово только в теле, не в имени файла" },
  { q: "сроки исключения из базы Банка России", relevant: ["Знания/Финансы/161-ФЗ.md"], expect: "candidates", case: "факт в теле длинной страницы" },
  { q: "RRF формула слияния списков", relevant: ["Знания/AI-агенты/RRF.md"], expect: "candidates", case: "латиница + аббревиатура" },
  { q: "сколько гелия-3 в лунном реголите", relevant: ["Знания/Техника/Гелий-3.md", "Знания/Техника/Лунный реголит.md"], expect: "candidates", case: "конфликтующие утверждения — оба источника" },
  { q: "хорроры которые стоит посмотреть", relevant: ["Знания/Кино/вкусы.md", "Знания/Кино/Хорроры.md"], expect: "candidates", case: "несколько кандидатов одной области" },
  { q: "расскажи про вишлист", relevant: ["Проекты/wishlist-demo/_home.md"], expect: "candidates", case: "инфлексия в имени/_home организационного узла, тестовый путь" },
  { q: "квантовый телепорт в золотой слиток", relevant: [], expect: "none", case: "ответа нет — ожидаем явное «ничего не найдено», не молчание" },
];

/**
 * Held-out control set (retrieval defect round, 2026-12): pages and wordings NOT used while
 * tuning, each row reproduces one defect found in review. "none" rows are graded separately
 * (correct refusal), never folded into Recall.
 */
export const HELDOUT_QUERIES: BenchmarkQuery[] = [
  { q: "какой чай я пью вечером", relevant: ["Знания/Еда/Чай.md"], expect: "candidates", case: "й в запросе ↔ текст с й", heldout: true },
  { q: "когда созревает ежевика", relevant: ["Знания/Сад/Ёжевика.md"], expect: "candidates", case: "ё в середине слова", heldout: true },
  { q: "график работы бассейна", relevant: ["Знания/Спорт/Бассейн.md"], expect: "candidates", case: "словоформы в запросе и тексте", heldout: true },
  { q: "сигма и ранг в отчёте", relevant: ["Знания/Техника/Сигма-ранг.md"], expect: "candidates", case: ">20 совпадений в файле, ответное слово в конце", heldout: true },
  { q: "изотопный состав лунной пыли", relevant: ["Знания/Космос/Пыль.md", "Знания/Космос/Пыль-2.md"], expect: "candidates", case: "конфликт #2 — оба источника", heldout: true },
  { q: "какой лимит запросов у API", relevant: ["Знания/Техника/API-rate-limit.md"], expect: "candidates", case: "латиница в теле", heldout: true },
  { q: "масло для салата", relevant: [], expect: "none", case: "в тексте только «маслобойка» — граница целого слова", heldout: true },
  { q: "где спит мой кот", relevant: ["Знания/Дом/Кот.md"], expect: "candidates", case: "простой факт в теле", heldout: true },
  { q: "какой овощ посадить в теплице", relevant: ["Знания/Сад/Огород.md"], expect: "candidates", case: "синоним через словоформу (овощ→баклажан)", heldout: true },
  { q: "код от входной двери в лоджии", relevant: [], expect: "none", case: "ответа нет — корректный отказ", heldout: true },
];

export function createRetrievalVault(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), "vault-retrieval-"));
  for (const [rel, body] of Object.entries(FIXTURE_FILES)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}