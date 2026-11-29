import { afterAll, afterEach, describe, expect, test } from "bun:test";

/** A stand-in observer: the test says which faces are in view. */
type Callback = (entries: { target: Element; isIntersecting: boolean }[]) => void;
let report: Callback = () => {};
const watched = new Set<Element>();
const g = globalThis as { IntersectionObserver?: unknown };
const before = g.IntersectionObserver;
g.IntersectionObserver = class {
  constructor(cb: Callback) {
    report = cb;
  }
  observe(el: Element) {
    watched.add(el);
  }
  unobserve(el: Element) {
    watched.delete(el);
  }
  disconnect() {}
};

const { ALIVE_MAX, GLASS_ALIVE, botBudgetCounts, joinBotBudget } = await import("../src/components/bot-budget");
// The budget made its one observer on the first face; the next test files get the page's own back.
afterAll(() => {
  g.IntersectionObserver = before;
});

const settle = () => new Promise<void>((r) => queueMicrotask(r));
const face = () => ({}) as Element;
let joined: { stop: () => void }[] = [];

function join(n: number, priority = 0) {
  const faces = Array.from({ length: n }, () => {
    const el = face();
    const seen: string[] = [];
    const j = joinBotBudget(el, priority, (t) => seen.push(t));
    joined.push(j);
    return { el, seen, j, now: () => seen.at(-1) ?? j.tier };
  });
  return faces;
}
const show = (faces: { el: Element }[], on = true) => report(faces.map((f) => ({ target: f.el, isIntersecting: on })));

afterEach(() => {
  for (const j of joined) j.stop();
  joined = [];
});

describe("the page's budget of alive bots (doug-0083)", () => {
  test("glass for the first faces in view, flat and alive for the next, still past the count", async () => {
    const faces = join(ALIVE_MAX + 4);
    show(faces);
    await settle();
    expect(botBudgetCounts()).toEqual({
      vidro: GLASS_ALIVE,
      chapado: ALIVE_MAX - GLASS_ALIVE,
      parado: 4,
      offscreen: 0,
    });
    expect(faces[0]?.now()).toBe("vidro");
    expect(faces.at(-1)?.now()).toBe("parado");
  });

  test("a face out of view counts for nothing and keeps what it had", async () => {
    const faces = join(GLASS_ALIVE + 2);
    show(faces);
    await settle();
    show(faces.slice(0, 2), false);
    await settle();
    expect(faces[0]?.now()).toBe("vidro");
    expect(botBudgetCounts()).toEqual({ vidro: GLASS_ALIVE, chapado: 0, parado: 0, offscreen: 2 });
  });

  test("a face at work takes glass first; once it rests, glass stays with whoever has it", async () => {
    const resting = join(GLASS_ALIVE);
    show(resting);
    await settle();
    const [working] = join(1, 4);
    if (!working) throw new Error("no face");
    show([working]);
    await settle();
    expect(working.now()).toBe("vidro");
    expect(resting.filter((f) => f.now() === "chapado")).toHaveLength(1);
    // It rests: same priority as the rest, and it keeps the glass it has (no face swaps material in view).
    working.j.setPriority(0);
    await settle();
    expect(working.now()).toBe("vidro");
  });

  test("a face that leaves gives its glass to the next one in view", async () => {
    const faces = join(GLASS_ALIVE + 1);
    show(faces);
    await settle();
    expect(faces.at(-1)?.now()).toBe("chapado");
    faces[0]?.j.stop();
    await settle();
    expect(faces.at(-1)?.now()).toBe("vidro");
  });
});
