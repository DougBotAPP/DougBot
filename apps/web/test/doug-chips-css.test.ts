import { expect, test } from "bun:test";
import { atRule, builtCss, declarations, topLevel } from "./built-css";

/**
 * The chips of the company step (docs/adr/doug-0042-onboarding-curto.md) and the team cards' own `.tp-chip`: one height on the
 * row, the kit's 8 between them, and a target of the kit's 44 on touch without moving the desktop's picture.
 */
test("the company step's chips hold one height on the kit's grid, and a phone's target grows past them", async () => {
  const css = await builtCss("src/styles.css", "src/components/team-plan.css");
  const shipped = topLevel(css);
  const touch = atRule(css, "@media (pointer: coarse)");
  const last = (sheet: string, selector: string, property: string) =>
    declarations(sheet, selector)
      .filter(([p]) => p === property)
      .at(-1)?.[1];

  // A chip is 36 tall, one number for the plate and for what its target grows by; the desktop's plate never changes.
  expect(last(shipped, ".tp-chip", "--tp-chip-h")).toBe("36px");
  expect(last(shipped, ".tp-chip", "min-height")).toBe("var(--tp-chip-h)");
  expect(last(touch, ".tp-chip", "position")).toBe("relative");
  expect(last(touch, ".tp-chip::after", "content")).toBe('""');
  // Up and down only, as a small button's: two chips 8 apart never share a target.
  expect(last(touch, ".tp-chip::after", "inset")).toBe("calc((var(--tp-chip-h) - var(--touch-target)) / 2) 0");
});
