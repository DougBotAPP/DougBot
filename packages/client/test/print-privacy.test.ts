import { describe, expect, test } from "bun:test";
import { clipArea, manualMask, pixels, printCandidate, printMasks } from "../src/lib/print-privacy";

describe("local print review", () => {
  test("works without an agent ID or a screenshot filename", () => {
    expect(printCandidate({ name: "image", type: "image/png" })).toBe(true);
    expect(printCandidate({ name: "IMG_1200.JPG", type: "application/octet-stream" })).toBe(true);
    expect(printCandidate({ name: "film.mp4", type: "video/mp4" })).toBe(false);
  });
  test("keeps coordinates, never recognized text, and leaves the testimonial alone", () => {
    const lines = [
      "Bia Martins",
      "Meu pedido f%48320",
      "Rua das Flores, 42",
      "Amei o bolo!",
      "bia@example.org",
      "(11) 99999-1234",
      "R$ 49",
    ].map((text, index) => ({ text, left: 0.19, top: index * 0.12 + 0.08, right: 0.87, bottom: index * 0.12 + 0.11 }));
    const masks = printMasks(lines, 0.5);
    expect(masks.map((area) => area.kind)).toEqual([
      "name",
      "avatar",
      "number",
      "address",
      "contact",
      "contact",
      "number",
    ]);
    expect(JSON.stringify(masks)).not.toContain("Bia");
    expect(masks[1]?.right).toBe(0.19);
  });
  test("clips edge taps and covers fractional pixels", () => {
    expect(manualMask(0.99, 1, 0.5)).toMatchObject({ right: 1, bottom: 1 });
    expect(clipArea({ left: 2, top: 0, right: 3, bottom: 1 })).toBeNull();
    expect(pixels({ left: 0.105, top: 0, right: 0.999, bottom: 0.201 }, 100, 100)).toMatchObject({
      left: 10,
      top: 0,
      wide: 90,
      tall: 21,
    });
  });
});
