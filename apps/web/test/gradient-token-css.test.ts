import { expect, test } from "bun:test";
import path from "node:path";
import { Glob } from "bun";

/*
 * ui-polish rule 85: a token that holds a gradient in some theme (the glass's `--lab-lens-hover-bg`) is an image, never
 * a colour. Put where a colour goes (inside another gradient, in `background-color`, in `color-mix`) the whole
 * declaration is invalid where it is a gradient and the property quietly falls back to nothing: the held row of the
 * lab's list (part-drag.ts) drew see-through that way. Every stylesheet of the web app and the kit is swept.
 */

const ROOT = path.join(import.meta.dir, "../../..");
const bare = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));

async function sheets() {
  const out: { file: string; css: string }[] = [];
  for (const dir of ["apps/web/src", "packages/ui/src"])
    for await (const file of new Glob("**/*.css").scan(path.join(ROOT, dir)))
      out.push({ file: `${dir}/${file}`, css: bare(await Bun.file(path.join(ROOT, dir, file)).text()) });
  return out;
}

test("a token that is a gradient anywhere is never used where a colour goes", async () => {
  const all = await sheets();
  const gradients = new Set<string>();
  for (const { css } of all)
    for (const m of css.matchAll(/(--[\w-]+)\s*:\s*(?:repeating-)?(?:linear|radial|conic)-gradient\(/g))
      if (m[1]) gradients.add(m[1]);
  expect(gradients.has("--lab-lens-hover-bg")).toBe(true);
  const wrong: string[] = [];
  for (const { file, css } of all) {
    const lineOf = (i: number) => css.slice(0, i).split("\n").length;
    // What a colour goes in: the arguments of a gradient or of `color-mix()`, and `background-color`'s value.
    const places: { at: number; text: string }[] = [];
    for (const m of css.matchAll(/(?:(?:repeating-)?(?:linear|radial|conic)-gradient|color-mix)\(/g)) {
      const from = (m.index ?? 0) + m[0].length;
      let depth = 1;
      let i = from;
      while (i < css.length && depth > 0) {
        if (css[i] === "(") depth++;
        if (css[i] === ")") depth--;
        i++;
      }
      places.push({ at: m.index ?? 0, text: css.slice(from, i - 1) });
    }
    for (const m of css.matchAll(/background-color\s*:([^;{}]*)/g)) places.push({ at: m.index ?? 0, text: m[1] ?? "" });
    for (const { at, text } of places)
      for (const v of text.matchAll(/var\((--[\w-]+)/g))
        if (v[1] && gradients.has(v[1])) wrong.push(`${file}:${lineOf(at)} ${v[1]}`);
  }
  expect(wrong).toEqual([]);
});
