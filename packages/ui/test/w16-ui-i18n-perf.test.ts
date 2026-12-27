import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { intlLocale, readyLocales } from "@dougbot/i18n/locale";
import { fillPluralGaps, type LocaleStrings } from "@dougbot/i18n/plurals";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, Fragment, useRef } from "react";
import { withoutRelayLine } from "../src/agent-talk";
import { createBotBudget } from "../src/brand/bot-budget";
import { ChatGif } from "../src/components/ChatGif";
import { Segmented } from "../src/components/Segmented";
import { compareDougCentralDecisions, type DougCentralDecisionOrder, dougCentralUrgency } from "../src/doug-central";
import { type HomeWidgetManifest, manifestWidens } from "../src/home-widgets/spec";
import { useMatchMedia } from "../src/hooks/useMatchMedia";
import { useScrollSides } from "../src/hooks/useScrollSides";

afterEach(cleanup);

describe("withoutRelayLine linear scanner", () => {
  const REFERENCE_RE = /^\s*\[@[^\]\n]* mentioned you in [^\]\n]*so it reaches you here[^\]\n]*\]\s*/;

  test("matches the reference regex across normal, whitespace, unicode and malformed lines", () => {
    const cases = [
      "",
      "Hello normal message",
      "[@ada mentioned you in #general, where you aren't a member, so it reaches you here] Please check this.",
      "  \n\t[@ada mentioned you in #ops so it reaches you here]\n\nInvestigate bug.",
      "\u00a0[@ada mentioned you in #ops so it reaches you here]\u00a0Next",
      "[@ada mentioned you in #ops\nso it reaches you here] Newline inside brackets",
      "[@ada mentioned you in #ops] Missing second phrase",
      "[@ada so it reaches you here mentioned you in #ops] Wrong order",
      "[@ mentioned you in so it reaches you here]",
      "[@ada mentioned you in #a] [so it reaches you here] Second bracket",
      "[not-at mentioned you in #a so it reaches you here] Missing @",
      "[@ada mentioned you in  mentioned you in  so it reaches you here] Repeated prefix",
    ];
    for (const input of cases) {
      expect(withoutRelayLine(input)).toBe(input.replace(REFERENCE_RE, ""));
    }
  });

  test("handles adversarial non-matching repeated prefixes in linear time", () => {
    const adversarial = `[@${" mentioned you in ".repeat(10_000)}x`;
    const t0 = performance.now();
    const out = withoutRelayLine(adversarial);
    const dt = performance.now() - t0;
    expect(out).toBe(adversarial);
    expect(dt).toBeLessThan(100);
  });
});

describe("useScrollSides shared ResizeObserver and rAF scroll coalescing", () => {
  test("shares one ResizeObserver across multiple scrollers and coalesces scroll events per frame", () => {
    const origRo = globalThis.ResizeObserver;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    let roCreated = 0;
    let disconnected = 0;
    let rafCalls = 0;
    let rafQueue: FrameRequestCallback[] = [];
    globalThis.ResizeObserver = class {
      constructor(_cb: ResizeObserverCallback) {
        roCreated++;
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnected++;
      }
    };
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafCalls++;
      rafQueue.push(cb);
      return rafCalls;
    };
    globalThis.cancelAnimationFrame = () => {};

    let scrollReads = 0;
    function Scroller({ id }: { id: string }) {
      const ref = useRef<HTMLDivElement>(null);
      const sides = useScrollSides(ref);
      return createElement(
        "div",
        { ref, "data-testid": id, "data-sides": sides ?? "none" },
        createElement("div", null, "inner"),
      );
    }

    try {
      const view = render(
        createElement(
          Fragment,
          null,
          ...Array.from({ length: 8 }, (_, i) => createElement(Scroller, { key: i, id: `s-${i}` })),
        ),
      );
      expect(roCreated).toBe(1);
      const el = view.getByTestId("s-0");
      Object.defineProperty(el, "clientWidth", { value: 100, configurable: true });
      Object.defineProperty(el, "scrollWidth", { value: 400, configurable: true });
      let left = 50;
      Object.defineProperty(el, "scrollLeft", {
        get() {
          scrollReads++;
          return left;
        },
        set(v: number) {
          left = v;
        },
        configurable: true,
      });
      // Burst of 20 scroll events in the same frame schedules only 1 rAF and defers reads until flush.
      for (let i = 0; i < 20; i++) {
        el.dispatchEvent(new Event("scroll"));
      }
      expect(rafCalls).toBe(1);
      expect(scrollReads).toBe(0);
      act(() => {
        const batch = rafQueue;
        rafQueue = [];
        for (const fn of batch) fn(16);
      });
      expect(scrollReads).toBeLessThanOrEqual(2);
      expect(el.getAttribute("data-sides")).toBe("both");

      view.unmount();
      expect(disconnected).toBe(1);
    } finally {
      globalThis.ResizeObserver = origRo;
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });
});

describe("Segmented shared ResizeObserver without teardown on selection", () => {
  test("shares one RO across controls and does not recreate or re-observe when value changes", () => {
    const origRo = globalThis.ResizeObserver;
    let roCreated = 0;
    let observeCalls = 0;
    let unobserveCalls = 0;
    globalThis.ResizeObserver = class {
      constructor(_cb: ResizeObserverCallback) {
        roCreated++;
      }
      observe() {
        observeCalls++;
      }
      unobserve() {
        unobserveCalls++;
      }
      disconnect() {}
    };
    const options = [
      { value: "a", label: "Alpha" },
      { value: "b", label: "Beta" },
      { value: "c", label: "Gamma" },
    ];
    try {
      const view = render(
        createElement(
          Fragment,
          null,
          createElement(Segmented, { label: "One", value: "a", onValueChange: () => {}, options }),
          createElement(Segmented, { label: "Two", value: "b", onValueChange: () => {}, options }),
        ),
      );
      expect(roCreated).toBe(1);
      const beforeObs = observeCalls;
      const beforeUnobs = unobserveCalls;
      // Switching selection must not create new ROs or re-observe buttons.
      view.rerender(
        createElement(
          Fragment,
          null,
          createElement(Segmented, { label: "One", value: "c", onValueChange: () => {}, options }),
          createElement(Segmented, { label: "Two", value: "a", onValueChange: () => {}, options }),
        ),
      );
      expect(roCreated).toBe(1);
      expect(observeCalls).toBe(beforeObs);
      expect(unobserveCalls).toBe(beforeUnobs);
      // Shrinking options unobserves removed buttons cleanly.
      view.rerender(
        createElement(
          Fragment,
          null,
          createElement(Segmented, { label: "One", value: "a", onValueChange: () => {}, options: options.slice(0, 2) }),
          createElement(Segmented, { label: "Two", value: "a", onValueChange: () => {}, options }),
        ),
      );
      expect(unobserveCalls).toBeGreaterThan(beforeUnobs);
    } finally {
      globalThis.ResizeObserver = origRo;
    }
  });
});

describe("compareDougCentralDecisions cached ISO parser", () => {
  test("matches Date.parse ordering including leap days, rollover dates, invalid strings and mutated fields", () => {
    const list: DougCentralDecisionOrder[] = [
      { key: "z1", dueAt: null, risk: "low", createdAt: "2026-02-28T23:59:59.999Z" },
      { key: "z2", dueAt: "2024-02-29T12:00:00.000Z", risk: "medium", createdAt: "2026-01-01T00:00:00.000Z" },
      { key: "z3", dueAt: "2026-02-30T00:00:00.000Z", risk: "high", createdAt: "2026-01-01T00:00:00.000Z" },
      { key: "z4", dueAt: "not-a-date", risk: "high", createdAt: "2026-01-01T00:00:00.000Z" },
      { key: "z5", dueAt: "2026-06-15T10:30:00+02:00", risk: "high", createdAt: "2026-01-01T00:00:00.000Z" },
      { key: "z6", dueAt: "2026-06-15T08:30:00.000Z", risk: "low", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    const refTime = (iso: string | null) => {
      const t = iso ? Date.parse(iso) : Number.NaN;
      return Number.isFinite(t) ? t : null;
    };
    const risks = ["high", "medium", "low"];
    const refCmp = (a: DougCentralDecisionOrder, b: DougCentralDecisionOrder) => {
      const da = refTime(a.dueAt);
      const db = refTime(b.dueAt);
      if (da !== db) {
        if (da === null) return 1;
        if (db === null) return -1;
        return da - db;
      }
      const ra = risks.indexOf(a.risk);
      const rb = risks.indexOf(b.risk);
      if (ra !== rb) return ra - rb;
      const ca = refTime(a.createdAt) ?? 0;
      const cb = refTime(b.createdAt) ?? 0;
      if (ca !== cb) return ca - cb;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    };
    expect([...list].sort(compareDougCentralDecisions).map((d) => d.key)).toEqual(
      [...list].sort(refCmp).map((d) => d.key),
    );
    // Cache invalidates when dueAt is mutated on the same object reference.
    const mutable: DougCentralDecisionOrder = {
      key: "mut",
      dueAt: "2026-12-20T00:00:00.000Z",
      risk: "low",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const earlier: DougCentralDecisionOrder = {
      key: "ref",
      dueAt: "2026-12-10T00:00:00.000Z",
      risk: "low",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    expect(compareDougCentralDecisions(mutable, earlier)).toBeGreaterThan(0);
    mutable.dueAt = "2026-12-05T00:00:00.000Z";
    expect(compareDougCentralDecisions(mutable, earlier)).toBeLessThan(0);
    expect(dougCentralUrgency("2026-12-05T00:00:00.000Z", new Date("2026-12-05T01:00:00.000Z"))).toBe("overdue");
  });
});

describe("createBotBudget visible Set and top-K parity", () => {
  test("never emits onTier after stop() and matches full sort across mutations", () => {
    const budget = createBotBudget(() => ({ glassLimit: 2, aliveLimit: 5 }));
    const calls: string[] = [];
    const h0 = budget.join("k0", { priority: 4, visible: true, onTier: (t) => calls.push(`k0:${t}`) });
    const h1 = budget.join("k1", { priority: 2, visible: true, onTier: (t) => calls.push(`k1:${t}`) });
    const h2 = budget.join("k2", { priority: 1, visible: true, onTier: (t) => calls.push(`k2:${t}`) });
    budget.assign();
    expect([h0.tier, h1.tier, h2.tier]).toEqual(["vidro", "vidro", "chapado"]);
    calls.length = 0;
    h0.stop();
    budget.assign();
    expect(calls.some((c) => c.startsWith("k0:"))).toBe(false);
    expect([h1.tier, h2.tier]).toEqual(["vidro", "vidro"]);
    expect(budget.counts()).toEqual({ vidro: 2, chapado: 0, parado: 0, offscreen: 0 });
  });
});

describe("useMatchMedia and ChatGif shared MediaQueryList store", () => {
  test("shares 1 MediaQueryList and 1 change listener across 20 subscribers and cleans up on unmount", () => {
    const origMatchMedia = window.matchMedia;
    let matchCalls = 0;
    let addCalls = 0;
    let removeCalls = 0;
    let matches = false;
    const listeners = new Set<() => void>();
    window.matchMedia = ((query: string) => {
      matchCalls++;
      return {
        media: query,
        get matches() {
          return matches;
        },
        onchange: null,
        addEventListener(_ev: string, fn: EventListenerOrEventListenerObject) {
          addCalls++;
          if (typeof fn === "function") listeners.add(fn as () => void);
        },
        removeEventListener(_ev: string, fn: EventListenerOrEventListenerObject) {
          removeCalls++;
          if (typeof fn === "function") listeners.delete(fn as () => void);
        },
        addListener() {},
        removeListener() {},
        dispatchEvent: () => true,
      } as MediaQueryList;
    }) as typeof window.matchMedia;

    function Probe() {
      const m = useMatchMedia("(prefers-reduced-motion: reduce)");
      return createElement("span", { "data-reduced": m ? "1" : "0" });
    }

    try {
      const view = render(
        createElement(
          Fragment,
          null,
          ...Array.from({ length: 10 }, (_, i) => createElement(Probe, { key: `p-${i}` })),
          ...Array.from({ length: 10 }, (_, i) =>
            createElement(ChatGif, {
              key: `g-${i}`,
              src: "/full.gif",
              still: "/still.png",
              width: 200,
              height: 120,
              label: `GIF ${i}`,
              mark: "GIF",
              source: "GIPHY",
            }),
          ),
        ),
      );
      expect(matchCalls).toBe(1);
      expect(addCalls).toBe(1);
      expect(view.container.querySelectorAll('[data-reduced="0"]')).toHaveLength(10);

      act(() => {
        matches = true;
        for (const fn of listeners) fn();
      });
      expect(view.container.querySelectorAll('[data-reduced="1"]')).toHaveLength(10);

      view.unmount();
      expect(removeCalls).toBe(1);
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});

describe("packages/i18n memoization and caching", () => {
  test("fillPluralGaps memoizes by object identity and locale without mutating source", () => {
    const src: LocaleStrings = { item_one: "{{count}} item", item_other: "{{count}} itens" };
    const first = fillPluralGaps("pt-BR", src);
    const second = fillPluralGaps("pt-BR", src);
    expect(first).toBe(second);
    expect(first).toEqual({
      item_one: "{{count}} item",
      item_other: "{{count}} itens",
      item_many: "{{count}} itens",
      item_zero: "{{count}} itens",
    });
    expect(src).toEqual({ item_one: "{{count}} item", item_other: "{{count}} itens" });
    expect(fillPluralGaps("es", src)).not.toBe(first);
  });

  test("readyLocales returns hoisted array and intlLocale caches boundedly", () => {
    expect(readyLocales()).toBe(readyLocales());
    expect(intlLocale("en", ["en-GB"])).toBe("en-GB");
    expect(intlLocale("en", ["en-GB"])).toBe("en-GB");
    for (let i = 0; i < 160; i++) {
      expect(intlLocale("pt-BR", [`xx-${i}`, "pt-BR"])).toBe("pt-BR");
    }
  });
});

describe("home-widgets manifestWidens O(N+M) parity", () => {
  test("handles mixed duplicate scopes, narrowing, widening and actions accurately", () => {
    const prev: HomeWidgetManifest = {
      ai: false,
      uses: [
        { connectorId: "cal", host: "cal.example.com", scope: "read" },
        { connectorId: "cal", host: "cal.example.com", scope: undefined },
        { connectorId: "mail", host: "mail.example.com", scope: "read_write" },
      ],
      actions: ["refresh", "sync"],
    };
    expect(
      manifestWidens(prev, {
        ai: false,
        uses: [
          { connectorId: "cal", host: "cal.example.com", scope: undefined },
          { connectorId: "mail", host: "mail.example.com", scope: "read" },
        ],
        actions: ["refresh"],
      }),
    ).toBe(false);
    expect(
      manifestWidens(prev, {
        ai: false,
        uses: [{ connectorId: "cal", host: "cal.example.com", scope: "read_write" }],
        actions: [],
      }),
    ).toBe(true);
    expect(manifestWidens(prev, { ai: true, uses: [], actions: [] })).toBe(true);
    expect(manifestWidens(prev, { ai: false, uses: [], actions: ["delete_all"] })).toBe(true);

    // Exercise the Map/Set fast path (>16 entries) with mixed duplicate scopes.
    const bigPrev: HomeWidgetManifest = {
      ai: false,
      uses: [
        ...prev.uses,
        ...Array.from({ length: 24 }, (_, i) => ({
          connectorId: `conn-${i}`,
          host: `h${i}.example.com`,
          scope: "read" as const,
        })),
      ],
      actions: [...prev.actions, ...Array.from({ length: 24 }, (_, i) => `act_${i}`)],
    };
    expect(
      manifestWidens(bigPrev, {
        ai: false,
        uses: [
          { connectorId: "cal", host: "cal.example.com", scope: undefined },
          { connectorId: "mail", host: "mail.example.com", scope: "read" },
          { connectorId: "conn-12", host: "h12.example.com", scope: "read" },
        ],
        actions: ["refresh", "act_20"],
      }),
    ).toBe(false);
    expect(
      manifestWidens(bigPrev, {
        ai: false,
        uses: [{ connectorId: "conn-12", host: "h12.example.com", scope: "read_write" }],
        actions: [],
      }),
    ).toBe(true);
    expect(manifestWidens(bigPrev, { ai: false, uses: [], actions: ["act_new"] })).toBe(true);
  });
});
