import { expect, test } from "bun:test";
// The command line's logo lives in the MIT setup package, which can't import the drawer: it keeps a copy.
import { LOGO_MARK } from "../../setup/src/term";
import { DOUG_OUTLINE_PATH } from "../src/brand/doug-outline";

/** The head's path (M, C, H, V, absolute, on the drawer's 120 frame) as a polygon, its curves in short steps. */
function outline(path: string): [number, number][] {
  const words = path.match(/[MCHVZ]|-?\d*\.?\d+/g) ?? [];
  const pts: [number, number][] = [];
  let [x, y] = [0, 0];
  let i = 0;
  const num = () => Number(words[i++]);
  while (i < words.length) {
    const c = words[i++];
    if (c === "M") {
      [x, y] = [num(), num()];
      pts.push([x, y]);
    } else if (c === "H") {
      x = num();
      pts.push([x, y]);
    } else if (c === "V") {
      y = num();
      pts.push([x, y]);
    } else if (c === "C") {
      const [x1, y1, x2, y2, x3, y3] = [num(), num(), num(), num(), num(), num()];
      for (let k = 1; k <= 24; k++) {
        const t = k / 24;
        const m = 1 - t;
        pts.push([
          m * m * m * x + 3 * m * m * t * x1 + 3 * m * t * t * x2 + t * t * t * x3,
          m * m * m * y + 3 * m * m * t * y1 + 3 * m * t * t * y2 + t * t * t * y3,
        ]);
      }
      [x, y] = [x3, y3];
    }
  }
  return pts;
}

test("the command line's logo is the Doug's head: the drawer's path and eyes on a 12×12 grid", () => {
  const pts = outline(DOUG_OUTLINE_PATH);
  const inside = (px: number, py: number) => {
    let r = false;
    for (let a = 0, b = pts.length - 1; a < pts.length; b = a++) {
      const [ax, ay] = pts[a] as [number, number];
      const [bx, by] = pts[b] as [number, number];
      if (ay > py !== by > py && px < ((bx - ax) * (py - ay)) / (by - ay) + ax) r = !r;
    }
    return r;
  };
  // His eyes at rest: two upright pills, 11 by 20.8, around x 46.6 and 73.2, y 69.6.
  const eye = (px: number, py: number) =>
    [46.6, 73.2].some((cx) => {
      const dy = Math.max(0, Math.abs(py - 69.6) - (20.8 / 2 - 5.5));
      return (px - cx) ** 2 + dy ** 2 <= 5.5 ** 2;
    });
  // The head's height (y 20.9 to 102) fills the grid, its width centered on x 60; six samples a side per cell.
  const n = 12;
  const side = 81.1 / n;
  const left = 60 - (n / 2) * side;
  const grid = Array.from({ length: n }, (_, gy) =>
    Array.from({ length: n }, (_, gx) => {
      let body = 0;
      let eyes = 0;
      for (let a = 0; a < 6; a++)
        for (let b = 0; b < 6; b++) {
          const px = left + (gx + (a + 0.5) / 6) * side;
          const py = 20.9 + (gy + (b + 0.5) / 6) * side;
          if (inside(px, py)) {
            body++;
            if (eye(px, py)) eyes++;
          }
        }
      if (body < 18) return ".";
      if (eyes > 14.4) return "w";
      // Lighter at the top, a checkerboard between neighboring tones.
      return String(Math.max(0, Math.min(4, 4 - Math.floor((gy * 5) / n) - ((gx + gy) % 2 ? 0 : 1))));
    }).join(""),
  );
  expect(LOGO_MARK).toEqual(grid);
});
