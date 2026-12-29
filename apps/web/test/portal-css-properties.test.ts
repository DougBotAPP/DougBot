import { expect, test } from "bun:test";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { atRule, builtCss, declarations, topLevel } from "./built-css";

const values = (css: string, selector: string, key: string) =>
  declarations(css, selector)
    .filter(([name]) => name === key)
    .map(([, value]) => value.replace(/\s/g, "").replace(/\b0\./g, "."));
test("c9b801673c and 84ddad12e4 keep the portal title aligned with and without line-height units", async () => {
  const file = "src/pages/client-portal/client-portal.css";
  const selectors = [
    ".cp-mark--team + .cp-brand__words strong",
    ".cp-row > .cp-thumb:first-child + .cp-row__words strong",
  ];
  for (const css of [await Bun.file(`${import.meta.dir}/../${file}`).text(), await builtCss(file)]) {
    exhaust(product(selectors, [true, false]), ([selector, supported]) => {
      const sheet = supported ? atRule(css, "@supports (top: 1lh)") : topLevel(css);
      expect(values(sheet, selector, "margin-block-start")).toEqual([
        `calc(var(--cap-top)-${supported ? ".5lh" : "11px"})`,
      ]);
    });
  }
});
test("84ddad12e4 keeps keyboard focus distinct from selection on review notes", async () => {
  const css = await builtCss("src/components/video-review/review-comparison.css");
  const note = ".vr-compare__note";
  exhaust(product([true, false], [true, false]), ([keyboard, selected]) => {
    const outlines = values(css, note, "outline");
    if (selected) outlines.push(...values(css, `${note}[aria-pressed="true"]`, "outline"));
    outlines.push(...values(css, `${note}:focus-visible`, "outline"));
    if (keyboard) outlines.push(...values(css, `html:not([data-pointer]) ${note}:focus-visible`, "outline"));
    expect(outlines).toEqual([
      ...(selected ? ["2pxsolidvar(--agent)"] : []),
      ...(keyboard ? ["2pxsolidvar(--focus-color)"] : []),
    ]);
  });
});
