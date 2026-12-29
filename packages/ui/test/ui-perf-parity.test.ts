import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { type ComponentType, createElement, type ReactNode, useState } from "react";
import {
  CommandPalette,
  DatePicker,
  DetailsDialog,
  Dialog,
  diffLines,
  FilterChip,
  filterZones,
  installHoverPill,
  Popover,
  SearchSelect,
  Select,
  TabPanel,
  Tabs,
  TimeSelect,
  VoicePlayer,
  zoneOption,
  zoneOptions,
} from "../src";
import { drawVoiceWave } from "../src/components/voice-wave";
import { INLINE, parseMarkdown, plainInline, tableAt } from "../src/markdown";
import { zoneMatchesQuery } from "../src/timezones";

afterEach(() => cleanup());

function el<P extends object>(type: ComponentType<P>, props: Omit<P, "children">, ...children: ReactNode[]) {
  return createElement(type as ComponentType<Record<string, unknown>>, props as Record<string, unknown>, ...children);
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lcsLength(before: string[], after: string[]): number {
  let prev = new Int32Array(after.length + 1);
  let curr = new Int32Array(after.length + 1);
  for (let i = before.length - 1; i >= 0; i--) {
    curr.fill(0);
    const bi = before[i];
    for (let j = after.length - 1; j >= 0; j--) {
      curr[j] = bi === after[j] ? (prev[j + 1] as number) + 1 : Math.max(prev[j] as number, curr[j + 1] as number);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[0] as number;
}

describe("markdown ReDoS fixes parity and linear-time guarantees", () => {
  test("HEADING matches original regex across randomized edge cases", () => {
    const oldHeading = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
    const rng = mulberry32(101);
    const alphabet = ["#", " ", "\t", "a", "C", "\u2028", "\u2029", "x", "!"];
    const cases = [
      "# Title",
      "## Title ###  ",
      "### C#",
      "# foo # bar #",
      "# ###",
      "#   ",
      "#",
      "####### too many",
      "# Título\u2028continua",
      "# ok\u2028",
      "# a # \u2028 #",
    ];
    for (let t = 0; t < 300; t++) {
      const hashes = "#".repeat(1 + Math.floor(rng() * 7));
      const len = Math.floor(rng() * 14);
      let rest = "";
      for (let k = 0; k < len; k++) rest += alphabet[Math.floor(rng() * alphabet.length)];
      cases.push(hashes + rest);
    }
    for (const line of cases) {
      const m = oldHeading.exec(line);
      const blocks = parseMarkdown(line);
      if (m) {
        expect(blocks).toEqual([{ type: "heading", level: (m[1] as string).length, text: m[2] ?? "" }]);
      } else {
        expect(blocks.every((b) => b.type !== "heading")).toBe(true);
      }
    }
  });

  test("TABLE_RULE matches original regex across randomized inputs", () => {
    const oldTableRule = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
    const rng = mulberry32(202);
    const pieces = ["|", " ", "\t", ":", "---", "----", "--", "x", ""];
    const cases = [
      "|---|---|",
      "---",
      "  | :--- | ---: | :---: |  ",
      " :--- | ---: ",
      "| -- | --- |",
      "| --- | x |",
      "   ",
    ];
    for (let t = 0; t < 300; t++) {
      const len = 1 + Math.floor(rng() * 8);
      let rule = "";
      for (let k = 0; k < len; k++) rule += pieces[Math.floor(rng() * pieces.length)];
      cases.push(rule);
    }
    for (const rule of cases) {
      const expected = oldTableRule.test(rule);
      const actual = tableAt(["| a | b |", rule], 0) !== null;
      expect(actual).toBe(expected);
    }
  });

  test("withoutMarkedIds matches original cleanup chain across tricky punctuation", () => {
    const oldClean = (s: string) =>
      s
        .replace(/\(\s*[,;:]?\s*\)/g, "")
        .replace(/\s*[,;:]\s*(?=\))/g, "")
        .replace(/\(\s*[,;:]\s*/g, "(")
        .replace(/[ \t]+(?=[,.;:!?)])/g, "")
        .replace(/[ \t]{2,}/g, " ");
    const id = "artifact 01930000-0000-7000-8000-000000000000";
    const samples = [
      `(print, ${id})`,
      `(${id}, print)`,
      `(${id})`,
      `( , ${id} )`,
      `(a , ; ${id})`,
      `foo  ,  ${id}  )`,
      `   ;   ${id})`,
      `(a, b, ${id} ; ) test  .`,
      `hello   world  ,  ${id}  !`,
    ];
    for (const s of samples) {
      const stripped = s.replace(id, "");
      expect(plainInline(s)).toBe(oldClean(stripped));
    }
  });

  test("INLINE forbids '[' inside link text and all 4 patterns stay linear on large pathological inputs", () => {
    expect(INLINE.exec("[click](https://example.com)")?.[4]).toBe("[click](https://example.com)");
    expect(INLINE.exec("[[Wiki Page]]")?.[6]).toBe("[[Wiki Page]]");
    expect(INLINE.exec("[outer [inner](https://example.com)")?.[4]).toBe("[inner](https://example.com)");

    const uuid = "artifact 01930000-0000-7000-8000-000000000000";
    const t0 = performance.now();
    parseMarkdown(`# a${" ".repeat(10_000)}x`);
    tableAt(["| a | b |", `${" ".repeat(10_000)}x`], 0);
    tableAt(["| a | b |", `| ---${" ".repeat(10_000)}x`], 0);
    plainInline(`(${" ".repeat(10_000)}a) ${uuid}`);
    plainInline(`${" ".repeat(10_000)}x, y ${uuid}`);
    plainInline(`${"[a ".repeat(10_000)}](`);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe("diffLines parity, optimality and del-before-add invariants", () => {
  const verify = (before: string[], after: string[], checkLcs = true) => {
    const diff = diffLines(before, after);
    expect(diff.filter((l) => l.kind !== "add").map((l) => l.text)).toEqual(before);
    expect(diff.filter((l) => l.kind !== "del").map((l) => l.text)).toEqual(after);
    if (checkLcs) {
      expect(diff.filter((l) => l.kind === "same").length).toBe(lcsLength(before, after));
    }
    for (let i = 1; i < diff.length; i++) {
      expect(diff[i - 1]?.kind === "add" && diff[i]?.kind === "del").toBe(false);
    }
  };

  test("edge cases: empty, identical, disjoint, prefix/suffix only", () => {
    verify([], []);
    verify(["a", "b"], []);
    verify([], ["a", "b"]);
    verify(["a", "b", "c"], ["a", "b", "c"]);
    verify(["a", "b"], ["c", "d"]);
    verify(["x", "a", "b", "y"], ["x", "c", "y"]);
  });

  test("randomized small diffs (DP path)", () => {
    const rng = mulberry32(303);
    const vocab = ["a", "b", "c", "d", "e"];
    for (let t = 0; t < 150; t++) {
      const n = Math.floor(rng() * 20);
      const m = Math.floor(rng() * 20);
      const before = Array.from({ length: n }, () => vocab[Math.floor(rng() * vocab.length)] as string);
      const after = Array.from({ length: m }, () => vocab[Math.floor(rng() * vocab.length)] as string);
      verify(before, after, true);
    }
  });

  test("medium and large diffs (Myers fast path, DP fallback, and full Myers path)", () => {
    const rng = mulberry32(404);
    // Medium with few edits -> Myers fast path (bn * am > 4096, <= 250_000, D <= 128)
    const medBefore = Array.from({ length: 200 }, (_, i) => `L${i}`);
    const medAfter = [...medBefore];
    medAfter[10] = "X10";
    medAfter.splice(80, 2, "Y80");
    medAfter.splice(150, 0, "Z150", "Z151");
    verify(medBefore, medAfter, true);

    // Medium completely rewritten -> exceeds MYERS_FAST_MAX_D, falls back to flat Int32Array DP
    const rewBefore = Array.from({ length: 180 }, (_, i) => `A${i}`);
    const rewAfter = Array.from({ length: 180 }, (_, i) => `B${i}`);
    verify(rewBefore, rewAfter, true);

    // Large (> 250_000 cells) -> full Myers path
    const bigBefore = Array.from({ length: 650 }, (_, i) => `row-${i}`);
    const bigAfter = [...bigBefore];
    for (let k = 5; k < 640; k += 40) {
      const r = rng();
      if (r < 0.4) bigAfter[k] = `mod-${k}`;
      else if (r < 0.7) bigAfter.splice(k, 1);
      else bigAfter.splice(k, 0, `ins-${k}`);
    }
    verify(bigBefore, bigAfter, true);
  });
});

describe("timezones caching and query matching parity", () => {
  test("zoneOptions caches by minute bucket, respects DST changes, and isolates nameOf functions", () => {
    const winter = new Date("2026-01-15T12:00:00Z");
    const summer = new Date("2026-07-15T12:00:00Z");
    const nameA = (z: string) => (z === "America/New_York" ? "New York A" : undefined);
    const nameB = (z: string) => (z === "America/New_York" ? "New York B" : undefined);

    const wA = zoneOptions(["UTC"], nameA, winter);
    const wA2 = zoneOptions(["UTC"], nameA, new Date("2026-01-15T12:00:45Z"));
    const wB = zoneOptions(["UTC"], nameB, winter);
    const sA = zoneOptions(["UTC"], nameA, summer);

    const nyWinterA = wA.rest.find((o) => o.zone === "America/New_York");
    const nyWinterA2 = wA2.rest.find((o) => o.zone === "America/New_York");
    const nyWinterB = wB.rest.find((o) => o.zone === "America/New_York");
    const nySummerA = sA.rest.find((o) => o.zone === "America/New_York");

    expect(nyWinterA?.offset).toBe(-300);
    expect(nyWinterA2?.offset).toBe(-300);
    expect(nyWinterA?.name).toBe("New York A");
    expect(nyWinterB?.name).toBe("New York B");
    expect(nySummerA?.offset).toBe(-240);
  });

  test("zoneMatchesQuery matches filterZones across text, accent and offset queries", () => {
    const at = new Date("2026-10-15T12:00:00Z");
    const list = ["UTC", "America/Sao_Paulo", "America/New_York", "Europe/Lisbon", "Asia/Kolkata", "Asia/Tokyo"].map(
      (z) => zoneOption(z, undefined, at),
    );
    for (const q of ["", "   ", "sao paulo", "NEW YORK", "-3", "gmt-3", "UTC+5:30", "utc", "zzzz"]) {
      const expected = filterZones(list, q).map((o) => o.zone);
      const actual = list.filter((o) => zoneMatchesQuery(o, q)).map((o) => o.zone);
      expect(actual).toEqual(expected);
    }
  });
});

describe("hover-pill closest() item lookup parity", () => {
  test("matches nested descendants inside .places__item and only direct button/a children in .sidebar__me--rail", () => {
    const stop = installHoverPill(document);
    try {
      const rail = document.createElement("div");
      rail.className = "sidebar__me--rail";
      rail.innerHTML = `<button class="direct"><span class="inner">Me</span></button><div class="wrap"><button class="nested">Nested</button></div>`;
      document.body.append(rail);

      fireEvent.pointerOver(rail.querySelector(".nested") as HTMLElement, { pointerType: "mouse" });
      expect(rail.querySelector(".vd-hover-pill")).toBeNull();

      fireEvent.pointerOver(rail.querySelector(".inner") as HTMLElement, { pointerType: "mouse" });
      const pill = rail.querySelector(".vd-hover-pill") as HTMLElement;
      expect(pill).not.toBeNull();
      expect(pill.dataset.shown).toBe("true");
    } finally {
      stop();
      document.body.innerHTML = "";
    }
  });
});

describe("Tabs segmented ResizeObserver stability", () => {
  test("does not recreate ResizeObserver on unrelated re-renders", () => {
    let created = 0;
    let disconnected = 0;
    const RealRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor() {
        created++;
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnected++;
      }
    } as unknown as typeof ResizeObserver;
    try {
      const items = [
        { value: "a", label: "Alpha" },
        { value: "b", label: "Beta" },
      ];
      const view = render(
        el(
          Tabs,
          { variant: "segmented", value: "a", onValueChange: () => {}, label: "T", items },
          el(TabPanel, { value: "a" }, "A 0"),
        ),
      );
      expect(created).toBe(1);
      for (let i = 1; i <= 15; i++) {
        view.rerender(
          el(
            Tabs,
            { variant: "segmented", value: "a", onValueChange: () => {}, label: "T", items },
            el(TabPanel, { value: "a" }, `A ${i}`),
          ),
        );
      }
      expect(created).toBe(1);
      expect(disconnected).toBe(0);
      // Changing the active tab re-measures and re-observes.
      view.rerender(
        el(
          Tabs,
          { variant: "segmented", value: "b", onValueChange: () => {}, label: "T", items },
          el(TabPanel, { value: "b" }, "B"),
        ),
      );
      expect(created).toBe(2);
      expect(disconnected).toBe(1);
    } finally {
      globalThis.ResizeObserver = RealRO;
    }
  });
});

describe("VoicePlayer clock throttle and drawVoiceWave batching", () => {
  test("drawVoiceWave batches played and unplayed bars into at most 2 bar fill() calls", () => {
    let fills = 0;
    const g = {
      fillStyle: "",
      setTransform() {},
      clearRect() {},
      beginPath() {},
      fill() {
        fills++;
      },
      roundRect() {},
      arc() {},
    };
    const canvas = document.createElement("canvas");
    Object.defineProperty(canvas, "clientWidth", { value: 263 });
    Object.defineProperty(canvas, "clientHeight", { value: 30 });
    canvas.getContext = (() => g) as unknown as HTMLCanvasElement["getContext"];
    const style = spyOn(globalThis, "getComputedStyle").mockImplementation(
      () => ({ color: "", getPropertyValue: (p: string) => (p === "--voice-on" ? "#111" : "#999") }) as never,
    );
    try {
      const peaks = Array.from({ length: 48 }, (_, i) => (i % 10) / 10);
      drawVoiceWave(canvas, peaks, { progress: 0.5, handle: true });
      // 1 fill for played bars + 1 fill for unplayed bars + 1 fill for handle = 3 total.
      expect(fills).toBe(3);
      fills = 0;
      drawVoiceWave(canvas, peaks, { progress: 0, handle: false });
      expect(fills).toBe(1);
      fills = 0;
      drawVoiceWave(canvas, peaks, { progress: 1, handle: false });
      expect(fills).toBe(1);
    } finally {
      style.mockRestore();
    }
  });

  test("VoicePlayer skips React re-renders when playback stays within the same second", async () => {
    const realAudio = globalThis.Audio;
    const realRaf = globalThis.requestAnimationFrame;
    const realCaf = globalThis.cancelAnimationFrame;
    let rafCb: FrameRequestCallback | null = null;
    const audioRef: { current: FakeAudio | null } = { current: null };
    class FakeAudio {
      currentTime = 0;
      playbackRate = 1;
      onerror: (() => void) | null = null;
      onended: (() => void) | null = null;
      constructor() {
        audioRef.current = this;
      }
      play() {
        return Promise.resolve();
      }
      pause() {}
    }
    globalThis.Audio = FakeAudio as unknown as typeof Audio;
    globalThis.requestAnimationFrame = (cb) => {
      rafCb = cb;
      return 1;
    };
    globalThis.cancelAnimationFrame = () => {
      rafCb = null;
    };
    try {
      const labels = {
        play: "Play",
        pause: "Pause",
        seek: "Seek",
        speed: (s: number) => `${s}x`,
        expired: "Exp",
        showText: "Show",
        hideText: "Hide",
        cantPlay: "Err",
        retry: "Retry",
      };
      render(createElement(VoicePlayer, { src: "/a", peaks: [0.2, 0.8], durationMs: 10_000, labels }));
      await act(async () => fireEvent.click(within(document.body).getByRole("button", { name: "Play" })));
      const timeEl = document.querySelector(".ac-voice__time") as HTMLElement;
      const slider = within(document.body).getByRole("slider");
      const mutations: MutationRecord[] = [];
      const mo = new MutationObserver((recs) => mutations.push(...recs));
      mo.observe(timeEl, { childList: true, characterData: true, subtree: true });

      // 20 frames within 0.05s..0.40s (all round to 0s): at most 1 state transition (from -1 -> 0).
      for (let i = 1; i <= 20; i++) {
        if (audioRef.current) audioRef.current.currentTime = i * 0.02;
        await act(async () => rafCb?.(i * 16));
      }
      expect(timeEl.textContent).toBe("0:00");
      expect(slider.getAttribute("aria-valuenow")).toBe("0");
      mutations.length = 0;

      // More frames still rounding to 0s -> zero DOM updates.
      for (let i = 0; i < 10; i++) {
        if (audioRef.current) audioRef.current.currentTime = 0.41 + i * 0.005;
        await act(async () => rafCb?.(400 + i * 16));
      }
      expect(mutations.length).toBe(0);

      // Crossing into 1s updates displayed clock and aria-valuenow.
      if (audioRef.current) audioRef.current.currentTime = 1.1;
      await act(async () => rafCb?.(1100));
      expect(timeEl.textContent).toBe("0:01");
      expect(slider.getAttribute("aria-valuenow")).toBe("1");
      mo.disconnect();
    } finally {
      globalThis.Audio = realAudio;
      globalThis.requestAnimationFrame = realRaf;
      globalThis.cancelAnimationFrame = realCaf;
    }
  });
});

describe("lazy-mount Radix wrappers parity", () => {
  test("closed Dialog, DetailsDialog and CommandPalette mount nothing until first open", () => {
    const d = render(el(Dialog, { open: false, onOpenChange: () => {}, title: "D", closeLabel: "Close" }, "Body"));
    expect(d.container.innerHTML).toBe("");
    d.unmount();

    const dd = render(
      el(DetailsDialog, { open: false, onOpenChange: () => {}, title: "DD", closeLabel: "Close" }, "Body"),
    );
    expect(dd.container.innerHTML).toBe("");
    dd.unmount();

    const cp = render(
      createElement(CommandPalette, {
        open: false,
        onOpenChange: () => {},
        items: [],
        label: "CP",
        placeholder: "Search",
        listLabel: "List",
        emptyText: () => "Empty",
      }),
    );
    expect(cp.container.innerHTML).toBe("");
    cp.unmount();
  });

  test("trigger DOM nodes stay identical across lazy open and close cycles", async () => {
    const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

    function Harness() {
      const [s, setS] = useState("a");
      const [ss, setSs] = useState("a");
      const [t, setT] = useState("09:00");
      const [d, setD] = useState<string | null>("2026-10-20");
      const [f, setF] = useState<string[]>([]);
      return createElement(
        "div",
        { style: { display: "flex", flexWrap: "wrap", gap: "8px", padding: "16px" } },
        createElement(Select, {
          "aria-label": "S",
          value: s,
          onValueChange: setS,
          options: [
            { value: "a", label: "A" },
            { value: "b", label: "B" },
          ],
        }),
        createElement(SearchSelect, {
          "aria-label": "SS",
          value: ss,
          onValueChange: setSs,
          options: [
            { value: "a", label: "Alpha" },
            { value: "b", label: "Beta" },
          ],
          labels: { search: "Find", searchPlaceholder: "Find", noResults: "None", list: "Items" },
        }),
        createElement(TimeSelect, { "aria-label": "T", value: t, onChange: setT }),
        createElement(DatePicker, {
          "aria-label": "D",
          value: d,
          onChange: setD,
          locale: "pt-BR",
          labels: { previousMonth: "Prev", nextMonth: "Next", choose: "Pick" },
        }),
        createElement(FilterChip, {
          label: "F",
          icon: "file",
          clearLabel: "Clear",
          value: f,
          onChange: setF,
          options: [{ value: "x", label: "X" }],
        }),
        el(
          Popover,
          { label: "Pop", trigger: createElement("button", { type: "button" }, "Open Pop") },
          createElement("p", null, "Inside"),
        ),
      );
    }

    render(createElement(Harness));
    const body = within(document.body);

    const sel = body.getByRole("combobox", { name: "S" });
    await act(async () => fireEvent.click(sel));
    expect(sel.isConnected).toBe(true);
    expect(sel.getAttribute("aria-expanded")).toBe("true");
    await act(async () => fireEvent.keyDown(body.getByRole("listbox"), { key: "Escape" }));
    await flush();
    expect(body.getByRole("combobox", { name: "S" })).toBe(sel);
    expect(sel.getAttribute("aria-expanded")).toBe("false");

    const ssel = body.getByRole("combobox", { name: "SS" });
    await act(async () => fireEvent.click(ssel));
    expect(body.getByRole("combobox", { name: "SS" })).toBe(ssel);
    expect(ssel.getAttribute("aria-expanded")).toBe("true");
    await act(async () => fireEvent.click(ssel));
    await flush();
    expect(ssel.getAttribute("aria-expanded")).toBe("false");

    const ts = body.getByRole("combobox", { name: "T" });
    await act(async () => fireEvent.click(ts));
    expect(body.getByRole("combobox", { name: "T" })).toBe(ts);
    await act(async () => fireEvent.keyDown(ts, { key: "Escape" }));
    await flush();

    const dp = body.getByRole("button", { name: "D" });
    await act(async () => fireEvent.click(dp));
    expect(body.getByRole("button", { name: "D" })).toBe(dp);
    expect(dp.getAttribute("aria-expanded")).toBe("true");
    await act(async () => fireEvent.click(dp));
    await flush();
    expect(dp.getAttribute("aria-expanded")).toBe("false");

    const fc = body.getByRole("button", { name: "F" });
    await act(async () => fireEvent.click(fc));
    expect(body.getByRole("button", { name: "F" })).toBe(fc);
    expect(fc.getAttribute("aria-expanded")).toBe("true");
    await act(async () => fireEvent.click(fc));
    await flush();
    expect(fc.getAttribute("aria-expanded")).toBe("false");

    const pop = body.getByRole("button", { name: "Open Pop" });
    await act(async () => fireEvent.click(pop));
    expect(body.getByRole("button", { name: "Open Pop" })).toBe(pop);
    expect(body.getByRole("dialog", { name: "Pop" })).toBeTruthy();
    await act(async () => fireEvent.click(pop));
    await flush();
    expect(body.queryByRole("dialog", { name: "Pop" })).toBeNull();
  });
});
