// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the fixtures are source code holding template literals.
import { describe, expect, test } from "bun:test";
import {
  applyEdits,
  builtClasses,
  classVerdict,
  cssFindings,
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
