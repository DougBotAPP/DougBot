import { expect, test } from "bun:test";
import {
  cropBoxFor,
  rightAltDown,
  screenRefFromHit,
  sourceForDisplay,
  windowsHoldDown,
} from "../../electron/main/screen-hit";

// Enumerate the pixels fully inside the selection, without using the cropper's rounding formula.
function pixels(origin: number, length: number, span: number, count: number) {
  return Array.from({ length: count }, (_, n) => n).filter(
    (n) => n * span >= origin * count && (n + 1) * span <= (origin + length) * count,
  );
}

test("983d3f2597: a crop includes exactly the selected pixels, even across a monitor edge", () => {
  for (const scale of [1, 1.25, 1.5, 2]) {
    const image = { width: 20 * scale, height: 12 * scale };
    for (const display of [
      { x: -20, y: -12 },
      { x: 0, y: 0 },
      { x: 1920, y: -120 },
    ]) {
      const bounds = { ...display, width: 20, height: 12 };
      for (const x of [-21, -8, -0.5, 0, 0.25, 3, 10, 19, 20, 33]) {
        for (const y of [-12, -3, 0, 1.5, 7, 11, 12]) {
          for (const size of [0.25, 1, 3, 8, 12, 24]) {
            const rect = { x: x + display.x, y: y + display.y, width: size, height: size };
            const X = pixels(x, size, bounds.width, image.width);
            const Y = pixels(y, size, bounds.height, image.height);
            const expected =
              X[0] !== undefined && Y[0] !== undefined ? { x: X[0], y: Y[0], width: X.length, height: Y.length } : null;
            expect(cropBoxFor(rect, bounds, image)).toEqual(expected);
          }
        }
      }
    }
  }
});

test("983d3f2597: invalid dimensions and coordinates cannot select a fallback pixel", () => {
  const box = { x: 0, y: 0, width: 20, height: 10 };
  for (const key of ["x", "y", "width", "height"]) {
    const size = key === "width" || key === "height";
    for (const bad of [NaN, Infinity, -Infinity, ...(size ? [0, -10] : [])]) {
      const invalid = { ...box, [key]: bad };
      expect(cropBoxFor(invalid, box, box)).toBeNull();
      expect(cropBoxFor(box, invalid, box)).toBeNull();
      if (size) expect(cropBoxFor(box, box, invalid)).toBeNull();
    }
  }
});

const caps = {
  app: 120,
  bundleId: 200,
  windowTitle: 300,
  label: 300,
  role: 80,
  text: 8000,
  selection: 4000,
  surroundingText: 8000,
};
const rect = { x: -1, y: 2, width: 60, height: 32 };
test("687497144c 2378254117: every screen field arrives with a whole last character", () => {
  for (const field of Object.keys(caps) as (keyof typeof caps)[]) {
    for (const room of [0, 1, 2, 3]) {
      const head = "é".repeat(caps[field] - room);
      const hit = { rect, app: "Calendar", [field]: `${head}📅` };
      const sent = screenRefFromHit(hit);
      expect(sent[field]).toBe(head + (room >= 2 ? "📅" : ""));
      expect(sent.rect).toEqual(rect);
    }
  }
});

test("bfc2c4b195: native screen text cannot leave a NUL or a lone surrogate in a pin", () => {
  for (const field of Object.keys(caps) as (keyof typeof caps)[]) {
    for (const invalid of ["\0", "\ud800", "\udfff"]) {
      const item = { app: "Calendar", [field]: `A${invalid}📅B`, rect };
      expect(screenRefFromHit(item)[field]).toBe("A📅B");
    }
  }
});

test("983d3f2597: screen order and unnamed sources cannot redirect a selection to another monitor", () => {
  const unknown = { display_id: "" };
  const wanted = { display_id: "20" };
  const other = { display_id: "10" };
  for (const count of [1, 2, 3]) {
    expect(sourceForDisplay([unknown], 20, count)).toBe(count === 1 ? unknown : undefined);
    for (const list of [[], [other], [other, unknown], [unknown, other], [wanted, wanted]]) {
      expect(sourceForDisplay(list, 20, count)).toBeUndefined();
    }
    for (const list of [[wanted], [wanted, other], [other, wanted], [unknown, wanted, other]]) {
      expect(sourceForDisplay(list, 20, count)).toBe(wanted);
    }
  }
});

test("c01addfa5d 4f5e6fd60b: only the high bit holds Right Alt, and AltGr stays with the app", () => {
  for (let word = 0; word <= 0xffff; word++) {
    const signed = word >= 0x8000 ? word - 0x10000 : word;
    const read = (key: number) => (key === 0xa5 ? signed : 0);
    expect(rightAltDown(read)).toBe(signed < 0);
    expect(windowsHoldDown(read, "RightAlt")).toBe(signed < 0);
    expect(windowsHoldDown((key) => (key === 0x11 ? -32768 : read(key)), "RightAlt")).toBe(false);
  }
});
