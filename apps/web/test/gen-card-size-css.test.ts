import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The generated picture's card keeps its own size in a message (`GenCard`, ADR doug-0011 addendum 2026-12-08). The
 * message's `.artifact-cards > *` stretches a live block over the row, and the card, square while a picture is made,
 * grew to the message's width and taller than a short window ("GERANDO SUA IMAGEM" past the composer).
 */
const css = readFileSync(join(import.meta.dir, "../src/components/artifacts/gen-card.css"), "utf8");
const rule = (selector: string) => {
  const from = css.indexOf(`\n${selector} {`);
  expect(from).toBeGreaterThan(-1);
  return css.slice(from, css.indexOf("}", from));
};

test("in a message the card is as wide as itself, never the row's width", () => {
  expect(rule(".artifact-cards > .gen-card")).toContain("flex: none");
});

test("the card is never taller than half a short window, nor wider than its column", () => {
  const card = rule(".gen-card");
  expect(card).toMatch(/width: max\(264px, min\(384px, calc\(min\(400px, 50dvh\) \* var\(--gen-ratio\)\)\)\)/);
  expect(card).toContain("max-width: 100%");
});

test("the plain-type words under the Doug follow the scene's scale", () => {
  expect(rule(".gen-card__words")).toContain("var(--gen-scene, 1)");
});

test("a generated clip fills the frame through the wrapper, tile, tip, player and video", () => {
  const box = rule(".gen-card__video .ac-video__media");
  const group = css.slice(0, css.indexOf(box)).trimEnd().split("}").at(-1);
  for (const selector of [
    ".gen-card__video",
    ".gen-card__video > .artifact-tile",
    ".gen-card__video .artifact-tile__tip",
    ".gen-card__video .ac-video--tile",
  ])
    expect(group).toContain(`${selector},`);
  expect(box).toContain("width: 100%");
  expect(box).toContain("height: 100%");
  expect(box).toContain("border-radius: 0");
  expect(box).toContain("box-shadow: none");
});
