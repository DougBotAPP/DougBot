import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/* What a self-made test of 20 December 2026 found in DEV (docs/adr/doug-0217-dev-area.md), held where a test's DOM
   has no layout to measure. */
const read = (file: string) =>
  readFileSync(join(import.meta.dir, "../src", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const page = read("pages/dev.css");
const side = read("components/dev/dev-sidebar.css");

test("the message's bar never stands on a name or on words: the first line gives it its room", () => {
  // Three buttons of 28 and 4 past them.
  expect(page).toMatch(/\.ac-msg__bubble-head \{\s*padding-right: 88px;/);
  expect(page).toMatch(/\.ac-msg__text:not\(:has\(> \.ac-msg__bubble-head\)\)\s*> \.md::before \{[^}]*float: right;/);
});

test("the list over the page stands on a solid ground on a phone", () => {
  const phone = side.slice(side.indexOf("@media (max-width: 760px)"));
  expect(phone).toMatch(/\.sidebar\.lab-side\.dev-side \{\s*background: var\(--vd-base\);/);
});
