import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SQUARE_LOGO, squareLogo, squareSide } from "../src/square-image";

const ICON = new Uint8Array(readFileSync(join(import.meta.dir, "../../../apps/mobile/assets/images/icon.png")));

const sizeOf = async (bytes: Uint8Array) => {
  const { width, height } = await new Bun.Image(bytes).metadata();
  return [width, height];
};

test("a wide logo is centre-cropped to a square, at most 512, as WebP", async () => {
  const wide = await new Bun.Image(ICON).resize(900, 300, { fit: "fill" }).png().bytes();
  const out = await squareLogo(wide);
  expect(out?.type).toBe("image/webp");
  expect(await sizeOf(out?.body as Uint8Array)).toEqual([300, 300]);
});

test("a big square gets smaller, a small one keeps its size", async () => {
  const big = await new Bun.Image(ICON).resize(1024, 1024, { fit: "fill" }).png().bytes();
  expect(await sizeOf((await squareLogo(big))?.body as Uint8Array)).toEqual([SQUARE_LOGO, SQUARE_LOGO]);
  const small = await new Bun.Image(ICON).resize(64, 64, { fit: "fill" }).png().bytes();
  expect(await sizeOf((await squareLogo(small))?.body as Uint8Array)).toEqual([64, 64]);
});

test("not an image: null, the caller keeps what came", async () => {
  expect(await squareLogo(new TextEncoder().encode("hello"))).toBeNull();
  expect(squareSide(2000, 700)).toBe(512);
  expect(squareSide(300, 900)).toBe(300);
});
