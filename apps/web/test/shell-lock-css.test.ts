import { expect, test } from "bun:test";
import { builtCss, declarations, topLevel } from "./built-css";

test("the workspace shell locks the viewport like an app without affecting scrollable public pages", async () => {
  const css = topLevel(await builtCss("src/styles.css"));
  for (const selector of ["html:has(.shell)", "html:has(.shell) body"]) {
    const decls = declarations(css, selector);
    expect(decls).toContainEqual(["overflow", "hidden"]);
    expect(decls).toContainEqual(["overscroll-behavior", "none"]);
  }
  const shell = declarations(css, ".shell");
  expect(shell).toContainEqual(["overflow", "hidden"]);
  expect(shell).toContainEqual(["overscroll-behavior", "none"]);
  expect(declarations(css, ".shell__main")).toContainEqual(["overscroll-behavior", "contain"]);
  expect(declarations(css, ".channel__messages")).toContainEqual(["overscroll-behavior", "contain"]);
});
