import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = join(import.meta.dir, "../../src");
const read = (path: string) => readFileSync(join(src, path), "utf8");

test("a screen that couldn't load never says so without the way to ask again", () => {
  const bare: string[] = [];
  for (const path of new Bun.Glob("features/**/*.tsx").scanSync(src))
    if (/\.isError\s*\?\s*\(?\s*(<View[^>]*>\s*)?<Note icon="x">\{t\("common\.loadFailed"\)\}/.test(read(path)))
      bare.push(path);
  expect(bare).toEqual([]);
});

test("a screen that broke keeps the error's own words behind Ver detalhes", () => {
  const screen = read("features/shared/ScreenError.tsx");
  expect(screen).toContain("{words && shown ? (");
  expect(screen).toContain("useState(false)");
});
