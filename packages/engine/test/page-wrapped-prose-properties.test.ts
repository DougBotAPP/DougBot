import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { missingPageQuote, PagePassages, pagePreview } from "../src/page-evidence";
import { longPageText, pageMeasurement, pagePart } from "../src/page-parts";
import { untrustedBlock } from "../src/untrusted";

const url = "https://www.rfc-editor.org/rfc/rfc8085.txt";
const request = `Read ${url}. Quote verbatim the frequency in seconds.`;
const measure = pageMeasurement(request)?.(url);
const opening = readFileSync(new URL("../../../SELF_HOSTING.md", import.meta.url), "utf8")
  .split("\n")
  .filter((l) => !/[0-9]/.test(l) && l.length > 35 && l.length < 140)
  .slice(0, 100);
const words = [
  "An application that needs to employ keep-alive messages to deliver",
  "useful service over UDP in the presence of middleboxes SHOULD NOT",
  "transmit them more frequently than once every 15 seconds and SHOULD",
  "use longer intervals when possible.",
];
const base = { url, budget: 4096, headings: [] };
function render(rows: string[], newline = "\n") {
  const text = [...opening, "", ...rows].join(newline);
  return longPageText({ ...base, text, measure });
}
function missing(body: string, quote: string) {
  return missingPageQuote(request, `“${quote}”`, [
    { role: "assistant", content: [{ type: "tool_use", id: "read", name: "web_fetch", input: { url } }] },
    { role: "user", content: [{ type: "tool_result", toolUseId: "read", content: untrustedBlock("web_fetch", body) }] },
  ]);
}

test("b3d5c4e7c4 dc8290bcd0: a wrapped rule stays directly quotable together with its conditions and exact line range", () => {
  expect(opening).toHaveLength(100);
  expect(opening.join("\n").length).toBeGreaterThan(base.budget);
  for (const newline of ["\n", "\r\n"])
    for (const n of [1, 3, 7, 21])
      for (const count of [2, 3, 4]) {
        const lines = words.slice(Math.max(0, 3 - count), Math.max(count, 3));
        const rows = lines.map((l) => " ".repeat(n) + l);
        const body = render(rows, newline);
        const quote = lines.join(" ");
        expect(body).toContain(`102-${101 + count}: ${quote}`);
        expect(body.length).toBeLessThanOrEqual(base.budget);
        expect(pagePreview(body)).toEndWith(quote);
        expect(missing(body, quote)).toBe(false);
        expect(missing(body, quote.replace("15 seconds", "5 seconds"))).toBe(true);
        for (const pick of [{ lines: `102-${101 + count}` }, { find: "15 seconds" }]) {
          const explicit = pagePart({ ...base, text: [...opening, "", ...rows].join(newline), pick });
          expect(explicit.found).toBe(true);
          expect(explicit.text).toContain(rows[0] ?? "");
          expect(explicit.text).not.toContain(quote);
        }
      }
});

test("d2e837b378: skipped lines stay separate and layout-sensitive lines keep their own positions", () => {
  const prose = words.map((w) => `   ${w}`);
  for (const gap of ["", "   ", "\t"]) {
    const body = render([...prose.slice(0, 2), gap, ...prose.slice(2)]);
    expect(new PagePassages().read(body)).toEqual([words.slice(0, 2).join(" "), words.slice(2).join(" ")]);
    expect(missing(body, words.join(" "))).toBe(true);
  }
  for (const prefix of [
    "   |",
    "   - ",
    "   `",
    "   1. ",
    "   * ",
    "   # ",
    "   <",
    "   //",
    "   a     b ",
    "   data = ",
  ]) {
    const rows = words.map((w) => prefix + w);
    const body = render(rows);
    for (const [i, row] of rows.entries()) expect(body).toContain(`\n${i + 102}: ${row}`);
  }
  const stepped = words.map((w, i) => " ".repeat(1 + i) + w);
  for (const [i, line] of stepped.entries()) expect(render(stepped)).toContain(`\n${i + 102}: ${line}`);
});

test("7e77fd842e: the eight-line window never spans a gap and all source positions are recoverable", () => {
  const rows = [...words.slice(0, 3), ...words, ...words].map((w) => `   ${w}`);
  for (const newline of ["\n", "\r\n"])
    for (let gap = 0; gap <= rows.length; gap++) {
      const source = [...rows.slice(0, gap), "", ...rows.slice(gap)];
      const body = render(source, newline);
      const recovered = new Map<number, string>();
      for (const [, start, end, line] of body.matchAll(/^(\d+)(?:-(\d+))?: (.*)$/gm)) {
        const a = Number(start) - 102;
        const b = Number(end ?? start) - 102;
        if (a < 0) continue;
        expect(b - a).toBeLessThan(8);
        expect(a <= gap && gap <= b).toBe(false);
        expect(line?.trim()).toBe(
          source
            .slice(a, b + 1)
            .map((s) => s.trim())
            .join(" "),
        );
        for (let i = a; i <= b; i++) {
          expect(recovered.has(i)).toBe(false);
          recovered.set(i, source[i] ?? "");
        }
      }
      expect([...recovered.values()]).toEqual(rows);
    }
});

test("0bf6593622: only complete consecutive ranges in measurement results can contribute adjacent words", () => {
  const lead = "A requirement reported by the source, for all clients, is at least";
  const requestBody = (
    range: string,
    header = "after a number (selected excerpts, use find or lines for other context)",
  ) => `Page: ${url}\n2 lines of 20 say "seconds" ${header}:\n\n${range}: ${lead}\n5: 15 seconds`;
  expect(missing(requestBody("1-4"), `${lead} 15 seconds`)).toBe(false);
  for (const range of ["1-3", "1-5", "1-1", "0-4", "6-4", "9-20", "0", "4-4", "1-4-4", "2--4"]) {
    expect(missing(requestBody(range), `${lead} 15 seconds`)).toBe(true);
  }
  expect(missing(requestBody("1-4", ""), `${lead} 15 seconds`)).toBe(true);
});

test("8593454a01 4738f704f5: only blank layout between numbered excerpts can preserve a quotation", () => {
  const first = "The maximum interval in the manual is";
  const second = "15 seconds for all clients.";
  const quote = `${first} ${second}`;
  for (const eol of ["\n", "\r\n"]) {
    for (const gap of ["", " ", "\t", "[under 2: Constraints]", "omitted", "4-2: broken", "9: outside", "0: outside"]) {
      const body = [`Page: ${url}`, '2 lines of 8 say "interval":', "", `4: ${first}`, gap, `5: ${second}`].join(eol);
      expect(missing(body, quote)).toBe(Boolean(gap.trim()));
      expect(new PagePassages().read(body)).toEqual(gap.trim() ? [first, second] : [quote]);
    }
  }
});

test("963ff0fca8: individual lines and measured ranges share the same bounds", () => {
  const q = "The maximum interval is 15 seconds per client.";
  for (const total of [1, 2, 9, 100]) {
    for (const at of [0, 1, total, total + 1, Number.MAX_SAFE_INTEGER]) {
      for (const note of ["", " after a number (selected excerpts, use find or lines for other context)"]) {
        const body = `Page: ${url}\n1 line of ${total} say "seconds"${note}:\n\n${at}: ${q}`;
        expect(missing(body, q)).toBe(at < 1 || at > total);
      }
    }
  }
});

test("8593454a01: contiguous windows share one heading without breaking a real paragraph", () => {
  const title = "Configuration";
  const lines = Array.from({ length: 28 }, (_, i) => `This is the text of line ${i + 2}.`);
  for (const distance of [4, 5, 6, 7, 8, 9]) {
    const body = [title, ...lines];
    body[4] = "A limit applies.";
    body[4 + distance] = "Another limit applies.";
    const result = pagePart({
      ...base,
      headings: [{ level: 1, title, line: 1 }],
      text: body.join("\n"),
      pick: { find: "limit" },
    });
    expect(result.text.split("[under 1: Configuration]").length - 1).toBe(distance <= 8 ? 1 : 2);
    expect(missing(result.text, body.slice(8, 11).join(" "))).toBe(distance > 8);
  }
});
