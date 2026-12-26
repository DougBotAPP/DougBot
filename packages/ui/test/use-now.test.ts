import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { useNow } from "../src/hooks/useNow";
import { watchSight } from "../src/sight";

let stopSight: (() => void) | null = null;

afterEach(() => {
  cleanup();
  stopSight?.();
  stopSight = null;
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
  document.hasFocus = () => true;
});

function ClockProbe({
  every,
  onRead,
}: {
  every: number | false | ((now: number) => number | false);
  onRead?: (n: number) => void;
}) {
  const now = useNow(every);
  onRead?.(now);
  return createElement("span", { "data-now": String(now) }, String(now));
}

describe("useNow shared cadence clock", () => {
  test("many subscribers at the same cadence share one interval and leave zero timers on unmount", () => {
    const origSet = globalThis.setInterval;
    const origClear = globalThis.clearInterval;
    const active = new Map<number, () => void>();
    let nextId = 1;
    let sets = 0;

    globalThis.setInterval = ((fn: () => void) => {
      sets++;
      const id = nextId++;
      active.set(id, fn);
      return id as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      active.delete(id as unknown as number);
    }) as typeof clearInterval;

    try {
      const seen: number[] = [];
      const { unmount } = render(
        createElement(
          "div",
          null,
          ...Array.from({ length: 20 }, (_, i) =>
            createElement(ClockProbe, { key: i, every: 5_000, onRead: (n) => seen.push(n) }),
          ),
        ),
      );
      expect(sets).toBe(1);
      expect(active.size).toBe(1);

      unmount();
      expect(active.size).toBe(0);
    } finally {
      globalThis.setInterval = origSet;
      globalThis.clearInterval = origClear;
    }
  });

  test("pauses when sight goes hidden/away and wakes with a fresh timestamp on return", () => {
    const origSet = globalThis.setInterval;
    const origClear = globalThis.clearInterval;
    const origNow = Date.now;
    let fakeTime = 1_700_000_000_000;
    const active = new Map<number, () => void>();
    let nextId = 1;

    Date.now = () => fakeTime;
    globalThis.setInterval = ((fn: () => void) => {
      const id = nextId++;
      active.set(id, fn);
      return id as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      active.delete(id as unknown as number);
    }) as typeof clearInterval;

    try {
      stopSight = watchSight(60_000);
      const { container, unmount } = render(createElement(ClockProbe, { every: 1_000 }));
      const read = () => Number(container.querySelector("span")?.getAttribute("data-now"));
      expect(read()).toBe(fakeTime);
      expect(active.size).toBe(1);

      // Tick once while visible
      fakeTime += 1_000;
      act(() => {
        for (const fn of active.values()) fn();
      });
      expect(read()).toBe(fakeTime);

      // Go hidden -> interval stops
      Object.defineProperty(document, "hidden", { value: true, configurable: true });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(active.size).toBe(0);

      // Return visible after 10s -> interval restarts and timestamp refreshes once
      fakeTime += 10_000;
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(active.size).toBe(1);
      expect(read()).toBe(fakeTime);

      unmount();
      expect(active.size).toBe(0);
    } finally {
      Date.now = origNow;
      globalThis.setInterval = origSet;
      globalThis.clearInterval = origClear;
    }
  });

  test("dynamic cadence stops cleanly when the predicate returns false", () => {
    const origSet = globalThis.setInterval;
    const origClear = globalThis.clearInterval;
    const origNow = Date.now;
    let fakeTime = 1_700_000_000_000;
    const endAt = fakeTime + 2_000;
    const active = new Map<number, () => void>();
    let nextId = 1;

    Date.now = () => fakeTime;
    globalThis.setInterval = ((fn: () => void) => {
      const id = nextId++;
      active.set(id, fn);
      return id as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      active.delete(id as unknown as number);
    }) as typeof clearInterval;

    try {
      const { container, unmount } = render(
        createElement(ClockProbe, { every: (now) => (now < endAt ? 1_000 : false) }),
      );
      expect(active.size).toBe(1);

      fakeTime = endAt;
      act(() => {
        for (const fn of active.values()) fn();
      });
      expect(Number(container.querySelector("span")?.getAttribute("data-now"))).toBe(endAt);
      expect(active.size).toBe(0);
      unmount();
    } finally {
      Date.now = origNow;
      globalThis.setInterval = origSet;
      globalThis.clearInterval = origClear;
    }
  });
});
