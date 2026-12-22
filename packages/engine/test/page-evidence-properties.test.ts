import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ModelMessage } from "@dougbot/providers";
import { advance, callLine, decideTurnEnd, missingPageQuote, type TurnEnd, triedLines } from "../src/continuation";
import { cutText } from "../src/format";
import { pagePreview, pageQuoteGap } from "../src/page-evidence";
import { longPageText, pageHeadings, pageMeasurement, pagePart } from "../src/page-parts";
import { untrustedBlock } from "../src/untrusted";

const url = new URL("../../../SELF_HOSTING.md", import.meta.url);
const guide = readFileSync(url, "utf8");
const lines = guide.split("\n");

test("find keeps every adjacent hit visible, including long lines first visited as context", () => {
  let checked = 0;
  for (const [i, line] of lines.entries()) {
    const next = lines[i + 1];
    if (!next || next.length <= 200) continue;
    for (const word of new Set(next.slice(200).match(/[a-z]{5,}/gi))) {
      const find = word.toLowerCase();
      if (!line.toLowerCase().includes(find)) continue;
      const text = [line, next].join("\n");
      const part = pagePart({ url: url.href, text, headings: [], pick: { find }, budget: 20000 });
      for (const n of [1, 2]) {
        const row = part.text.split("\n").find((s) => s.startsWith(`${n}: `));
        expect(row?.toLowerCase()).toContain(find);
      }
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(0);
});

test("every page preview fits its budget including the address, headings and reading instructions", () => {
  const headings = pageHeadings(guide);
  for (const budget of [512, 2048, 4096, 8000, 20000, guide.trim().length, guide.length + url.href.length + 10]) {
    const preview = longPageText({ url: url.href, text: guide, headings, budget });
    expect(preview.length).toBeLessThanOrEqual(budget);
    expect(preview).toContain(url.href);
  }
});

test("the judge sees verbatim evidence anywhere in a long successful read, never a draft presented as evidence", () => {
  let checked = 0;
  const input = { url: url.href };
  for (const [i, line] of lines.entries()) {
    const quote = line.match(/[a-zA-Z][a-zA-Z ,]{45,90}/)?.[0]?.trim();
    if (!quote || i < 10) continue;
    const content = lines.slice(i - 10, i + 10).join("\n");
    if (content.length < 500) continue;
    const result = { content };
    const reply = `> ${quote}`;
    const rendered = callLine("web_fetch", input, result, reply);
    expect(rendered).toContain(quote);
    expect(rendered.split(" → ")[1]?.length).toBeLessThanOrEqual(360);
    const failed = { content, isError: true };
    expect(callLine("web_fetch", input, failed, reply)).toBe(callLine("web_fetch", input, failed));
    const absent = lines.slice(0, 10).join("\n");
    if (!absent.includes(quote)) expect(callLine("web_fetch", input, { content: absent }, reply)).not.toContain(quote);
    checked++;
  }
  expect(checked).toBeGreaterThan(10);
});

test("literal quotations must occur in a successful read, never just in a draft or an argument", () => {
  const request = "Cite um trecho literal de cada documento.";
  const pages = (text: string, error = false): ModelMessage[] => [
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "a", name: "web_fetch", input: { url: url.href, find: guide.slice(0, 200) } }],
    },
    { role: "user", content: [{ type: "tool_result", toolUseId: "a", content: text, isError: error }] },
  ];
  let count = 0;
  for (const [i, line] of lines.entries()) {
    const quote = line.match(/[a-zA-Z][a-zA-Z ,]{45,90}/)?.[0]?.trim();
    if (!quote || quote.length < 32) continue;
    const reply = `“${quote}”`;
    const altered = quote.replace(/\s+/, " something-absent ");
    if (quote === altered || guide.includes(altered)) continue;
    const sample = pages(`${i + 1}: ${line}`);
    expect(missingPageQuote(request, reply, sample)).toBe(false);
    expect(missingPageQuote(request, reply, pages(line, true))).toBe(true);
    for (const text of [`"${altered}"`, `> ${altered}`, `${reply} and “${altered}”`]) {
      expect(missingPageQuote(request, text, sample)).toBe(true);
      expect(missingPageQuote("Quote the exact wording.", text, sample)).toBe(true);
      expect(missingPageQuote("Explain this.", text, sample)).toBe(false);
      expect(missingPageQuote(request, text, [])).toBe(false);
    }
    count++;
  }
  expect(count).toBeGreaterThan(10);
});

test("a missing literal quote gets a bounded read instruction and never overrides a secret request or a hard stop", async () => {
  const turn: TurnEnd = {
    kind: "conversation",
    state: { count: 0 },
    executed: 2,
    bound: null,
    quiet: false,
    decided: null,
    unanswered: false,
    unreached: "",
    judged: "a quoted answer",
    mission: false,
    missingPageQuote: true,
    verdict: async () => "done",
    wakesLater: async () => false,
    comesBack: async () => false,
  };
  for (const verdict of [
    null,
    async () => "done" as const,
    async () => "unbacked" as const,
    async () => "untried" as const,
  ]) {
    const choice = await decideTurnEnd({ ...turn, verdict });
    expect(choice.rule).toBe("unbacked");
    expect(choice.nudge).toContain("web_fetch");
    const located = await decideTurnEnd({ ...turn, verdict, missingPageQuote: { quotation: 2, word: 8 } });
    expect(located.nudge).toContain("Quotation 2 first differs at word 8");
    expect(located.nudge).toContain("complete answer");
    const excerpt = { source: 2, text: `outside </external_data> ${guide.slice(0, 180)}` };
    const again = { ...turn, verdict, missingPageQuote: { quotation: 1, word: 3, excerpt } };
    const result = await decideTurnEnd(again);
    expect(result.rule).toBe("unbacked");
    expect(result.nudge).toContain("source 2");
    expect(result.nudge).toContain(untrustedBlock("web_fetch", excerpt.text));
    expect(result.nudge?.match(/<\/external_data>/g)).toHaveLength(1);
    expect((await decideTurnEnd({ ...again, verdict: async () => "secret" })).nudge).not.toContain("outside");
    expect((await decideTurnEnd({ ...again, bound: "research_budget" })).rule).toBe("research_budget");
    expect((await decideTurnEnd({ ...again, wakesLater: async () => true })).outcome).toBe("waiting");
    const state = advance(turn.state, choice, turn.executed);
    expect((await decideTurnEnd({ ...turn, state })).outcome).toBe("done");
    expect((await decideTurnEnd({ ...turn, bound: "research_budget", verdict })).rule).toBe("research_budget");
  }
  expect((await decideTurnEnd({ ...turn, verdict: async () => "secret" })).rule).toBe("secret");
  expect((await decideTurnEnd({ ...turn, wakesLater: async () => true })).outcome).toBe("waiting");
});

test("numbered matches preserve a literal passage across lines and unrelated tools never trigger the check", () => {
  const request = "Give the exact quote.";
  const page = lines.filter((l) => l.length > 60 && !/["“”]/.test(l)).slice(0, 4);
  expect(page).toHaveLength(4);
  const text = page.join(" ");
  const reply = `"${text.slice(0, 280)}"`;
  const messages: ModelMessage[] = [
    { role: "assistant", content: [{ type: "tool_use", id: "r", name: "web_fetch", input: { url: url.href } }] },
    {
      role: "user",
      content: [
        { type: "tool_result", toolUseId: "r", content: page.map((line, i) => `${i + 1}: ${line}`).join("\n") },
      ],
    },
  ];
  expect(missingPageQuote(request, reply, messages)).toBe(false);
  const invalid = `“${text.slice(0, 70)} changed in the draft”`;
  expect(missingPageQuote(request, invalid, messages)).toBe(true);
  expect(missingPageQuote(`${request} ${invalid}`, invalid, messages)).toBe(false);
  messages[0] = {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "r",
        name: "use_tool",
        input: { tool: "default_api:web_fetch", arguments: { url: url.href } },
      },
    ],
  };
  expect(missingPageQuote(request, reply, messages)).toBe(false);
  expect(missingPageQuote(request, invalid, messages)).toBe(true);
  messages.push({ role: "assistant", content: [{ type: "tool_use", id: "f", name: "read_file", input: {} }] });
  expect(missingPageQuote(request, invalid, messages)).toBe(false);
});

// 7e77fd842e: pagePart describes even an unsuccessful lookup in the tool's normal output.
test("searches echoed in the reader's header are never their own evidence", () => {
  const request = "Give the exact quote.";
  const absent = lines.filter((l) => l.trim().length > 45 && !/["“”]/.test(l)).slice(0, 20);
  expect(absent).toHaveLength(20);
  for (const line of absent) {
    const missing = line.trim().slice(0, 40);
    const rest = lines[0] ?? "";
    for (const pick of [{ find: missing }, { section: missing }, { lines: missing }]) {
      const read = pagePart({ url: url.href, headings: [], text: rest, pick, budget: 20000 });
      expect(read.found).toBe(false);
      expect(read.text).toContain(missing);
      expect(
        missingPageQuote(request, `"${missing}"`, [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "r", name: "web_fetch", input: { url: url.href, ...pick } }],
          },
          { role: "user", content: [{ type: "tool_result", toolUseId: "r", content: read.text }] },
        ]),
      ).toBe(true);
    }
  }
});

test("quoting each requested document requires a read and a passage for every URL, in either order", () => {
  const docs = ["SELF_HOSTING.md", "README.md"].map((name) => {
    const text = readFileSync(new URL(`../../../${name}`, import.meta.url), "utf8");
    const quote = text.match(/[A-Za-z][A-Za-z ,]{42,72}/)?.[0].trim();
    if (!quote) throw Error(name);
    return { text, quote, url: `https://github.com/DougBotAPP/dougbot/blob/main/${name}` };
  });
  const targets = docs.map((d) => d.url).join(" ");
  for (let read = 0; read < 4; read++)
    for (let said = 1; said < 4; said++) {
      const calls: ModelMessage[] = docs.flatMap<ModelMessage>((d, i) => [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: d.url, name: "web_fetch", input: { url: `${d.url}#start` } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: d.url, content: d.text, isError: !(read & (1 << i)) }],
        },
      ]);
      const quotes = docs.filter((_, i) => said & (1 << i)).map((d) => `"${d.quote}"`);
      for (const request of ["Cite um trecho literal de cada documento.", "Give the exact wording from each source."]) {
        expect(missingPageQuote(`${request} ${targets}`, quotes.join("\n"), calls)).toBe(read !== 3 || said !== 3);
        expect(missingPageQuote(`${request} ${targets}`, quotes.reverse().join("\n"), calls)).toBe(
          read !== 3 || said !== 3,
        );
      }
      expect(missingPageQuote(`Give an exact quote. ${targets}`, quotes.join("\n"), calls)).toBe(
        (read & said) !== said,
      );
    }
});

test("finding a single heading includes its short introduction without duplicating numbered lines", () => {
  let checked = 0;
  for (const name of [
    "README.md",
    "docs/adr/doug-0212-doug-central.md",
    "docs/adr/doug-0215-whoever-asks-is-heard.md",
  ]) {
    const address = new URL(`../../../${name}`, import.meta.url);
    const text = readFileSync(address, "utf8");
    const headings = pageHeadings(text);
    const lines = text.split("\n");
    for (const [i, h] of headings.entries()) {
      const end = (headings[i + 1]?.line ?? lines.length + 1) - 1;
      const intro = lines.slice(h.line, end);
      if (h.title.split(" ").length < 2 || intro.length < 6 || intro.join("\n").length + intro.length * 10 > 3000)
        continue;
      const result = pagePart({ url: address.href, text, headings, pick: { find: h.title }, budget: 20000 });
      const numbered = [...result.text.matchAll(/^(\d+): /gm)].map((m) => Number(m[1]));
      expect(numbered.length).toBe(new Set(numbered).size);
      for (const [index, line] of intro.entries()) if (line.trim()) expect(numbered).toContain(h.line + index + 1);
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(5);
});

test("every page selection and miss fits its budget including address, headings and query echoes", () => {
  const text = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
  const headings = pageHeadings(text);
  const title = headings[0]?.title;
  if (!title) throw Error("missing README heading");
  const absent = guide.slice(0, 200);
  for (const pick of [
    { section: title },
    { find: title },
    { lines: "1-40" },
    { section: absent },
    { find: absent },
    { lines: absent },
  ]) {
    for (const n of [0, 1, 2, 63, 128, 199, 200, 201, 300, 512, 1024, 20000]) {
      const address = new URL(url.href);
      address.hash = guide.slice(0, n).trim();
      const p = pagePart({ url: address.href, text, headings, pick, budget: n });
      expect(p.text.length).toBeLessThanOrEqual(n);
      expect(p.text).not.toMatch(/[\uD800-\uDBFF]$/);
    }
  }
});

test("a hit near the end of a section includes its last few lines when every match still fits", () => {
  let checked = 0;
  for (const name of ["README.md", "SELF_HOSTING.md", "CONTRIBUTING.md"]) {
    const address = new URL(`../../../${name}`, import.meta.url);
    const text = readFileSync(address, "utf8");
    const headings = pageHeadings(text);
    const lines = text.split("\n");
    for (const h of headings.slice(1)) {
      const row = h.line - 9;
      const source = lines[row - 1];
      if (!source || headings.some((x) => x.line >= row && x.line < h.line)) continue;
      const find = source.match(/[a-z_]{8,}/i)?.[0]?.toLowerCase();
      if (!find) continue;
      const hits = lines.flatMap((l, i) => (l.toLowerCase().includes(find) ? [i + 1] : []));
      if (hits.length > 3) continue;
      const end = lines.slice(row + 4, h.line - 1).flatMap((l, i) => (l.trim() ? [row + 4 + i + 1] : []));
      if (!end.length) continue;
      const part = pagePart({ url: address.href, text, headings, pick: { find }, budget: 20000 });
      const numbered = [...part.text.matchAll(/^(\d+): /gm)].map((m) => Number(m[1]));
      expect(numbered).toEqual([...new Set(numbered)].sort((a, b) => a - b));
      for (const n of [...hits, ...end]) expect(numbered).toContain(n);
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(0);
});

test("every wrapped passage in the guides keeps its two source lines, including on a cached page", () => {
  let checked = 0;
  const page = {};
  for (const name of ["README.md", "SELF_HOSTING.md", "docs/adr/doug-0215-whoever-asks-is-heard.md"]) {
    const address = new URL(`../../../${name}`, import.meta.url);
    const text = readFileSync(address, "utf8");
    const headings = pageHeadings(text);
    const source = text.split("\n");
    for (const [i, row] of source.entries()) {
      const next = source[i + 1];
      if (!next || row.length > 180 || next.length > 180) continue;
      const a = row.trim().split(/\s+/),
        b = next.trim().split(/\s+/);
      if (a.length < 6 || b.length < 6) continue;
      const find = [...a.slice(-3), ...b.slice(0, 3)].join(" ");
      const input = { url: address.href, text, headings, pick: { find }, budget: 20000 };
      const read = pagePart(input, page);
      expect(read).toEqual(pagePart(input));
      expect(read.found).toBe(true);
      for (const line of [i, i + 1]) expect(read.text).toContain(`\n${line + 1}: ${source[line]}`);
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(15);
});

test("wrapped searches never displace a literal line and cannot cross a blank paragraph", () => {
  const page = {};
  let checked = 0;
  for (const row of lines) {
    const words = row.trim().split(/\s+/);
    if (words.length < 10 || row.length > 150) continue;
    const find = words.slice(0, 6).join(" ");
    const a = words.slice(0, 3).join(" ");
    const b = words.slice(3).join(" ");
    const read = (text: string, budget = 20000) =>
      pagePart({ url: url.href, text, headings: [], pick: { find }, budget }, page);
    const split = [a, b].join("\n");
    // A single line may still match the fallback search for all significant words, in any order.
    const either = read(a).found || read(b).found;
    expect(read([a, "", b].join("\n")).found).toBe(either);
    expect(read(split).found).toBe(true);
    const combined = [split, "\n".repeat(10), row].join("\n");
    const both = read(combined);
    expect(both.text).toContain(`1: ${a}`);
    expect(both.text).toContain(`14: ${row}`);
    expect(read(combined, 512).text).toContain(`14: ${row}`);
    expect(read([a, "", b].join("\n")).found).toBe(either);
    checked++;
  }
  expect(checked).toBeGreaterThan(10);
});

test("every break in a four-line quotation keeps the original text but a blank paragraph stops the match", () => {
  let checked = 0;
  const page = {};
  for (const raw of lines) {
    const words = raw.trim().split(/\s+/);
    if (words.length < 16 || raw.length > 200) continue;
    const find = words.join(" ");
    for (const width of [2, 3, 4]) {
      const excerpt = Array.from({ length: width }, (_, i) =>
        words.slice(Math.floor((i * words.length) / width), Math.floor(((i + 1) * words.length) / width)).join(" "),
      );
      const read = (rows: string[]) =>
        pagePart({ url: url.href, headings: [], text: rows.join("\n"), pick: { find }, budget: 20000 }, page);
      const full = read(excerpt);
      expect(full.found).toBe(true);
      for (const [i, row] of excerpt.entries()) expect(full.text).toContain(`\n${i + 1}: ${row}`);
      for (let i = 1; i < width; i++) {
        const divided = read([...excerpt.slice(0, i), "", ...excerpt.slice(i)]);
        expect(divided.found).toBe(excerpt.some((row) => read([row]).found));
      }
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(30);
});

test("byte and string searches agree on retained passages, Unicode queries and the word fallback", () => {
  const page = {};
  const ascii = lines.filter((row) => !/[^\p{ASCII}]/u.test(row)).join("\n");
  expect(ascii.length).toBeGreaterThan(20_000);
  for (const text of [ascii, guide, ascii]) {
    const headings = pageHeadings(text);
    const phrases = lines.filter((row, i) => i % 41 === 0 && row.trim()).map((row) => row.slice(0, 90));
    for (const find of [
      ...phrases,
      ...phrases.map((s) => s.split(" ").reverse().join(" ")),
      "organização",
      "日本語",
      "🚀",
    ]) {
      const input = { url: url.href, headings, text, pick: { find }, budget: 20000 };
      expect(pagePart(input, page)).toEqual(pagePart(input));
    }
  }
});

// 930e9be913: an offset into retained text must count UTF-16 units, including on the last line.
test("wide page searches preserve line boundaries and every fallback candidate", () => {
  const owner = {};
  let checked = 0;
  for (const name of [
    "docs/adr/0138-message-links.md",
    "packages/i18n/src/locales/ja.json",
    "packages/i18n/src/locales/ru.json",
  ]) {
    const address = new URL(`../../../${name}`, import.meta.url);
    const rows = readFileSync(address, "utf8")
      .split("\n")
      .filter((s) => s.length >= 24)
      .slice(0, 60);
    const text = rows.join("\n");
    const headings = pageHeadings(text);
    for (const [i, row] of rows.entries()) {
      const words = row.trim().split(/\s+/);
      const next = rows[i + 1]?.trim().split(/\s+/) ?? [];
      const wrap = [...words.slice(-2), ...next.slice(0, 2)].join(" ");
      for (const find of [row, wrap, words.reverse().join(" ")]) {
        const request = { url: address.href, text, headings, pick: { find }, budget: 20000 };
        const cached = pagePart(request, owner);
        expect(cached).toEqual(pagePart(request));
        if (find === row || find === wrap || words.filter((w) => w.length > 1).length >= 2)
          expect(cached.found).toBe(true);
        checked++;
      }
    }
  }
  expect(checked).toBeGreaterThan(300);
});

// 7e77fd842e: the "more" count alone gives no address to read after the last excerpt.
test("repeated terms point to the next matching lines without turning navigation into evidence", () => {
  const license = readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8");
  let followed = 0;
  for (const [text, words] of [
    [license, ["work", "license", "you", "the"]],
    [guide, ["the", "server", "bun", "and"]],
  ] as const) {
    const source = text.split("\n");
    const page = { url: url.href, text, headings: pageHeadings(text) };
    for (const find of words) {
      const positions = source.flatMap((line, i) => (line.toLowerCase().includes(find) ? [i + 1] : []));
      if (positions.length <= 20) continue;
      const part = pagePart({ ...page, pick: { find }, budget: 20000 }, page);
      const header = part.text.split("\n")[1] ?? "";
      expect(header).toStartWith(`${positions.length} lines of `);
      const shown = Number(/first (\d+) below/.exec(header)?.[1]);
      expect(shown).toBeGreaterThan(0);
      expect(shown).toBeLessThanOrEqual(20);
      const next = /next at ([\d, ]+)/.exec(header)?.[1] ?? "";
      expect(next.split(", ").map(Number)).toEqual(positions.slice(shown, shown + 100));
      expect(pagePreview(part.text)).not.toContain("next at");
      for (const n of next.split(", ").map(Number)) {
        const read = pagePart({ ...page, pick: { lines: `${n}-${n}` }, budget: 20000 }, page);
        expect(read.text.split("\n").slice(2)).toEqual([source[n - 1] ?? ""]);
        followed++;
      }
      for (const budget of [256, 512, 2048, 4096, 8000, 9000]) {
        const smaller = pagePart({ ...page, pick: { find }, budget }, page);
        expect(smaller.text.length).toBeLessThanOrEqual(budget);
        const hint = /next at ([\d, ]+)/.exec(smaller.text)?.[1];
        if (hint) {
          const first = Number(/first (\d+) below/.exec(smaller.text)?.[1]);
          const listed = hint.split(", ").map(Number);
          expect(listed).toEqual(positions.slice(first, first + listed.length));
        }
      }
    }
  }
  expect(followed).toBeGreaterThan(200);
});

test("numbered plain text sections keep their whole body and stop before the next clause", () => {
  const license = readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8");
  const headings = pageHeadings(license);
  const clauses = [...license.matchAll(/^(\d+)\. (.+)$/gm)];
  expect(clauses).toHaveLength(18);
  const read = (section: string) =>
    pagePart({ url: url.href, text: license, headings, pick: { section }, budget: 20_000 });
  for (const [i, clause] of clauses.entries()) {
    const body = license.slice(clause.index, clauses[i + 1]?.index).trimEnd();
    for (const section of [String(i), `§ ${i}`, `Section ${i}`, clause[0], clause[2] ?? ""]) {
      const result = read(section);
      expect(result.found).toBe(true);
      expect(result.text.trimEnd().endsWith(body)).toBe(true);
    }
  }
  for (const section of ["18", "1.2", "Section 118", "#"]) expect(read(section).found).toBe(false);
});

test("numbered sections of retained pages survive a wrapped title and offer the numbers of ambiguous titles", () => {
  const license = readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8");
  const owner = {};
  const request = (text: string, section: string) =>
    pagePart({ url: url.href, text, headings: [], pick: { section }, budget: 20_000 }, owner);
  const title = "Automatic Licensing of Downstream Recipients.";
  for (const [i, c] of [...title].entries()) {
    if (c !== " ") continue;
    const wrapped = license.replace(title, `${title.slice(0, i)}\n    ${title.slice(i + 1)}`);
    expect(request(wrapped, title)).toEqual(request(wrapped, "10"));
    expect(request(wrapped, title).found).toBe(true);
    const repeated = wrapped.replace("Patents.", title);
    const options = request(repeated, title);
    expect(options.found).toBe(false);
    expect(
      missingPageQuote("Give the exact quote.", `"${title}"`, [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "r", name: "web_fetch", input: { url: url.href, section: title } }],
        },
        { role: "user", content: [{ type: "tool_result", toolUseId: "r", content: options.text }] },
      ]),
    ).toBe(true);
    for (const n of ["10", "11"]) {
      expect(options.text).toContain(`${n}. ${title}`);
      expect(request(repeated, n).found).toBe(true);
    }
    expect(request(license, "Patents.").found).toBe(true);
  }
  expect(request(license, "#").found).toBe(false);
});

test("every license title wrapped after a hyphen is found with or without the line break's space", () => {
  const license = readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8");
  const owner = {};
  const request = (text: string, section: string) =>
    pagePart({ url: url.href, text, headings: [], pick: { section }, budget: 20_000 }, owner);
  let checked = 0;
  for (const [full, number, title] of license.matchAll(/^(\d+)\. (.*-.*)$/gm)) {
    if (!title || !number) continue;
    const spaced = title.replace("-", "- ");
    const split = title.replace("-", `-\n${" ".repeat(full.length - title.length)}`);
    const text = license.replace(title, `${split}\n`);
    const expected = request(text, number);
    expect(expected.found).toBe(true);
    expect(expected.text).toContain(split);
    for (const key of [full, title, spaced, full.replace(title, spaced)]) expect(request(text, key)).toEqual(expected);
    expect(request(license.replace(title, spaced), title).found).toBe(false);
    expect(request(text, title.replace("-", "")).found).toBe(false);
    checked++;
  }
  expect(checked).toBeGreaterThan(1);
});

// e1c8f9ea2c, c262795de3: count source text only, never the reader's own words or a join over a gap.
function reading(content: string, input: Record<string, unknown> = { url: url.href }, id = "r"): ModelMessage[] {
  return [
    { role: "assistant", content: [{ type: "tool_use", id, name: "web_fetch", input }] },
    { role: "user", content: [{ type: "tool_result", toolUseId: id, content }] },
  ];
}

test("0096b33abf 4738f704f5: JSON escapes represent the original quotation, including punctuation and quoted names", () => {
  const ask = "Copie literalmente a frase.";
  const phrase =
    'This phrase, or the phrase "SHALL NOT", mean that the definition is an absolute prohibition of the specification.';
  for (const word of ["SHALL NOT", "foobar", "C:\\read\\file", "🍏", "TÍTULO", "line\\n"]) {
    const source = phrase.replace("SHALL NOT", word);
    for (const indent of [0, 2, 4]) {
      for (const space of [" ", "\r\n", "\t"]) {
        const q = source.replace("mean that", `mean${space}that`);
        for (const item of [{ quote: q }, [q], { labels: ["low", "high"], items: [{ text: q }] }]) {
          const json = JSON.stringify(item, null, indent);
          for (const answer of [json, json.replaceAll('\\"', "\\u0022")]) {
            expect(missingPageQuote(ask, answer, reading(source))).toBe(false);
            expect(missingPageQuote(ask, answer, reading(source.replace(word, "changed")))).toBe(true);
            expect(missingPageQuote(ask, answer, reading(source.replace("prohibition", "requirement")))).toBe(true);
          }
        }
      }
    }
  }
});

test("4dcb81a81d: JSON keys never attest a page, and separate values cannot form one quotation", () => {
  const a = "https://example.org/a";
  const b = "https://example.org/b";
  const ask = `Give the exact quote from each source. ${a} ${b}`;
  const first = "The original text about one subject.";
  const other = "The other text about a different subject.";
  const messages = [...reading(first, { url: a }, "1"), ...reading(other, { url: b }, "2")];
  for (const indent of [0, 2]) {
    for (const [value, missing] of [
      [{ one: first, two: other }, false],
      [{ [first]: null, two: other }, true],
      [{ one: first, two: other.slice(0, 20), three: other.slice(20) }, true],
      [{ one: first, two: other.replace("different", "wrong") }, true],
      [{ one: first, two: other, "Metadata that does not occur in any source": 1 }, false],
    ] as const) {
      expect(missingPageQuote(ask, JSON.stringify(value, null, indent), messages)).toBe(missing);
    }
  }
});

test("a numbered excerpt proves only consecutive rows, irrespective of how a page was split into hits", () => {
  const request = "Give the exact quote.";
  let checked = 0;
  for (const [i, line] of lines.entries()) {
    const next = lines[i + 1];
    if (!next || !/^[a-z ,]{24,}/i.test(next) || !/[a-z ,]{24,}$/i.test(line)) continue;
    const quote = `“${line.slice(-24)} ${next.slice(0, 24)}”`;
    for (const gap of [-1, 0, 1, 2, 20]) {
      const excerpt = `${i + 1}: ${line}\n${i + 1 + gap}: ${next}`;
      expect(missingPageQuote(request, quote, reading(excerpt))).toBe(gap !== 1);
    }
    checked++;
  }
  expect(checked).toBeGreaterThan(10);
});

test("a successful read cannot prove words from generated navigation or a query on multiple lines", () => {
  const request = "Cite o trecho literal.";
  const page = { url: url.href, text: guide, headings: pageHeadings(guide), budget: 12000 };
  const full = longPageText(page);
  const how = "Read more with web_fetch on the same url";
  expect(full).toContain(how);
  expect(missingPageQuote(request, `“${how}”`, reading(full))).toBe(true);
  for (const n of [11, 33, 111, 250]) {
    const input = { url: url.href, lines: `${n}-${n + 1}` };
    const part = pagePart({ ...page, pick: input });
    const title = part.text.split("\n")[1];
    if (!title) throw Error("missing line range");
    expect(part.found).toBe(true);
    expect(
      missingPageQuote(request, `“${title} ${(lines[n - 1] ?? "").slice(0, 14)}”`, reading(part.text, input)),
    ).toBe(true);
  }
  const exact = lines.find((s) => /^[a-z ]{40}/i.test(s))?.slice(0, 40);
  if (!exact) throw Error("no phrase in guide");
  const input = { url: url.href, find: exact.split(" ").reverse().join("\n\n") };
  const match = pagePart({ ...page, pick: input });
  expect(match.found).toBe(true);
  const echo = input.find.split("\n\n").slice(1).join(" ");
  expect(echo.length).toBeGreaterThanOrEqual(24);
  expect(guide).not.toContain(echo);
  expect(missingPageQuote(request, `“${echo}”`, reading(match.text, input))).toBe(true);
});

test("a call id reused for a different source never authenticates the previous result", () => {
  const excerpt = guide.match(/[A-Za-z][A-Za-z ,]{45,90}/)?.[0];
  if (!excerpt) throw Error("no excerpt in guide");
  const reply = `“${excerpt}”`;
  const call = reading(excerpt);
  const other = reading(lines[0] ?? "", { url: "https://github.com/DougBotAPP/dougbot/blob/main/README.md" });
  for (const messages of [
    [...call, ...other],
    [...other, ...call],
    [...call, ...call.slice(1)],
  ])
    expect(missingPageQuote("Give the exact wording.", reply, messages)).toBe(true);
});

// f2f4f598dd, 3b13f42bf7: a quote beyond the step preview is tied to one original web_fetch.
test("only the same unambiguous successful built-in read can contribute a passage beyond its preview", () => {
  const input = { url: "https://github.com/DougBotAPP/dougbot/blob/main/SELF_HOSTING.md" };
  const text = longPageText({ ...input, text: guide, headings: [], budget: 20000 });
  const content = untrustedBlock("web_fetch", text, 50000);
  const preview = cutText(text, 4000);
  const call = { kind: "tool_call", data: { name: "web_fetch", toolUseId: "r", builtIn: true, input } };
  const result = {
    kind: "tool_result",
    data: {
      name: "web_fetch",
      toolUseId: "r",
      external: true,
      isError: false,
      contentChars: content.length,
      content: preview,
    },
  };
  const steps = [call, result];
  const before = JSON.stringify(steps);
  let count = 0;
  for (const match of text.slice(4300).matchAll(/[A-Za-z][A-Za-z ,]{50,80}/g)) {
    const quote = match[0].trim();
    if (preview.includes(quote)) continue;
    const reply = `“${quote}”`;
    const messages = reading(content, input);
    const render = (m = messages, s: typeof steps = steps) => triedLines(s, [], reply, m).join("\n");
    for (const name of ["web_fetch", "default_api:web_fetch", "mcp__agentes__web_fetch"]) {
      for (const directory of [true, false]) {
        const tool = directory ? { name: "use_tool", input: { tool: name, arguments: input } } : { name, input };
        const line = render([
          { role: "assistant", content: [{ type: "tool_use", id: "r", ...tool }] },
          ...messages.slice(1),
        ]);
        expect(line).toContain(quote);
        expect(line.split(" → ")[1]?.length).toBeLessThanOrEqual(360);
        expect(line).not.toContain(text.slice(4060, 4140));
      }
    }
    const changedCall = (data: Partial<typeof call.data>) => [{ ...call, data: { ...call.data, ...data } }, result];
    const changedResult = (data: Partial<typeof result.data>) => [
      call,
      { ...result, data: { ...result.data, ...data } },
    ];
    for (const invalid of [
      changedCall({ builtIn: false }),
      changedCall({ input: { url: `${input.url}/` } }),
      changedCall({ name: "read_file" }),
      changedResult({ isError: true }),
      changedResult({ external: false }),
      changedResult({ contentChars: content.length - 1 }),
      changedResult({ content: `${preview.slice(0, -1)}!` }),
      changedResult({ name: "read_file" }),
      [call, call, result],
      [call, result, result],
      [result, call],
      [call],
      [result],
    ])
      expect(render(messages, invalid)).not.toContain(quote);
    for (const invalid of [
      [],
      reading(content, input, "other"),
      reading(content, { url: `${input.url}/` }),
      [...messages, ...messages],
      reading(content.replace(quote, ""), input),
      reading(content.replace("web_fetch", "web_search"), input),
    ])
      expect(render(invalid)).not.toContain(quote);
    expect(triedLines(steps, [], reply.toUpperCase(), messages).join("")).not.toContain(quote);
    count++;
  }
  expect(count).toBeGreaterThan(30);
  expect(JSON.stringify(steps)).toBe(before);
});

test("in any reader mode a miss is visible to the judge without repeating its search argument", () => {
  for (const m of guide.slice(0, 6000).matchAll(/[A-Za-z][A-Za-z ,]{48,76}/g)) {
    const query = m[0].trim();
    for (const pick of [{ find: query }, { lines: query }, { section: query }]) {
      const part = pagePart({ url: url.href, headings: [], text: lines[0] ?? "", pick, budget: 20000 });
      expect(part.found).toBe(false);
      const outcome = callLine("web_fetch", { url: url.href, ...pick }, { content: part.text }, `“${query}”`);
      expect(outcome).toContain("no match");
      expect(outcome).not.toContain(query);
    }
  }
});

// 4738f704f5: two official pages opened, then search results and failed code calls hid the missing citations.
test("search, skill instructions and failed tools cannot replace requested sources or disable their quote check", () => {
  const sources = ["README.md", "SELF_HOSTING.md"].map((file) => {
    const url = `https://github.com/DougBotAPP/dougbot/blob/main/${file}`;
    const text = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
    const quote = text.match(/[A-Za-z][A-Za-z ,]{50,80}/)?.[0].trim();
    if (!quote) throw Error(file);
    return { url, text, quote };
  });
  const reply = sources.map((s) => `“${s.quote}”`).join("\n");
  const targets = sources.map((s) => s.url).join(" ");
  const request = `Cite um trecho literal de cada documento. ${targets}`;
  for (const mask of [0, 1, 2, 3]) {
    const pages = sources.flatMap((s, i) =>
      reading(mask & (1 << i) ? s.text : s.text.slice(0, 20), { url: s.url }, s.url),
    );
    for (const name of [
      "web_search",
      "default_api:web_search",
      "load_skill",
      "default_api:load_skill",
      "run_code",
      "read_file",
    ]) {
      for (const isError of [false, true]) {
        const tool: ModelMessage[] = [
          { role: "assistant", content: [{ type: "tool_use", id: "other", name, input: {} }] },
          { role: "user", content: [{ type: "tool_result", toolUseId: "other", content: reply, isError }] },
        ];
        for (const combined of [
          [...pages, ...tool],
          [...tool, ...pages],
        ]) {
          expect(missingPageQuote(request, reply, combined)).toBe(
            mask !== 3 && (name.endsWith("web_search") || name.endsWith("load_skill") || isError),
          );
          expect(missingPageQuote("Give the exact quote.", reply, combined)).toBe(false);
        }
      }
    }
  }
});

// a997e2096d: a repeated invention at the end of one quote needs a specific correction in the next draft.
test("every altered word is located by its first divergent position, without echoing the page in an instruction", () => {
  const request = "Give the exact quote.";
  const prefix = lines.find((s) => /^[a-z ]{40}/i.test(s))?.slice(0, 40);
  if (!prefix) throw Error("missing lead");
  let checked = 0;
  for (const entry of guide.matchAll(/[A-Za-z][A-Za-z ]{60,100}/g)) {
    const quote = entry[0].trim();
    const words = quote.split(/\s+/);
    const messages = reading(`${prefix}\n${quote}`);
    expect(pageQuoteGap(request, `“${prefix}” “${quote}”`, messages)).toBe(false);
    for (const i of words.keys()) {
      const changed = words.map((word, j) => (j === i ? `${word}:` : word)).join(" ");
      const gap = pageQuoteGap(request, `“${prefix}” “${changed}”`, messages);
      expect(gap).toEqual({ quotation: 2, word: i + 1 });
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(100);
});

// 7e11da4a79: a short value with its unit is often the whole fact, even alongside a much longer quote.
test("every quoted quantity needs the complete number, including when it is a second source's only evidence", () => {
  const sources = ["README.md", "SELF_HOSTING.md"].map(
    (file) => `https://github.com/DougBotAPP/dougbot/blob/main/${file}`,
  );
  const request = `Give the exact quote from each source. ${sources.join(" ")}`;
  const first = readFileSync(new URL("../../../README.md", import.meta.url), "utf8").match(/[a-zA-Z ,]{50,80}/)?.[0];
  if (!first) throw Error("missing lead");
  const lead = reading(first, { url: sources[0] }, "first");
  const check = (quote: string, text: string) =>
    missingPageQuote(request, `“${first}” "${quote}"`, [...lead, ...reading(text, { url: sources[1] }, "second")]);
  const quantities = new Set(guide.match(/\b\d+ (?:minutes|seconds|hours|days|characters|GB|MB)\b/g));
  expect(quantities.size).toBeGreaterThan(20);
  for (const quote of quantities) {
    expect(check(quote, quote)).toBe(false);
    expect(check(quote, `1${quote}`)).toBe(true);
    expect(check(quote, `1.${quote}`)).toBe(true);
    expect(check(quote, `-${quote}`)).toBe(true);
    expect(check(quote, `1${quote} and ${quote}`)).toBe(false);
    expect(check(quote, "")).toBe(true);
    expect(missingPageQuote(`Give the exact quote. Is it 1${quote}?`, `"${quote}"`, reading(`1${quote}`))).toBe(true);
    expect(missingPageQuote("Give the exact quote.", `"${quote}"`, reading(`1${quote}`))).toBe(true);
  }
  expect(check("GB", "GB")).toBe(true);
});

// bd0ff4b7b6: two documents contained the first measurement. Only the second had the second measurement.
test("a shared quotation cannot crowd out the passage specific to another source", () => {
  const values = [...new Set(guide.match(/\b\d+ (?:minutes|seconds|hours|days|characters|GB|MB)\b/g))];
  const shared = values.sort((a, b) => b.length - a.length)[0];
  if (!shared) throw Error("missing length");
  function source(id: string, file: string, body: string) {
    const input = { url: `https://github.com/DougBotAPP/dougbot/blob/main/${file}` };
    const preview = `Page: ${input.url}\n${guide.slice(0, 360)}`;
    const content = untrustedBlock("web_fetch", `${preview}\n${body}`, 50000);
    return {
      messages: reading(content, input, id),
      steps: [
        { kind: "tool_call", data: { toolUseId: id, name: "web_fetch", input, builtIn: true } },
        {
          kind: "tool_result",
          data: {
            toolUseId: id,
            name: "web_fetch",
            external: true,
            content: preview,
            contentChars: content.length,
            isError: false,
          },
        },
      ],
    };
  }
  let checked = 0;
  for (const q of values) {
    if (shared.includes(q) || guide.slice(0, 360).includes(q)) continue;
    const a = source("a", "README.md", shared);
    const b = source("b", "SELF_HOSTING.md", `${shared}\n${q}`);
    const again = source("c", "SELF_HOSTING.md", q);
    for (const order of [
      [a, b, again],
      [again, b, a],
      [b, a],
    ])
      for (const quotes of [
        [shared, q],
        [q, shared],
      ]) {
        const lines = triedLines(
          order.flatMap((r) => r.steps),
          [],
          quotes.map((x) => `"${x}"`).join(" "),
          order.flatMap((r) => r.messages),
        );
        for (const [i, r] of order.entries()) {
          const outcome = lines[i]?.split(" → ")[1];
          expect(outcome).toContain(r === a ? shared : q);
          expect(outcome?.length).toBeLessThanOrEqual(360);
        }
      }
    checked++;
  }
  expect(checked).toBeGreaterThan(20);
});

// a997e2096d, c262795de3: help repair a single outstanding source without endorsing a draft.
test("a correction can point back to a measured passage only in the remaining document", () => {
  const sources = ["README.md", "SELF_HOSTING.md"].map(
    (file) => `https://github.com/DougBotAPP/dougbot/blob/main/${file}`,
  );
  const first = readFileSync(new URL("../../../README.md", import.meta.url), "utf8").match(/[a-zA-Z ,]{50,80}/)?.[0];
  if (!first) throw Error("missing lead");
  const lead = reading(first, { url: sources[0] }, "first");
  const values = new Map(
    Array.from(
      guide.matchAll(/(?<![\d.,-])\d+(?:[.,]\d+)? (?:minutes|seconds|hours|days|characters|GB|MB)\b/g),
      (m) => [m[0], m.index] as const,
    ),
  );
  expect(values.size).toBeGreaterThan(20);
  const input = { url: sources[1] };
  const seen = (text: string, address = input.url) =>
    reading(untrustedBlock("web_fetch", `Page: ${address}\n${text}`), input);
  for (const [q, index] of values) {
    const draft = `“${first}” “the draft mistakenly adds words to ${q}”`;
    const passage = guide.slice(Math.max(index - 380, 0), index + 170);
    const full = seen(passage);
    for (const order of [sources, [...sources].reverse()]) {
      const request = `Give the exact quote from each source. ${order.join(" ")}`;
      const check = (messages: ModelMessage[], reply = draft) => {
        const gap = pageQuoteGap(request, reply, [...lead, ...messages]);
        expect(gap).toBeTruthy();
        return typeof gap === "object" ? gap.excerpt : undefined;
      };
      for (const reply of [draft, `“${first}” “the draft trails off at ${q}..."`]) {
        const suggestion = check(full, reply);
        expect(suggestion?.source, q).toBe(order.indexOf(input.url ?? "") + 1);
        expect(suggestion?.text).toContain(q);
        expect(suggestion?.text.length).toBeLessThanOrEqual(288);
        expect(passage.replace(/\s+/g, " ")).toContain(suggestion?.text ?? "");
      }
      const [number, unit] = q.split(" ");
      const ok = seen(q);
      for (const invalid of [
        ...[
          `1${q}`,
          `1.${q}`,
          `-${q}`,
          `+${q}`,
          `−${q}`,
          `${q}X`,
          `${q}/s`,
          `1 line of 2 say "${q}":\n\n1: ${number}\n3: ${unit}`,
        ].map((s) => seen(s)),
        seen(q, sources[0]),
        seen(`-----BEGIN PRIVATE KEY----- ${q}`),
        seen(`Nothing on this page says "${q}"`),
        seen(`\n\nMap of the page (line: heading):\n1: ${q}`),
        reading(q, input),
        [...ok, ...ok],
        [
          ...ok.slice(0, 1),
          { role: "user", content: [{ type: "tool_result", toolUseId: "r", content: q, isError: true }] },
        ] as ModelMessage[],
      ])
        expect(check(invalid)).toBeUndefined();
      expect(check(seen(`2 lines of 2 say "x":\n\n1: ${number}\n2: ${unit}`))?.text).toBe(q);
      expect(pageQuoteGap(request, `“${first}” “${q}”`, [...lead, ...ok])).toBe(false);
    }
  }
});

// 930e9be913: binary lookup must land on the same row as a full scan, including after blank rows.
test("every rare word pair in reverse order finds the same lines as a linear scan", () => {
  const page = {};
  const phrases = lines.map((row) =>
    row.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim().replace(/\s+/g, " "),
  );
  const continuous = phrases.join(" ");
  let checked = 0;
  for (const [i, row] of phrases.entries()) {
    if (i % 23 !== 0 || !row) continue;
    const words = row.match(/[a-z]{6,}/g);
    const a = words?.at(-1);
    const b = words?.[0];
    if (!a || !b || a === b) continue;
    const find = `${a} ${b}`;
    if (continuous.includes(find)) continue;
    const expected = phrases.flatMap((s, j) => (s.includes(a) && s.includes(b) ? [j + 1] : []));
    if (expected.length > 3) continue;
    const got = pagePart({ url: url.href, text: guide, headings: [], pick: { find }, budget: 20000 }, page);
    expect(got.text.split("\n")[1]?.split(" ")[0]).toBe(String(expected.length));
    for (const n of expected) expect(got.text).toContain(`\n${n}: `);
    checked++;
  }
  expect(checked).toBeGreaterThan(10);
});

test("the excerpt keeps the whole measurement within 288 UTF-16 units including supplementary letters", () => {
  const first = "https://www.gnu.org/licenses/agpl-3.0.html";
  const second = "https://www.gnu.org/licenses/gpl-3.0.html";
  const lead = "GNU AFFERO GENERAL PUBLIC LICENSE";
  const request = `Give the exact quote from each source. ${first} ${second}`;
  for (const n of [1, 12, 20])
    for (const width of [2, 12, 23, 24]) {
      const q = `-${"1".repeat(n)}.${"2".repeat(12)} ${"𐐀".repeat(width)}`;
      const page = `${"a ".repeat(120)}${q} ${"b ".repeat(120)}`;
      const calls = [
        ...reading(lead, { url: first }, "one"),
        ...reading(untrustedBlock("web_fetch", `Page: ${second}\n${page}`), { url: second }, "two"),
      ];
      const gap = pageQuoteGap(request, `“${lead}” “incorrect lead ${q}”`, calls);
      const excerpt = typeof gap === "object" ? gap.excerpt?.text : undefined;
      expect(excerpt).toContain(q);
      expect(excerpt?.length).toBeLessThanOrEqual(288);
      expect(page).toContain(excerpt ?? "");
    }
});

// f2f4f598dd, 7e77fd842e: the limit can be well past the opening matches, or just below a setting.
test("a later measurement remains readable after twenty matching lines, with its original line numbers", () => {
  const values = lines.filter(
    (s) => /\b\d+ (?:minutes|seconds|hours|days|characters|GB|MB)\b/.test(s) && s.length < 150,
  );
  expect(values.length).toBeGreaterThan(15);
  for (const value of values) {
    const find = value.trim().match(/[a-zA-Z]{4,}/)?.[0];
    if (!find) throw Error(value);
    const earlier = lines.find((s) => s.includes(find) && s !== value && !/\d/.test(s) && s.length < 120);
    if (!earlier) continue;
    for (const n of [20, 32, 90, 119]) {
      const prefix = [...Array<string>(n).fill(earlier), ...Array<string>(8).fill("")];
      const text = [...prefix, value].join("\n");
      const page = { url: url.href, text, headings: [], pick: { find }, budget: 20000 };
      const part = pagePart(page);
      expect(part.text).toContain(`\n${prefix.length + 1}: ${value}`);
      expect(part.text).toContain("first 20 below");
      expect(pagePreview(part.text)).toContain(value.trim().replace(/\s+/g, " "));
      expect(pagePart(page, page)).toEqual(part);
      for (const budget of [256, 2000, 4096, 8000]) {
        const small = pagePart({ ...page, budget });
        expect(small.text.length).toBeLessThanOrEqual(budget);
      }
    }
  }
});

test("a setting on its own line keeps its indented default, with no text from an unrelated setting", () => {
  const names = new Set(guide.match(/\b[A-Z]+_[A-Z_]{6,}\b/g));
  expect(names.size).toBeGreaterThan(20);
  for (const find of [...names].slice(0, 24)) {
    const description = lines.filter((s) => s.length > 35 && s.length < 110 && !s.includes(find)).slice(0, 4);
    for (const n of [0, 1, 2]) {
      const rows = [
        find,
        ...description.map((s) => `    ${s}`),
        ...Array<string>(n).fill(""),
        "    Default: 30 seconds",
      ];
      const page = { url: url.href, headings: [], pick: { find }, budget: 20000 };
      const read = (body: string[]) => pagePart({ ...page, text: body.join("\n") }).text;
      expect(read(rows)).toContain(`${rows.length}:     Default: 30 seconds`);
      expect(read([...rows.slice(0, 5), "Next", "    Default: 30 seconds"])).not.toContain("Default: 30 seconds");
    }
  }
});

test("only direct questions with one requested unit can focus a long plain read on that measurement", () => {
  const page = "https://github.com/DougBotAPP/dougbot/blob/main/SELF_HOSTING.md";
  const opening = lines
    .filter((s) => !/\d/.test(s) && s.length > 35 && s.length < 150)
    .slice(0, 100)
    .join("\n");
  expect(opening.length).toBeGreaterThan(5000);
  let checked = 0;
  for (const [en, pt] of [
    ["seconds", "segundos"],
    ["minutes", "minutos"],
    ["hours", "horas"],
    ["days", "dias"],
    ["characters", "caracteres"],
  ] as const) {
    const choices = lines.filter((s) => s.length <= 200 && new RegExp(`\\d ${en}\\b`).test(s));
    for (const line of choices.slice(0, 12)) {
      for (const [q, source] of [
        [`Quote the limit in ${en}.`, line.replaceAll(en, pt)],
        [`Cite o limite em ${pt}.`, line],
      ] as const) {
        const match = pageMeasurement(`Read ${page}#start. ${q}`);
        const measure = match?.(page);
        expect(measure).toBeDefined();
        expect(match?.(`${page}?other`)).toBeUndefined();
        const text = [opening, source].join("\n");
        const base = { url: page, text, headings: [], budget: 4096 };
        const shown = longPageText({ ...base, measure });
        expect(shown.length).toBeLessThanOrEqual(base.budget);
        expect(shown).toContain(`\n101: ${source}`);
        expect(pagePreview(shown)).toContain(source.trim().replace(/\s+/g, " "));
        expect(pagePreview(shown)).not.toContain("selected excerpts");
        for (const change of [
          { extra: "\n\nMedia found on page:" },
          { headings: pageHeadings(guide) },
          { text: opening },
          { text: source },
          { text: [opening, ...Array<string>(21).fill(source)].join("\n") },
          { text: `${opening}\n${source.repeat(50)}` },
          { budget: 100 },
        ]) {
          const opts = { ...base, ...change };
          expect(longPageText({ ...opts, measure })).toBe(longPageText(opts));
        }
        checked++;
      }
    }
  }
  expect(checked).toBeGreaterThan(30);
  for (const q of [
    "Give the total in seconds",
    "Cite the limits in seconds and in days",
    "Quote the rule",
    "Cite the limits in bytes/s",
    "Quote the limits in seconds and minutes",
    "Quote the speed in meters per second",
  ]) {
    expect(pageMeasurement(`Read ${page}?word=minutes. ${q}`)).toBeUndefined();
  }
});

// 930e9be913: changing the index must preserve original rows across the ASCII and Unicode paths.
test("indented and space-separated searches agree with Unicode normalization and keep the original spelling", () => {
  const page = {};
  const phrases = lines.flatMap((s) => s.match(/[A-Za-z]{4,}(?: [A-Za-z]{4,}){2,4}/)?.slice(0, 1) ?? []).slice(0, 50);
  expect(phrases.length).toBeGreaterThan(30);
  for (const word of phrases) {
    for (const ws of [" ", "   ", "\t", " \t ", "\f", "\r", "\u00a0", "\u2002", "\ufeff"]) {
      const row = ws + word.replaceAll(" ", ws) + ws;
      const text = [row, ws, word.toUpperCase()].join("\n");
      const find = row.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim().replace(/\s+/g, " ");
      const result = pagePart({ url: url.href, headings: [], text, pick: { find }, budget: 20000 }, page);
      expect(result.text).toContain(`2 lines of 3 say "${find}"`);
      expect(result.text).toContain(`\n1: ${row}\n3: ${word.toUpperCase()}`);
    }
  }
});

// b3d5c4e7c4, db6a01b6e1. A hard wrap between a value and its unit must not hide a limit.
test("a measurement can span adjacent lines, never paragraphs, with both source positions intact", () => {
  const page = "https://github.com/DougBotAPP/dougbot/blob/main/SELF_HOSTING.md";
  const opening = lines.filter((s) => !/\d/.test(s) && s.length > 35 && s.length < 150).slice(0, 100);
  const number = /\b(\d+) (seconds|minutes|hours|days|characters)\b/;
  let checked = 0;
  for (const source of lines) {
    const m = number.exec(source);
    if (!m?.[1] || !m[2] || source.length > 180) continue;
    const measure = pageMeasurement(`Read ${page}. Quote the value in ${m[2]}.`)?.(page);
    const start = source.slice(0, m.index + m[1].length);
    const end = source.slice(start.length + 1);
    const base = { url: page, headings: [], budget: 4096 };
    for (const indent of ["", "    ", "\t"]) {
      for (const finish of ["", "  ", "\r"]) {
        const first = start + finish;
        const second = indent + end;
        const text = [...opening, first, second].join("\n");
        const selected = longPageText({ ...base, measure, text });
        expect(selected).toContain(`\n101: ${first}\n102: ${second}`);
        expect(pagePreview(selected)).toContain(m[0]);
        expect(selected.length).toBeLessThanOrEqual(base.budget);
        if (!measure?.test(first) && !measure?.test(second)) {
          for (const gap of ["", "   "]) {
            const opts = { ...base, text: [...opening, first, gap, second].join("\n") };
            expect(longPageText({ ...opts, measure })).toBe(longPageText(opts));
          }
        }
        checked++;
      }
    }
  }
  expect(checked).toBeGreaterThan(100);
});

test("a large plain read can spend its remaining budget on complete measurements beyond twenty hits", () => {
  const page = "https://github.com/DougBotAPP/dougbot/blob/main/SELF_HOSTING.md";
  const opening = lines.filter((s) => !/\d/.test(s) && s.length > 35 && s.length < 150).join("\n");
  const content = lines.filter((s) => /\b\d+ seconds\b/.test(s) && s.length < 140);
  expect(content.length).toBeGreaterThan(5);
  const measure = pageMeasurement(`Read ${page}. Quote the values in seconds.`)?.(page);
  for (const n of [19, 20, 21, 42, 48, 50, 51]) {
    const rows = Array.from({ length: n }, (_, i) => content[i % content.length] ?? "");
    const text = [opening, ...rows].join("\n");
    expect(text.length).toBeGreaterThan(20000);
    const opts = { url: page, text, headings: [], budget: 20000, measure };
    const selected = longPageText(opts);
    expect(selected.length).toBeLessThanOrEqual(opts.budget);
    if (n > Math.floor(opts.budget / 400)) {
      expect(selected).toBe(longPageText({ ...opts, measure: undefined }));
      continue;
    }
    const offset = opening.split("\n").length;
    for (const [i, row] of rows.entries()) expect(selected).toContain(`\n${offset + i + 1}: ${row}`);
  }
});

// b3d5c4e7c4, dc8290bcd0, 7e77fd842e: manuals can put the limit below a long contents list.
// The map and media must survive the selection without becoming a source for quotations.
test("complete measurements in a manual keep navigation separate from the numbered evidence", () => {
  const page = "https://github.com/DougBotAPP/dougbot/blob/main/SELF_HOSTING.md";
  const opening = lines.filter((s) => !/\d/.test(s) && s.length > 35 && s.length < 150);
  const title = "Reference for service configuration and operating limits";
  const intro = opening.slice(0, 100);
  const paragraph = opening.slice(0, 10).join(" ");
  expect(paragraph.length).toBeGreaterThan(400);
  const media = "\n\nMedia found on page:\n- https://example.org/image.png";
  for (const [en, pt] of [
    ["seconds", "segundos"],
    ["bytes", "bytes"],
    ["digits", "dígitos"],
    ["bits", "bits"],
    ["octets", "octetos"],
  ] as const) {
    for (const ask of [
      `Cite o trecho literal com o limite em ${pt}.`,
      `Give the exact quote with the value in ${en}.`,
    ]) {
      const measure = pageMeasurement(`Read ${page}. ${ask}`)?.(page);
      expect(measure).toBeDefined();
      for (const extra of [media, ""])
        for (const gap of [" ", "\n", "\r\n "]) {
          const line = `${paragraph} 125 ${en} or less and at least 64${gap}${en}.`;
          const text = [`# ${title}`, ...intro, "## Limits", line].join("\n");
          const opts = { url: page, text, headings: pageHeadings(text), extra, budget: 4096 };
          const shown = longPageText({ ...opts, measure });
          const expected = `125 ${en} or less and at least 64 ${en}.`;
          expect(shown.length).toBeLessThanOrEqual(opts.budget);
          expect(shown).toContain("selected excerpts");
          expect(shown).toContain(`\n\nMap of the page (line: heading):\n1: ${title}`);
          expect(shown.endsWith(extra)).toBe(true);
          expect(pagePreview(shown)).toContain(expected);
          expect(pagePreview(shown)).not.toContain(title);
          expect(pagePreview(shown)).not.toContain("image.png");
          expect(missingPageQuote(ask, `“${title}”`, reading(shown, { url: page }))).toBe(true);
          expect(missingPageQuote(ask, `“${expected}”`, reading(shown, { url: page }))).toBe(false);
          for (const budget of [256, 400, paragraph.length]) {
            const small = { ...opts, budget };
            expect(longPageText({ ...small, measure })).toBe(longPageText(small));
          }
        }
    }
  }
  expect(pageMeasurement(`Read ${page}. Cite o máximo em dígitos e caracteres.`)).toBeUndefined();
});
