import { expect, test } from "bun:test";

// A message draws its own list numbers to the left of the words: three digits and more take their room from the words
// (`--ol-wide`), so a number never lands outside the bubble, over the face.

test("a message's long list numbers widen the indent instead of reaching left", async () => {
  const css = await Bun.file(new URL("../src/layout.css", import.meta.url)).text();
  expect(css).toContain("padding-left: calc(22px + var(--ol-wide, 0px));");
  expect(css).toContain("right: calc(100% - 15px - var(--ol-wide, 0px));");
  const markdown = await Bun.file(new URL("../src/lib/markdown.tsx", import.meta.url)).text();
  expect(markdown).toContain('"--ol-wide"');
});
