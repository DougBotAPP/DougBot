import { describe, expect, test } from "bun:test";
import { agent, blur, coverage, DOTTED_CHAT, edges, Picture, WORDMARK } from "../scripts/pixel-art";

describe("pixel-art optimized rasterizers", () => {
  test("renders happy agent, wordmark coverage, blur, and valid PNG with CRC-32", () => {
    const pic = new Picture(200, 140, 1);
    agent(pic, 10, 10, 64, true);
    agent(pic, 90, 10, 48, false);
    const e = edges(WORDMARK.agentes, 0.25, 16, 120);
    const cov = coverage(e, 200, 140);
    const blurred = blur(cov, 200, 140, 3);
    const dots = coverage(edges(DOTTED_CHAT.d, 0.2, 115, 120), 200, 140);

    let covSum = 0;
    let blurSum = 0;
    for (let i = 0; i < cov.length; i++) {
      covSum += cov[i] as number;
      blurSum += blurred[i] as number;
    }
    expect(covSum).toBeGreaterThan(100);
    expect(Math.abs(blurSum - covSum)).toBeLessThan(1e-6);
    expect(dots.some((v) => v > 0)).toBe(true);

    const pngBytes = pic.png();
    expect(pngBytes.subarray(0, 8)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    // Verify IHDR chunk CRC matches Bun.hash.crc32
    const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
    expect(view.getUint32(8)).toBe(13);
    expect(view.getUint32(29)).toBe(Bun.hash.crc32(pngBytes.subarray(12, 29)));
  });

  test("handles empty edges and zero-radius blur cleanly", () => {
    const empty = coverage([], 20, 20);
    expect(empty.every((v) => v === 0)).toBe(true);
    const src = new Float64Array([0, 1, 0, 0.5]);
    expect(blur(src, 2, 2, 0)).toEqual(src);
  });
});
