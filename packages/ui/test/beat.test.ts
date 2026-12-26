import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { BEAT_MS, installBeat, keepToBeat, SHORTEST_LOOP_MS, stepsOf } from "../src/motion/beat";
import { setupDom } from "../testing/dom";

setupDom();

/** An animation as the browser hands it over: its timing, when it began, on what. */
function loop(timing: Partial<EffectTiming> = {}, over: Record<string, unknown> = {}) {
  const now: Record<string, unknown> = { duration: 1600, iterations: Number.POSITIVE_INFINITY, easing: "linear" };
  Object.assign(now, timing);
  const animation = {
    animationName: "pulse",
    startTime: 1234 as number | null,
    effect: {
      pseudoElement: null,
      getTiming: () => ({ ...now }),
      updateTiming: (t: OptionalEffectTiming) => void Object.assign(now, t),
    },
    ...over,
  };
  return { animation: animation as unknown as Animation, now };
}

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  document.body.innerHTML = "";
  Reflect.deleteProperty(document, "getAnimations");
});

describe("one beat for every endless loop (doug-0223)", () => {
  test("an endless loop moves ten times a second, on the page's clock", () => {
    const { animation, now } = loop();
    expect(keepToBeat(animation)).toBe(true);
    expect(now.easing).toBe("steps(16)");
    expect(now.duration).toBe(1600);
    expect((animation.startTime as number) % BEAT_MS).toBe(0);
  });

  test("the period and the stagger of loops stay on the grid across turns", () => {
    for (const delay of [160, 320, -160]) {
      const { animation, now } = loop({ duration: 1150, delay });
      expect(keepToBeat(animation)).toBe(true);
      expect(now.duration).toBe(1200);
      expect(now.delay).toBe(Math.round(delay / BEAT_MS) * BEAT_MS);
      expect(now.easing).toBe("steps(12)");
    }
  });

  test("one low-frequency step per typing dot keeps the three lights in sequence", () => {
    for (const delay of [0, -800, -400]) {
      const { animation, now } = loop({ duration: 1200, delay }, { animationName: "calm-typing-dot", startTime: 1480 });
      expect(keepToBeat(animation)).toBe(true);
      expect(now).toMatchObject({ duration: 1200, delay, easing: "steps(3)", iterations: Number.POSITIVE_INFINITY });
      expect(animation.startTime).toBe(1200);
    }
  });

  test("the initial work accents stop after one turn at the same low rate", () => {
    for (const animationName of [
      "db-corpo",
      "db-bolha",
      "vd-step-beat",
      "vd-now-pulse",
      "ac-pixstop-breathe",
      "calm-typing-hop",
    ]) {
      const { animation, now } = loop({ iterations: 1 }, { animationName });
      expect(keepToBeat(animation)).toBe(true);
      expect(now).toMatchObject({ iterations: 1, easing: "steps(16)" });
    }
  });

  test("two loops that began apart step at the same instants", () => {
    const starts = [1001, 1099, 5250].map((startTime) => {
      const { animation } = loop({}, { startTime });
      keepToBeat(animation);
      return (animation.startTime as number) % BEAT_MS;
    });
    expect(new Set(starts)).toEqual(new Set([0]));
  });

  test("what plays once, a shake and a loop already in steps stay as they are", () => {
    for (const timing of [{ iterations: 1 }, { duration: SHORTEST_LOOP_MS - 1 }, { easing: "steps(2)" }]) {
      const { animation, now } = loop(timing);
      expect(keepToBeat(animation)).toBe(false);
      expect(now.easing).toBe(timing.easing ?? "linear");
      expect(animation.startTime).toBe(1234);
    }
  });

  test("a loop paused as it starts keeps its place", () => {
    const { animation } = loop({}, { startTime: null });
    expect(keepToBeat(animation)).toBe(true);
    expect(animation.startTime).toBeNull();
  });

  test("the loops running and the ones to come are held, each on its own element or ::before", () => {
    const running = loop();
    document.getAnimations = () => [running.animation];
    stop = installBeat(document);
    expect(running.now.easing).toBe("steps(16)");

    const dot = document.body.appendChild(document.createElement("i"));
    const own = loop({ duration: 1200 });
    const before = loop({ duration: 1200 });
    (before.animation.effect as unknown as { pseudoElement: string }).pseudoElement = "::before";
    dot.getAnimations = ((o?: GetAnimationsOptions) =>
      o?.subtree ? [own.animation, before.animation] : [own.animation]) as typeof dot.getAnimations;
    const start = (pseudoElement: string) =>
      dot.dispatchEvent(
        Object.assign(new Event("animationstart", { bubbles: true }), { animationName: "pulse", pseudoElement }),
      );
    start("::before");
    expect([own.now.easing, before.now.easing]).toEqual(["linear", "steps(12)"]);
    start("");
    expect(own.now.easing).toBe("steps(12)");
  });

  test("a turn is never fewer than two steps", () => {
    expect(stepsOf(120)).toBe(2);
    expect(stepsOf(6400)).toBe(64);
  });
});

describe("a robot at rest draws nothing (doug-0223)", () => {
  test("its breath only plays once when hovered", () => {
    const css = readFileSync(new URL("../src/styles/doug.css", import.meta.url), "utf8");
    expect(css.match(/animation: db-respira/g)).toHaveLength(1);
    expect(css).not.toMatch(/animation: db-respira [^;]*infinite/);
    expect(css).toMatch(/\[data-estado="ok"\]:hover > \.ac-bot[^{]*\{[^}]*animation: db-respira [^;]* 1;/);
  });
});
