import { afterEach, expect, test } from "bun:test";
import { addLiveSticker } from "../src/agent/sticker-live";
import { addLiveBrain } from "../src/brain/live";
import { createBotBudget } from "../src/brand/bot-budget";
import { resetAvatarMotion, watchAvatarMotion, watchPortrait } from "../src/components/avatar-motion";
import { scheduleActiveBotMount } from "../src/components/BotVivo";
import { assign, joinBotBudget, resetBotBudget, seeBotFace } from "../src/components/bot-budget";
import { addLiveComputer } from "../src/computer/live";
import { switchTheme, THEME_SWITCHING_ATTR } from "../src/theme";
import { setupDom } from "../testing/dom";

setupDom();

const restore: (() => void)[] = [];
afterEach(() => {
  resetBotBudget();
  resetAvatarMotion();
  for (const undo of restore.reverse()) undo();
  restore.length = 0;
});
function replace(name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  restore.push(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  });
}
function frames() {
  let seq = 0;
  const pending = new Map<number, FrameRequestCallback>();
  replace("requestAnimationFrame", (fn: FrameRequestCallback) => {
    pending.set(++seq, fn);
    return seq;
  });
  replace("cancelAnimationFrame", (id: number) => pending.delete(id));
  return () => {
    const next = [...pending.values()];
    pending.clear();
    for (const fn of next) fn(1000);
    return next.length;
  };
}
function intersections() {
  let callback: (list: { target: Element; isIntersecting: boolean }[]) => void = () => {};
  replace(
    "IntersectionObserver",
    class {
      constructor(fn: typeof callback) {
        callback = fn;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  return (target: Element, isIntersecting: boolean) => callback([{ target, isIntersecting }]);
}

test("73afd40f0c: every theme change holds transitions for two frames, even in a burst", () => {
  const frame = frames();
  for (let count = 2; count < 10; count++) {
    const root = document.createElement("section");
    for (let i = 0; i < count; i++) {
      switchTheme(i % 2 ? "dark" : "light", root);
      frame();
      expect(root.hasAttribute(THEME_SWITCHING_ATTR)).toBe(true);
    }
    frame();
    expect(root.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false);
  }
});
test("an active avatar mounted by another mount gets a separate frame, in queue order", () => {
  const frame = frames();
  const calls: number[] = [];
  const mount = (i: number) => {
    calls.push(i);
    if (i < 15) scheduleActiveBotMount(() => mount(i + 1));
  };
  scheduleActiveBotMount(() => mount(0));
  let extra = 0;
  for (let i = 0; i < 16; i++) extra += frame() - 1;
  expect(frame()).toBe(0);
  expect(extra).toBe(0);
  expect(calls).toEqual(Array.from({ length: 16 }, (_, i) => i));
});
test("cancelling the same callback twice cannot cancel another registration", () => {
  const frame = frames();
  for (let n = 2; n <= 12; n++) {
    let count = 0;
    const fn = () => {
      count++;
    };
    const stops = Array.from({ length: n }, () => scheduleActiveBotMount(fn));
    stops[0]?.();
    stops[0]?.();
    for (let i = 0; i < n; i++) frame();
    expect(count).toBe(n - 1);
  }
});
test("replacement and repeated cleanup cannot evict the current visible face", () => {
  for (const reset of [false, true])
    for (const visible of [false, true]) {
      const budget = createBotBudget(() => ({ glassLimit: 1, aliveLimit: 2 }));
      const opts = { priority: 1, visible, onTier: () => {} };
      const old = budget.join("same", opts);
      budget.assign();
      if (reset) budget.reset();
      const current = budget.join("same", { ...opts, visible: true });
      old.setVisible(!visible);
      old.stop();
      old.stop();
      budget.assign();
      expect(current.tier).toBe("vidro");
      expect(budget.counts()).toEqual({ vidro: 1, chapado: 0, parado: 0, offscreen: 0 });
      current.stop();
    }
});
test("replacing a glass face with a hidden one promotes the next visible face automatically", async () => {
  for (let n = 1; n < 9; n++) {
    const budget = createBotBudget(() => ({ glassLimit: n, aliveLimit: n + 1 }));
    const join = (id: number, visible = true) => budget.join(id, { priority: 1, visible, onTier: () => {} });
    const joined = Array.from({ length: n + 1 }, (_, id) => join(id));
    await Promise.resolve();
    expect(joined.at(-1)?.tier).toBe("chapado");
    join(0, false);
    await Promise.resolve();
    expect(joined.at(-1)?.tier).toBe("vidro");
  }
});
test("a callback may unmount the next face without notifying it after cleanup", () => {
  for (let n = 2; n < 10; n++) {
    const budget = createBotBudget(() => ({ glassLimit: n, aliveLimit: n }));
    const calls: number[] = [];
    const handles = Array.from({ length: n }, (_, i) =>
      budget.join(i, {
        priority: 0,
        visible: true,
        onTier() {
          calls.push(i);
          handles[i + 1]?.stop();
        },
      }),
    );
    budget.assign();
    expect(calls).toEqual(Array.from({ length: n }, (_, i) => i).filter((i) => i % 2 === 0));
    budget.reset();
  }
});
test("a delayed cleanup never loses a new web budget registration on the same element", () => {
  intersections();
  for (let n = 1; n < 8; n++) {
    const el = document.createElement("span");
    const former = Array.from({ length: n }, () => joinBotBudget(el, 0, () => {}));
    const current = joinBotBudget(el, 1, () => {});
    for (const x of former) x.stop();
    seeBotFace(el, true);
    assign();
    expect(current.tier).toBe("vidro");
    current.stop();
  }
});
test("late observer entries after unmount never mark an unrelated element offscreen", () => {
  for (const portrait of [true, false]) {
    resetAvatarMotion();
    const show = intersections();
    const el = document.createElement("span");
    let active = 0;
    const stop = portrait
      ? watchPortrait(el, () => {
          active++;
          return () => {
            active--;
          };
        })
      : watchAvatarMotion(el);
    show(el, true);
    stop();
    stop();
    show(el, false);
    expect(active).toBe(0);
    expect(el.hasAttribute("data-offscreen")).toBe(false);
  }
});

const drivers = [
  ["brain", (canvas: HTMLCanvasElement) => addLiveBrain({ canvas, look: () => ({ kind: "codex", state: "working" }) })],
  [
    "computer",
    (canvas: HTMLCanvasElement) => addLiveComputer({ canvas, look: () => ({ kind: "mac", state: "online" }) }),
  ],
  [
    "sticker",
    (canvas: HTMLCanvasElement) =>
      addLiveSticker({ canvas, spec: () => ({ size: 48, look: {}, mood: "wave", seed: 1 }) }),
  ],
] as const;
for (const [kind, add] of drivers) {
  test(`${kind} reacts to motion changes and releases its last listener`, () => {
    const show = intersections();
    const frame = frames();
    const listeners = new Set<() => void>();
    const query = {
      matches: true,
      addEventListener: (_: string, cb: () => void) => listeners.add(cb),
      removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
    };
    replace("matchMedia", () => query);
    const canvas = document.createElement("canvas");
    let draws = 0;
    canvas.getContext = (() => {
      draws++;
      return null;
    }) as HTMLCanvasElement["getContext"];
    const stop = add(canvas);
    try {
      show(canvas, true);
      for (let i = 0; i < 5; i++) {
        query.matches = false;
        for (const fn of listeners) fn();
        const before = draws;
        query.matches = true;
        for (const fn of listeners) fn();
        expect(draws).toBe(before + 1);
        expect(frame()).toBe(0);
      }
    } finally {
      stop();
    }
    show(canvas, true);
    expect(listeners.size).toBe(0);
    expect(frame()).toBe(0);
  });
}
