import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// A scene's words, its shot and its words on screen start on one line (docs/adr/doug-0200-the-card-looks-like-the-chat.md):
// the time's button stands out of the row, since an empty item in it pushed the words 12 px past their screen text.
test("the time's button takes no place in its scene's row", () => {
  const css = readFileSync(join(import.meta.dir, "../src/components/blocks/spec-block.css"), "utf8");
  const rule = (of: string) => css.split(`\n${of} {`)[1]?.split("}")[0] ?? "";
  expect(rule(".sb-tl-jump")).toContain("position: absolute");
  expect(rule(".sb-tl-jump > .spec-block__time")).toContain("position: static");
});
