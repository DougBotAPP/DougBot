// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the fixtures are source code holding template literals.

import { describe, expect, test } from "bun:test";
import { array, forAll, pick } from "../packages/ui/testing/property";
import {
  applyEdits,
  builtClasses,
  classVerdict,
  cssFindings,
  importGraph,
  orphanModules,
  parseCss,
  type Report,
  report,
  requiredClasses,
  type SourceFile,
  splitSelectors,
  usageOf,
} from "./dead-code-report";

const usageFor = (files: Record<string, string>) =>
  usageOf(Object.entries(files).map(([path, text]): SourceFile => ({ path, text })));

describe("the CSS reader", () => {
  test("rules, at-rules, nesting and comments keep their offsets", () => {
    const css =
      "/* a */\n.a { color: red; }\n@media (x) {\n  .b { & .c { top: 0; } }\n}\n@keyframes k { from { top: 0; } }\n";
    const tree = parseCss(css);
    expect(tree.map((n) => n.kind)).toEqual(["comment", "rule", "at", "at"]);
    const media = tree[2] as Extract<(typeof tree)[number], { kind: "at" }>;
    expect(media.name).toBe("media");
    const inner = media.children?.[0] as Extract<(typeof tree)[number], { kind: "rule" }>;
    expect(inner.selector).toBe(".b");
    expect(inner.children.map((c) => (c.kind === "rule" ? c.selector : c.kind))).toEqual(["& .c"]);
    expect(css.slice(tree[1]?.start, tree[1]?.end)).toBe(".a { color: red; }");
    expect((tree[3] as { children: unknown[] }).children).toEqual([]);
  });

  test("a selector list splits outside parentheses; classes inside them are not required", () => {
    expect(splitSelectors(".a, :is(.b, .c) .d").map((s) => s.text)).toEqual([".a", ":is(.b, .c) .d"]);
    expect(requiredClasses(".a:not(.b) .c[data-x='.d']")).toEqual(["a", "c"]);
    expect(requiredClasses(":where(.a, .b)")).toEqual([]);
  });
});

describe("what a script can build", () => {
  test("template pieces joined at a separator, and glued strings", () => {
    const built = builtClasses("const a = `chip chip--${tone} ${base}__icon`; const b = 'is-' + state;");
    const match = (name: string) => built.some((p) => new RegExp(p).test(name));
    expect(match("chip--good")).toBe(true);
    expect(match("card__icon")).toBe(true);
    expect(match("is-open")).toBe(true);
    expect(match("chipper")).toBe(false);
  });

  test("text glued to a hole without a separator builds no class (paths, units)", () => {
    const built = builtClasses("const d = `M${x} ${y}`; const w = `${n}px`;");
    expect(built).toEqual([]);
  });

  test("strings and comments never open a template", () => {
    expect(builtClasses('// `x--${a}`\nconst s = "`y--${b}`";')).toEqual([]);
  });
});

describe("verdicts", () => {
  const usage = usageFor({
    "apps/web/src/A.tsx": 'export const A = () => <div className={cx("used", `tone--${t}`, `${block}--${mod}`)} />;',
    "apps/web/src/B.ts": 'export const names = ["card", "wide"];',
    "apps/server/src/x.ts": "const id = `gone--${n}`;",
    "apps/web/src/a.css": ".only-in-css {}",
  });

  test("a word is live, a built class is dynamic, a library's class is the library's, the rest is dead", () => {
    expect(classVerdict("used", usage)).toBe("live");
    expect(classVerdict("tone--good", usage)).toBe("dynamic");
    expect(classVerdict("card--wide", usage)).toBe("dynamic");
    expect(classVerdict("ProseMirror-focused", usage)).toBe("library");
    expect(classVerdict("only-in-css", usage)).toBe("dead");
    // The server builds ids, not classes.
    expect(classVerdict("gone--x", usage)).toBe("dead");
  });

  test("a class right before a template's hole, or glued at the end of a longer string, is in use", () => {
    const used = usageFor({
      "apps/web/src/A.tsx": 'const a = <i className={`badge${on ? " is-on" : ""}`} />;',
      "apps/web/src/b.js": "const b = '<i class=\"wrap size-' + size + '\"></i>';",
    });
    expect(classVerdict("badge", used)).toBe("live");
    expect(classVerdict("size-2x4", used)).toBe("dynamic");
    expect(classVerdict("badge--gone", used)).toBe("dead");
  });

  test("dead rules go with their own comment; live selectors of a list stay; earlier identical rules go", () => {
    const css = [
      ".used {",
      "  top: 0;",
      "}",
      "/* The old box. */",
      ".gone {",
      "  top: 1px;",
      "}",
      ".used,",
      ".gone .used {",
      "  left: 0;",
      "}",
      "@media (max-width: 640px) {",
      "  .gone {",
      "    top: 2px;",
      "  }",
      "}",
      ".used {",
      "  top: 0;",
      "}",
      "",
    ].join("\n");
    const found = cssFindings("apps/web/src/x.css", css, usage);
    expect(found.dead.map((d) => d.selector)).toEqual([".gone", ".gone .used", ".gone"]);
    expect(found.duplicates).toHaveLength(1);
    expect(applyEdits(css, found.edits)).toBe(".used {\n  left: 0;\n}\n.used {\n  top: 0;\n}\n");
  });

  test("keyframes nobody names go; named ones stay", () => {
    const css = "@keyframes spin { to { rotate: 1turn; } }\n@keyframes used { to { top: 0; } }\n";
    const found = cssFindings(
      "apps/web/src/k.css",
      css,
      usageFor({ "apps/web/src/k.ts": 'el.style.animation = "used 1s";' }),
    );
    expect(found.deadKeyframes.map((k) => k.name)).toEqual(["spin"]);
  });
});

describe("the repository", () => {
  let full: Report | undefined;
  const repo = () => {
    full ??= report();
    return full;
  };

  test("no front-end stylesheet holds a dead rule, keyframes or duplicate (`bun scripts/dead-code-report.ts --fix-css`)", () => {
    expect(Object.keys(repo().css).length).toBeGreaterThan(50);
    for (const [sheet, found] of Object.entries(repo().css)) {
      expect({ sheet, dead: found?.dead, keyframes: found?.deadKeyframes, duplicates: found?.duplicates }).toEqual({
        sheet,
        dead: [],
        keyframes: [],
        duplicates: [],
      });
    }
  }, 120_000);

  test("no front-end module is an orphan", () => {
    expect(repo().modules.orphans).toEqual([]);
  }, 120_000);

  test("no front-end export is dead (declared, exported and named nowhere)", () => {
    expect(repo().exports.deadDeclarations.map((e) => `${e.file} ${e.name}`)).toEqual([]);
  }, 120_000);

  test("the inventory counts what only a product decision can cut", () => {
    for (const item of repo().inventory) {
      expect(item.lines + item.count).toBeGreaterThan(0);
      expect(item.why.length).toBeGreaterThan(0);
    }
  }, 120_000);
});

describe("conservative cleanup", () => {
  const usage = usageFor({ "apps/web/src/app.ts": "used cq__time" });
  const clean = (css: string) => applyEdits(css, cssFindings("sheet.css", css, usage).edits);

  test("6ee7760e0b, 45e888c62e: retired thread and channel classes never take adjacent live rules with them", () => {
    for (const gone of [
      "thread-pop__foot",
      "thread-kind",
      "page__header--row",
      "channel__status",
      "agp-brainrows",
      "agp-brainrows__sel",
    ]) {
      for (const wrap of ["", "@media (width > 1px)", "@supports (display:grid)"]) {
        for (const gap of ["", " ", "   ", "\n", "\r\n"]) {
          const live = ".cq__time[data-now] { color: red; }";
          const group = (s: string) => (wrap ? `${wrap}{${s}}` : s);
          const dead = `.${gone}{top:0}`;
          const css = group(`${dead + gap + dead + gap}.${gone}, ${live}`);
          const out = clean(css);
          expect(out.trim()).toBe(group(live));
          expect(clean(out)).toBe(out);
        }
      }
    }
  });

  test("commas, dots and closing delimiters inside literals or comments have no selector semantics", () => {
    for (const value of [".ghost", "], .ghost", " ) , .ghost", "/* .ghost */", 'x\\"], .ghost']) {
      for (const part of [`[data-id="${value}"]`, `:is([data-id="${value}"])`]) {
        const keep = `.used${part}/* ) , .ghost */`;
        expect(requiredClasses(keep)).toEqual(["used"]);
        expect(clean(`${keep}, .gone { top:0 }`)).toBe(`${keep} { top:0 }`);
      }
    }
    expect(clean(String.raw`.foo\,bar, .gone { top:0 }`)).toBe(String.raw`.foo\,bar { top:0 }`);
  });

  test("literals, layer order, and nested declarations survive pruning", () => {
    for (const [a, b] of [
      ["a b", "a  b"],
      ["ab", "a/**/b"],
      ["a", " a "],
    ]) {
      for (const rule of [(x: string) => `.used[data-x="${x}"] {top:0}`, (x: string) => `.used {content:"${x}"}`]) {
        const css = `${rule(a as string)}\n${rule(b as string)}`;
        expect(clean(css)).toBe(css);
      }
    }
    const layer = "@layer { .used {top:0} }";
    expect(clean(layer + layer)).toBe(layer + layer);
    expect(clean("@layer first {.gone{}}")).toBe("@layer first {}");
    expect(clean(".used{@media (hover){color:red;.gone{}}}")).toBe(".used{@media (hover){color:red;}}");
  });

  test("nested specificity and quoted animations survive cleanup", () => {
    for (const css of [
      ".used,#id.gone{ & .used {top:0} }",
      '@keyframes "slide" {to {left:0}}.used {animation:slide 1s}',
    ]) {
      expect(clean(css)).toBe(css);
    }
  });

  test("pruning preserves live rule order, offsets and line numbers", () => {
    forAll(
      array(pick([".thread-kind", ".channel__status", ".used", ".used, .thread-pop__foot"]), { min: 1, max: 150 }),
      (selectors) => {
        const rules = selectors.map(
          (sel, i) => `${sel} { order: ${i} }
`,
        );
        const css = rules.join("");
        const found = cssFindings("sheet.css", css, usage);
        const expected = rules.flatMap((rule, i) =>
          rule.startsWith(".used")
            ? [
                `.used { order: ${i} }
`,
              ]
            : [],
        );
        expect(found.dead.map((d) => d.line)).toEqual(selectors.flatMap((sel, i) => (sel === ".used" ? [] : [i + 1])));
        expect(applyEdits(css, found.edits.reverse())).toBe(expected.join(""));
      },
    );
  });
  test("Metro platform variants follow imports, including modules without a fallback", () => {
    const root = "apps/mobile/src/";
    const paths = [
      "Panel.ts",
      "Panel.ios.tsx",
      "Panel.web.ts",
      "Only.native.ts",
      "Only.android.tsx",
      "Forgotten.web.ts",
    ];
    const files = paths.map((name) => ({ path: root + name, text: "" }));
    const entry = `${root}main.ts`;
    files.push({ path: entry, text: 'import "./Panel"; import "./Only";' });
    const graph = importGraph(files);
    for (const name of paths.slice(0, -1)) expect(graph.get(root + name)?.has(entry)).toBe(true);
    expect(orphanModules(files, usageOf(files), graph).orphans).toEqual([`${root}Forgotten.web.ts`]);
  });
});
