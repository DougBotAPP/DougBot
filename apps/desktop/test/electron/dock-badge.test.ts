/** The badge is a number everywhere: what waits on the person, else what is unread (WhatsApp's messages too). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DISC_RGBA, DISC_SIZE, discPixels, discText, label, resetDock } from "../../electron/main/dock";

beforeEach(resetDock);
afterEach(resetDock);

describe("the app's badge", () => {
  test("what waits first, else the unread, 99+ past 99, nothing at zero", () => {
    expect(label(0, 0)).toBeNull();
    expect(label(0, 4)).toBe("4");
    expect(label(2, 40)).toBe("2");
    expect(label(0, 120)).toBe("99+");
  });

  test("the taskbar's disc carries one digit, or 9+", () => {
    expect(["1", "9", "10", "99+"].map(discText)).toEqual(["1", "9", "9+", "9+"]);
  });

  test("the disc's number is drawn in white, inside the disc, apart for each number", () => {
    const at = (pixels: Buffer, x: number, y: number) => [
      ...pixels.subarray((y * DISC_SIZE + x) * 4, (y * DISC_SIZE + x) * 4 + 4),
    ];
    const drawn = new Set<string>();
    for (const text of ["1", "2", "3", "4", "5", "6", "7", "8", "9", "9+"]) {
      const pixels = discPixels(text);
      expect(at(pixels, 0, 0)).toEqual([0, 0, 0, 0]);
      expect(at(pixels, 16, 2)).toEqual([...DISC_RGBA]);
      let white = 0;
      for (let y = 0; y < DISC_SIZE; y += 1)
        for (let x = 0; x < DISC_SIZE; x += 1) {
          if (at(pixels, x, y).join() !== "255,255,255,255") continue;
          white += 1;
          expect((x - 15.5) ** 2 + (y - 15.5) ** 2).toBeLessThan(15 ** 2);
        }
      expect(white).toBeGreaterThan(60);
      drawn.add(pixels.toString("base64"));
    }
    expect(drawn.size).toBe(10);
  });
});
