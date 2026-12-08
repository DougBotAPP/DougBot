import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/*
 * Outside the workspace the desktop app lays a fixed strip over the page's top (DesktopWindow.tsx `DesktopDragStrip`,
 * desktop.css `.titlebar-strip`): it drags the window and, on Windows, holds the minimize, maximize and close buttons.
 * Whatever such a page puts at its top must start under it, or the window's buttons cover it and take its clicks.
 * A page with a new top line outside `/org/` adds its class here and its rule in desktop.css.
 */
const TOP_LINES = [".auth__logo", ".auth__lang", ".onb__rail", ".frun__top"];

const css = readFileSync(path.join(import.meta.dir, "../src/desktop.css"), "utf8");

describe("pages outside the workspace clear the desktop drag strip", () => {
  for (const selector of TOP_LINES) {
    test(selector, () => {
      const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(
        ([, head]) => (head ?? "").includes("data-desktop") && (head ?? "").includes(selector),
      );
      expect(rules.some(([, , body]) => /(top|padding-top)\s*:[^;]*--titlebar-h/.test(body ?? ""))).toBe(true);
    });
  }
});
