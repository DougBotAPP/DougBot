import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { pageHeadings, pagePart } from "../src/page-parts";

const url = "https://docs.example/manual";
const license = readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8");
const clauses = [...license.matchAll(/^(\d+)\. (.+)$/gm)];

function read(text: string, section: string, owner?: object) {
  return pagePart({ text, headings: pageHeadings(text), url, pick: { section }, budget: 20000 }, owner);
}

test("e49711c28a 6be39435e4: paragraph boundaries and wrapped headings are identical with CRLF", () => {
  for (const nl of ["\n", "\r\n"]) {
    const text = license.replaceAll("\n", nl);
    const owner = {};
    for (const [i, m] of clauses.entries()) {
      const body = license
        .slice(m.index, clauses[i + 1]?.index)
        .trimEnd()
        .replaceAll("\n", nl);
      for (const key of [String(i), m[2] ?? ""]) {
        const r = read(text, key, owner);
        expect(r.found).toBe(true);
        expect(r.text.slice(r.text.indexOf(":\n") + 2).trimEnd()).toBe(body);
      }
    }
    for (const split of ["Multi-", "Multi"]) {
      const wrapped = [`1. ${split}`, "   line title", "", "Opening", "", "2. Next", "", "End"].join(nl);
      const title = split.endsWith("-") ? "Multi-line title" : "Multi line title";
      expect(read(wrapped, title).text).toContain("Opening");
      expect(read(wrapped, title).text).not.toContain("End");
    }
  }
});

test("e49711c28a 7e77fd842e: the numbered hierarchy may omit its final periods, including in a mixed document", () => {
  for (const nl of ["\n", "\r\n"])
    for (const n of ["1", "19", "123"]) {
      const prefix = `${n}.3.1 `;
      const lines = [
        `${n}    Reference`,
        "",
        "Intro",
        "",
        `${n}.3  Terms`,
        "",
        "Child",
        "",
        `${prefix}Additional`,
        `${" ".repeat(prefix.length)}constraints`,
        "",
        "Details",
        "",
        `${n}.4  Exceptions`,
        "",
        "Exception",
        "",
        "401.  Appendix",
        "",
        "End",
      ];
      const text = lines.join(nl);
      for (const [name, first, last] of [
        [n, 0, 15],
        ["Terms", 4, 11],
        [`Section ${n}.3.1`, 8, 11],
        ["Additional constraints", 8, 11],
        ["Exceptions", 13, 15],
        ["401", 17, 19],
      ] as const) {
        const value = read(text, name);
        expect(value.found).toBe(true);
        expect(value.text.split(":\n").at(-1)?.trimEnd()).toBe(
          lines
            .slice(first, last + 1)
            .join(nl)
            .trimEnd(),
        );
      }
    }
  for (const rows of [
    ["1 apple", "2 oranges"],
    ["2023 Results", "2024 Results"],
    ["1.2 version", "2.1 release"],
    ["1 Intro ..... 2", "1.1 Rules ..... 3"],
    ["~~~", "1 Hidden", "1.1 Hidden", "~~~"],
  ]) {
    const text = rows.join("\n\n");
    for (const key of ["1", "1.1", "1.2", "2023", "Hidden"]) expect(read(text, key).found).toBe(false);
  }
});

test("e49711c28a: a license with its body on the title line preserves the full text of each clause", () => {
  const owner = {};
  for (const n of [180, 500, 1300])
    for (const nl of ["\n", "\r\n"]) {
      const sections = ["Definitions.", "Grant of Copyright License.", "Limitação de responsabilidade."].map(
        (title, i) => ({
          title,
          body: `${i + 1}. ${title} This section contains ${"á🌍".repeat(n)}.`,
        }),
      );
      const text = sections.map((s) => s.body).join(nl + nl);
      for (const [i, s] of sections.entries())
        for (const key of [s.title, String(i + 1)]) {
          const result = read(text, key, owner);
          expect(result.found).toBe(true);
          expect(result.text.split(":\n").at(-1)?.trimEnd()).toBe(s.body);
        }
    }
});

test("e49711c28a 6be39435e4: a linked first line can locate a wrapped heading, but a complete title wins", () => {
  for (const nl of ["\n", "\r\n"]) {
    const first = ["1. Additional restrictions on", "   transfers", "", "Target"];
    const second = ["2. Additional restrictions on", "   setup", "", "Other"];
    const full = ["3. Additional restrictions on", "", "Exact"];
    const more = ["4. Last", "", "End"];
    const owner = {};
    for (const [parts, word] of [
      [[first, more], "Target"],
      [[first, second, more], null],
      [[first, second, full, more], "Exact"],
    ] as const) {
      const text = parts.map((lines) => lines.join(nl)).join(nl + nl);
      for (let i = 0; i < 2; i++) {
        const answer = read(text, "Additional restrictions on", owner);
        expect(answer.found).toBe(!!word);
        expect(answer.text).toContain(word ?? "is unique");
        expect(answer.text).not.toContain("Other");
        expect(read(text, "Additional restrictions", owner).found).toBe(false);
      }
    }
  }
});

test("7e77fd842e: continued ranges and sections never skip a line when the URL or heading is long", () => {
  const title = `Detailed terms ${"🧾".repeat(115)}`;
  const lines = [`## ${title}`, ...Array.from({ length: 660 }, (_, i) => `Item ${i} | ${"outcome ".repeat(6)}`)];
  const text = lines.join("\n"),
    headings = pageHeadings(text);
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

test("b1c387f17b 7e77fd842e: a retained range never reuses line offsets after the same page changes", () => {
  const owner = {};
  for (const n of [2048, 80, 900, 8])
    for (const nl of ["\n", "\r\n"]) {
      const lines = Array.from({ length: n }, (_, i) =>
        i % 17 === 0 ? "" : (i % 2 ? "é🌍中" : "⚙️").repeat(15 + (i % 4)),
      );
      lines[2] = "## Event";
      lines[n - 2] = "## Other";
      const text = lines.join(nl);
      const page = { text, headings: pageHeadings(text), url };
      for (const budget of [350, 4096, 20000])
        for (const pick of [
          { section: "Event" },
          { lines: "2-7" },
          { lines: "3-300" },
          { lines: `${n - 5}-${n}` },
          { lines: `1-${n}` },
          { lines: `${n}-${n}` },
        ]) {
          const read = { ...page, budget, pick };
          const expected = pagePart(read);
          expect(pagePart(read, owner)).toEqual(expected);
          expect(pagePart(read, owner)).toEqual(expected);
          expect(expected.text.length).toBeLessThanOrEqual(budget);
        }
    }
});
