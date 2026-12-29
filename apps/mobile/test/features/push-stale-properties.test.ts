import { expect, test } from "bun:test";
import {
  countsDropped,
  dismissPresented,
  matchingPresentedIds,
  presentedHere,
  stalePushBatches,
} from "../../src/features/push/stale-logic";

test("the same notice ID on two servers and multiple accounts dismisses only this place's delivered pushes", () => {
  const box = "https://box.example",
    cloud = "https://cloud.example";
  const places = [box, `${box}#second`, cloud];
  const accounts = Object.fromEntries(places.map((p, i) => [p, { id: i === 1 ? "two" : "one", name: "", email: "" }]));
  const shown = places.map((p, i) => ({
    request: {
      identifier: String(i),
      content: { data: { server: p.split("#")[0], user: accounts[p]?.id, notificationId: "shared" } },
    },
  }));
  const legacy = { request: { identifier: "legacy", content: { data: { notificationId: "old" } } } };
  for (const [i, current] of places.entries())
    for (const reverse of [false, true]) {
      const all = [...shown, legacy, { request: { identifier: "empty", content: {} } }];
      const here = presentedHere(reverse ? all.reverse() : all, current, places, accounts);
      expect(matchingPresentedIds(here, new Set(["shared"]))).toEqual([String(i)]);
      expect(matchingPresentedIds(here, new Set(["old"]))).toEqual(["legacy"]);
      expect(matchingPresentedIds(here, new Set(["other"]))).toEqual([]);
    }
});

test("stale lookups preserve first occurrence and obey the route limit for every valid batch size", () => {
  const ids = Array.from({ length: 219 }, (_, i) => String(i));
  for (let size = 1; size <= 100; size++) {
    const parts = stalePushBatches(["", ...ids, "", ...ids], size);
    expect(parts.flat()).toEqual(ids);
    expect(parts.length).toBe(Math.ceil(ids.length / size));
    expect(parts.every((batch) => batch.length > 0 && batch.length <= size)).toBe(true);
  }
  for (const size of [-1, 0, 0.5, NaN, Infinity, 101]) expect(() => stalePushBatches(ids, size)).toThrow(RangeError);
});

test("a decrease in either counter triggers a sweep even when the other counter rises", () => {
  for (let i = 0; i < 256; i++) {
    const before = { unread: i & 3, waiting: (i >> 2) & 3 };
    const after = { unread: (i >> 4) & 3, waiting: i >> 6 };
    expect(countsDropped(before, after)).toBe(!(after.unread >= before.unread && after.waiting >= before.waiting));
  }
});

test("switching place or account during a tray read or a stale lookup stops every subsequent step", async () => {
  const box = "https://box.example";
  const ids = Array.from({ length: 202 }, (_, i) => String(i));
  for (const change of ["user", "server"])
    for (const at of [0, 1, 2, 3, 4])
      for (const direct of [true, false]) {
        let place = box,
          user = "one",
          step = 0;
        const advance = () => {
          if (step++ !== at) return;
          if (change === "user") user = "other";
          else place = "https://other.example";
        };
        const dismissed: string[] = [];
        const tray = {
          placeKey: () => place,
          placeAccounts: () => ({ [box]: { id: user, name: "", email: "" } }),
          signedInServers: () => [place],
          shown: async () => {
            advance();
            return ids.map((identifier) => ({
              request: { identifier, content: { data: { notificationId: identifier } } },
            }));
          },
          dismiss: async (id: string) => {
            dismissed.push(id);
          },
        };
        await dismissPresented(
          tray,
          direct
            ? { ids }
            : {
                lookup: async (batch) => {
                  advance();
                  return batch;
                },
              },
        );
        const steps = direct ? 1 : 4;
        expect(step).toBe(Math.min(at + 1, steps));
        expect(dismissed).toEqual(at < steps ? [] : ids);
      }
});
