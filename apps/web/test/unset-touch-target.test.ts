import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleCss } from "../../../scripts/geometry/check";

// ui-polish rule 61. `all: unset` takes an element's `position` with it. An element whose `::before` or `::after` is
// absolute (a touch target grown past a 36 button, a plate) then stops holding it, and it stretches over whatever box
// around is positioned: on a phone the account button's target covered the whole top bar, so "+", the bell and the
// workspace's name all opened the account sheet.

type Rule = { selector: string; body: string; media: string; layered: boolean; order: number };

function parse(css: string) {
  const rules: Rule[] = [];
  const walk = (text: string, media: string, layered: boolean) => {
    let head = "";
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === ";") head = "";
      else if (c !== "{") head += c;
      else {
        let depth = 1;
        let j = i + 1;
        for (; j < text.length && depth; j++) {
          if (text[j] === "{") depth++;
          else if (text[j] === "}") depth--;
        }
        const body = text.slice(i + 1, j - 1);
        const selector = head.trim().replace(/\s+/g, " ");
        if (selector.startsWith("@layer")) walk(body, media, true);
        else if (/^@(media|supports|container)/.test(selector)) walk(body, `${media} ${selector}`.trim(), layered);
        else if (!selector.startsWith("@")) rules.push({ selector, body, media, layered, order: rules.length });
        head = "";
        i = j - 1;
      }
    }
  };
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ""), "", false);
  return rules;
}

/** Splits at a character that stands outside every bracket and parenthesis. */
function split(text: string, at: RegExp) {
  const parts: string[] = [];
  let depth = 0;
  let part = "";
  for (const c of text) {
    if (c === "(" || c === "[") depth++;
    if (c === ")" || c === "]") depth--;
    if (!depth && at.test(c)) {
      parts.push(part.trim());
      part = "";
    } else part += c;
  }
  parts.push(part.trim());
  return parts.filter(Boolean);
}

/** `:is(…)`, `:not(…)` and `:has(…)` taken out of a compound, with what each held. */
function functions(selector: string) {
  const found: { name: string; inner: string }[] = [];
  let rest = "";
  for (let i = 0; i < selector.length; i++) {
    const m = selector.slice(i).match(/^:(is|not|has|where)\(/);
    if (!m) {
      rest += selector[i];
      continue;
    }
    let depth = 1;
    let j = i + m[0].length;
    for (; j < selector.length && depth; j++) {
      if (selector[j] === "(") depth++;
      else if (selector[j] === ")") depth--;
    }
    found.push({ name: m[1] as string, inner: selector.slice(i + m[0].length, j - 1) });
    i = j - 1;
  }
  return { rest, found };
}

type Weight = [number, number, number];
const heavier = (a: Weight, b: Weight) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function weight(selector: string): Weight {
  const { rest, found } = functions(selector);
  const bare = rest.replace(/::[\w-]+(\([^)]*\))?/g, "");
  const attributes = bare.match(/\[[^\]]*\]/g)?.length ?? 0;
  const plain = bare.replace(/\[[^\]]*\]/g, "");
  const total: Weight = [
    plain.match(/#[\w-]+/g)?.length ?? 0,
    attributes + (plain.match(/\.[\w-]+|:[\w-]+(\([^)]*\))?/g)?.length ?? 0),
    plain.match(/(^|[\s>+~])[a-z][\w-]*/g)?.length ?? 0,
  ];
  for (const f of found) {
    if (f.name === "where") continue;
    const most = split(f.inner, /,/)
      .map(weight)
      .sort(heavier)
      .at(-1) as Weight;
    for (const i of [0, 1, 2] as const) total[i] += most[i];
  }
  return total;
}

/** The classes of the element a selector styles: its last compound's own, and those its `:is()` and `:where()` name. */
function subjects(selector: string): string[] {
  const last = split(selector, /[\s>+~]/).at(-1) ?? "";
  const { rest, found } = functions(last);
  const own = [...rest.replace(/\[[^\]]*\]/g, "").matchAll(/\.([\w-]+)/g)].map((m) => m[1] as string);
  const named = found
    .filter((f) => f.name === "is" || f.name === "where")
    .flatMap((f) => split(f.inner, /,/).flatMap(subjects));
  return [...own, ...named];
}

const POSITIONED = /(?:^|;)\s*position:\s*(relative|absolute|fixed|sticky)/;

/** Elements whose `all: unset` wins over every position, though a pseudo-element of theirs is absolute. */
function loose(css: string) {
  const items = parse(css).flatMap((rule) => split(rule.selector, /,/).map((selector) => ({ ...rule, selector })));
  const pseudos = items.filter(
    (r) => /::?(before|after)$/.test(r.selector) && /(?:^|;)\s*position:\s*absolute/.test(r.body),
  );
  const unsets = items.filter((r) => /(?:^|;)\s*all:\s*unset/.test(r.body) && !POSITIONED.test(r.body));
  const out = new Set<string>();
  for (const unset of unsets) {
    for (const name of subjects(unset.selector)) {
      for (const pseudo of pseudos) {
        if (!subjects(pseudo.selector.replace(/::?(before|after)$/, "")).includes(name)) continue;
        // Both where the pseudo-element is drawn.
        if (unset.media && unset.media !== pseudo.media) continue;
        const wins = items.some(
          (r) =>
            (!r.media || r.media === pseudo.media) &&
            !/::?(before|after)$/.test(r.selector) &&
            POSITIONED.test(r.body) &&
            subjects(r.selector).includes(name) &&
            (r.layered !== unset.layered
              ? unset.layered
              : (heavier(weight(r.selector), weight(unset.selector)) || r.order - unset.order) > 0),
        );
        if (!wins) out.add(`${unset.selector} leaves ${pseudo.selector} loose`);
      }
    }
  }
  return [...out];
}

describe("`all: unset` and a pseudo-element's box", () => {
  test("a position set at the same weight before the unset loses to it, a heavier or later one doesn't", () => {
    const target = ".b::after { position: absolute; inset: -4px }";
    expect(loose(`:is(.b, .x .y) { position: relative } [data-theme] .b { all: unset } ${target}`)).toHaveLength(1);
    expect(loose(`.b { position: relative } .b { all: unset } ${target}`)).toHaveLength(1);
    expect(loose(`.b { all: unset } .b { position: relative } ${target}`)).toEqual([]);
    expect(loose(`.b.b { position: relative } .b { all: unset } ${target}`)).toEqual([]);
    expect(loose(`[data-theme] .b { all: unset; position: relative } ${target}`)).toEqual([]);
    // An unlayered unset beats whatever the kit's layer says.
    expect(loose(`@layer base { .b.b { position: relative } } .b { all: unset } ${target}`)).toHaveLength(1);
  });

  test("no element of the app loses the box its own pseudo-element is drawn in", async () => {
    const out = mkdtempSync(join(tmpdir(), "unset-css-"));
    try {
      const css = readFileSync(join(out, await bundleCss(out)), "utf8");
      expect(css).toContain(".shell__bar-round");
      expect(loose(css)).toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
