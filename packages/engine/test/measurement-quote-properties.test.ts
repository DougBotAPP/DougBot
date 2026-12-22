import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ModelMessage } from "@dougbot/providers";
import { PagePassages, pagePreview, pageQuoteGap, pageQuotes } from "../src/page-evidence";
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

test("24bc33af99 4dcb81a81d: multiple gaps can locate one unambiguous reading without crediting its paraphrase", () => {
  const unrelated = source("The documentation also covers other settings.", "other");
  const extra = source("An additional requested page with no matching quantity.", "extra");
  const cached = new PagePassages();
  for (const q of [...quantities, "1 s", "-7.5 g", "−13 m"]) {
    const text = `Requests SHOULD NOT exceed ${q} when offline.`;
    const match = source(text, "target");
    for (const order of [
      [match, unrelated],
      [unrelated, match],
      [extra, match, unrelated],
    ]) {
      const ask = `Give the exact quote from each source. ${order.map((r) => r.input.url).join(" ")}`;
      const messages = order.flatMap((r) => r.messages);
      for (const quote of [`“the specification gives ${q} as the value”`, `“This is the limit... ${q}”`]) {
        const gap = pageQuoteGap(ask, quote, messages, cached);
        expect(typeof gap === "object" && gap.excerpt).toEqual({ source: order.indexOf(match) + 1, text });
        expect(pageQuotes(quote, messages, match.steps, new Set(["target"]), cached).size).toBe(0);
      }
      expect(pageQuoteGap(ask, `“${text}”`, messages, cached)).toBe(true);
    }
  }
});

test("24bc33af99 4738f704f5: incomplete, conflicting or sensitive reads cannot identify a unique source", () => {
  const draft = "“the setting's default is 15 seconds”";
  const a = source("Use an interval of at least 15 seconds when possible.", "a");
  const b = source("Consult the manual for the default.", "b");
  const ask = `Give the exact quote from each source. ${a.input.url} ${b.input.url}`;
  const cached = new PagePassages();
  const hint = (reads: ModelMessage[], reply = draft) => {
    const gap = pageQuoteGap(ask, reply, reads, cached);
    expect(gap).toBeTruthy();
    return typeof gap === "object" ? gap.excerpt : undefined;
  };
  const duplicate = source("Another task takes 15 seconds.", "b");
  const secret = source("-----BEGIN PRIVATE KEY----- 15 seconds", "b");
  const wrongHeader = source("No data here.", "wrong").messages;
  const mixed = [
    ...b.messages.slice(0, 1),
    { role: "user", content: [{ type: "tool_result", toolUseId: "b", content: "Page: other\nno match" }] },
  ] as ModelMessage[];
  for (const reads of [
    [],
    wrongHeader,
    mixed,
    b.messages.slice(0, 1),
    [...b.messages, ...b.messages],
    duplicate.messages,
    secret.messages,
  ]) {
    expect(hint([...a.messages, ...reads])).toBeUndefined();
  }
  expect(hint([...secret.messages, ...source("A different passage.", "a").messages])).toBeUndefined();
  const different = source("By default, allow 7 seconds.", "b");
  expect(hint([...a.messages, ...different.messages], "“The guide requires 15 seconds and 7 seconds”")).toBeUndefined();
  expect(
    hint([...a.messages, ...b.messages, ...source("The interval is 15 seconds.", "ignored").messages])?.source,
  ).toBe(1);
});

test("5d88b573be 0bf6593622: a location never starts inside a larger quantity or ends early inside a unit", () => {
  const a = source("A complete and verified quotation appears here.", "a");
  for (const q of ["125 bytes", "2.5 seconds", "3 m"]) {
    const draft = `“A complete and verified quotation appears here.” “No more than ${q} in the manual”`;
    const partials = [`2/${q}`, `x_${q}`, `${q}_per_day`, `${q}/hour`, `${q} / hour`, `${q}²`, `${q}2`];
    if (q.startsWith("125")) partials.push(`1\u202f${q}`, `1 000 ${q}`);
    for (const partial of partials) {
      const b = source(partial, "b");
      const ask = `Give exact quotes from each source. ${a.input.url} ${b.input.url}`;
      const gap = pageQuoteGap(ask, draft, [...a.messages, ...b.messages]);
      expect(gap).toBeTruthy();
      expect(typeof gap === "object" ? gap.excerpt : undefined, partial).toBeUndefined();
    }
  }
});

test("0bf6593622 5d88b573be: a quantity cannot begin inside a fraction, identifier, exponent or signed range", () => {
  for (const amount of ["125 bytes", "1.5 meters", "12 ms", "3 m", "-30 seconds", "+2 hours", "−15 days"]) {
    for (const prefix of ["2/", "volume_", "M", "三", "𐐀", "3e", "0.", "+", "−", "-", "1"]) {
      const read = source(prefix + amount);
      expect(pageQuoteGap(request, `“${amount}”`, read.messages), prefix + amount).toBeTruthy();
      expect(read.verified(amount)).toBeUndefined();
      const whole = source(`${prefix}${amount} then (${amount})`);
      expect(whole.verified(amount)).toBe(amount);
    }
    for (const prefix of ["", "The manual sets ", "(", "= ", "≈", ":", "[", ">"]) {
      const read = source(prefix + amount);
      expect(pageQuoteGap(request, `“${amount}”`, read.messages)).toBe(false);
      expect(read.verified(amount)).toBe(amount);
    }
  }
});

test("033e095648 24bc33af99: retain a whole qualifying sentence when it fits without adding later sentences", () => {
  const a = source("The documentation also covers other settings.", "other");
  const suffix = " and SHOULD use longer intervals when possible.";
  const anchor = "SHOULD NOT transmit them more frequently than once every 15 seconds";
  const draft = "“The interval must be 15 seconds for all traffic.”";
  for (const before of [0, 48, 105, 145, 164, 170]) {
    for (const stop of [".", "!", "?"]) {
      const condition = anchor + suffix.slice(0, -1) + stop;
      const sentence = `${"x".repeat(before)} ${condition}`;
      const b = source(`${sentence} Start a separate topic here.`, "target");
      const ask = `Give the exact quote from each source. ${a.input.url} ${b.input.url}`;
      const gap = pageQuoteGap(ask, draft, [...a.messages, ...b.messages]);
      const text = typeof gap === "object" ? gap.excerpt?.text : undefined;
      expect(text).toContain(condition);
      expect(text).not.toContain("Start a separate");
      expect(text?.length).toBeLessThanOrEqual(288);
      expect(sentence).toContain(text ?? "");
    }
  }
});

test("43298c61c6 4738f704f5: only identical numbered previews and reads share parsed text", () => {
  for (const q of quantities) {
    const pages = new PagePassages();
    const raw = `Page: https://docs.example.org/source\n1 line of 3 say "unit":\n\n1: ${lead}${q}\n2: Keep this condition.`;
    const external = untrustedBlock("web_fetch", raw);
    const parsed = pages.read(external);
    expect(parsed).toEqual([`${lead}${q} Keep this condition.`]);
    expect(pagePreview(raw, pages)).toBe(pagePreview(raw));
    expect(pages.read(raw)).toBe(parsed);
    const partial = raw.slice(0, raw.indexOf("\n2:"));
    expect(pagePreview(partial, pages)).toBe(lead + q);
    expect(pages.read(partial)).toEqual([lead + q]);
    expect(pages.read(partial)).not.toBe(parsed);
  }
});

test("c6cec29fd6 4dcb81a81d: the judge sees the maximum number of distinct quotations backed by visible sources", () => {
  const values = quantities.filter((q) => !quantities.some((s) => s !== q && s.includes(q))).slice(0, 3);
  expect(values).toHaveLength(3);
  const pages = new PagePassages();
  let errors = 0;
  let checked = 0;
  for (let mask = 1; mask < 1 << 9; mask++) {
    const choices = values.map((_, i) => values.filter((_, j) => mask & (1 << (3 * i + j))));
    const [a, b, c] = choices;
    if (!a?.length || !b?.length || !c?.length) continue;
    const records = choices.map((subset, i) => source(subset.join("; "), String(i)));
    const messages = records.flatMap((r) => r.messages);
    const steps = records.flatMap((r) => r.steps);
    const ask = `Give the exact quote from each source. ${records.map((r) => r.input.url).join(" ")}`;
    for (const visible of [new Set(["0", "1", "2"]), new Set(["0", "2"])]) {
      let optimum = 0;
      for (const x of a)
        for (const y of b)
          for (const z of c) {
            optimum = Math.max(optimum, new Set(visible.has("1") ? [x, y, z] : [x, z]).size);
          }
      for (const order of [values, [...values].reverse()]) {
        const reply = order.map((value) => `“${value}”`).join(" ");
        const shown = pageQuotes(reply, messages, steps, visible, pages);
        expect(shown.size).toBe(visible.size);
        for (const [id, text] of shown) expect(visible.has(id) && choices[Number(id)]?.includes(text)).toBe(true);
        if (new Set(shown.values()).size !== optimum) errors++;
        if (visible.size === 3) expect(!pageQuoteGap(ask, reply, messages, pages)).toBe(optimum === 3);
        checked++;
      }
    }
  }
  expect(checked).toBe(1372);
  expect(errors).toBe(0);
});

test("5d88b573be 0bf6593622: a quote cannot strip groups of thousands or a spaced rate denominator", () => {
  for (const space of [" ", "\u00a0", "\u202f", "\u2009", "\n   "]) {
    for (const digits of ["125", "576", "800", "900"]) {
      const amount = `${digits} bytes`;
      const full = `1${space}${amount}`;
      const read = source(lead + full);
      for (const cut of [amount, `${lead}1`]) {
        expect(read.verified(cut)).toBeUndefined();
        expect(pageQuoteGap(request, `“${cut}”`, read.messages)).toBeTruthy();
      }
      expect(read.verified(full)).toBe(`1 ${amount}`);
      expect(read.verified(lead + full)).toBe(`${lead}1 ${amount}`);
      for (const tail of ["/s", "/ second", "⁄s", "∕s"]) {
        const rate = source(amount + space + tail);
        expect(rate.verified(amount)).toBeUndefined();
        expect(pageQuoteGap(request, `“${amount}”`, rate.messages)).toBeTruthy();
        const whole = `${amount} ${tail}`;
        expect(rate.verified(whole)).toBe(whole);
        expect(source(`${whole}extra`).verified(whole)).toBeUndefined();
      }
      const separate = source(`${full}, then ${amount}`);
      expect(separate.verified(amount)).toBe(amount);
    }
  }
});
