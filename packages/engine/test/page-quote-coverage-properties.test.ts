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

test("725465dfa6: changing a quoted name inside a passage cannot leave both halves verified", () => {
  const request = `Give the exact quote from each source. ${url(0)} ${url(1)}`;
  for (const name of ["original", "Example 42", "Água", "🍏"]) {
    for (const separator of [", ", " ", ". "]) {
      const phrase = `The document identifies the first file as "${name}"${separator}with a total length of 1428 octets.`;
      const messages = [
        ...read({ address: url(0), passages: [specific] }, 0),
        ...read({ address: url(1), passages: [phrase] }, 1),
      ];
      for (const between of [" ", "\n", "\r\n"]) {
        const answer = `"${specific}"${between}"${phrase}"`;
        expect(pageQuoteGap(request, answer, messages)).toBe(false);
        expect(pageQuoteGap(request, answer.replace(`"${name}"`, '"wrong"'), messages)).toBeTruthy();
      }
    }
  }
});

function* permutations<T>(items: T[]): Generator<T[]> {
  if (!items.length) yield [];
  for (const [i, item] of items.entries()) {
    for (const rest of permutations(items.filter((_, j) => j !== i))) yield [item, ...rest];
  }
}

test("725465dfa6: a request for each standard needs a distinct quote for every URL", () => {
  const messages = [common, specific].flatMap((q, i) => read({ address: url(i), passages: [q] }, i));
  for (const instruction of [
    "um trecho literal de cada norma",
    "verbatim from each standard",
    "exact wording from each specification",
    "uma frase literal de cada especificação",
  ]) {
    const request = `${instruction} ${url(0)} ${url(1)}`;
    for (const pair of permutations([common, specific])) {
      expect(pageQuoteGap(request, reply(pair.slice(0, 1)), messages), instruction).toBe(true);
      expect(pageQuoteGap(request, reply(pair), messages), instruction).toBe(false);
    }
  }
});

test("725465dfa6 a8651484c9: only an explicit quote order binds the excerpts to named fields", () => {
  const first = "The maximum total length of a user name or other local-part is 64 octets.";
  const second =
    "Each line of characters MUST be no more than 998 characters, and SHOULD be no more than 78 characters, excluding the CRLF.";
  const reads = [first, second].map((q, i) => read({ address: url(i), passages: [q] }, i));
  const request = `Read both. A) ${url(0)} How many octets? B) ${url(1)} How many characters? Subtract A from B. Use exact format A=integer B=integer R=integer.`;
  const row = "B=998 R=934 A=64";
  for (const order of permutations(reads)) {
    const messages = order.flat();
    for (const [direction, wording] of [
      [false, "Depois, para A e B nessa ordem, cite entre aspas um trecho literal de cada norma."],
      [true, "Para B e A, nesta ordem, cite um trecho literal de cada uma das fontes."],
      [false, "For A and B in that order, quote verbatim from each of the two sources."],
      [true, "Then, for B and A, in this order, quote verbatim from each source."],
    ] as const) {
      const ask = `${request} ${wording}`;
      const quotes = direction ? [second, first] : [first, second];
      expect(pageQuoteGap(ask, `${row}\n${reply(quotes)}`, messages)).toBe(false);
      expect(pageQuoteGap(ask, `${row}\n${reply([...quotes].reverse())}`, messages)).toEqual({ order: true });
      expect(pageQuoteGap(ask, row, messages)).toBe(true);
      expect(pageQuoteGap(ask, `${row}\nNo reliable excerpt was available.`, messages)).toBe(false);
      expect(pageQuoteGap(ask, row, [])).toBe(false);
    }
    for (const instruction of [
      "Quote verbatim from each source.",
      "For B and A in that order, calculate their sizes. Quote verbatim from each source.",
      "For B and A in that order, do not quote verbatim from each source.",
      "For C and A in that order, quote verbatim from each source.",
      "For B and A in that order, quote verbatim from each source. For A and B in that order, quote verbatim from each source.",
    ])
      expect(pageQuoteGap(`${request} ${instruction}`, `${row}\n${reply([first, second])}`, messages)).toBe(false);
  }
});

test("ff138de6ef 52d83ed5ee: the right arithmetic on a miscopied measure still needs a second look", () => {
  const x = "The maximum total length of a user name or other local-part is 64 octets.";
  const y =
    "Each line of characters MUST be no more than 998 characters, and SHOULD be no more than 78 characters, excluding the CRLF.";
  const request = `Consulte as duas fontes. X) ${url(0)} — Qual o limite em octetos? Y) ${url(1)} — Qual o máximo de caracteres? Calcule X menos Y. Use o formato exato X=inteiro Y=inteiro R=inteiro. Cite um trecho literal de cada norma.`;
  const row = (n: number) => `X=64 Y=${n} R=${64 - n}\n`;
  const texts = [x, y];
  const reads = texts.map((q, i) => read({ address: url(i), passages: [q] }, i));
  for (const order of permutations(reads))
    for (const quotes of permutations(texts)) {
      const gap = (n: number) => pageQuoteGap(request, row(n) + reply(quotes), order.flat());
      expect(gap(998)).toBe(false);
      // The requested distinction between MUST and SHOULD is for the judge.
      expect(gap(78)).toBe(false);
      const reversed = request.replace("Calcule X menos Y", "Subtraia X de Y");
      for (const n of [64, 6, 640, 998]) {
        const draft = `R=${998 - n} Y=998 X=${n}\n${reply(quotes)}`;
        expect(pageQuoteGap(reversed, draft, order.flat())).toEqual(n === 64 ? false : { measure: 1 });
      }
      for (const n of [990, 98, 99, 64, 8, 9980]) expect(gap(n)).toEqual({ measure: 2 });
    }
  for (const q of [
    "That length must be at most 9.98 characters.",
    "Supported lengths start at 1 990 characters.",
    "The limit is 998 characters/second.",
    "The limit is 998 code points.",
    "The permitted line length is specified separately.",
  ]) {
    const messages = [x, q].flatMap((v, i) => read({ address: url(i), passages: [v] }, i));
    expect(pageQuoteGap(request, row(990) + reply([x, q]), messages), q).toBe(false);
  }
  for (const ask of [
    request.replace("Y)", "Z)"),
    request.replace("Calcule", "Não calcule"),
    request.replace("X)", ""),
    request.replace("Calcule", "Converta para a outra unidade. Calcule"),
  ])
    expect(pageQuoteGap(ask, row(990) + reply(texts), reads.flat())).toBe(false);
});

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
