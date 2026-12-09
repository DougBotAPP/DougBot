import { describe, expect, test } from "bun:test";
import {
  array,
  type Command,
  commands,
  forAll,
  int,
  map,
  nat,
  oneOf,
  record,
  runCommands,
} from "../../../packages/ui/testing/prop";
import { windowOverflows, windowStart } from "../src/chat/timeline-window";

/*
 * The conversation's window of mounted rows (`chat/timeline-window.ts`). The bug it fixed: while the list glided down
 * to a new message, rows arriving at the end pushed the first mounted row out, the browser corrected the scroll
 * mid-animation and Chromium on a Mac painted the list jumping back up with the new message blank for a few frames.
 * Before that, a linked message or the "Novas" divider above the window had to stay mounted with rows before it.
 *
 * As properties, over any sequence of arrivals, scrolls up, links and trims:
 * - while it isn't trimmed, the first mounted row never moves forward (monotonic under appends);
 * - a focused row (a linked message, the divider) is always mounted, with the rows before it it asked for;
 * - a trim at rest converges: exactly the limit's rows (or all of them), and nothing overflows after it.
 */

interface Focus {
  index: number;
  before: number;
}

/** What the page holds: the keys, the first mounted one, and where the window starts now. */
interface Real {
  keys: string[];
  kept: string | null;
  start: number;
  next: number;
  limit: number;
  focus: Focus[];
}

/** What must stay true about it, kept beside the real thing. */
interface Model {
  /** The first mounted key while the window isn't set again, null after a trim or on open. */
  firstKey: string | null;
}

const LIMIT = 12;

function recompute(real: Real) {
  real.start = windowStart({ keys: real.keys, limit: real.limit, kept: real.kept, focus: real.focus });
  real.kept = real.keys[real.start] ?? null;
}

function assertBasics(real: Real) {
  const len = real.keys.length;
  expect(real.start).toBeGreaterThanOrEqual(0);
  // Never later than a window at rest would start: it only ever reaches back.
  expect(real.start).toBeLessThanOrEqual(Math.max(0, len - real.limit));
  expect(windowOverflows(len, real.start, real.limit)).toBe(len - real.start > real.limit);
  for (const f of real.focus) {
    if (f.index < 0 || f.index >= len) continue;
    expect(real.start).toBeLessThanOrEqual(f.index);
  }
}

const append = map(
  int(1, 6),
  (n): Command<Model, Real> => ({
    label: `append(${n})`,
    run(model, real) {
      const before = real.kept;
      for (let i = 0; i < n; i++) real.keys.push(`k${real.next++}`);
      recompute(real);
      assertBasics(real);
      if (model.firstKey !== null && before !== null) {
        // The first mounted row is the same one or an older one: arrivals never push it out.
        expect(real.keys.indexOf(real.kept ?? "")).toBeLessThanOrEqual(real.keys.indexOf(before));
      }
      model.firstKey = real.kept;
    },
  }),
);

const scrollUp = map(
  int(1, 10),
  (n): Command<Model, Real> => ({
    label: `scrollUp(${n})`,
    run(model, real) {
      // Older rows mounted as the person reaches the top: the kept key moves back.
      const at = Math.max(0, real.start - n);
      real.kept = real.keys[at] ?? null;
      recompute(real);
      assertBasics(real);
      expect(real.start).toBeLessThanOrEqual(at);
      model.firstKey = real.kept;
    },
  }),
);

const link = map(
  record({ back: nat(60), before: int(0, 10) }),
  ({ back, before }): Command<Model, Real> => ({
    label: `focus(back ${back}, before ${before})`,
    run(model, real) {
      const index = real.keys.length === 0 ? -1 : Math.max(0, real.keys.length - 1 - back);
      real.focus = [{ index, before }];
      recompute(real);
      assertBasics(real);
      if (index >= 0) {
        expect(real.start).toBeLessThanOrEqual(index);
        // A focus that had to reach back keeps its rows before it.
        if (index < Math.max(0, real.keys.length - real.limit))
          expect(real.start).toBeLessThanOrEqual(Math.max(0, index - before));
      }
      model.firstKey = real.kept;
    },
  }),
);

const unfocus: Command<Model, Real> = {
  label: "unfocus",
  run(model, real) {
    real.focus = [];
    recompute(real);
    assertBasics(real);
    model.firstKey = real.kept;
  },
};

const trimAtRest: Command<Model, Real> = {
  label: "trimAtRest",
  run(model, real) {
    real.kept = null;
    real.focus = [];
    recompute(real);
    assertBasics(real);
    // Converges: exactly the limit's rows (or every row), and no overflow left for another trim.
    expect(real.keys.length - real.start).toBe(Math.min(real.keys.length, real.limit));
    expect(windowOverflows(real.keys.length, real.start, real.limit)).toBe(false);
    model.firstKey = real.kept;
  },
};

const setup = (initial: number) => () => {
  const real: Real = {
    keys: Array.from({ length: initial }, (_, i) => `k${i}`),
    kept: null,
    start: 0,
    next: initial,
    limit: LIMIT,
    focus: [],
  };
  recompute(real);
  return { model: { firstKey: real.kept } as Model, real };
};

describe("timeline window: any sequence of arrivals, scrolls, links and trims", () => {
  test("monotonic while scrolling, focused rows mounted, converges when trimmed at rest", () => {
    const run = record({
      initial: nat(40),
      steps: commands<Model, Real>(
        [append, append, append, scrollUp, link, map(nat(0), () => unfocus), map(nat(0), () => trimAtRest)],
        { min: 1, max: 40 },
      ),
    });
    forAll(run, ({ initial, steps }) => runCommands(steps, setup(initial)), { runs: 400 });
  });

  test("appends alone never move the first mounted row forward, whatever the limit", () => {
    forAll(
      record({ initial: nat(80), limit: int(1, 30), arrivals: array(int(1, 9), { min: 1, max: 25 }) }),
      ({ initial, limit, arrivals }) => {
        const keys = Array.from({ length: initial }, (_, i) => `r${i}`);
        let start = windowStart({ keys, limit, kept: null });
        let kept = keys[start] ?? null;
        let next = initial;
        for (const n of arrivals) {
          for (let i = 0; i < n; i++) keys.push(`r${next++}`);
          const now = windowStart({ keys, limit, kept });
          if (kept !== null) expect(now).toBeLessThanOrEqual(keys.indexOf(kept));
          start = now;
          kept = keys[start] ?? null;
        }
        // One trim at rest gives the extra rows back in one go.
        const trimmed = windowStart({ keys, limit, kept: null });
        expect(keys.length - trimmed).toBe(Math.min(keys.length, limit));
      },
      { runs: 300 },
    );
  });

  test("several focuses at once: every one of them is mounted", () => {
    forAll(
      record({
        length: int(0, 120),
        limit: int(1, 40),
        focus: array(record({ index: int(-1, 130), before: int(0, 12) }), { max: 4 }),
        kept: oneOf(
          map(nat(0), () => -1),
          int(0, 130),
        ),
      }),
      ({ length, limit, focus, kept }) => {
        const keys = Array.from({ length }, (_, i) => `m${i}`);
        const start = windowStart({ keys, limit, kept: kept >= 0 ? (keys[kept] ?? "gone") : null, focus });
        expect(start).toBeGreaterThanOrEqual(0);
        for (const f of focus) if (f.index >= 0 && f.index < length) expect(start).toBeLessThanOrEqual(f.index);
        if (kept >= 0 && kept < length) expect(start).toBeLessThanOrEqual(kept);
      },
      { runs: 400 },
    );
  });
});
