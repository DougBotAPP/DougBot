import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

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

/** Every rule's selector and body, nested at-rules opened. */
function rules(css: string): { selector: string; body: string }[] {
  const out: { selector: string; body: string }[] = [];
  const walk = (text: string) => {
    let head = "";
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === ";" || c === "}") head = "";
      else if (c !== "{") head += c;
      else {
        let depth = 1;
        let j = i + 1;
        for (; j < text.length && depth; j++) {
          if (text[j] === "{") depth++;
          else if (text[j] === "}") depth--;
        }
        const body = text.slice(i + 1, j - 1);
        const selector = head.trim().replace(/\s+/g, " ");
        if (selector.startsWith("@")) walk(body);
        else out.push({ selector, body });
        head = "";
        i = j - 1;
      }
    }
  };
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ""));
  return out;
}

/** A rule drawn for `select` elements alone (not an option, not a pseudo-element, not a reset shared with buttons). */
const selectsSelect = (selector: string) =>
  selector.split(",").every((part) => /(^|[\s>+~])select(\[[^\]]*\]|:[\w-]+(\([^)]*\))?)*$/.test(part.trim()));

describe("a native select drawn as a field", () => {
  test("draws no system arrow", () => {
    const offenders: string[] = [];
    for (const file of ROOTS.flatMap(cssFiles)) {
      for (const { selector, body } of rules(readFileSync(file, "utf8"))) {
        if (!selectsSelect(selector) || /:hover|:focus/.test(selector)) continue;
        if (!/(^|;|\s)(border|background)(-color)?\s*:/.test(body)) continue;
        if (/(^|;|\s)appearance\s*:\s*none/.test(body)) continue;
        offenders.push(`${file.split("/src/").pop()}: ${selector}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the check sees a bare one", () => {
    const [rule] = rules("@media (min-width: 1px) { .x select { border: 1px solid; } }");
    expect(rule && selectsSelect(rule.selector)).toBe(true);
    expect(selectsSelect(".x select option")).toBe(false);
  });
});
