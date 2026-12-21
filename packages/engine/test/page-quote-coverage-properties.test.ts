import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ModelMessage } from "@dougbot/providers";
import { pageQuoteGap } from "../src/page-evidence";
import { untrustedBlock } from "../src/untrusted";

function fragment(file: string) {
  const text = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
  const quote = text.match(/\b[A-Za-z][A-Za-z ,]{40,70}\b/)?.[0].trim();
  if (!quote) throw Error(file);
  return quote;
}

const common = fragment("LICENSE");
const specific = fragment("SELF_HOSTING.md");
const fragments = [common, specific, fragment("README.md"), fragment("docs/adr/doug-0212-doug-central.md")];
const url = (i: number) => `https://docs.example.org/manual/${i}`;
const reply = (quotes: string[]) => quotes.map((q) => `“${q}”`).join("\n");

function read({ address, passages }: { address: string; passages: string[] }, index: number): ModelMessage[] {
  const id = `read-${index}`;
  const content = untrustedBlock("web_fetch", `Page: ${address}\n${passages.join("\n")}`);
  return [
    { role: "assistant", content: [{ type: "tool_use", id, name: "web_fetch", input: { url: address } }] },
    { role: "user", content: [{ type: "tool_result", toolUseId: id, content }] },
  ];
}

function* permutations<T>(items: T[]): Generator<T[]> {
  if (!items.length) yield [];
  for (const [i, item] of items.entries()) {
    for (const rest of permutations(items.filter((_, j) => j !== i))) yield [item, ...rest];
  }
}

// Each mask selects a nonempty subset of the quotations for one page. Enumerate
// all such collections up to page order, including pages with identical excerpts.
function* collections(size: number, masks: number[] = []): Generator<number[]> {
  if (masks.length === size) {
    yield masks;
    return;
  }
  for (let mask = masks.at(-1) ?? 1; mask < 2 ** size; mask++) yield* collections(size, [...masks, mask]);
}

// c262795de3 requires a passage per requested source. c6cec29fd6 distinguishes shared and specific evidence.
for (const size of [2, 3, 4]) {
  const quotes = fragments.slice(0, size);
  const targets = quotes.map((_, i) => url(i)).join(" ");
  const request = `Cite um trecho literal de cada documento. ${targets}`;

  test(`a passage shared by ${size} documents needs one occurrence per document`, () => {
    const messages = quotes
      .flatMap((_, i) => [
        { address: url(i), passages: [common] },
        { address: `${url(i)}#again`, passages: [common] },
      ])
      .flatMap(read);
    const acceptedCounts: number[] = [];
    for (let count = 1; count <= size; count++) {
      const answer = reply(Array<string>(count).fill(common));
      if (!pageQuoteGap(request, answer, messages)) acceptedCounts.push(count);
    }
    expect(acceptedCounts).toEqual([size]);
  });

  test(`coverage of ${size} requested documents agrees with trying every assignment of quotes`, () => {
    const assignments = [...permutations(quotes)];
    const answer = reply(quotes);
    const errors: string[] = [];
    let checked = 0;
    for (const masks of collections(size)) {
      const pages = masks.map((mask) => quotes.filter((_, i) => mask & (1 << i)));
      const covered = assignments.some((order) => order.every((q, i) => pages[i]?.includes(q)));
      // Ground every quotation, even when it came only from an unrequested page.
      const outside = quotes.filter((q) => !pages.some((p) => p.includes(q)));
      if (outside.length) pages.push(outside);
      const messages = pages.map((passages, i) => ({ address: url(i), passages })).flatMap(read);
      const accepted = !pageQuoteGap(request, answer, messages);
      if (accepted !== covered) errors.push(`${accepted ? "accepted" : "rejected"} page masks [${masks}]`);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
    expect(errors.length, `First mismatch in ${checked} cases: ${errors[0]}`).toBe(0);
  });
}

test("the specific quote frees the shared one for the other URL in every request, read and reply order", () => {
  const alias = "http://DOCS.example.org/manual/0/#section";
  const reads = [
    { address: url(0), passages: [common] },
    { address: alias, passages: [specific] },
    { address: `${url(1)}#part`, passages: [common] },
  ];
  for (const targets of permutations([url(0), alias, url(1)])) {
    const request = `Give the exact quote from each source. ${targets.join(" ")}`;
    for (const order of permutations(reads)) {
      const messages = order.flatMap(read);
      for (const pair of permutations([common, specific])) {
        expect(pageQuoteGap(request, reply(pair), messages)).toBe(false);
      }
      expect(pageQuoteGap(request, reply([specific, specific]), messages)).toBeTruthy();
    }
  }
});

test("a quote found only on an unrequested page cannot replace a second occurrence on the requested pages", () => {
  const messages = [common, common, specific].map((q, i) => ({ address: url(i), passages: [q] })).flatMap(read);
  const request = `Give the exact quote from each document. ${url(0)} ${url(1)}`;
  expect(pageQuoteGap(request, reply([common, common]), messages)).toBe(false);
  expect(pageQuoteGap(request, reply([common, specific]), messages)).toBeTruthy();
});

test("ordinary quotation requests check literal support without requiring every source", () => {
  const targets = `${url(0)} ${url(1)}`;
  const messages = [common, specific].map((q, i) => ({ address: url(i), passages: [q] })).flatMap(read);
  for (const ask of ["Give an exact quote.", "Cite um trecho literal."]) {
    const request = `${ask} ${targets}`;
    expect(pageQuoteGap(request, reply([specific]), messages)).toBe(false);
    expect(pageQuoteGap(request, reply(fragments), messages)).toBeTruthy();
  }
  expect(pageQuoteGap(`Compare each document. ${targets}`, reply([specific]), messages)).toBe(false);
});

test("c262795de3: quoted terms inside a passage cannot hide an altered ending", () => {
  const request = "Give the exact quote.";
  const license = readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8");
  const sentences = license.split("\n").filter((line) => /".{4,20}"/.test(line) && line.length < 540);
  expect(sentences.length).toBeGreaterThan(10);
  for (const sentence of sentences) {
    for (const [open, close] of [
      ["“", "”"],
      ["«", "»"],
      ['"', '"'],
    ] as const) {
      const term = open === '"' ? sentence.replace(/"([^"]+)"/g, "“$1”") : sentence;
      const messages = read({ address: url(0), passages: [term] }, 0);
      expect(pageQuoteGap(request, open + term + close, messages)).toBe(false);
      expect(pageQuoteGap(request, `${open}${term} altered ending${close}`, messages)).toBeTruthy();
      expect(pageQuoteGap(request, `${open}${term}${close} altered ending`, messages)).toBe(false);
    }
  }
});
