import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * `PressScale`'s `style` is the button from the outside. Alignment put there moves its press area, not what is inside,
 * so a button's words stayed at its top: it goes in `contentStyle`.
 */

const ROOT = join(import.meta.dir, "..");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".tsx") ? [path] : [];
  });

/** Each `<PressScale …>` opening tag, read to the `>` outside every brace. */
function tags(source: string) {
  const out: string[] = [];
  for (const m of source.matchAll(/<PressScale\b/g)) {
    let depth = 0;
    let i = m.index + m[0].length;
    for (; i < source.length; i++) {
      const c = source[i];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0 && source[i - 1] !== "=") break;
    }
    out.push(source.slice(m.index, i + 1));
  }
  return out;
}

/** What the tag's `style={…}` holds. */
function styleOf(tag: string) {
  const at = /\sstyle=\{/.exec(tag);
  if (!at) return "";
  let depth = 1;
  let i = at.index + at[0].length;
  for (; i < tag.length && depth; i++) depth += tag[i] === "{" ? 1 : tag[i] === "}" ? -1 : 0;
  return tag.slice(at.index + at[0].length, i - 1);
}

/** The body of `name: {…}` in the file's style sheet. */
const sheetEntry = (source: string, name: string) => new RegExp(`\\n  ${name}: \\{([^{}]*)\\}`).exec(source)?.[1] ?? "";

const ALIGNS = /\b(alignItems|justifyContent|flexDirection)\b/;

describe("a pressable's content", () => {
  test("is aligned inside its press area (contentStyle), never by the outer style", () => {
    const found = [join(ROOT, "src"), join(ROOT, "app")].flatMap(files).flatMap((path) => {
      const source = readFileSync(path, "utf8");
      return tags(source)
        .filter((tag) => !/\scontentStyle=/.test(tag))
        .flatMap((tag) => {
          const style = styleOf(tag);
          const names = [...style.matchAll(/styles\.(\w+)/g)].map((m) => m[1] as string);
          const text = [style, ...names.map((n) => sheetEntry(source, n))].join(" ");
          return ALIGNS.test(text) ? [`${relative(ROOT, path)}: ${names.join(", ")}`] : [];
        });
    });
    expect(found).toEqual([]);
  });

  test("the update card's Atualizar and Depois centre their words", () => {
    const hero = readFileSync(join(ROOT, "src/features/chats/UpdateHero.tsx"), "utf8");
    expect(hero.match(/contentStyle=\{styles\.btnIn\}/g)).toHaveLength(2);
    expect(sheetEntry(hero, "btnIn")).toContain('justifyContent: "center"');
  });
});
