import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ModelMessage } from "@dougbot/providers";
import { PagePassages, pageQuoteGap, pageQuotes } from "../src/page-evidence";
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
    steps,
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

test("4738f704f5 7e11da4a79: wrapping a measured quote keeps the entire passage and the first mismatch", () => {
  for (const q of quantities) {
    const literal = lead + q;
    const { messages, verified } = source(literal);
    for (const gap of ["\n", "\r\n", " \n  ", "\t\r\n\t"]) {
      for (const [at, char] of [...literal].entries()) {
        if (char !== " ") continue;
        const wrapped = literal.slice(0, at) + gap + literal.slice(at + 1);
        expect(verified(wrapped)).toBe(literal);
        for (const [open, close] of [
          ['"', '"'],
          ["“", "”"],
          ["«", "»"],
        ] as const) {
          expect(pageQuoteGap(request, open + wrapped + close, messages)).toBe(false);
          expect(pageQuoteGap(request, `${open}${wrapped} per hour${close}`, messages)).toEqual({
            quotation: 1,
            word: literal.split(" ").length,
          });
        }
      }
    }
  }
});

test("4dcb81a81d: wrapped quotations count once each and never bridge gaps in the read", () => {
  const first = source(`${lead}125 bytes`, "first");
  const second = source(`${lead}1200 bytes`, "second");
  const ask = `Cite um trecho literal de cada documento. ${first.input.url} ${second.input.url}`;
  for (const gap of ["\n", "\r\n"]) {
    const a = `“${lead}125${gap}bytes”`;
    const b = `"${lead}1200${gap}bytes"`;
    const messages = [...first.messages, ...second.messages];
    for (const join of [" ", gap, gap + gap]) {
      expect(pageQuoteGap(ask, a + join + b, messages)).toBe(false);
      expect(pageQuoteGap(ask, b + join + a, messages)).toBe(false);
      expect(pageQuoteGap(ask, a + join + a, messages)).toBeTruthy();
      expect(pageQuoteGap(ask, `${a}${join}"${lead}1200 bytes"`, messages)).toBe(false);
    }
    for (const n of [2, 3, 10]) {
      const read = source(`2 lines of 10 say "bytes":\n\n1: ${lead}125\n${n}: bytes`);
      expect(!!pageQuoteGap(request, a, read.messages)).toBe(n !== 2);
      expect(read.verified(`${lead}125${gap}bytes`)).toBe(n === 2 ? `${lead}125 bytes` : undefined);
    }
  }
});

test("32fd59aacc: a paragraph break or two separate blockquotes cannot create a single long quote", () => {
  const first = `${lead}125 bytes`;
  const second = `${lead}1200 bytes`;
  const read = source(`${first} ${second}`);
  for (const gap of ["\n\n", "\n \t\n", "\r\n\r\n"]) {
    expect(read.verified(first + gap + second)).toBeUndefined();
    expect(pageQuoteGap(request, `“${first}”${gap}“${second}”`, read.messages)).toBe(false);
    expect(pageQuoteGap(request, `“${first}”${gap}“${second} per hour”`, read.messages)).toBeTruthy();
  }
  const reversed = source(`${second} ${first}`);
  expect(pageQuoteGap(request, `> ${first}\n> ${second}`, reversed.messages)).toBe(false);
  expect(pageQuoteGap(request, `“${first}\n${second}”`, reversed.messages)).toBeTruthy();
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

test("4dcb81a81d: omitting parts of every quotation still leaves each requested document unsupported", () => {
  const first = source(`${lead}125 bytes`, "one");
  const second = source(`${lead}1200 bytes`, "two");
  const messages = [...first.messages, ...second.messages];
  const targets = `${first.input.url} ${second.input.url}`;
  for (const intro of ["Give exact quotes from each source.", "Cite trechos literais de cada documento."]) {
    const ask = `${intro} ${targets}`;
    for (const ellipsis of ["…", "..."]) {
      const truncated = [125, 1200].map((n) => `“${lead}${ellipsis} ${n} bytes”`).join("\n");
      expect(pageQuoteGap(ask, truncated, messages)).toBeTruthy();
      expect(pageQuoteGap(ask, truncated, [])).toBe(false);
      expect(pageQuoteGap(ask, "I could not verify the passages.", messages)).toBe(false);
      expect(pageQuoteGap("Summarize each source.", truncated, messages)).toBe(false);
      const full = [125, 1200].map((n) => `“${lead}${n} bytes”`).join("\n");
      expect(pageQuoteGap(ask, full, messages)).toBe(false);
    }
  }
});

test("5d88b573be: a short quantity with a one-letter unit is evidence only when the entire unit matches", () => {
  for (const unit of ["s", "m", "h", "g", "V", "A", "W", "K"]) {
    for (const amount of ["1", "20", "125"]) {
      const q = `${amount} ${unit}`;
      const valid = source(q);
      expect(valid.verified(q)).toBe(q);
      expect(pageQuoteGap(request, `“${q}”`, valid.messages)).toBe(false);
      for (const rest of ["/s", "s", "2", "_min", "\u0301"]) {
        const invalid = source(q + rest);
        expect(invalid.verified(q)).toBeUndefined();
        expect(pageQuoteGap(request, `“${q}”`, invalid.messages)).toBeTruthy();
      }
    }
  }
});

test("4738f704f5 4068153aa2: reused passage text never carries authority from another tool or transcript", () => {
  const pages = new PagePassages();
  for (const q of quantities) {
    const hit = source(lead + q);
    const miss = source(`${lead}${q}/s`);
    const quote = `“${lead}${q}”`;
    const visible = new Set(["read"]);
    for (const r of [hit, miss, hit]) {
      const expected = r === hit ? lead + q : undefined;
      expect(!!pageQuoteGap(request, quote, r.messages, pages)).toBe(r === miss);
      expect(pageQuotes(quote, r.messages, r.steps, visible, pages).get("read")).toBe(expected);
      expect(pageQuotes(quote, r.messages, r.steps, new Set(), pages).size).toBe(0);
      for (const steps of [
        r.steps.slice(1),
        [...r.steps, ...r.steps],
        [...r.steps].reverse(),
        r.steps.map((step) => ({ ...step, data: { ...step.data, isError: true } })),
        r.steps.map((step) => ({ ...step, data: { ...step.data, builtIn: false } })),
        r.steps.map((step) => ({ ...step, data: { ...step.data, input: { url: "https://other.example.org" } } })),
      ])
        expect(pageQuotes(quote, r.messages, steps, visible, pages).size).toBe(0);
    }
  }
});
