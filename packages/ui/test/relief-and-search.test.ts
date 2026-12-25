import { expect, test } from "bun:test";
import { join } from "node:path";

const STYLES = join(import.meta.dir, "../src/styles");
const read = (name: string) => Bun.file(join(STYLES, name)).text();

// The owner's pass of 5 December 2026: every plated button in relief, sinking while pressed.
test("plated buttons stand in relief and sink when pressed, in both themes", async () => {
  const css = await read("vidro.css");
  expect(css.match(/--vd-relief-out:/g)?.length).toBe(2);
  expect(css.match(/--vd-relief-press:/g)?.length).toBe(2);
  expect(css).toContain("box-shadow: var(--vd-pill-shadow), var(--vd-relief-out);");
  expect(css).toContain("box-shadow: var(--vd-green-shadow), var(--vd-relief-out);");
  expect(css).toMatch(
    /:active:not\(\s*:disabled,\s*\[aria-disabled="true"\]\s*\)\s*\)\s*\{\s*box-shadow: var\(--vd-relief-press\);/,
  );
});

// A page's search starts closed and opens in place; never on a phone or a stacked toolbar (a lone circle on a row).
test("a toolbar's search closes to a circle only where a pointer hovers and the toolbar is one row", async () => {
  const css = await read("components.css");
  const start = css.indexOf("@media (hover: hover) and (min-width: 761px) {");
  expect(start).toBeGreaterThan(-1);
  const block = css.slice(start, css.indexOf("prefers-reduced-motion: reduce", start));
  expect(block).toContain(".ac-toolbar:not([data-stack]) > .ac-toolbar__search");
  expect(block).toContain("width: var(--closed);");
  for (const open of [":hover", ":focus-within", "[data-filled]"]) expect(block).toContain(open);
  expect(block).not.toContain(":placeholder-shown");
  expect(css).toMatch(/@media \(hover: hover\) and \(min-width: 761px\) and \(prefers-reduced-motion: reduce\)/);
});
