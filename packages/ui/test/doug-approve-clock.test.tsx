import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, render } from "@testing-library/react";
import { DougApprove, DougNap, DougPeek, DougSearch, DougSide, sceneNext } from "../src/components/DougScenes";
import { BLINK_MS, idleBlink } from "../src/motion/doug-face";
import {
  APPROVE,
  approveFrame,
  NAP,
  napFrame,
  nextBlinkIn,
  SIDE,
  searchFrame,
  sideFrame,
} from "../src/motion/doug-scenes";

/*
 * A pending approval card stands a Doug on its edge (`DougApprove decided="waiting"`). Twelve of them at once froze a
 * good computer: each ran its own requestAnimationFrame clock at 60 fps forever, painting a still head between blinks.
 * Risen, he now sleeps on a timer until the next blink, and asks for nothing off screen or in a hidden tab.
 */

describe("the waiting Doug's frames", () => {
  test("nextBlinkIn agrees with idleBlink: nothing moves until it says, and it is 0 while he blinks", () => {
    for (const seed of [11, 7, 4]) {
      for (let ms = 0; ms < 30_000; ms += 37) {
        const wait = nextBlinkIn(ms, seed);
        if (wait === 0) continue;
        // Up to the moment it names, the eyes are open: the frame painted at `ms` stays right.
        for (let u = ms; u < ms + wait - 1; u += 5) expect(idleBlink(u, seed)).toBe(0);
        // And the blink does come then (within one blink's length).
        let came = false;
        for (let u = ms + wait; u <= ms + wait + BLINK_MS; u += 5) if (idleBlink(u, seed) > 0) came = true;
        expect(came).toBe(true);
      }
    }
  });

  test("waiting: moving while he rises, then still between blinks; decided, never still", () => {
    expect(approveFrame(100, null, false).still).toBe(0);
    const risen = Array.from({ length: 200 }, (_, i) => approveFrame(APPROVE.rise + 50 + i * 40, null, false).still);
    expect(risen.filter((s) => s > 500).length).toBeGreaterThan(120);
    expect(approveFrame(5000, 4000, true, true).still).toBe(0);
    expect(approveFrame(5000, 4000, false).still).toBe(0);
  });

  test("the clock's rule: over stops, a long still sleeps, a short one or a moving frame asks for the next", () => {
    expect(sceneNext(true, false)).toBe("stop");
    expect(sceneNext(false, true)).toBe("stop");
    expect(sceneNext(false, false)).toBe("frame");
    expect(sceneNext(0, false)).toBe("frame");
    expect(sceneNext(5, false)).toBe("frame");
    expect(sceneNext(2400, false)).toBe(2400);
  });
});

const CARDS = Array.from({ length: 12 }, (_, i) => `card-${i}`);

describe("DougApprove's clock (a pending card at rest)", () => {
  let now = 0;
  let frames: { id: number; cb: FrameRequestCallback }[] = [];
  let timers: { id: number; at: number; cb: () => void }[] = [];
  let asked = 0;
  let nextId = 1;
  let observers: { cb: (e: { isIntersecting: boolean }[]) => void }[] = [];
  const undo: (() => void)[] = [];

  const swap = <K extends string>(target: Record<K, unknown>, key: K, value: unknown) => {
    const was = target[key];
    target[key] = value;
    undo.push(() => {
      target[key] = was;
    });
  };

  beforeEach(() => {
    now = 0;
    frames = [];
    timers = [];
    asked = 0;
    observers = [];
    const g = globalThis as unknown as Record<string, unknown>;
    swap(g, "matchMedia", (query: string) => ({ matches: false, media: query }));
    swap(g, "requestAnimationFrame", (cb: FrameRequestCallback) => {
      asked++;
      const id = nextId++;
      frames.push({ id, cb });
      return id;
    });
    swap(g, "cancelAnimationFrame", (id: number) => {
      frames = frames.filter((f) => f.id !== id);
    });
    swap(g, "setTimeout", (cb: () => void, ms = 0) => {
      const id = nextId++;
      timers.push({ id, at: now + ms, cb });
      return id;
    });
    swap(g, "clearTimeout", (id: number) => {
      timers = timers.filter((t) => t.id !== id);
    });
    swap(
      g,
      "IntersectionObserver",
      class {
        constructor(public cb: (e: { isIntersecting: boolean }[]) => void) {
          observers.push(this);
        }
        observe() {}
        disconnect() {}
      },
    );
    const spy = spyOn(performance, "now").mockImplementation(() => now);
    undo.push(() => spy.mockRestore());
  });

  afterEach(() => {
    cleanup();
    while (undo.length) undo.pop()?.();
  });

  /** Runs the page's time to `until` ms: frames every 16 ms while any is asked for, else the next timer. */
  const runTo = (until: number) => {
    while (now < until) {
      if (frames.length) {
        now += 16;
        const due = frames;
        frames = [];
        for (const f of due) f.cb(now);
      } else if (timers.length) {
        timers.sort((a, b) => a.at - b.at);
        const t = timers.shift();
        if (!t || t.at > until) {
          if (t) timers.unshift(t);
          now = until;
          break;
        }
        now = Math.max(now, t.at);
        t.cb();
      } else {
        now = until;
      }
    }
  };

  test("risen, twelve waiting cards ask for a few frames per blink, not sixty a second", () => {
    render(
      <div>
        {CARDS.map((id) => (
          <DougApprove key={id} decided="waiting" />
        ))}
      </div>,
    );
    runTo(APPROVE.rise + 100);
    const afterRise = asked;
    runTo(APPROVE.rise + 100 + 20_000);
    const perCardPerSecond = (asked - afterRise) / 12 / 20;
    // The old clock asked ~60 per card per second; blinks every 2.6–5.4 s take ~10 frames each.
    expect(perCardPerSecond).toBeLessThan(8);
    // Between blinks nothing is pending but a timer per card.
    expect(timers.length + frames.length).toBeLessThanOrEqual(12);
  });

  test("off screen or in a hidden tab it asks for nothing, and comes back when seen", () => {
    render(<DougApprove decided="waiting" />);
    runTo(100);
    act(() => {
      for (const o of observers) o.cb([{ isIntersecting: false }]);
    });
    expect(frames.length + timers.length).toBe(0);
    act(() => {
      for (const o of observers) o.cb([{ isIntersecting: true }]);
    });
    expect(frames.length + timers.length).toBe(1);

    const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    undo.push(() => {
      if (hidden) Object.defineProperty(document, "hidden", hidden);
      else delete (document as unknown as { hidden?: boolean }).hidden;
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(frames.length + timers.length).toBe(0);
    runTo(10_000);
    expect(frames.length + timers.length).toBe(0);
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(frames.length + timers.length).toBe(1);
  });

  test("a decision while he sleeps paints at once and runs to the end", () => {
    const { rerender } = render(<DougApprove decided="waiting" />);
    runTo(APPROVE.rise + 1000);
    rerender(<DougApprove decided="approved" celebrate />);
    // Woken: the decided frames follow on the frame clock until he has sunk.
    expect(frames.length).toBe(1);
    runTo(APPROVE.rise + 1000 + APPROVE.stay + APPROVE.sink + 400);
    expect(frames.length + timers.length).toBe(0);
  });

  test("DougSide and awake DougNap sleep between blinks once settled instead of spinning at 60 fps", () => {
    expect(sideFrame(100).still).toBe(0);
    const sideStills = Array.from({ length: 120 }, (_, i) => sideFrame(SIDE.surprised + 50 + i * 40).still);
    expect(sideStills.filter((s) => s > 500).length).toBeGreaterThan(70);

    expect(napFrame(100, null).still).toBe(0);
    expect(napFrame(NAP.happyTo + 500, Number.NEGATIVE_INFINITY).still).toBeGreaterThanOrEqual(0);
    const napStills = Array.from({ length: 120 }, (_, i) => napFrame(NAP.happyTo + 100 + i * 40, 0).still);
    expect(napStills.filter((s) => s > 500).length).toBeGreaterThan(70);

    render(
      <>
        <DougSide />
        <DougNap awake />
      </>,
    );
    runTo(SIDE.surprised + 200);
    const before = asked;
    runTo(SIDE.surprised + 10_200);
    // Two scenes over 10 s would be ~1200 frames at 60 fps; sleeping between blinks asks for < 120.
    expect(asked - before).toBeLessThan(120);
  });

  test("DougPeek stops its clock while asleep and caches getBoundingClientRect across mouse-tracking frames", () => {
    const { container } = render(<DougPeek />);
    const svg = container.querySelector("svg") as SVGSVGElement;
    let rectReads = 0;
    svg.getBoundingClientRect = () => {
      rectReads++;
      return { left: 10, top: 20, width: 120, height: 66, right: 130, bottom: 86, x: 10, y: 20, toJSON: () => ({}) };
    };
    // Initial mount settles asleep and stops asking for frames.
    runTo(200);
    expect(frames.length + timers.length).toBe(0);

    // Moving the pointer wakes it; tracking across many frames only reads the rect once.
    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 60, clientY: 40 }));
    });
    expect(frames.length).toBe(1);
    runTo(1500);
    expect(rectReads).toBe(1);
  });

  test("DougSearch sleeps between discrete look steps and scenes pause when data-window-hidden is set", () => {
    expect(searchFrame(100).still).toBeGreaterThan(0);
    expect(searchFrame(2250).still).toBe(0);
    render(<DougSearch />);
    runTo(10_000);
    // 10 s would be ~625 frames at 60 fps; sleeping outside the shrug uses far fewer.
    expect(asked).toBeLessThan(200);

    document.documentElement.setAttribute("data-window-hidden", "");
    try {
      cleanup();
      render(<DougApprove decided="waiting" />);
      expect(frames.length + timers.length).toBe(0);
    } finally {
      document.documentElement.removeAttribute("data-window-hidden");
    }
  });
});
