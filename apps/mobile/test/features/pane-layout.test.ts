import { describe, expect, test } from "bun:test";
import {
  columnsIn,
  DETAIL_MIN,
  duoOf,
  formOf,
  LIST_MAX,
  LIST_MIN,
  RAIL_WIDTH,
  shellOf,
} from "../../src/ui/pane-layout";

const at = (width: number, height: number, more: Partial<Parameters<typeof shellOf>[0]> = {}) =>
  shellOf({
    os: "ios",
    pad: true,
    width,
    height,
    left: 0,
    right: 0,
    fontScale: 1,
    chats: true,
    spread: false,
    listHidden: false,
    ...more,
  });

describe("each device its own layout (docs/adr/doug-0237-big-screens.md)", () => {
  test("the form follows the device and the room it has", () => {
    // iPads, whole and split.
    expect(formOf("ios", true, 1194, 834)).toBe("ipad");
    expect(formOf("ios", true, 744, 1133)).toBe("ipad");
    expect(formOf("ios", true, 507, 1133)).toBe("phone");
    // An iPhone Duo: open and lying, open and upright, folded.
    expect(formOf("ios", false, 951, 669)).toBe("duo");
    expect(formOf("ios", false, 669, 951)).toBe("phone");
    expect(formOf("ios", false, 466, 678)).toBe("phone");
    // An iPhone, lying too, and any Android.
    expect(formOf("ios", false, 393, 852)).toBe("phone");
    expect(formOf("ios", false, 956, 440)).toBe("phone");
    expect(formOf("android", false, 1200, 800)).toBe("phone");
    expect(formOf("ios", true, Number.NaN, 834)).toBe("phone");
  });

  test("an iPad keeps the conversations beside the page only in Conversas, and only where both fit", () => {
    for (const [w, h] of [
      [1376, 1032],
      [1194, 834],
      [1024, 768],
      [834, 1194],
      [744, 1133],
    ] as const) {
      const shell = at(w, h);
      expect(shell.rail).toBe(RAIL_WIDTH);
      expect(shell.rail + shell.column + shell.page).toBe(w);
      expect(shell.listFits).toBe(true);
      expect(shell.column).toBeGreaterThanOrEqual(LIST_MIN);
      expect(shell.column).toBeLessThanOrEqual(LIST_MAX);
      expect(shell.page).toBeGreaterThanOrEqual(DETAIL_MIN);
      expect(at(w, h, { chats: false })).toMatchObject({ column: 0, page: w - RAIL_WIDTH, listFits: false });
      expect(at(w, h, { listHidden: true })).toMatchObject({ column: 0, page: w - RAIL_WIDTH, listFits: true });
    }
    // Half an iPad: the page alone beside the rail.
    expect(at(600, 834)).toMatchObject({ form: "ipad", column: 0, listFits: false });
  });

  test("an iPhone Duo open is a book: two even pages, or one across both", () => {
    const book = at(951, 669, { pad: false });
    expect(book).toMatchObject({ form: "duo", rail: 0, column: 475, page: 476 });
    expect(at(951, 669, { pad: false, chats: false }).column).toBe(475);
    expect(at(951, 669, { pad: false, spread: true })).toMatchObject({ column: 0, page: 951 });
    // On an iPad it puts the list away, with no button to bring it back over a board.
    expect(at(1194, 834, { spread: true })).toMatchObject({ column: 0, listFits: false });
    expect(at(951, 669, { pad: false, listHidden: true }).column).toBe(475);
  });

  test("cards stand in even columns, so none lies across the fold", () => {
    expect(columnsIn(358, 190, 12)).toBe(1);
    expect(columnsIn(600, 190, 12)).toBe(2);
    expect(columnsIn(911, 190, 12)).toBe(4);
    expect(columnsIn(700, 190, 12)).toBe(2);
    expect(columnsIn(Number.NaN, 190, 12)).toBe(1);
  });
});

test("an iPhone Duo turns only while it is open", () => {
  expect(duoOf("ios", false, 669, 951)).toBe(true);
  expect(duoOf("ios", false, 951, 669)).toBe(true);
  expect(duoOf("ios", false, 466, 678)).toBe(true);
  // The widest and the squarest of the others.
  expect(duoOf("ios", false, 440, 956)).toBe(false);
  expect(duoOf("ios", false, 375, 667)).toBe(false);
  expect(duoOf("ios", true, 834, 1194)).toBe(false);
  expect(duoOf("android", false, 700, 900)).toBe(false);
});
