import { describe, expect, test } from "bun:test";
import { exhaust } from "../../../packages/ui/testing/property";
import { islandShape, topKindOf } from "../src/features/island/shape";

// The phones' top safe insets, in points: what `useSafeAreaInsets().top` reads on each.
const PHONES = [
  { name: "iPhone SE", os: "ios", top: 20, kind: "plain" },
  { name: "iPhone 11", os: "ios", top: 48, kind: "plain" },
  { name: "iPhone 13 Pro Max", os: "ios", top: 47, kind: "plain" },
  { name: "iPhone 14", os: "ios", top: 47, kind: "plain" },
  { name: "iPhone 14 Pro", os: "ios", top: 59, kind: "plain" },
  { name: "iPhone 15 Pro Max", os: "ios", top: 59, kind: "plain" },
  { name: "iPhone 16 Pro", os: "ios", top: 62, kind: "plain" },
  { name: "Android with a punch hole", os: "android", top: 48, kind: "plain" },
  { name: "Android with a tall status bar", os: "android", top: 64, kind: "plain" },
] as const;

describe("the notice island on each phone", () => {
  for (const phone of PHONES) {
    // Every phone drops it from under the status bar: the camera's island is as wide as another app's Live Activity
    // makes it (shape.ts, `topKindOf`).
    const camera = false;
    test(`${phone.name}: under the status bar, never parked over the screen's bar`, () => {
      const kind = topKindOf(phone.os, phone.top);
      expect(kind).toBe(phone.kind);
      for (const branded of [false, true]) {
        const rest = branded ? "brand" : "none";
        // A request waiting on me: a small island only beside the camera's island; elsewhere back to rest.
        expect(islandShape({ kind, lead: true, open: false, small: true, branded })).toBe(camera ? "small" : rest);
        // A notice arriving still shows its pill, and a tap still opens it, on every phone.
        expect(islandShape({ kind, lead: true, open: false, small: false, branded })).toBe("pill");
        expect(islandShape({ kind, lead: true, open: true, small: true, branded })).toBe("open");
        expect(islandShape({ kind, lead: false, open: false, small: false, branded })).toBe(rest);
      }
    });
  }
});

test("23b4a3457d, 71f15f5583: no inset reserves the status bar for a waiting request", () => {
  for (const os of ["ios", "android", "web"])
    exhaust(
      Array.from({ length: 257 }, (_, i) => i / 2),
      (top) => {
        const kind = topKindOf(os, top);
        expect(kind).toBe("plain");
        for (const branded of [true, false]) {
          const lead = { kind, branded, lead: true, small: true };
          expect(islandShape({ ...lead, open: false })).toBe(branded ? "brand" : "none");
          expect(islandShape({ ...lead, open: true })).toBe("open");
        }
      },
    );
});
