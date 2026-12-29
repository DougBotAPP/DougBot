import { expect, test } from "bun:test";
import { join } from "node:path";
import { exhaust } from "@dougbot/ui/testing/property";
import { Glob } from "bun";
import { atRule, builtCss, declarations, rules } from "./built-css";

const WEB = join(import.meta.dir, "..");
const ROOT = join(WEB, "../..");

const touchRules = (css: string) => atRule(css, "@media (pointer: coarse)");

/** A `translateY()`'s offset as its px and % parts ("calc(4px - 50%)" → 4px and -50%). */
function offsetY(transform: string | undefined) {
  const inner = transform?.match(/^translateY\((.*)\)$/)?.[1] ?? "";
  const terms = inner
    .replace(/^calc\((.*)\)$/, "$1")
    .replace(/\s+-\s+/g, " +-")
    .split(/\s+\+/);
  const sum = (unit: string) =>
    terms.filter((t) => t.trim().endsWith(unit)).reduce((n, t) => n + Number.parseFloat(t.replace(/\s/g, "")), 0);
  return { px: sum("px"), pct: sum("%") };
}

test("288a19818d: the built stylesheet keeps the hover bar placed by its middle, 4px lower at rest, and the hint line's flow", async () => {
  const css = await builtCss();
  // At rest and shown, as the kit declares them (components.test.tsx): a translate beside the transform would be
  // dropped by the minifier, and the bar would hang half its height lower.
  const transform = (selector: string) =>
    declarations(css, selector)
      .filter(([p]) => p === "transform")
      .at(-1)?.[1];
  expect(offsetY(transform(".ac-msg__actions"))).toEqual({ px: 4, pct: -50 });
  exhaust(
    [
      ".ac-msg:hover .ac-msg__actions",
      "html:not([data-pointer]) .ac-msg:focus-within .ac-msg__actions",
      '.ac-msg__actions[data-open="true"]',
      '.ac-msg__actions:has([aria-expanded="true"])',
    ],
    (shown) => expect(offsetY(transform(shown))).toEqual({ px: 0, pct: -50 }),
  );
  expect(declarations(css, ".ac-msg__actions").filter(([p]) => p === "translate")).toEqual([]);
});

test("288a19818d, aa5ac46b85, 119e9fb0ed, 85509c4faa: every hint, receipt and touch target keeps its source declarations", async () => {
  const css = await builtCss();
  const kit = await Bun.file(join(ROOT, "packages/ui/src/styles/components.css")).text();
  const kept = (source: string, built: string, selectors: string[]) =>
    exhaust(selectors, (selector) => {
      const expected = declarations(source, selector);
      expect(expected.length).toBeGreaterThan(0);
      expect(declarations(built, selector)).toEqual(expect.arrayContaining(expected));
    });
  kept(kit, css, [
    ".ac-hintline",
    ".ac-hintline:not(:has(> .ac-hint))",
    ".ac-hintline > :first-child:not(.ac-hint)",
    ".ac-hintline > .ac-hint",
    ".ac-receipt",
    ".ac-receipt__words",
    ".ac-receipt__words > :first-child",
    ".ac-receipt__words > .ac-hintline:first-child",
    ".ac-receipt__then",
    '.ac-msg[data-menu-open="true"]',
    ".ac-menu__reaction--more",
  ]);
  const built = touchRules(css);
  kept(touchRules(kit), built, [
    ".ac-msg__actions",
    ".ac-btn--sm::after",
    ".ac-btn--sm.ac-btn--icon::after",
    ".ac-menu__reaction",
  ]);
  // No touch rule grows a small button's plate past its 32.
  expect(declarations(built, ".ac-btn--sm").filter(([p]) => /^min-(height|width)$/.test(p))).toEqual([]);
  expect(declarations(css, ".ac-receipt").filter(([p]) => p === "flex-wrap")).toEqual([]);
});

test("the built stylesheet keeps touch's bar for the keyboard only, and the lit row of an open menu", async () => {
  const css = await builtCss();
  const kit = await Bun.file(join(ROOT, "packages/ui/src/styles/components.css")).text();
  const hidden =
    '.ac-msg:is(:hover, :focus-within):not(:has(:focus-visible:not(:read-write))) .ac-msg__actions:not([data-open="true"], :has([aria-expanded="true"]))';
  const [built, source] = [atRule(css, "@media (hover: none)"), atRule(kit, "@media (hover: none)")];
  expect(declarations(source, hidden)).toEqual([
    ["opacity", "0"],
    ["pointer-events", "none"],
  ]);
  expect(declarations(built, hidden)).toEqual(declarations(source, hidden));
});

test("d2c955307c: the built stylesheet keeps a tip on the floating layer, fixed to the window, a word too long for it broken inside", async () => {
  const kit = await Bun.file(join(ROOT, "packages/ui/src/styles/components.css")).text();
  const built = await builtCss();
  exhaust(
    [kit, built].map((css) => declarations(css, ".ac-tip")),
    (tip) => {
      for (const kept of [
        ["position", "fixed"],
        ["z-index", "var(--z-floating)"],
        ["max-width", "calc(100vw - 24px)"],
        ["overflow-wrap", "anywhere"],
        ["pointer-events", "none"],
      ] as const)
        expect(tip).toContainEqual(kept);
    },
  );
});

test("no rule sets translate, rotate or scale beside transform: the build's minifier drops or merges them", async () => {
  const pairs: string[] = [];
  for (const dir of ["apps/web/src", "packages/ui/src", "apps/desktop/src"])
    for await (const file of new Glob("**/*.css").scan(join(ROOT, dir))) {
      const css = await Bun.file(join(ROOT, dir, file)).text();
      for (const rule of rules(css)) {
        const props = rule.declarations.map(([p]) => p);
        if (props.includes("transform") && props.some((p) => p === "translate" || p === "rotate" || p === "scale"))
          pairs.push(`${dir}/${file}: ${rule.selectors.join(", ")}`);
      }
    }
  expect(pairs).toEqual([]);
});
