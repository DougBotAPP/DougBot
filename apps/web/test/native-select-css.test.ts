import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { sourceRules } from "./built-css";

// A native `<select>` drawn as a field (a border or a ground of ours) draws its own arrow too, and the system puts it
// inside the padding, against the round end: the landing's language pill had its chevron touching the rim on a Mac.
// Such a select takes `appearance: none` and draws the kit Select's chevron itself, 12 from its end.

const ROOTS = [join(import.meta.dir, "../src"), join(import.meta.dir, "../../../packages/ui/src")];

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : cssFiles(path);
    return name.endsWith(".css") ? [path] : [];
  });
}

/** A rule drawn for `select` elements alone (not an option, not a pseudo-element, not a reset shared with buttons). */
const selectsSelect = (selectors: string[]) =>
  selectors.every((part) => /(^|[\s>+~])select(\[[^\]]*\]|:[\w-]+(\([^)]*\))?)*$/.test(part.trim()));

describe("a native select drawn as a field", () => {
  test("draws no system arrow", () => {
    const offenders: string[] = [];
    for (const file of ROOTS.flatMap(cssFiles)) {
      for (const { selectors, declarations } of sourceRules(readFileSync(file, "utf8"))) {
        if (!selectsSelect(selectors) || selectors.some((s) => /:hover|:focus/.test(s))) continue;
        if (!declarations.some(([p]) => /^(border|background)(-color)?$/.test(p))) continue;
        if (declarations.some(([p, v]) => p === "appearance" && /^none\b/.test(v))) continue;
        offenders.push(`${file.split("/src/").pop()}: ${selectors.join(", ")}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the check sees a bare one", () => {
    const [rule] = sourceRules("@media (min-width: 1px) { .x select { border: 1px solid; } }");
    expect(rule && selectsSelect(rule.selectors)).toBe(true);
    expect(selectsSelect([".x select option"])).toBe(false);
  });
});
