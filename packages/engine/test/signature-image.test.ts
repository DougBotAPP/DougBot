import { describe, expect, test } from "bun:test";
import { decodePngRgba, encodePngRgba, prepareSignatureImage, SIGNATURE_IMAGE_LIMITS } from "../src";
import { png } from "./office-fixtures";

/** A photo-like picture: a blue-ink wave on off-white paper with a soft shadow across it. */
function paperSignature(width = 420, height = 200): Uint8Array {
  return png(width, height, (x, y) => {
    const paper = 246 - Math.round((y / height) * 24) - Math.round((x / width) * 10);
    const wave = 104 + Math.round(26 * Math.sin((x - 70) / 26));
    const ink = x >= 70 && x <= 340 && Math.abs(y - wave) < 4;
    return ink ? [24, 38, 96, 255] : [paper, paper, paper, 255];
  });
}

/** A transparent PNG: dark ink on a clear ground. */
function transparentSignature(): Uint8Array {
  return png(300, 120, (x, y) => {
    const wave = 60 + Math.round(24 * Math.sin((x - 40) / 20));
    const ink = x >= 40 && x <= 250 && Math.abs(y - wave) < 3;
    return ink ? [22, 24, 29, 255] : [0, 0, 0, 0];
  });
}

function centerAlpha(pngBytes: Uint8Array) {
  const { width, height, data } = decodePngRgba(pngBytes);
  let solid = 0;
  let minX = width;
  let maxX = -1;
  let inkColor: [number, number, number] | null = null;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      if ((data[at + 3] as number) >= 200) {
        solid++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        inkColor ??= [data[at] as number, data[at + 1] as number, data[at + 2] as number];
      }
    }
  }
  return { width, height, data, solid, minX, maxX, inkColor };
}

describe("an uploaded signature picture (docs/adr/doug-0171-draw-to-sign.md)", () => {
  test("turns a photo of ink on paper into dark ink on transparent, cut to its bounds", async () => {
    const out = await prepareSignatureImage(paperSignature());
    const pic = centerAlpha(out);
    // The original has 420×200 of paper; only the signature and its small margin remain.
    expect(pic.width).toBeLessThan(320);
    expect(pic.width).toBeGreaterThan(240);
    expect(pic.height).toBeLessThan(100);
    expect(pic.height).toBeGreaterThan(40);
    expect(pic.solid).toBeGreaterThan(800);
    expect(pic.inkColor).toEqual([22, 24, 29]);
    // The corners of the cropped box are clear paper, not a dark block.
    expect([pic.data[3], pic.data[(pic.width - 1) * 4 + 3]]).toEqual([0, 0]);
    // A PNG the PDF stamper reads, within its size limits.
    expect(out.byteLength).toBeLessThan(2_000_000);
    expect(pic.width).toBeLessThanOrEqual(SIGNATURE_IMAGE_LIMITS.side);
  });

  test("reads a JPEG upload the same way", async () => {
    const jpeg = await new Bun.Image(paperSignature()).jpeg({ quality: 90 }).bytes();
    const out = await prepareSignatureImage(jpeg);
    const pic = centerAlpha(out);
    expect(pic.solid).toBeGreaterThan(700);
    expect(pic.inkColor).toEqual([22, 24, 29]);
  });

  test("keeps the ink of a transparent PNG", async () => {
    const out = await prepareSignatureImage(transparentSignature());
    const pic = centerAlpha(out);
    expect(pic.width).toBeLessThan(300);
    expect(pic.width).toBeGreaterThan(180);
    expect(pic.height).toBeLessThan(120);
    expect(pic.height).toBeGreaterThan(40);
    expect(pic.solid).toBeGreaterThan(600);
    expect([pic.data[3], pic.data[(pic.width - 1) * 4 + 3]]).toEqual([0, 0]);
  });

  test("refuses blank, unreadable and oversized pictures with the app's codes", async () => {
    const blank = png(160, 100, () => [252, 252, 250, 255]);
    await expect(prepareSignatureImage(blank)).rejects.toMatchObject({ code: "signature.bad_image" });
    await expect(prepareSignatureImage(new Uint8Array([1, 2, 3, 4]))).rejects.toMatchObject({
      code: "signature.bad_image",
    });
    const huge = new Uint8Array(SIGNATURE_IMAGE_LIMITS.bytes + 1);
    await expect(prepareSignatureImage(huge)).rejects.toMatchObject({ code: "signature.image_too_big" });
  });

  test("our PNG encoder and decoder round-trip pixels", () => {
    const rgba = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90, 0]);
    const encoded = encodePngRgba(3, 1, rgba);
    const back = decodePngRgba(encoded);
    expect(back.width).toBe(3);
    expect(back.height).toBe(1);
    expect(Array.from(back.data)).toEqual(Array.from(rgba));
  });
});
