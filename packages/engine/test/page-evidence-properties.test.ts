import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { callLine } from "../src/continuation";
import { longPageText, pageHeadings, pagePart } from "../src/page-parts";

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
