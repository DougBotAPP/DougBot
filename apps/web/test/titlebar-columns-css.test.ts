import { expect, test } from "bun:test";

const sheet = (path: string) => Bun.file(new URL(`../src/${path}`, import.meta.url).pathname).text();
/** The declarations of every top-level rule whose selector list ends with `selector {`, one after another. */
const rule = (css: string, selector: string) =>
  css
    .split(`\n${selector} {`)
    .slice(1)
    .map((after) => after.split("}")[0])
    .join("");

// The desktop app's title bar is a grid of three columns (DesktopTitleBar.tsx). The lab's shape hides the search, the
// middle one, while the conversations are open (lab.css); a part placed by order would then slide one column over and
// Windows' minimize, maximize and close buttons would stand in the middle of the window. Each part names its column.
test("the title bar's parts keep their columns when the search is hidden", async () => {
  const css = await sheet("desktop.css");
  expect(rule(css, ".titlebar")).toContain("grid-template-columns:");
  expect(rule(css, ".titlebar__start")).toContain("grid-column: 1;");
  expect(rule(css, ".titlebar__search")).toContain("grid-column: 2;");
  expect(rule(css, ".titlebar__end")).toContain("grid-column: 3;");
  const lab = await sheet("lab.css");
  expect(lab).toContain(":is(.titlebar__workspace, .titlebar__search) {\n  display: none;");
});
