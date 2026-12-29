import { describe, expect, test } from "bun:test";
import { atRule, builtCss, declarations, rules, topLevel } from "./built-css";

describe("built-css caching and selector index", () => {
  test("produces deterministic byte-identical CSS regardless of input argument order", async () => {
    const a = await builtCss("src/styles.css", "src/pages/issues.css");
    const b = await builtCss("src/pages/issues.css", "src/styles.css");
    expect(a).toBe(b);
    expect(a.length).toBeGreaterThan(1000);
  });

  test("topLevel strips comments and media blocks while keeping @layer contents", () => {
    const sample =
      "/* c */@import 'x';@layer base{.a{color:red}@media (max-width:720px){.a{color:blue}}}.b{margin:0}@supports (display:grid){.c{display:grid}}";
    expect(topLevel(sample)).toBe(".a{color:red}.b{margin:0}");
    expect(atRule(sample, "@media (max-width: 720px)").trim()).toBe(".a{color:blue}");
  });

  test("rules and declarations deduplicate repeated selectors in one rule and isolate returned arrays", () => {
    const sample = ".a, .a { color: red; gap: 4px } :is(.x, .y) { display: flex } .a { padding: 2px }";
    const decls = declarations(sample, ".a");
    expect(decls).toEqual([
      ["color", "red"],
      ["gap", "4px"],
      ["padding", "2px"],
    ]);
    decls.push(["mutated", "1"]);
    expect(declarations(sample, ".a")).toHaveLength(3);
    expect(rules(sample).map((r) => r.selectors)).toEqual([[".a", ".a"], [":is(.x,.y)"], [".a"]]);
  });
});
