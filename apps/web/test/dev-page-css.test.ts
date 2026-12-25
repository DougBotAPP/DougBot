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

test("a service's name is never broken inside: with no room beside it, its button takes the line under", () => {
  const home = read("components/dev/dev-home.css");
  const card = home.slice(home.indexOf(".dev-link {"), home.indexOf(".dev-link > .ac-btn"));
  expect(card).toMatch(/\.dev-link \{[^}]*flex-wrap: wrap;/);
  expect(card).not.toMatch(/overflow-wrap|word-break|min-width: 0/);
  // Three side by side only where a logo, "Cloudflare" and "Reconectar" fit one line each.
  const three = home.indexOf("repeat(3, minmax(0, 1fr))");
  expect(home.lastIndexOf("@container dev-home (min-width: 740px)", three)).toBe(home.lastIndexOf("@container", three));
});
