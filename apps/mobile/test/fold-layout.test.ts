import { expect, test } from "bun:test";
import { compactSurface, coverAction, type Posture, panels } from "../src/features/chat/fold-layout";

const flat: Posture = { axis: "flat", start: 0, end: 0 };
const table: Posture = { axis: "table", start: 410, end: 414 };
test("no table by aspect ratio, manual or actual hinge only", () => {
  expect(panels("auto", flat, 390, 844, 1, 96, 32, false, 80).lower).toBe(0);
  expect(panels("table", flat, 390, 844, 1, 96, 32, false, 80).lower).toBe(414);
  const split = panels("auto", table, 390, 844, 1, 96, 32, false, 80);
  expect(split.lower).toBe(422);
  expect(844 - split.lower - split.gap).toBe(402);
});
test("keyboard, tall controls, short panes or an explicit choice take priority", () => {
  expect(panels("auto", table, 390, 844, 1, 96, 32, true, 80).lower).toBe(0);
  expect(panels("auto", table, 390, 844, 1, 96, 32, false, 380).lower).toBe(0);
  expect(panels("auto", table, 390, 844, 2, 112, 32, false, 80).lower).toBe(0);
  expect(panels("single", table, 390, 844, 1, 96, 32, false, 80).lower).toBe(0);
});
test("wide list needs space on both sides of the hinge", () => {
  expect(panels("auto", flat, 656, 844, 1, 96, 32, false, 80).rail).toBe(280);
  expect(panels("auto", flat, 655, 844, 1, 96, 32, false, 80).rail).toBe(0);
  expect(panels("auto", { axis: "book", start: 400, end: 412 }, 840, 844, 1, 96, 32, false, 80)).toEqual({
    rail: 392,
    gap: 28,
    lower: 0,
  });
  expect(panels("auto", { axis: "book", start: 500, end: 512 }, 840, 844, 1, 96, 32, false, 80).rail).toBe(0);
});

test("short displays only, not landscape or a keyboard", () => {
  expect(compactSurface(360, 340, 374)).toBe(true);
  expect(compactSurface(320, 300, 320)).toBe(true);
  expect(compactSurface(390, 390, 844)).toBe(false);
  expect(compactSurface(840, 390, 390)).toBe(false);
  expect(compactSurface(390, 844, 844)).toBe(false);
});

test("Flip tabletop preserves useful space with zoom, recovers after typing and ignores stale bounds", () => {
  const half: Posture = { axis: "table", start: 360, end: 360 };
  for (const typing of [false, true, false]) {
    expect(panels("auto", half, 320, 720, 1.5, 96, 48, typing, 128).lower).toBe(typing ? 0 : 352);
  }
  for (const wrong of [flat, { ...half, start: 0, end: 0 }, { ...half, end: 900 }]) {
    expect(panels("auto", wrong, 320, 720, 1, 96, 48, false, 80).lower).toBe(0);
    expect(panels("table", wrong, 320, 720, 1, 96, 48, false, 80).lower).toBe(352);
    expect(panels("table", wrong, 720, 320, 1, 96, 48, false, 80).lower).toBe(0);
  }
  expect(panels("table", { ...half, axis: "book" }, 320, 720, 1, 96, 48, false, 80).lower).toBe(0);
});

test("cover destination waits for unlock and opening and is dropped on logout or account / workspace change", () => {
  for (const route of ["/missions", "/activity"] as const) {
    const intent = { owner: "a", route };
    expect(coverAction(intent, "a", true, false)).toEqual({ keep: intent, open: null });
    expect(coverAction(intent, "a", false, true)).toEqual({ keep: intent, open: null });
    const take = coverAction(intent, "a", false, false);
    expect(take).toEqual({ keep: null, open: route });
    expect(coverAction(take.keep, "a", false, false).open).toBeNull();
    for (const owner of [null, "b"]) expect(coverAction(intent, owner, true, true)).toEqual({ keep: null, open: null });
  }
});

test("unavailable hinge sensors fall back without an open callback channel", async () => {
  const source = await Bun.file(
    import.meta.dir + "/../modules/doug-fold/android/src/main/java/app/dougbot/fold/DougFoldModule.kt",
  ).text();
  const hinge = source.slice(source.indexOf("private fun hinge("));
  expect(hinge.match(/return flowOf\(false\)/g)).toHaveLength(3);
  expect(hinge).toMatch(/!manager\.registerListener[^{}]+\{\s*close\(\)\s*return@callbackFlow/);
  expect(hinge).toContain("manager.unregisterListener(listener)");
});
