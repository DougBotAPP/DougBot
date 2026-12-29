import { describe, expect, test } from "bun:test";
import path from "node:path";
import { Glob } from "bun";
import { LAND_MS } from "../src/components/lab/side-drag";
import { sourceRules } from "./built-css";

/*
 * The pinned faces, moved by hand (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-08, "the pinned faces, moved
 * by hand"): what its stylesheet promises the hand (`side-drag.ts`), read from the source. And ui-polish rule 75, which
 * came of it: a pseudo-element inside `:is()` and its kin matches nothing, in any stylesheet.
 */

const ROOT = path.join(import.meta.dir, "../../..");
const read = (file: string) => Bun.file(path.join(ROOT, file)).text();
/** Comments out, every other character where it was: a line number still means the source's line. */
const bare = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));

const lab = sourceRules(await read("apps/web/src/lab.css"));
type Rule = (typeof lab)[number];
const reduced = (r: Rule) => r.media.some((m) => m.includes("prefers-reduced-motion: reduce"));
/** The one rule written for exactly these selectors, outside any reduced-motion block. */
function ruleFor(...selectors: string[]): Rule {
  const found = lab.filter((r) => !reduced(r) && r.selectors.join(", ") === selectors.join(", "));
  if (found.length !== 1) throw new Error(`${found.length} rules for ${selectors.join(", ")}`);
  return found[0] as Rule;
}
const says = (rule: Rule, property: string) => rule.declarations.find(([name]) => name === property)?.[1];

describe("a pseudo-element is named outside :is() and its kin", () => {
  // `:is(.a::before, .b)` is no error and no match: a browser drops the pseudo-element's branch without a word, and
  // the rule then misses what it was written for (the composer's glow under reduced motion, the landing plate here).
  const KIN = /:(is|where|not|has|matches|-webkit-any|-moz-any)\(/g;
  const PSEUDO = /::|:(before|after|first-line|first-letter)\b/;
  const SOURCES = ["apps/web/src", "packages/ui/src", "apps/desktop/src", "apps/extension/static"];

  test("in every stylesheet of the site, the kit, the desktop app and the extension", async () => {
    const found: string[] = [];
    let sheets = 0;
    for (const dir of SOURCES) {
      for await (const file of new Glob("**/*.css").scan(path.join(ROOT, dir))) {
        sheets++;
        const css = bare(await read(path.join(dir, file)));
        for (const m of css.matchAll(KIN)) {
          let depth = 1;
          let end = (m.index ?? 0) + m[0].length;
          const start = end;
          while (end < css.length && depth > 0) {
            if (css[end] === "(") depth++;
            if (css[end] === ")") depth--;
            end++;
          }
          const inside = css.slice(start, end - 1);
          if (!PSEUDO.test(inside)) continue;
          const line = css.slice(0, m.index).split("\n").length;
          found.push(`${dir}/${file}:${line} ${m[0]}${inside.replace(/\s+/g, " ").trim()})`);
        }
      }
    }
    expect(found).toEqual([]);
    // The sweep read the stylesheets it names: an empty answer from an empty folder holds nothing.
    expect(sheets).toBeGreaterThan(100);
  });

  test("the sweep sees one where it is written", () => {
    const hit = (css: string) =>
      [...css.matchAll(KIN)].some((m) => PSEUDO.test(css.slice((m.index ?? 0) + m[0].length).split(")")[0] ?? ""));
    expect(hit(".a:is(.b::before, .c) { opacity: 1 }")).toBe(true);
    expect(hit(".a:where(.b:after) { opacity: 1 }")).toBe(true);
    expect(hit(".a:not(.b)::before, .a:is(.b, .c):active { opacity: 1 }")).toBe(false);
  });
});

describe("the strip of pinned faces while a face is held", () => {
  test("with nothing pinned the strip and its hairline are out of the layout until a row is held", () => {
    const rest = ruleFor(
      ".lab-side__pins[data-empty]:not([data-drag])",
      ".lab-side__pins[data-empty]:not([data-drag]) + .lab-side__sep",
    );
    expect(says(rest, "display")).toBe("none");
  });

  test("held, its lines keep their own height: the hand sets the strip's, and a grid would stretch them to it", () => {
    expect(says(ruleFor(".lab-side__pins[data-drag]"), "align-content")).toBe("start");
  });

  test("where the face would land is a quiet plate, never a dashed cut-out (ui-polish rule 6c)", () => {
    const plate = ruleFor(".lab-side__pins[data-drag]::before");
    expect(says(plate, "background")).toBe("var(--lab-lens-hover-bg)");
    expect(says(plate, "pointer-events")).toBe("none");
    for (const rule of lab) {
      if (!rule.selectors.some((s) => s.startsWith(".lab-side__pins") && s.includes("::before"))) continue;
      expect(rule.declarations.some(([, value]) => /dashed|dotted/.test(value))).toBe(false);
    }
  });

  test("the page's glides take as long as the hand's own, on the same curve", async () => {
    const tokens = await read("packages/ui/src/styles/tokens.css");
    expect(/--dur-base:\s*(\d+)ms/.exec(tokens)?.[1]).toBe(String(LAND_MS));
    const curve = /--out:\s*([^;]+);/.exec(tokens)?.[1]?.trim();
    const hand = await read("apps/web/src/components/lab/side-drag.ts");
    expect(/const OUT = "([^"]+)"/.exec(hand)?.[1]).toBe(curve as string);
  });

  test("reduced motion: every glide of the drag is named by its own selector, so none outweighs it", () => {
    // The drag's rules stand together: from the empty strip's to the reduced-motion block that closes them.
    const first = lab.findIndex((r) => r.selectors.includes(".lab-side__pins[data-empty]:not([data-drag])"));
    const still = lab.findIndex(
      (r, i) => i > first && reduced(r) && r.selectors.includes(".lab-side__pins[data-drag]"),
    );
    expect(first).toBeGreaterThan(-1);
    expect(still).toBeGreaterThan(first);
    const off = lab[still] as Rule;
    expect(says(off, "transition")).toBe("none");
    const glides = lab
      .slice(first, still)
      .filter((r) => !reduced(r) && says(r, "transition") !== undefined && says(r, "transition") !== "none")
      .flatMap((r) => r.selectors);
    // Each written out, never gathered in `:is()`: that would outweigh nothing and, with a pseudo-element, match none.
    expect(glides.length).toBeGreaterThan(6);
    expect(glides.filter((s) => !off.selectors.includes(s))).toEqual([]);
    expect(off.selectors.some((s) => /:(is|where)\(/.test(s))).toBe(false);
    // Nothing of the drag glides by a rule written elsewhere in the sheet.
    const marks = /\[data-(drag|lifted|leaving|going|slot|lines)/;
    const elsewhere = lab
      .filter((r, i) => (i < first || i > still) && !reduced(r) && says(r, "transition") !== undefined)
      .flatMap((r) => r.selectors.filter((s) => marks.test(s)));
    expect(elsewhere).toEqual([]);
  });
});
