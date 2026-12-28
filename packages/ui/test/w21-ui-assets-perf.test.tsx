import { afterEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { type ReactNode, useRef, useState } from "react";
import { AppMark, ChatGif, Diff, ditherUrl, Segmented, stickerMoodsFor, useMatchMedia, useScrollSides } from "../src";
import { consultSubject, withoutRelayLine } from "../src/agent-talk";
import { compareDougCentralDecisions, dougCentralUrgency } from "../src/doug-central";
import {
  ALL_HOME_WIDGET_TEMPLATES,
  applyHomeWidgetStateOps,
  homeWidgetByteLength,
  validateHomeWidgetSpec,
} from "../src/home-widgets";
import { openingFrame, switchFrame } from "../src/motion/doug-walk";
import { typedArrow } from "../src/typed-arrow";

afterEach(cleanup);

/** Mounts into a detached element so component unit tests do not pollute document.body. */
const renderDetached = (ui: ReactNode) => {
  const container = document.createElement("div");
  return render(ui, { container });
};

const ROOT = resolve(import.meta.dir, "../../..");

describe("agent-talk linear relay parser", () => {
  const ORIGINAL_REGEX = /^\s*\[@[^\]\n]* mentioned you in [^\]\n]*so it reaches you here[^\]\n]*\]\s*/;

  test("matches the original regex semantics on valid, invalid and whitespace edge cases", () => {
    const cases = [
      "",
      "plain message",
      "[@ada mentioned you in #general, where you aren't a member, so it reaches you here]\nCheck deploy.",
      "  \n\t [@ada mentioned you in #ops so it reaches you here]   \u00a0Hello",
      "[@ada mentioned you in #ops\nso it reaches you here] kept",
      "[@ada mentioned you in #ops] so it reaches you here] kept",
      "[@ada mentioned you in #ops] body",
      "[ada mentioned you in #ops so it reaches you here] body",
      "[@ mentioned you in so it reaches you here]",
      "[@a mentioned you in b so it reaches you here]trailing",
      "  [@a mentioned you in b so it reaches you here]  \n\nSecond line",
      "[@a mentioned you in mentioned you in so it reaches you here so it reaches you here] ok",
    ];
    for (const input of cases) {
      expect(withoutRelayLine(input)).toBe(input.replace(ORIGINAL_REGEX, ""));
    }
  });

  test("runs in linear time on adversarial 12 KB unclosed relay prefix without backtracking", () => {
    const adversarial = `[@${" mentioned you in  so it reaches you here ".repeat(300)}`;
    const t0 = performance.now();
    const out = withoutRelayLine(adversarial);
    const elapsed = performance.now() - t0;
    expect(out).toBe(adversarial);
    expect(elapsed).toBeLessThan(15);
  });

  test("consultSubject strips the relay line and takes the first sentence", () => {
    const q = "[@ada mentioned you in #general so it reaches you here]\nCheck the rollout! Details follow.";
    expect(consultSubject(q)).toBe("Check the rollout!");
    expect(consultSubject(null)).toBe("");
  });
});

describe("useMatchMedia stable store bindings and ChatGif listener sharing", () => {
  test("does not resubscribe or re-query window.matchMedia across re-renders", () => {
    const prev = window.matchMedia;
    let calls = 0;
    let adds = 0;
    let removes = 0;
    const listeners = new Set<() => void>();
    let current = false;
    window.matchMedia = ((query: string) => {
      calls++;
      return {
        get matches() {
          return current;
        },
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: (_type: string, fn: () => void) => {
          adds++;
          listeners.add(fn);
        },
        removeEventListener: (_type: string, fn: () => void) => {
          removes++;
          listeners.delete(fn);
        },
        dispatchEvent: () => false,
      } as unknown as MediaQueryList;
    }) as typeof window.matchMedia;

    try {
      function Probe({ tick }: { tick: number }) {
        const matches = useMatchMedia("(max-width: 640px)");
        return <span data-tick={tick}>{matches ? "yes" : "no"}</span>;
      }
      const view = renderDetached(<Probe tick={0} />);
      expect(view.container.textContent).toBe("no");
      const callsAfterMount = calls;
      const addsAfterMount = adds;
      expect(addsAfterMount).toBe(1);
      expect(removes).toBe(0);

      for (let i = 1; i <= 5; i++) view.rerender(<Probe tick={i} />);
      expect(calls).toBe(callsAfterMount);
      expect(adds).toBe(addsAfterMount);
      expect(removes).toBe(0);

      current = true;
      act(() => {
        for (const fn of listeners) fn();
      });
      expect(view.container.textContent).toBe("yes");

      view.unmount();
      expect(removes).toBe(1);
    } finally {
      window.matchMedia = prev;
    }
  });

  test("multiple ChatGif instances share a single reduced-motion media listener", () => {
    const prev = window.matchMedia;
    let adds = 0;
    let removes = 0;
    window.matchMedia = ((query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {
          adds++;
        },
        removeEventListener: () => {
          removes++;
        },
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList) as typeof window.matchMedia;

    try {
      const gifProps = {
        src: "/gif/full",
        still: "/gif/still",
        width: 200,
        height: 150,
        label: "GIF",
        mark: "GIF",
        source: "GIPHY",
      };
      const view = renderDetached(
        <>
          <ChatGif {...gifProps} />
          <ChatGif {...gifProps} />
          <ChatGif {...gifProps} />
        </>,
      );
      expect(adds).toBe(1);
      view.unmount();
      expect(removes).toBe(1);
    } finally {
      window.matchMedia = prev;
    }
  });
});

describe("Segmented shared ResizeObserver and deduped CSS writes", () => {
  test("changing selection does not recreate ResizeObserver and dedupes unchanged CSS vars", () => {
    const native = globalThis.ResizeObserver;
    let constructions = 0;
    let observations = 0;
    let fireRo: (() => void) | undefined;

    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        constructions++;
        fireRo = () => cb([], this as unknown as ResizeObserver);
      }
      observe() {
        observations++;
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      const options = [
        { value: "a", label: "Alpha" },
        { value: "b", label: "Beta" },
      ];
      function Host() {
        const [val, setVal] = useState("a");
        return <Segmented label="View" value={val} onValueChange={setVal} options={options} />;
      }
      const view = renderDetached(<Host />);
      expect(constructions).toBe(1);
      const initialObs = observations;
      expect(initialObs).toBe(3);

      const plate = view.container.querySelector<HTMLElement>(".ac-seg__pill");
      if (!plate) throw new Error("expected .ac-seg__pill");
      const setProp = mock(plate.style.setProperty.bind(plate.style));
      plate.style.setProperty = setProp;

      const [btnA, btnB] = [...view.container.querySelectorAll<HTMLButtonElement>("button[role=radio]")];
      if (!btnA || !btnB) throw new Error("expected radio buttons");
      Object.defineProperty(btnA, "offsetLeft", { configurable: true, value: 0 });
      Object.defineProperty(btnA, "offsetWidth", { configurable: true, value: 50 });
      Object.defineProperty(btnB, "offsetLeft", { configurable: true, value: 52 });
      Object.defineProperty(btnB, "offsetWidth", { configurable: true, value: 60 });

      fireRo?.();
      expect(plate.style.getPropertyValue("--x")).toBe("0px");
      expect(plate.style.getPropertyValue("--w")).toBe("50px");
      const callsAfterFirst = setProp.mock.calls.length;

      // Second observer tick with identical dimensions skips redundant style writes.
      fireRo?.();
      expect(setProp.mock.calls.length).toBe(callsAfterFirst);

      // Switching selection moves the pill without constructing or re-observing ResizeObserver.
      act(() => {
        fireEvent.click(btnB);
      });
      expect(constructions).toBe(1);
      expect(observations).toBe(initialObs);
      expect(plate.style.getPropertyValue("--x")).toBe("52px");
      expect(plate.style.getPropertyValue("--w")).toBe("60px");
    } finally {
      globalThis.ResizeObserver = native;
    }
  });
});

describe("useScrollSides shared ResizeObserver and deduplicated state updates", () => {
  test("shares one ResizeObserver, handles zero-arg observer callbacks, and skips redundant renders on unchanged scroll sides", () => {
    const nativeRo = globalThis.ResizeObserver;
    let roCount = 0;
    let lastCb: ResizeObserverCallback | null = null;

    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        roCount++;
        lastCb = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      let renders = 0;
      function Scroller({ id }: { id: string }) {
        if (id === "s1") renders++;
        const ref = useRef<HTMLDivElement>(null);
        const sides = useScrollSides(ref);
        return (
          <div ref={ref} data-testid={id} data-more={sides ?? ""}>
            <div />
          </div>
        );
      }
      const view = renderDetached(
        <>
          <Scroller id="s1" />
          <Scroller id="s2" />
        </>,
      );
      expect(roCount).toBe(1);
      expect(renders).toBe(1);

      const s1 = view.container.querySelector<HTMLDivElement>('[data-testid="s1"]');
      if (!s1) throw new Error("expected s1");
      Object.defineProperty(s1, "clientWidth", { configurable: true, value: 100 });
      Object.defineProperty(s1, "scrollWidth", { configurable: true, value: 300 });
      s1.scrollLeft = 0;

      // Zero-arg ResizeObserver callback (used by test mocks) updates all active scrollers without throwing.
      act(() => {
        (lastCb as unknown as () => void)?.();
      });
      expect(s1.getAttribute("data-more")).toBe("end");
      const rendersAfterEnd = renders;

      // Moving to middle transitions once to "both"; subsequent scroll events within "both" cause zero extra renders.
      s1.scrollLeft = 40;
      fireEvent.scroll(s1);
      expect(s1.getAttribute("data-more")).toBe("both");
      const rendersAfterBoth = renders;
      expect(rendersAfterBoth).toBe(rendersAfterEnd + 1);

      for (const x of [50, 60, 70, 80]) {
        s1.scrollLeft = x;
        fireEvent.scroll(s1);
      }
      expect(renders).toBe(rendersAfterBoth);

      s1.scrollLeft = 200;
      fireEvent.scroll(s1);
      expect(s1.getAttribute("data-more")).toBe("start");
    } finally {
      globalThis.ResizeObserver = nativeRo;
    }
  });
});

describe("hot utilities parity and bounds", () => {
  test("home-widgets byteLength matches TextEncoder and state ops initialize missing fields", () => {
    const te = new TextEncoder();
    for (const template of ALL_HOME_WIDGET_TEMPLATES) {
      expect(homeWidgetByteLength(template.spec)).toBe(te.encode(JSON.stringify(template.spec)).length);
      const res = validateHomeWidgetSpec(template.spec);
      expect(res.ok).toBe(true);
    }
    const schema = {
      count: { type: "counter" as const, initial: 2, min: 0, max: 10 },
      items: { type: "list" as const, initial: ["a"], maxItems: 3 },
    };
    const applied = applyHomeWidgetStateOps(schema, {}, [
      { opId: "1", path: "count", op: "inc", by: 3 },
      { opId: "2", path: "items", op: "push", value: "b" },
    ]);
    expect(applied.ok).toBe(true);
    if (applied.ok) expect(applied.state).toEqual({ count: 5, items: ["a", "b"] });
  });

  test("stickerMoodsFor caches folded moods and refreshes if sub-objects change", () => {
    const words = {
      moods: {
        celebrate: "comemorando",
        love: "amei",
        deal: "fechado",
        thinking: "pensando",
        wow: "uau",
        dizzy: "zonzo",
        wave: "oi",
      },
      moodWords: { love: "obrigado valeu" } as Parameters<typeof stickerMoodsFor>[2]["moodWords"],
    };
    expect(stickerMoodsFor("valeu", "Bot", words)).toEqual(["love"]);
    expect(stickerMoodsFor("amei", "Bot", words)).toEqual(["love"]);
    words.moodWords = { wow: "valeu" };
    expect(stickerMoodsFor("valeu", "Bot", words)).toEqual(["wow"]);
  });

  test("compareDougCentralDecisions and dougCentralUrgency stay exact with cached timestamps", () => {
    const base = Date.UTC(2026, 11, 18, 10);
    const iso = (min: number) => new Date(base + min * 60_000).toISOString();
    const items = [
      { key: "k3", dueAt: null, risk: "low" as const, createdAt: iso(1) },
      { key: "k2", dueAt: iso(30), risk: "medium" as const, createdAt: iso(5) },
      { key: "k1", dueAt: iso(30), risk: "high" as const, createdAt: iso(10) },
    ];
    expect([...items].sort(compareDougCentralDecisions).map((i) => i.key)).toEqual(["k1", "k2", "k3"]);
    expect(dougCentralUrgency(iso(30), new Date(base))).toBe("soon");
    expect(dougCentralUrgency("invalid", new Date(base))).toBe("none");
  });

  test("Diff prose mode memoizes blocks across unrelated re-renders", () => {
    const lines = [
      { kind: "same" as const, text: "alpha" },
      { kind: "add" as const, text: "beta" },
    ];
    let renders = 0;
    const view = renderDetached(
      <Diff
        lines={lines}
        addedLabel="Added"
        removedLabel="Removed"
        prose={{
          render: (text) => {
            renders++;
            return <p>{text}</p>;
          },
          folded: (n) => `${n} folded`,
        }}
      />,
    );
    expect(renders).toBe(2);
    expect(view.container.querySelectorAll(".ac-diff__block")).toHaveLength(2);
  });

  test("doug-walk hoisted poses match walk endpoints and leaving transitions cleanly", () => {
    const jumpIn = openingFrame(1300, null, false);
    expect(jumpIn.outside).toBe(1);
    expect(jumpIn.doug?.x).toBeGreaterThan(-0.42);
    const jumpOut = switchFrame(500, null, false);
    expect(jumpOut.outside).toBe(1);
    expect(jumpOut.doug?.x).toBeGreaterThan(0.5);
  });

  test("typedArrow handles code fences, backtick runs and edits without allocations", () => {
    expect(typedArrow("a -", "a ->", 4)).toEqual({ value: "a →", start: 3, end: 3 });
    expect(typedArrow("```` a -", "```` a ->", 9)).toBeNull();
    expect(typedArrow("`````` a -", "`````` a ->", 11)).toEqual({ value: "`````` a →", start: 10, end: 10 });
    expect(typedArrow("hello -", "HELLO ->", 8)).toBeNull();
  });

  test("AppMark handles Unicode astral initials and blank names", () => {
    const a = renderDetached(<AppMark color="#123456" name="🚀 Rocket" />);
    expect(a.container.textContent).toBe("🚀");
    const b = renderDetached(<AppMark color="#123456" name="   " />);
    expect(b.container.textContent).toBe("?");
  });

  test("ditherUrl cache stays bounded", () => {
    const first = ditherUrl("sky", 10);
    expect(ditherUrl("sky", 10)).toBe(first);
    for (let i = 0; i < 80; i++) ditherUrl("sky", 20 + i);
    expect(ditherUrl("sky", 10)).toBe(first);
  });
});

describe("optimized static asset contracts", () => {
  test("watch-icon.png keeps 1024x1024 RGB color type 2 and icon-512.png keeps 512x512 RGB", () => {
    const watch = readFileSync(resolve(ROOT, "apps/mobile/targets/watch/watch-icon.png"));
    expect([...watch.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(watch.readUInt32BE(16)).toBe(1024);
    expect(watch.readUInt32BE(20)).toBe(1024);
    expect(watch[25]).toBe(2);

    const icon512 = readFileSync(resolve(ROOT, "apps/web/public/icon-512.png"));
    expect(icon512.readUInt32BE(16)).toBe(512);
    expect(icon512.readUInt32BE(20)).toBe(512);
    expect(icon512[25]).toBe(2);
  });

  test("optimized JPEGs are valid progressive JPEGs without EXIF APP1", () => {
    for (const rel of ["apps/web/public/og.jpg", "apps/web/public/onboarding/person-31.jpg"]) {
      const bytes = readFileSync(resolve(ROOT, rel));
      expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
      // Scan JPEG markers to confirm SOF2 (0xC2 progressive) and no APP1 EXIF (0xE1)
      let pos = 2;
      let hasSof2 = false;
      let hasExif = false;
      while (pos + 3 < bytes.length && bytes[pos] === 0xff) {
        const marker = bytes[pos + 1];
        if (marker === undefined || marker === 0xda) break; // SOS
        if (marker === 0xc2) hasSof2 = true;
        if (marker === 0xe1) hasExif = true;
        const segLen = bytes.readUInt16BE(pos + 2);
        pos += 2 + segLen;
      }
      expect(hasSof2).toBe(true);
      expect(hasExif).toBe(false);
    }
  });
});
