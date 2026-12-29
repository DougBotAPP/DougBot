import { expect, test } from "bun:test";
import { join } from "node:path";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { atRule, builtCss, declarations, rules, sourceRules, topLevel } from "./built-css";

test("a compound and its descendant never share declarations, even after callers edit their copies", () => {
  exhaust(
    product(["has", "not", "is", "where"], [".x", ".x, .y", '[title="a,b"]', ".x\\,y"], [" ", "\n  "]),
    ([fn, arg, space]) => {
      const parent = `.a:${fn}(${arg})`;
      const css = `${parent}.b{color:red}${parent}${space}.b,.c{color:blue}${parent}.b{color:green}`;
      const child = `${parent} .b`;
      expect(declarations(css, child)).toEqual([["color", "blue"]]);
      declarations(css, child).pop();
      const [first] = rules(css);
      first?.selectors.pop();
      first?.declarations.pop();
      expect(rules(css)[0]?.selectors).toHaveLength(1);
      expect(rules(css)[0]?.declarations).toHaveLength(1);
      expect(declarations(css, child)).toEqual([["color", "blue"]]);
      expect(declarations(css, `${parent}.b`)).toEqual([
        ["color", "red"],
        ["color", "green"],
      ]);
    },
  );
});

test("selector lists keep literal whitespace and count each rule once after cache eviction", () => {
  const selector = '[title="a  b"]';
  const sheets = Array.from(
    { length: 12 },
    (_, i) => `\uFEFF@layer x{${selector},${selector}{order:${i}}[title="a b"]{order:-1}}`,
  );
  for (const sequence of [sheets, sheets.toReversed()]) {
    exhaust(sequence, (css) => {
      expect(sourceRules(css)[0]?.selectors).toEqual([selector, selector]);
      expect(declarations(topLevel(css), selector)).toEqual([["order", String(sheets.indexOf(css))]]);
    });
  }
});

test("quoted delimiters, data URLs and repeated declarations survive layers and conditional blocks", () => {
  exhaust(
    product(["min", "max"], ["height", "width"], [1, 720, 812.5], ['"a;}@,{/*x*/"', 'url("data:text/plain;a,b")']),
    ([bound, axis, n, value]) => {
      const query = `@media (${bound}-${axis}: ${n}px)`;
      const compact = `@media(${axis}${bound === "min" ? ">=" : "<="}${n}px)`;
      const css = `@layer a{.b{--v:${value}}${query}{.b{opacity:0}}}@layer b{.b{opacity:1 !important}}${compact}{.b{opacity:.5}}`;
      const base: [string, string][] = [
        ["--v", value],
        ["opacity", "1 !important"],
      ];
      const conditional: [string, string][] = [
        ["opacity", "0"],
        ["opacity", ".5"],
      ];
      expect(declarations(topLevel(css), ".b")).toEqual(base);
      expect(declarations(atRule(css, compact), ".b")).toEqual(conditional);
      expect(declarations(atRule(css, query), ".b")).toEqual(conditional);
      expect(sourceRules(css).map((r) => r.media.length)).toEqual([0, 1, 0, 1]);
    },
  );
});

test("names and quoted values in queries distinguish blocks", () => {
  const conditions = [
    "@container Row (width>0px)",
    "@container row (width>0px)",
    '@supports selector([title="{a b"])',
    '@supports selector([title="{ab"])',
    '@supports selector([title="(max-width: 720px)"])',
    '@supports selector([title="(width<=720px)"])',
  ];
  const css = conditions.map((query, i) => `${query}{.a{order:${i}}}`).join("");
  exhaust(conditions, (query) =>
    expect(declarations(atRule(css, query), ".a")).toEqual([["order", String(conditions.indexOf(query))]]),
  );
});

test("17385b1f0a, 3f94160c7a: the final mask protects the scrolling axis in source and minified CSS", async () => {
  for (const [file, strip, selectors] of [
    ["../desktop/src/pointer/pointer.css", "--scroll-strip", [".pt-stream:has(.pt-jump) .pt-messages"]],
    [
      "src/layout.css",
      "--scroll-strip-x",
      ["start", "end", "both"].map((edge) => `.md__table[data-more="${edge}"] > .md__table-scroll`),
    ],
  ] as const) {
    const source = await Bun.file(join(import.meta.dir, "..", file)).text();
    const shipped = await builtCss(file);
    exhaust(product(["source", "built"], selectors), ([version, selector]) => {
      const pairs = declarations(topLevel(version === "built" ? shipped : source), selector);
      const masks = pairs.filter(([p]) => /^(?:-webkit-)?mask-image$/.test(p));
      expect(masks.some(([p]) => p === "mask-image")).toBe(true);
      if (version === "source") expect(masks.some(([p]) => p === "-webkit-mask-image")).toBe(true);
      for (const [, value] of masks) expect(value.replace(/\s/g, "")).toEndWith(`,var(${strip})`);
      expect(pairs.filter(([p]) => /^(?:-webkit-)?mask(-composite)?$/.test(p))).toEqual([]);
    });
  }
});
