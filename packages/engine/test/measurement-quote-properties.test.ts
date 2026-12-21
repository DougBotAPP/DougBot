import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ModelMessage } from "@dougbot/providers";
import { pageQuoteGap, pageQuotes } from "../src/page-evidence";
import { untrustedBlock } from "../src/untrusted";

const guide = readFileSync(new URL("../../../SELF_HOSTING.md", import.meta.url), "utf8");
const quantities = [...new Set(guide.match(/\b\d+ (?:minutes|seconds|hours|days|characters|GB|MB)\b/g))];
const request = "Give the exact quote.";
const lead = "The maximum permitted length is ";
function source(body: string, id = "read") {
  const input = { url: `https://docs.example.org/${id}` };
  const page = `Page: ${input.url}\n${body}`;
  const content = untrustedBlock("web_fetch", page);
  const messages: ModelMessage[] = [
    { role: "assistant", content: [{ type: "tool_use", id, name: "web_fetch", input }] },
    { role: "user", content: [{ type: "tool_result", toolUseId: id, content }] },
  ];
  const steps = [
    { kind: "tool_call", data: { toolUseId: id, name: "web_fetch", builtIn: true, input } },
    {
      kind: "tool_result",
      data: {
        toolUseId: id,
        name: "web_fetch",
        external: true,
        isError: false,
        contentChars: content.length,
        content: page,
      },
    },
  ];
  return {
    input,
    messages,
    verified: (quote: string) => pageQuotes(`“${quote}”`, messages, steps, new Set([id])).get(id),
  };
}

test("0bf6593622: no prefix of a multi-digit amount or decimal can prove a different value", () => {
  expect(quantities.length).toBeGreaterThan(20);
  for (const amount of quantities) {
    const value = amount.split(" ")[0] as string;
    for (const decimal of [`${value}007`, `${value}.75`, `${value},75`]) {
      const { messages, verified } = source(`${lead + decimal} bytes.`);
      for (let i = 1; i < decimal.length; i++) {
        const quote = lead + decimal.slice(0, i);
        expect(pageQuoteGap(request, `“${quote}”`, messages)).toEqual({ quotation: 1, word: 6 });
        expect(verified(quote)).toBeUndefined();
      }
      expect(pageQuoteGap(request, `“${lead}${decimal}”`, messages)).toBe(false);
      expect(verified(lead + decimal)).toBe(lead + decimal);
    }
  }
});

test("4738f704f5: a quoted measure cannot silently drop a denominator or part of the unit", () => {
  for (const q of quantities) {
    for (const suffix of ["/s", "/day", "X", "e", "_min", "-hours", "\u0301", "𐐀", "2"]) {
      const read = source(q + suffix);
      expect(pageQuoteGap(request, `“${q}”`, read.messages)).toBeTruthy();
      expect(read.verified(q)).toBeUndefined();
    }
    for (const suffix of ["", ", as stated", ".", ";", " or less", ")"]) {
      const read = source(`${q}/s, then ${q}${suffix}`);
      expect(pageQuoteGap(request, `“${q}”`, read.messages)).toBe(false);
      expect(read.verified(q)).toBe(q);
    }
  }
});

test("a longer quotation also preserves short and compound measurement units", () => {
  for (const [value, rest] of [
    ["5 m", "m"],
    ["8 m", "/s"],
    ["7 s", "econds"],
    ["51 MB", "/day"],
    ["12 MB", "_per_second"],
    ["1200 byte", "s"],
    ["1200 bytes", "2"],
  ]) {
    const quote = lead + value;
    const read = source(quote + rest);
    expect(pageQuoteGap(request, `“${quote}”`, read.messages)).toEqual({ quotation: 1, word: 7 });
    expect(read.verified(quote)).toBeUndefined();
    expect(read.verified(quote + rest)).toBe(quote + rest);
  }
});

test("7e11da4a79: matching a partial prefix for correction never rejects the rest of the same word", () => {
  for (const q of quantities) {
    const literal = `${lead}${q}`;
    const { messages } = source(`${literal} in total.`);
    expect(pageQuoteGap(request, `“${literal} in full.”`, messages)).toEqual({ quotation: 1, word: 9 });
    expect(pageQuoteGap(request, `“${literal} in total.”`, messages)).toBe(false);
  }
});

test("4dcb81a81d: plural literal requests keep the same per-document obligation", () => {
  const first = source(`${lead}1200 bytes`, "a");
  const second = source(`${lead}125 bytes`, "b");
  const targets = `${first.input.url} ${second.input.url}`;
  const messages = [...first.messages, ...second.messages];
  const one = `“${lead}1200 bytes”`;
  for (const ask of [
    "Give exact quotes from each source.",
    "Give exact passages from each document.",
    "Cite trechos literais de cada fonte.",
    "Cite frases exatas de cada página.",
    "Quero citações literais de cada documento.",
    "Quero textos exatos de cada link.",
  ]) {
    expect(pageQuoteGap(`${ask} ${targets}`, one, messages)).toBe(true);
    expect(pageQuoteGap(`${ask} ${targets}`, `${one} “${lead}125 bytes”`, messages)).toBe(false);
  }
  for (const ask of ["Cite as fontes.", "Summarize each source.", "Give exact calculations from each source."]) {
    expect(pageQuoteGap(`${ask} ${targets}`, one, messages)).toBe(false);
  }
});
