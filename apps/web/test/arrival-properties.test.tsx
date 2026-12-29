import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { array, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useArrivals } from "../src/hooks/useArrivals";

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  cleanup();
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
});
const tick = (ms: number) =>
  act(() => {
    jest.advanceTimersByTime(ms);
  });
const row = (id: string, updatedAt = "0") => ({ id, updatedAt });

test("a widget expires on time even when another widget arrives or the grid is reordered", () => {
  const { result, rerender } = renderHook(
    (ids: string[]) =>
      useArrivals(
        ids.map((id) => row(id)),
        "board",
        600,
      ),
    { initialProps: ["a"] },
  );
  rerender(["a", "b"]);
  tick(300);
  rerender(["c", "b", "a"]);
  tick(300);
  expect(result.current.fresh.has("b")).toBe(false);
  expect(result.current.fresh.has("c")).toBe(true);
  tick(300);
  expect(result.current.fresh.size).toBe(0);
});

test("merges renew only their own pulse, even during the arrival glow", () => {
  const { result, rerender } = renderHook(
    (items: ReturnType<typeof row>[]) => useArrivals(items, "inbox", 2400, true, 800),
    { initialProps: [row("a")] },
  );
  rerender([row("a", "1"), row("b")]);
  tick(400);
  rerender([row("a", "2"), row("b", "1")]);
  tick(400);
  expect(result.current.pulse.has("a")).toBe(true);
  expect(result.current.pulse.has("b")).toBe(true);
  tick(400);
  expect(result.current.pulse.size).toBe(0);
  expect(result.current.fresh.has("b")).toBe(true);
  tick(1200);
  expect(result.current.fresh.size).toBe(0);
});

test("identifiers are opaque, and the first real snapshot after a scope change is quiet", () => {
  for (const delay of [600, 2400]) {
    const { result, rerender, unmount } = renderHook(
      ({ ids, scope, ready }) =>
        useArrivals(
          ids.map((id) => row(id)),
          scope,
          delay,
          ready,
          delay === 600 ? 0 : 800,
        ),
      { initialProps: { ids: ["x", "y"], scope: "a", ready: true } },
    );
    rerender({ ids: ["x,y"], scope: "a", ready: true });
    expect(result.current.fresh.has("x,y")).toBe(true);
    rerender({ ids: ["x,y"], scope: "b", ready: false });
    expect(result.current.fresh.size).toBe(0);
    rerender({ ids: ["z"], scope: "b", ready: true });
    expect(result.current.fresh.size).toBe(0);
    unmount();
  }
});

test("every arrival and edit lasts until its own latest deadline across bursts, removals and reorders", () => {
  const change = record({
    ids: array(pick(["a", "b", ",", "__proto__", "a,b"]), { max: 7 }),
    delta: pick([0, 1, 399, 600, 799, 800, 2400]),
    version: int(0, 3),
  });
  forAll(
    array(change, { min: 2, max: 20 }),
    (steps) => {
      const { result, rerender, unmount } = renderHook(
        (rows: ReturnType<typeof row>[]) => useArrivals(rows, "inbox", 2400, true, 800),
        { initialProps: [] as ReturnType<typeof row>[] },
      );
      const deadlines = [new Map<string, number>(), new Map<string, number>()] as const;
      let prior = new Map<string, number>();
      let time = 0;
      try {
        for (const { ids, delta, version } of steps) {
          if (delta) tick(delta);
          time += delta;
          const now = new Map(ids.map((id) => [id, version]));
          for (const [id, v] of now) {
            if (!prior.has(id)) deadlines[0].set(id, time + 2400);
            else if (prior.get(id) !== v) deadlines[1].set(id, time + 800);
          }
          prior = now;
          rerender([...now.keys()].map((id) => row(id, String(version))));
          for (const [i, active] of [result.current.fresh, result.current.pulse].entries()) {
            const due = [...(deadlines[i] ?? [])].filter(([, at]) => at > time).map(([id]) => id);
            expect([...active.keys()].sort()).toEqual(due.sort());
          }
        }
      } finally {
        unmount();
      }
    },
    { runs: 80 },
  );
});
