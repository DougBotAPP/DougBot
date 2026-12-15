import { expect, test } from "bun:test";
import { gaussian } from "../src/lib/print-image";

test("the Gaussian changes RGB pixels symmetrically in both axes without a CSS overlay", () => {
  const data = new Uint8ClampedArray(13 * 13 * 4);
  for (let index = 0; index < data.length; index += 4) {
    data[index + 1] = 60;
    data[index + 3] = 255;
  }
  const middle = (6 * 13 + 6) * 4;
  data[middle] = 255;
  gaussian(data, 13, 13, 1.5);
  expect(data[middle]).toBeLessThan(255);
  expect(data[middle + 4]).toBeGreaterThan(0);
  expect(data[middle + 4]).toEqual(data[middle - 4]);
  expect(data[middle + 4]).toEqual(data[middle + 13 * 4]);
  expect(data[middle + 4]).toBeGreaterThan(data[middle + 8] ?? 0);
  expect(data[1]).toBe(60);
  expect(data[middle + 3]).toBe(255);
});
