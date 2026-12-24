import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { htmlToText } from "@dougbot/adapters";
import { longPageText, mapLines, markdownHeadings, type PageHeading, pageHeadings, pagePart } from "../src/page-parts";
import { forAll, type Gen } from "./generate";

// ADR 0109: a page read in parts, held to a plain line-by-line reading of this repository's own documents.

const url = "https://docs.example/manual";
const plain = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/\s+/).filter(Boolean).join(" ");

const documents = [
  "README.md",
  "LICENSE",
  "docs/self-host-convidados.md",
  "docs/adr/0109-resourceful-agents.md",
  "docs/adr/0062-desktop-computer-use.md",
].map((name) => {
  const text = readFileSync(new URL(`../../../${name}`, import.meta.url), "utf8");
  const lines = text.split("\n");
  return { name, text, lines, seen: lines.map(plain), headings: pageHeadings(text) };
});
type Document = (typeof documents)[number];

/** The lines on which `phrase` starts: whole on the line, or wrapped onto the ones right below it. */
function startsOn(doc: Pick<Document, "seen">, phrase: string): number[] {
  const want = plain(phrase);
  return doc.seen.flatMap((line, i) => {
    let read = line;
    for (let j = i + 1; doc.seen[j] && read.length < line.length + want.length; j++) read += ` ${doc.seen[j]}`;
    const at = line ? read.indexOf(want) : -1;
    return at >= 0 && at < line.length ? [i + 1] : [];
  });
}

/** Some words in a row of a document, wrapped over up to four of its lines, none of them blank. */
function passage(g: Gen, doc: Document, most: number): string {
  const from = g.pick(doc.seen.flatMap((line, i) => (line ? [i] : [])));
  const below: string[] = [];
  for (let i = from; doc.seen[i] && i < from + 4; i++) below.push(...(doc.lines[i] ?? "").split(/\s+/).filter(Boolean));
  const start = g.int(0, below.length - 1);
  return below.slice(start, start + g.int(1, most)).join(" ");
}

/** What a find gave: how many lines it says it found, and the numbered lines it shows. */
function answer(doc: Document, find: string, budget = 20_000) {
  const { text, found } = pagePart({ ...doc, url, pick: { find }, budget });
  expect(text.length).toBeLessThanOrEqual(budget);
  const [, count, total, said = "", , first] =
    /\n(\d+) lines? of (\d+) say (.+?)( \(the first (\d+) below; \d+ more: .*\))?:\n\n/s.exec(text) ?? [];
  if (count) expect(Number(total)).toBe(doc.lines.length);
  const rows = new Map([...text.matchAll(/^(\d+): (.*)$/gm)].map((m) => [Number(m[1]), m[2] ?? ""]));
  // Every numbered line is that line of the page, whole or marked as cut.
  for (const [n, row] of rows) {
    const raw = doc.lines[n - 1] ?? "";
    if (row !== raw) expect(raw).toContain(row.replace(/^…/, "").replace(/…$/, ""));
  }
  return { text, found, said, count: Number(count ?? 0), shown: Number(first ?? count ?? 0), rows };
}

test("7e77fd842e: words as written are found on every line that starts them, however the page wraps them", () => {
  let wrapped = 0;
  forAll(400, (g) => {
    const doc = g.pick(documents);
    let find = passage(g, doc, 12);
    if (/[,;|]|\b(?:or|ou)\b/i.test(find) && startsOn(doc, find).length === 0) return;
    if (g.bool(0.3)) find = find.toUpperCase();
    if (g.bool(0.3)) find = plain(find);
    if (g.bool(0.3)) find = `  ${find.split(" ").join("   ")} `;
    const expected = startsOn(doc, find);
    const read = answer(doc, find);
    expect(read.found).toBe(true);
    expect(read.count).toBe(expected.length);
    for (const n of expected.slice(0, read.shown)) expect(read.rows.has(n)).toBe(true);
    if (!expected.some((n) => doc.seen[n - 1]?.includes(plain(find)))) wrapped++;
  });
  expect(wrapped).toBeGreaterThan(40);
});

test("7e77fd842e: a blank line ends a paragraph, so words on both sides of it are not one passage", () => {
  forAll(200, (g) => {
    const words = Array.from({ length: g.int(4, 12) }, (_, i) => `w${i}x`);
    const cut = g.int(1, words.length - 1);
    const page = (gap: string[]) => {
      const text = [words.slice(0, cut).join(" "), ...gap, words.slice(cut).join(" ")].join("\n");
      return pagePart({ url, text, headings: [], pick: { find: words.join(" ") }, budget: 9000 });
    };
    expect(page([]).found).toBe(true);
    expect(page([g.pick(["", "  ", "\t"])]).found).toBe(false);
  });
});

test("6be39435e4: alternatives give the lines of each one, with how many each has", () => {
  const separators = [", ", "; ", " | ", "|", " or ", " OU ", "\n"];
  forAll(300, (g) => {
    const doc = g.pick(documents);
    const known = doc.seen.join(" ").match(/\b[a-z]{4,}\b/g) ?? [];
    const wanted = [...new Set(g.list(4, () => (g.bool(0.15) ? "zzqxv" : g.pick(known)), 2))];
    const quoted = wanted.map((w) => (g.bool(0.3) ? g.pick([`"${w}"`, `“${w}”`, `'${w}'`]) : w));
    const find = quoted.join(g.pick(separators));
    if (wanted.length < 2 || startsOn(doc, find).length > 0) return;
    const each = wanted.map((w) => startsOn(doc, w));
    const all = [...new Set(each.flat())].sort((a, b) => a - b);
    const read = answer(doc, find);
    expect(read.found).toBe(all.length > 0);
    if (!read.found) return;
    expect(read.count).toBe(all.length);
    expect(read.said).toBe(wanted.map((w, i) => `"${w}" (${each[i]?.length})`).join(" or "));
    for (const n of all.slice(0, read.shown)) expect(read.rows.has(n)).toBe(true);
  });
});

test("a decimal comma is part of its number, never a list", () => {
  forAll(100, (g) => {
    const whole = `${g.int(1, 9)}.${g.int(100, 999)}`;
    const cents = String(g.int(10, 99));
    const text = [`Total ${whole}`, `Artigo ${cents}`, `O plano custa R$ ${whole},${cents} por mês`].join("\n");
    const read = pagePart({ url, text, headings: [], pick: { find: `R$ ${whole},${cents}` }, budget: 9000 });
    expect(read.text).toContain("\n1 line of 3 say");
    const missing = pagePart({
      url,
      text,
      headings: [],
      pick: { find: `${whole},${Number(cents) + 100}` },
      budget: 9000,
    });
    expect(missing.found).toBe(false);
  });
});

test("words in any order are found only on a line that has them all, and a miss is never told as a match", () => {
  forAll(300, (g) => {
    const doc = g.pick(documents);
    const line = g.pick(doc.seen.filter((l) => (l.match(/\b[a-z]{3,}\b/g) ?? []).length > 3));
    const words = g.shuffle([...new Set(line.match(/\b[a-z]{3,}\b/g))].filter((w) => w !== "ou")).slice(0, 4);
    const find = words.join(" ");
    if (words.length > 1 && startsOn(doc, find).length === 0) {
      const all = doc.seen.flatMap((l, i) => (words.every((w) => l.includes(w)) ? [i + 1] : []));
      const read = answer(doc, find);
      expect(read.count).toBe(all.length);
      for (const n of all.slice(0, read.shown)) expect(read.rows.has(n)).toBe(true);
    }
    // One word more, that the page never says: nothing matches, and the nearest lines are offered as such.
    const miss = answer(doc, `${find} zzqxv`);
    expect(miss.found).toBe(false);
    expect(miss.text).toContain(`Nothing on this page says "${find} zzqxv"`);
    expect(miss.rows.size).toBeGreaterThan(0);
    const none = answer(doc, "zzqxv kkwjy");
    expect(none.found).toBe(false);
    expect(none.rows.size).toBe(0);
    expect(none.text).toContain("Try other words");
  });
});

test("d2e837b378: matches side by side are each shown once, in the page's order, under their heading", () => {
  forAll(200, (g) => {
    const lines = g.list(60, (i) => (i % 9 === 4 ? `## Part ${i}` : g.bool(0.4) ? `the target ${i}` : `other ${i}`), 1);
    const text = lines.join("\n");
    const headings = pageHeadings(text);
    const doc = { name: "made", text, lines, seen: lines.map(plain), headings };
    const read = answer(doc, "target");
    const numbers = [...read.text.matchAll(/^(\d+): /gm)].map((m) => Number(m[1]));
    expect(numbers).toEqual([...new Set(numbers)].sort((a, b) => a - b));
    const hits = startsOn(doc, "target");
    expect(read.count).toBe(hits.length);
    for (const n of hits.slice(0, read.shown)) expect(read.rows.has(n)).toBe(true);
    for (const [, line, title] of read.text.matchAll(/^\[under (\d+): (.*)\]$/gm))
      expect(lines[Number(line) - 1]).toBe(`## ${title}`);
  });
});

test("7e77fd842e: a section is every line from its heading to the next one of its level", () => {
  let sections = 0;
  for (const { text, lines, headings } of documents)
    for (const [i, h] of headings.entries()) {
      if (headings.findIndex((o) => plain(o.title) === plain(h.title)) !== i) continue;
      const next = headings.slice(i + 1).find((o) => o.level <= h.level);
      const part = pagePart({ url, text, headings, pick: { section: h.title }, budget: text.length + 1000 });
      expect(part.text.slice(part.text.indexOf(":\n") + 2)).toBe(
        lines.slice(h.line - 1, next ? next.line - 1 : undefined).join("\n"),
      );
      sections++;
    }
  expect(sections).toBeGreaterThan(20);
  // The heading asked for wins over an earlier one that only has its words.
  const manual = "# Introduction to routing\nWrong\n# Routing notes\nWrong\n# Routing\nRight\n# Next\nWrong";
  for (const section of ["Routing", "routing", "# Routing", "Routing ¶"]) {
    const part = pagePart({ url, text: manual, headings: pageHeadings(manual), pick: { section }, budget: 9000 });
    expect(part.text.endsWith(":\n# Routing\nRight")).toBe(true);
  }
});

test("7e77fd842e: continued ranges and sections never skip a line when the URL or heading is long", () => {
  const title = `Detailed terms ${"🧾".repeat(115)}`;
  const lines = [`## ${title}`, ...Array.from({ length: 660 }, (_, i) => `Item ${i} | ${"outcome ".repeat(6)}`)];
  const text = lines.join("\n");
  const headings = pageHeadings(text);
  for (const length of [60, 220, 1024, 1800])
    for (const budget of [3500, 20000])
      for (const first of [{ section: title }, { lines: "1-661" }]) {
        const page = { url: `${url}?q=${"s".repeat(length)}`, headings, text, budget };
        let at = 1;
        while (at <= lines.length) {
          const r = pagePart({ ...page, pick: at === 1 ? first : { lines: `${at}-661` } });
          expect(r.text.length).toBeLessThanOrEqual(budget);
          const [, label, ...rows] = r.text.split("\n");
          const span = /[Ll]ines (\d+)-(\d+) of 661:/.exec(label ?? "");
          const last = Number(span?.[2]);
          expect(Number(span?.[1])).toBe(at);
          expect(last).toBeGreaterThanOrEqual(at);
          expect(rows.slice(0, last - at + 1)).toEqual(lines.slice(at - 1, last));
          if (last < lines.length) expect(rows.at(-1)).toContain(`continue with lines "${last + 1}-661"`);
          at = last + 1;
        }
      }
});

test("7e77fd842e: every answer fits its budget, address and words included, and never ends on half a character", () => {
  forAll(400, (g) => {
    const doc = g.pick(documents);
    const words = g.bool(0.2) ? "🧾".repeat(g.int(1, 300)) : passage(g, doc, 60);
    const section = g.bool() && doc.headings.length > 0 ? g.pick(doc.headings).title : words;
    const pick = g.pick([
      { section },
      { find: words },
      { lines: `${g.int(1, 400)}-${g.int(1, 400)}` },
      { lines: words },
    ]);
    const budget = g.pick([0, 1, 2, 63, 128, 200, 301, 512, 1024, 4096, 20_000]);
    const address = `${url}#${"é".repeat(g.int(0, 400))}`;
    const part = pagePart({ ...doc, url: address, pick, budget });
    expect(part.text.length).toBeLessThanOrEqual(budget);
    expect(part.text).not.toMatch(/[\uD800-\uDBFF]$/);
    const room = Math.max(512, budget);
    const start = longPageText({ ...doc, url, budget: room });
    expect(start.length).toBeLessThanOrEqual(room);
    expect(start).toContain(url);
  });
});

test("7e77fd842e: the map fits its room including digits, newlines and the exact omitted count", () => {
  for (const n of [9, 10, 99, 100, 101, 1001]) {
    const headings = Array.from({ length: n }, (_, i) => ({ line: i + 1, title: "🍏", level: 3 }));
    for (const max of [0, 20, 61, 65, 101, 104, 105, 159, 303, 6000]) {
      const map = mapLines(headings, max);
      expect(map.join("\n").length).toBeLessThanOrEqual(max);
      if (max > 100 && map.length < n) expect(map.at(-1)).toContain(`and ${n - map.length + 1} more headings`);
      if (max >= n * 10) expect(map).toHaveLength(n);
    }
  }
});

test("7e77fd842e: only a matching fence of at least the opening length ends a code example", () => {
  for (const marker of ["\x60", "~"])
    for (const size of [4, 5, 8]) {
      const open = marker.repeat(size);
      for (const inside of [open.slice(1), marker === "~" ? "\x60\x60\x60" : "~~~", `${open} text`]) {
        const text = `${open}md\n${inside}\n# Hidden\n${marker.repeat(size + 1)}\n# Visible\nBody`;
        expect(pageHeadings(text)).toEqual([{ line: 5, level: 1, title: "Visible" }]);
      }
    }
});

test("7e77fd842e 1cf547e619: only headings the HTML placed, and the text still says, come before Markdown's own", () => {
  const starts = ["", "İ🍋", "# One", "~~~", "`".repeat(4)];
  const marks = ["", " ", "## ", " # ", "######\t", "####### ", "~~~", "`".repeat(3)];
  for (const newline of ["\n", "\r\n", "\r", "\u2028", "\u2029"])
    for (const first of starts)
      for (const mark of marks)
        for (const last of ["", " # End", "# End", "~~~\n## End"]) {
          const text = [first, `${mark}Árvore 🍏`, last].join(newline);
          const own = markdownHeadings(text.split("\n"));
          for (const gone of [undefined, [], [{ line: 1, title: "Removed", level: 2 }]])
            expect(pageHeadings(text, gone)).toEqual(own);
          const placed = [{ title: "Visible", line: 1, level: 3 }];
          expect(pageHeadings(`Visible\n${text}`, placed)).toEqual(placed);
        }
});

test("7e77fd842e 039b3ea55a: hidden headings place nothing, and placing headings never changes the text", () => {
  for (const title of ["Árvore", "Units", "🍏", "Next &amp; previous"])
    for (const space of ["", " ", "\n", "\n\n", "\r\n\t"])
      for (const n of [0, 1, 25]) {
        const nav = `<p>${title}</p>`.repeat(n);
        const html = `${nav}<!--<h4>${title}</h4>--><h3 hidden>${title}</h3><h2>${space}<b>${title}</b>${space}</h2><p>Body</p>`;
        const tags: PageHeading[] = [];
        const text = htmlToText(html, tags);
        expect(text).toBe(htmlToText(html));
        const visible = htmlToText(title);
        const line = text.split("\n").lastIndexOf(visible) + 1;
        expect(pageHeadings(text, tags)).toEqual([{ line, level: 2, title: visible }]);
        expect(pageHeadings(text.replaceAll(visible, ""), tags)).toEqual([]);
      }
  for (const prefix of ["", "İ🍋İ", "\n\n\n", "<i", "&#xA;", "<br>", "\u0000+3", "&#0;+3", "&#x0;-1"])
    for (const tag of ["h1", "H3", "h6"])
      for (const inner of ["A\tB", "A\nB", "&#xA;Item", "<span hidden>secret</span>B", "A</h6>B", "<h2>inner</h2>"]) {
        const html = `${prefix}<${tag}>${inner}</${tag}><h2 hidden>secret</h2><p>After</p>`;
        const tags: PageHeading[] = [];
        const text = htmlToText(html, tags);
        expect(text).toBe(htmlToText(html));
        expect(text.endsWith("After")).toBe(true);
        for (const h of tags) {
          expect(text.split("\n")[h.line - 1]).toBe(h.title);
          expect(h.title).not.toContain("secret");
        }
      }
});
