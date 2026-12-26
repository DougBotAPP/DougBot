import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { addLiveBrain, drawLiveBrain, liveBrainCount } from "../src/brain/live";
import { BRAIN_KINDS, BRAIN_STATES, type BrainPortraitState, drawBrain } from "../src/brain/portrait.js";
import { switchTheme } from "../src/theme";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

describe("brain portrait proxy safety & idle loop gating", () => {
  test("drawBrain never touches putImageData/createImageData on a strict Proxy context", () => {
    const allowed = new Set(["fillStyle", "fillRect", "clearRect"]);
    const strictCtx = new Proxy(
      { fillStyle: "" },
      {
        get(target, prop) {
          if (!allowed.has(String(prop))) throw new Error(`unexpected ctx access: ${String(prop)}`);
          if (prop === "fillStyle") return target.fillStyle;
          return () => {};
        },
        set(target, prop, value) {
          if (prop !== "fillStyle") throw new Error(`unexpected ctx write: ${String(prop)}`);
          target.fillStyle = value;
          return true;
        },
      },
    );
    for (const kind of BRAIN_KINDS) {
      for (const state of BRAIN_STATES) {
        expect(() => drawBrain(strictCtx as never, kind, state, { dark: false, t: 1.2 })).not.toThrow();
        expect(() => drawBrain(strictCtx as never, kind, state, { dark: true, t: 1.2 })).not.toThrow();
      }
    }
  });

  test("all-off portraits draw once, schedule zero animation timers, redraw on theme change, and wake when state leaves off", async () => {
    const origSet = globalThis.setTimeout;
    const origClear = globalThis.clearTimeout;
    const origIO = globalThis.IntersectionObserver;
    const scheduled = new Map<number, { fn: () => void; ms: number }>();
    let nextId = 1;
    let contextReads = 0;
    let fillCalls = 0;

    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = nextId++;
      scheduled.set(id, { fn, ms: ms ?? 0 });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      scheduled.delete(id as unknown as number);
    }) as typeof clearTimeout;
    // Simulate a visible viewport intersection immediately on observe().
    globalThis.IntersectionObserver = class {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.cb(
          [{ target, isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;

    try {
      let state: BrainPortraitState = "off";
      const canvas = document.createElement("canvas");
      canvas.getContext = (() => {
        contextReads++;
        return {
          fillStyle: "",
          fillRect() {
            fillCalls++;
          },
          clearRect() {},
        };
      }) as unknown as HTMLCanvasElement["getContext"];
      document.body.append(canvas);

      const live = { canvas, look: () => ({ kind: "claude_code" as const, state }) };
      cleanups.push(addLiveBrain(live));

      // Initial static frame drawn, zero 90ms animation timers armed while off even when visible
      expect(liveBrainCount()).toBe(1);
      expect(contextReads).toBe(1);
      expect(fillCalls).toBeGreaterThan(100);
      expect([...scheduled.values()].filter((t) => t.ms === 90)).toHaveLength(0);

      // Theme change invalidates ctx/isDark cache and repaints even while off
      const readsBeforeTheme = contextReads;
      const fillsBeforeTheme = fillCalls;
      switchTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
      await Promise.resolve();
      expect(contextReads).toBeGreaterThan(readsBeforeTheme);
      expect(fillCalls).toBeGreaterThan(fillsBeforeTheme);
      expect([...scheduled.values()].filter((t) => t.ms === 90)).toHaveLength(0);

      // Transitioning to idle via drawLiveBrain wakes the 90ms loop and reuses cached ctx
      const readsBeforeWake = contextReads;
      state = "idle";
      drawLiveBrain(live);
      expect(contextReads).toBe(readsBeforeWake);
      expect([...scheduled.values()].filter((t) => t.ms === 90)).toHaveLength(1);

      // Transitioning back to off stops the 90ms loop immediately
      state = "off";
      drawLiveBrain(live);
      expect([...scheduled.values()].filter((t) => t.ms === 90)).toHaveLength(0);
    } finally {
      globalThis.setTimeout = origSet;
      globalThis.clearTimeout = origClear;
      globalThis.IntersectionObserver = origIO;
    }
  });
});
