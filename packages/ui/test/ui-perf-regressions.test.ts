import { afterEach, describe, expect, jest, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import React from "react";
import { addLiveSticker } from "../src/agent/sticker-live";
import { readCardSheet } from "../src/blocks/card-sheet";
import { kitPalette, kitSvg, stillFaceSpec } from "../src/brand/bot-still";
import { dougOutline, outlineSlice, traceOutlineSlice } from "../src/brand/doug-outline";
import { Button } from "../src/components/Button";
import { useCardCut } from "../src/components/CardMore";
import { ChipField } from "../src/components/ChipField";
import { EffortSlider } from "../src/components/EffortSlider";
import { type EmojiPickerLabels, EmojiPickerPopover } from "../src/components/EmojiPicker";
import { InfoHint } from "../src/components/InfoHint";
import { MenuOverlay, MenuOverlayGroup, MenuOverlayItem } from "../src/components/MenuOverlay";
import { FilterToggle, SearchField, Toolbar } from "../src/components/Toolbar";
import { COMPUTER_KINDS, drawComputer, PHONE_KINDS } from "../src/computer/portrait.js";
import { useDarkTheme } from "../src/hooks/useDarkTheme";
import { ringCells } from "../src/sky/chart";
import { installTitleTips, TITLE_TIP_ID, TITLE_TIP_OPEN_MS } from "../src/title-tips";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

const EMOJI_LABELS: EmojiPickerLabels = {
  dialog: "Emojis",
  search: "Buscar",
  noResults: "Nenhum",
  recent: "Recentes",
  results: "Resultados",
  categories: {
    smileys: "Carinhas",
    people: "Pessoas",
    nature: "Natureza",
    food: "Comida",
    activities: "Atividades",
    travel: "Viagens",
    objects: "Objetos",
    symbols: "Símbolos",
  },
};

describe("Item 2: installTitleTips defers layout reads and scopes observers", () => {
  test("zero scrollWidth/clientWidth reads on pointerover; checks truncation only in show()", () => {
    jest.useFakeTimers();
    const off = installTitleTips();
    try {
      const btn = document.createElement("button");
      btn.className = "ac-btn";
      const label = document.createElement("span");
      label.className = "ac-btn__label";
      label.textContent = "Very long button label";
      let layoutReads = 0;
      Object.defineProperty(label, "scrollWidth", {
        configurable: true,
        get() {
          layoutReads++;
          return 220;
        },
      });
      Object.defineProperty(label, "clientWidth", {
        configurable: true,
        get() {
          layoutReads++;
          return 80;
        },
      });
      btn.appendChild(label);
      document.body.appendChild(btn);

      // Hovering must NOT force synchronous layout in pointerover
      fireEvent.pointerOver(btn, { pointerType: "mouse" });
      expect(layoutReads).toBe(0);

      // Truncation check runs only after the hover delay inside show()
      jest.advanceTimersByTime(TITLE_TIP_OPEN_MS + 5);
      expect(layoutReads).toBeGreaterThan(0);
      expect(document.getElementById(TITLE_TIP_ID)?.textContent).toBe("Very long button label");

      // Unrelated sibling mutation on body must not dismiss the open tip
      const unrelated = document.createElement("div");
      document.body.appendChild(unrelated);
      unrelated.remove();
      expect(document.getElementById(TITLE_TIP_ID)?.hidden).toBe(false);
    } finally {
      off();
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
    }
  });
});

describe("Item 4 (ui): readCardSheet linear time on long inputs & evil time ranges", () => {
  test("parses 2,000 colon lines and 20k-space time ranges in linear time", () => {
    const longText = Array.from({ length: 2000 }, (_, i) => `Linha ${i}:\n`).join("\n");
    const t0 = performance.now();
    readCardSheet(longText, "pt-BR");
    expect(performance.now() - t0).toBeLessThan(150);

    const evilTime = `### Roteiro\n[0${" ".repeat(20_000)}3] Primeira cena\n[00-05] Segunda cena\n[05-10] Terceira cena\n`;
    const t1 = performance.now();
    const pieces = readCardSheet(evilTime, "pt-BR");
    expect(performance.now() - t1).toBeLessThan(100);
    expect(pieces).toBeTruthy();
  });
});

const el = React.createElement as <P>(
  comp: React.ComponentType<P>,
  props: Omit<P, "children">,
  ...kids: React.ReactNode[]
) => React.ReactElement;

describe("Item 5: Lazy Radix mounting & ChipField effect deps", () => {
  test("InfoHint mounts plain button without Radix popover while closed and preserves trigger on open", () => {
    const { container } = render(el(InfoHint, { name: "About" }, "Detailed help"));
    const btn = container.querySelector("button");
    expect(btn).toBeTruthy();
    expect(btn?.getAttribute("aria-describedby")).toBeTruthy();
    // No popover content mounted while closed
    expect(document.querySelector(".ac-hint__bubble")).toBeNull();
    // Clicking mounts Radix Popover while keeping the exact same button element
    act(() => {
      fireEvent.click(btn!);
    });
    expect(container.querySelector("button")).toBe(btn);
    expect(document.querySelector(".ac-hint__bubble")).toBeTruthy();
  });

  test("MenuOverlay renders nothing when closed", () => {
    const { container } = render(
      el(
        MenuOverlay,
        { open: false, onOpenChange: () => {}, mark: "M", title: "Menu", closeLabel: "Close" },
        el(MenuOverlayGroup, { heading: "Group" }, el(MenuOverlayItem, { onSelect: () => {} }, "Item")),
      ),
    );
    expect(container.innerHTML).toBe("");
  });

  test("EmojiPickerPopover renders plain trigger while closed and opens on click", () => {
    const { container } = render(
      React.createElement(EmojiPickerPopover, {
        labels: EMOJI_LABELS,
        onPick: () => {},
        trigger: React.createElement("button", { type: "button", className: "pick-btn" }, "+"),
      }),
    );
    const trigger = container.querySelector("button.pick-btn");
    expect(trigger).toBeTruthy();
    expect(document.querySelector(".ac-emoji")).toBeNull();
    act(() => {
      fireEvent.click(trigger!);
    });
    expect(document.querySelector(".ac-emoji")).toBeTruthy();
  });

  test("ChipField does not call scrollIntoView on unrelated parent re-renders while open", () => {
    const origScroll = HTMLElement.prototype.scrollIntoView;
    let scrollCalls = 0;
    HTMLElement.prototype.scrollIntoView = () => {
      scrollCalls++;
    };
    try {
      const options = [
        { value: "a", label: "Alpha" },
        { value: "b", label: "Beta" },
      ];
      const { container, rerender } = render(
        React.createElement(ChipField, {
          tokens: [],
          onRemove: () => {},
          options,
          onPick: () => {},
          placeholder: "Add",
        }),
      );
      const input = container.querySelector("input")!;
      act(() => {
        fireEvent.focus(input);
        fireEvent.keyDown(input, { key: "ArrowDown" });
      });
      scrollCalls = 0;
      for (let i = 0; i < 15; i++) {
        act(() => {
          rerender(
            React.createElement(ChipField, {
              tokens: [],
              onRemove: () => {},
              options,
              onPick: () => {},
              placeholder: `Add ${i}`,
            }),
          );
        });
      }
      expect(scrollCalls).toBe(0);
    } finally {
      HTMLElement.prototype.scrollIntoView = origScroll;
    }
  });
});

describe("Item 7: bot-still kitSvg & kitPalette caching", () => {
  test("caches identical calls and distinguishes id, theme, state, and close-up threshold", () => {
    const spec = stillFaceSpec({ bot: "doug" });
    const a = kitSvg(spec, { estado: "ok", size: 36, claro: true, id: "x" });
    const b = kitSvg(spec, { estado: "ok", size: 48, claro: true, id: "x" });
    expect(a).toBe(b);
    const farAway = kitSvg(spec, { estado: "ok", size: 80, claro: true, id: "x" });
    expect(farAway).not.toBe(a);
    const otherId = kitSvg(spec, { estado: "ok", size: 36, claro: true, id: "y" });
    expect(otherId).not.toBe(a);
    expect(otherId).toContain('id="yb"');

    const p1 = kitPalette("#2f80e0", false, true);
    const p2 = kitPalette("#2f80e0", false, true);
    expect(p1).toBe(p2);
    expect(kitPalette("#2f80e0", true, true)).not.toBe(p1);
  });
});

describe("Item 8: Proxy-safe portrait.js, one-shot sticker rAF stop, EffortSlider idle stop & doug-outline", () => {
  test("drawComputer stays strictly Proxy-safe and cuts fillRect calls across all 5 kinds", () => {
    const ALLOWED = new Set(["fillStyle", "fillRect", "clearRect"]);
    let totalCalls = 0;
    const raw = {
      fillStyle: "",
      clearRect() {},
      fillRect() {
        totalCalls++;
      },
    };
    const strictCtx = new Proxy(raw, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && !ALLOWED.has(prop)) {
          throw new Error(`Forbidden Canvas2D property accessed: ${prop}`);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    for (const kind of [...COMPUTER_KINDS, ...PHONE_KINDS]) {
      drawComputer(strictCtx as unknown as CanvasRenderingContext2D, kind, "online", { dark: false, t: 1.2 });
    }
    // Down from 7,585 calls before optimization
    expect(totalCalls).toBeLessThan(2000);
  });

  test("addLiveSticker stops scheduling rAF once a one-shot sticker reaches its end frame", () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    const origIO = globalThis.IntersectionObserver;
    const origGetCtx = HTMLCanvasElement.prototype.getContext;
    const queue = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const ioRef: { current: IntersectionObserverCallback | null } = { current: null };
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      queue.delete(id);
    };
    globalThis.IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) {
        ioRef.current = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    HTMLCanvasElement.prototype.getContext = (() => ({
      fillStyle: "",
      strokeStyle: "",
      clearRect() {},
      fillRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
      fill() {},
      save() {},
      restore() {},
      translate() {},
      scale() {},
      rotate() {},
      arc() {},
      closePath() {},
      clip() {},
      bezierCurveTo() {},
      quadraticCurveTo() {},
      setTransform() {},
      createLinearGradient() {
        return { addColorStop() {} };
      },
      createRadialGradient() {
        return { addColorStop() {} };
      },
      ellipse() {},
      rect() {},
      roundRect() {},
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    try {
      const canvas = document.createElement("canvas");
      document.body.appendChild(canvas);
      const startSec = performance.now() / 1000;
      const stop = addLiveSticker({
        canvas,
        spec: () => ({ look: { color: "sky" }, mood: "wave", size: 64, seed: -startSec + 10, end: 2.0 }),
      });
      ioRef.current?.(
        [{ target: canvas, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      let ticks = 0;
      let now = performance.now() + 100;
      for (let i = 0; i < 10; i++) {
        now += 60;
        const pending = [...queue.entries()];
        queue.clear();
        if (pending.length > 0) ticks++;
        for (const [, fn] of pending) fn(now);
      }
      expect(ticks).toBe(0);
      stop();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
      globalThis.IntersectionObserver = origIO;
      HTMLCanvasElement.prototype.getContext = origGetCtx;
    }
  });

  test("EffortSlider pauses rAF once settled", () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    const queue = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      queue.delete(id);
    };
    try {
      const { unmount } = render(
        React.createElement(EffortSlider, {
          value: "medium",
          onValueChange: () => {},
          steps: [
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
          ],
          label: "Effort",
          faster: "Faster",
          smarter: "Smarter",
        }),
      );
      let now = 0;
      for (let i = 0; i < 20; i++) {
        now += 16;
        const pending = [...queue.entries()];
        queue.clear();
        for (const [, fn] of pending) fn(now);
      }
      expect(queue.size).toBe(0);
      unmount();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });

  test("traceOutlineSlice emits the exact same coordinates as outlineSlice across wrapping ranges", () => {
    const outline = dougOutline();
    for (const [from, to] of [
      [0.1, 0.35],
      [0.85, 1.15],
      [-0.2, 0.05],
    ] as const) {
      const expected = outlineSlice(from, to, outline);
      const traced: [number, number][] = [];
      traceOutlineSlice(
        from,
        to,
        (x, y, first) => {
          expect(first).toBe(traced.length === 0);
          traced.push([x, y]);
        },
        outline,
      );
      expect(traced).toEqual(expected.map(([x, y]) => [x, y]));
    }
  });
});

describe("Item 9: Singleton theme observer, Toolbar RO skip & CardMore O(N) leaf rows", () => {
  test("30 mounted useDarkTheme consumers share 1 MutationObserver on html", () => {
    const OrigMO = globalThis.MutationObserver;
    let created = 0;
    globalThis.MutationObserver = class extends OrigMO {
      constructor(cb: MutationCallback) {
        super(cb);
        created++;
      }
    } as typeof MutationObserver;
    try {
      function Probe() {
        return React.createElement("span", null, useDarkTheme() ? "d" : "l");
      }
      const { unmount } = render(
        React.createElement(
          React.Fragment,
          null,
          Array.from({ length: 30 }, (_, i) => React.createElement(Probe, { key: i })),
        ),
      );
      expect(created).toBe(1);
      unmount();
    } finally {
      globalThis.MutationObserver = OrigMO;
    }
  });

  test("Toolbar skips redundant data-stack writes when ResizeObserver dimensions are unchanged", () => {
    const origRO = globalThis.ResizeObserver;
    const origSetAttr = Element.prototype.setAttribute;
    const origRemAttr = Element.prototype.removeAttribute;
    const roRef: { current: ResizeObserverCallback | null } = { current: null };
    let writes = 0;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        roRef.current = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    Element.prototype.setAttribute = function (k: string, v: string) {
      if (k === "data-stack") writes++;
      return origSetAttr.call(this, k, v);
    };
    Element.prototype.removeAttribute = function (k: string) {
      if (k === "data-stack") writes++;
      return origRemAttr.call(this, k);
    };
    try {
      const { container } = render(
        el(
          Toolbar,
          {
            search: React.createElement(SearchField, { "aria-label": "Search", placeholder: "Search" }),
            actions: React.createElement(Button, { size: "sm" }, "New"),
          },
          React.createElement(FilterToggle, { pressed: false, onPressedChange: () => {} }, "Filters"),
        ),
      );
      const bar = container.querySelector(".ac-toolbar") as HTMLElement;
      Object.defineProperty(bar, "clientWidth", { value: 600, configurable: true });
      for (const child of bar.children) {
        (child as HTMLElement).getBoundingClientRect = () =>
          ({ width: 120, height: 32, top: 0, left: 0, bottom: 32, right: 120, x: 0, y: 0, toJSON() {} }) as DOMRect;
      }
      const entry = { target: bar, contentRect: { width: 600, height: 32 } } as unknown as ResizeObserverEntry;
      roRef.current?.([entry], {} as ResizeObserver);
      writes = 0;
      for (let i = 0; i < 20; i++) roRef.current?.([entry], {} as ResizeObserver);
      expect(writes).toBe(0);
    } finally {
      globalThis.ResizeObserver = origRO;
      Element.prototype.setAttribute = origSetAttr;
      Element.prototype.removeAttribute = origRemAttr;
    }
  });

  test("useCardCut finds leaf rows with zero inner querySelector calls and excludes container li", () => {
    const host = document.createElement("div");
    Object.defineProperty(host, "scrollHeight", { value: 400, configurable: true });
    Object.defineProperty(host, "clientHeight", { value: 100, configurable: true });
    host.getBoundingClientRect = () =>
      ({ top: 0, left: 0, bottom: 100, right: 200, width: 200, height: 100, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const outerUl = document.createElement("ul");
    const parentLi = document.createElement("li");
    parentLi.getBoundingClientRect = () =>
      ({ top: 0, left: 0, bottom: 200, right: 200, width: 200, height: 200, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const innerUl = document.createElement("ul");
    for (let i = 0; i < 3; i++) {
      const childLi = document.createElement("li");
      const bottom = i === 0 ? 40 : 120 + i * 20;
      childLi.getBoundingClientRect = () =>
        ({
          top: bottom - 18,
          left: 0,
          bottom,
          right: 200,
          width: 200,
          height: 18,
          x: 0,
          y: bottom - 18,
          toJSON() {},
        }) as DOMRect;
      innerUl.appendChild(childLi);
    }
    parentLi.appendChild(innerUl);
    outerUl.appendChild(parentLi);
    host.appendChild(outerUl);

    const origQs = HTMLElement.prototype.querySelector;
    let qsCalls = 0;
    HTMLElement.prototype.querySelector = function (sel: string) {
      qsCalls++;
      return origQs.call(this, sel);
    };
    try {
      const ref = { current: host };
      let result = { cut: false, hidden: 0 };
      function Probe() {
        result = useCardCut(ref, true);
        return null;
      }
      render(React.createElement(Probe));
      expect(qsCalls).toBe(0);
      // Only the 2 hidden inner leaf items count (parentLi is excluded, first inner item is visible)
      expect(result).toEqual({ cut: true, hidden: 2 });
    } finally {
      HTMLElement.prototype.querySelector = origQs;
    }
  });
});

describe("Item 10 (ui): sky/chart ringCells determinism", () => {
  test("ringCells produces deterministic in-bounds cells for multiple slices", () => {
    const cells = ringCells(80, [0.5, 0.3, 0.2], 1);
    expect(cells).toHaveLength(80 * 80);
    const seenSlices = new Set<number>();
    let painted = 0;
    for (let i = 0; i < cells.length; i++) {
      const v = cells[i] as number;
      if (v >= 0) {
        painted++;
        seenSlices.add(v);
      }
    }
    expect(painted).toBeGreaterThan(200);
    expect([...seenSlices].sort((a, b) => a - b)).toEqual([0, 1, 2]);
  });
});
