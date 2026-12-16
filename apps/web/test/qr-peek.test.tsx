import { expect, test } from "bun:test";
import { QrCode } from "@dougbot/ui";
import { renderToStaticMarkup } from "react-dom/server";
import { decodeQrPixels } from "@/components/artifacts/QrPeek";

test("the browser fallback reads the app's own QR code without a native detector", async () => {
  const text = "https://example.org/cafe";
  const svg = renderToStaticMarkup(<QrCode text={text} label="QR" />);
  const scale = 5;
  const size = Number(svg.match(/viewBox="0 0 (\d+)/)?.[1]) * scale;
  const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
  expect(await decodeQrPixels(pixels, size, size)).toBeNull();
  for (const [, x, y] of svg.matchAll(/M(\d+) (\d+)h1/g)) {
    for (let dy = 0; dy < scale; dy++) {
      for (let dx = 0; dx < scale; dx++) {
        const pos = ((Number(y) * scale + dy) * size + Number(x) * scale + dx) * 4;
        pixels.fill(0, pos, pos + 3);
      }
    }
  }
  expect(await decodeQrPixels(pixels, size, size)).toBe(text);
});
