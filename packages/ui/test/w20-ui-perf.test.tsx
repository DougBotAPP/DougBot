import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { DOUG_OUTLINE_BOX } from "../src/brand/doug-outline";
import { SwapLabel } from "../src/components/Button";
import { isApple, modKey, shortcut } from "../src/components/Kbd";
import { OptionList, type OptionListItem } from "../src/components/OptionList";
import { DougOutline } from "../src/components/PixelMarks";
import { ProviderLogo } from "../src/components/ProviderLogo";
import { StepTrack, type StepTrackStep } from "../src/components/StepTrack";
import { ToolBlock, type ToolBlockItem } from "../src/components/ToolBlock";
import { type UsageDay, UsageDays } from "../src/components/UsageDays";
import { cx } from "../src/cx";
import { WAVE_HEIGHT, WAVE_WIDTH, wavePixels } from "../src/gen-wave";
import { APPROVE, approveFrame, NAP, napFrame, READY, readyFrame } from "../src/motion/doug-scenes";
import { CONFETTI_MS, CONFETTI_PIECES, confettiPiece } from "../src/motion/micro";
import type { WidgetKind } from "../src/widgets/spec";
import { WidgetGlyph } from "../src/widgets/WidgetGlyph";

afterEach(() => cleanup());

/** Mount into a detached container (never attached to document.body) so geometry capture stays clean. */
function renderDetached(ui: ReactElement) {
  const container = document.createElement("div");
  return render(ui, { container });
}

describe("cx", () => {
  test("joins truthy class names identically to filter(Boolean).join(' ')", () => {
    const cases: Array<Array<string | false | null | undefined>> = [
      [],
      [false, null, undefined, ""],
      ["ac-btn"],
      [undefined, "ac-btn", false, "ac-btn--primary", "", null, "ac-btn--sm"],
      ["a", "b", "c"],
      ["", "only", ""],
    ];
    for (const args of cases) {
      expect(cx(...args)).toBe(args.filter(Boolean).join(" "));
    }
  });
});

describe("Button and BootButton tree-shaking purity", () => {
  test("top-level createButton and lazy calls carry /* @__PURE__ */ annotations", async () => {
    const buttonSrc = await Bun.file(new URL("../src/components/Button.tsx", import.meta.url).pathname).text();
    const bootSrc = await Bun.file(new URL("../src/components/BootButton.tsx", import.meta.url).pathname).text();
    expect(buttonSrc).toContain("/* @__PURE__ */ createButton(");
    expect(bootSrc).toContain("/* @__PURE__ */ lazy(");
    expect(bootSrc).toContain("/* @__PURE__ */ createButton(");
  });

  test("SwapLabel toggles visible label and aria-hidden state", () => {
    const { container, rerender } = renderDetached(<SwapLabel label="Copy" alt="Copied" showAlt={false} />);
    const spans = container.querySelectorAll(".ac-swap > span");
    expect(spans).toHaveLength(2);
    expect(spans[0]?.getAttribute("aria-hidden")).toBeNull();
    expect(spans[1]?.getAttribute("aria-hidden")).toBe("true");
    rerender(<SwapLabel label="Copy" alt="Copied" showAlt />);
    expect(spans[0]?.getAttribute("aria-hidden")).toBe("true");
    expect(spans[1]?.getAttribute("aria-hidden")).toBeNull();
  });
});

describe("WidgetGlyph lazy rendering", () => {
  test("avoids top-level eager JSX map and renders every widget kind plus fallback", async () => {
    const src = await Bun.file(new URL("../src/widgets/WidgetGlyph.tsx", import.meta.url).pathname).text();
    expect(src).not.toContain("const GLYPHS");

    const kinds: Array<WidgetKind | "auto"> = ["auto", "kpi", "line", "bars", "list", "text", "goal"];
    const htmlByKind = new Map<string, string>();
    for (const kind of kinds) {
      const { container, unmount } = renderDetached(<WidgetGlyph kind={kind} size={28} />);
      const svg = container.querySelector("svg.ac-wglyph");
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute("viewBox")).toBe("0 0 28 24");
      expect(svg?.getAttribute("width")).toBe("28");
      expect(svg?.getAttribute("height")).toBe("24");
      htmlByKind.set(kind, svg?.innerHTML ?? "");
      unmount();
    }
    expect(htmlByKind.get("kpi")).toContain("42");
    expect(htmlByKind.get("goal")).toContain("<rect");
    // Unknown runtime kind falls back to the auto glyph.
    const { container } = renderDetached(<WidgetGlyph kind={"unknown" as WidgetKind} size={28} />);
    expect(container.querySelector("svg.ac-wglyph")?.innerHTML).toBe(htmlByKind.get("auto"));
  });
});

describe("gen-wave pixel-exact synthesis", () => {
  test("wavePixels matches the direct analytical formula with zero byte diffs across all 1,843,200 bytes", () => {
    const ref = new Uint8ClampedArray(WAVE_WIDTH * WAVE_HEIGHT * 4);
    const fold = (u: number, v: number) =>
      0.5 + 0.12 * Math.sin(u * 7 - 0.8) + 0.05 * Math.sin(u * 13 + 1) + 0.36 * v + 0.035 * Math.sin(v * 6 + u * 9);
    const pitch = 8;
    for (let x = 0; x < WAVE_WIDTH; x++) {
      const u = x / WAVE_WIDTH;
      const twist = Math.cos(7 * u);
      const mid = fold(u, -0.19 * twist);
      const rim = Math.min(1, u * 10, (1 - u) * 10);
      for (
        let y = Math.max(0, Math.floor((mid - 0.21) * WAVE_HEIGHT));
        y < Math.min(WAVE_HEIGHT, (mid + 0.21) * WAVE_HEIGHT);
        y++
      ) {
        const t = (y / WAVE_HEIGHT - mid) * 4.8;
        const at = (y * WAVE_WIDTH + x) * 4;
        const light = (1 - t * t) ** 3;
        ref[at] = 179;
        ref[at + 1] = 219;
        ref[at + 2] = 218 - 110 * t;
        ref[at + 3] = 54 * light * rim;
      }
    }
    for (let i = 0; i < WAVE_WIDTH / pitch; i++) {
      const u = ((i + 0.5) * pitch) / WAVE_WIDTH;
      const twist = Math.cos(7 * u);
      const rim = Math.min(1, u * 10, (1 - u) * 10);
      for (let j = -26; j <= 26; j++) {
        const v = j / 26;
        const slope = v + 0.19 * twist;
        const light = Math.exp(-7 * slope * slope);
        const alpha = (1 - v * v) ** 2 * rim * (0.26 + 0.74 * light);
        if (alpha < 0.01) continue;
        const x = u * WAVE_WIDTH + 23 * v * twist;
        const y = WAVE_HEIGHT * fold(u, v);
        const radius = 1.28 + 1.18 * light;
        const lime = Math.exp(-29 * (slope - 0.22) ** 2);
        const r = 126 + 113 * light - 83 * lime;
        const g = 176 + 69 * light + 37 * lime;
        const b = 216 + 26 * light - 161 * lime;
        for (let py = Math.floor(y) - 3; py <= Math.floor(y) + 3; py++) {
          if (py < 0 || py >= WAVE_HEIGHT) continue;
          for (let px = Math.floor(x) - 3; px <= Math.floor(x) + 3; px++) {
            if (px < 0 || px >= WAVE_WIDTH) continue;
            const coverage = radius + 0.5 - Math.sqrt((px + 0.5 - x) ** 2 + (py + 0.5 - y) ** 2);
            if (coverage <= 0) continue;
            const at = (py * WAVE_WIDTH + px) * 4;
            const a = 255 * alpha * Math.min(1, coverage);
            if (a < (ref[at + 3] ?? 0)) continue;
            ref[at] = r;
            ref[at + 1] = g;
            ref[at + 2] = b;
            ref[at + 3] = a;
          }
        }
      }
    }

    const actual = wavePixels();
    expect(actual.byteLength).toBe(1_843_200);
    let diffs = 0;
    for (let i = 0; i < ref.length; i++) {
      if (actual[i] !== ref[i]) diffs++;
    }
    expect(diffs).toBe(0);
  });
});

describe("motion hot paths bit-exact parity", () => {
  test("doug-scenes readyFrame, approveFrame, and napFrame match analytical formulas bit-for-bit", () => {
    for (const ms of [READY.confettiFrom + 1, 2200, 2900, READY.confettiTo - 1]) {
      const f = readyFrame(ms);
      expect(f.confetti).toHaveLength(26);
      const u = (ms - READY.confettiFrom) / 1000;
      for (let i = 0; i < 26; i++) {
        const a = (i / 26) * Math.PI * 2 + i;
        const v = 0.62 + ((i * 37) % 50) / 96;
        const p = f.confetti[i];
        expect(p?.x).toBe(0.5 + Math.cos(a) * v * u);
        expect(p?.y).toBe(0.5 + Math.sin(a) * v * u + 0.62 * u * u);
        expect(p?.turn).toBe(((i * 53) % 360) + u * 360);
        expect(p?.light).toBe(i % 3 === 0);
      }
    }

    const up = APPROVE.height - 8;
    const cxApprove = APPROVE.width / 2;
    for (const dt of [1, 250, 750, APPROVE.confetti - 1]) {
      const f = approveFrame(1000 + dt, 1000, true, true);
      expect(f.confetti).toHaveLength(16);
      const u = dt / 1000;
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2 + i;
        const v = 40 + ((i * 37) % 36);
        const p = f.confetti[i];
        expect(p?.x).toBe(cxApprove + Math.cos(a) * v * u);
        expect(p?.y).toBe(up - 6 + Math.sin(a) * v * u + 60 * u * u);
        expect(p?.turn).toBe(((i * 53) % 360) + u * 360);
        expect(p?.light).toBe(i % 3 === 0);
      }
    }

    for (const ms of [0, 350, 900, 1399]) {
      const f = napFrame(ms, null);
      expect(f.zz).toHaveLength(3);
      for (let i = 0; i < 3; i++) {
        const k = (ms / NAP.zzMs + i / 3) % 1;
        const z = f.zz[i];
        expect(z?.x).toBe(0.86 + k * 0.27);
        expect(z?.y).toBe(0.2 - k * 0.42);
        expect(z?.size).toBe(0.11 + k * 0.08);
        expect(z?.opacity).toBe(Math.sin(k * Math.PI) * 0.85);
      }
    }
  });

  test("micro confettiPiece matches analytical formula bit-for-bit in range and out of range", () => {
    for (const i of [-1, 0, 1, 4, 9, 10, 11, 2.5]) {
      for (const ms of [-10, 0, 120, 310, 500, CONFETTI_MS, CONFETTI_MS + 50]) {
        const actual = confettiPiece(i, ms);
        const k = ms <= 0 ? 0 : ms >= CONFETTI_MS ? 1 : ms / CONFETTI_MS;
        const angle = -Math.PI / 2 + ((i / (CONFETTI_PIECES - 1)) * 2 - 1) * 1.15;
        const speed = 26 + ((i * 37) % 11);
        const out = 1 - (1 - k) ** 2;
        expect(Object.is(actual.x, Math.cos(angle) * speed * out)).toBe(true);
        expect(Object.is(actual.y, Math.sin(angle) * speed * out + 18 * k * k)).toBe(true);
        expect(Object.is(actual.rotate, (i % 2 ? 1 : -1) * 220 * k)).toBe(true);
        expect(Object.is(actual.opacity, k < 0.6 ? 1 : 1 - (k - 0.6) / 0.4)).toBe(true);
      }
    }
  });
});

describe("ProviderLogo", () => {
  test("sets decoding='async' on image marks and generates gradient ids only for gradient marks", () => {
    const imgView = renderDetached(<ProviderLogo id="gemini" size="sm" />);
    const img = imgView.container.querySelector("img");
    expect(img?.getAttribute("decoding")).toBe("async");
    expect(img?.getAttribute("width")).toBe("16");
    imgView.unmount();

    const monoView = renderDetached(<ProviderLogo id="claude" size="sm" />);
    expect(monoView.container.querySelector("linearGradient")).toBeNull();
    expect(monoView.container.querySelector("path")?.hasAttribute("fill")).toBe(false);
    monoView.unmount();

    const gradView = renderDetached(
      <>
        <ProviderLogo id="minimax" size="sm" />
        <ProviderLogo id="minimax" size="xs" />
      </>,
    );
    const grads = [...gradView.container.querySelectorAll("linearGradient")];
    expect(grads).toHaveLength(2);
    expect(grads[0]?.id).toMatch(/^ac-brand-/);
    expect(grads[0]?.id).not.toBe(grads[1]?.id);
  });
});

describe("ToolBlock one mode", () => {
  test("renders single line without notes and prepends notes when present", () => {
    const baseLine = {
      key: "l1",
      state: "done" as const,
      logo: <span data-logo="1" />,
      label: "Checked repo",
      detail: <div data-detail="1">Body</div>,
    };
    const withoutNotes = renderDetached(
      <ToolBlock logos={[]} head={{ text: "Done" }} items={[{ kind: "line", line: baseLine }]} label="Tools" one />,
    );
    const btn = withoutNotes.container.querySelector("button.ac-tools__row") as HTMLButtonElement;
    expect(btn).not.toBeNull();
    fireEvent.click(btn);
    expect(withoutNotes.container.querySelectorAll(".ac-tools__note")).toHaveLength(0);
    expect(withoutNotes.container.querySelector("[data-detail='1']")?.textContent).toBe("Body");
    withoutNotes.unmount();

    const items: ToolBlockItem[] = [
      { kind: "note", key: "n1", node: "First note" },
      { kind: "line", line: baseLine },
      { kind: "note", key: "n2", node: "Second note" },
    ];
    const withNotes = renderDetached(<ToolBlock logos={[]} head={{ text: "Done" }} items={items} label="Tools" one />);
    fireEvent.click(withNotes.container.querySelector("button.ac-tools__row") as HTMLButtonElement);
    const notes = [...withNotes.container.querySelectorAll(".ac-tools__note")].map((el) => el.textContent);
    expect(notes).toEqual(["First note", "Second note"]);
    expect(withNotes.container.querySelector("[data-detail='1']")?.textContent).toBe("Body");
  });
});

describe("StepTrack", () => {
  const mk = (i: number, extra: Partial<StepTrackStep> = {}): StepTrackStep => ({
    key: `s${i}`,
    icon: "code",
    label: `Step ${i}`,
    state: "done",
    ...extra,
  });

  test("never calls more() when unfolded, resolves peek > picked > now > last, and formats aria-label", () => {
    let moreCalls = 0;
    const steps: StepTrackStep[] = [
      mk(0, { title: "Read PR", time: "1s" }),
      mk(1, { state: "now", label: "Waiting" }),
      mk(2, { label: "", time: "3s" }),
    ];
    const { container } = renderDetached(
      <StepTrack
        steps={steps}
        more={(n) => {
          moreCalls++;
          return `${n} hidden`;
        }}
      />,
    );
    expect(moreCalls).toBe(0);
    const buttons = [...container.querySelectorAll("button.ac-track__node")];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Read PR · 1s", "Waiting", "3s"]);
    // Default told is the "now" step.
    expect(container.querySelector(".ac-track__label")?.textContent).toBe("Waiting");
    // Clicking step 0 picks it.
    fireEvent.click(buttons[0] as HTMLButtonElement);
    expect(container.querySelector(".ac-track__label")?.textContent).toBe("Read PR");
    expect(moreCalls).toBe(0);
    // Hovering step 2 overrides picked with peek.
    fireEvent.mouseEnter(buttons[2] as HTMLButtonElement);
    expect(container.querySelector(".ac-track__time")?.textContent).toContain("3s");
    fireEvent.mouseLeave(buttons[2] as HTMLButtonElement);
    expect(container.querySelector(".ac-track__label")?.textContent).toBe("Read PR");
    expect(moreCalls).toBe(0);
  });

  test("calls more(hidden) once per render when folded and wires onMore", () => {
    const seenCounts: number[] = [];
    let opened = 0;
    const steps = Array.from({ length: 12 }, (_, i) => mk(i));
    const { container } = renderDetached(
      <StepTrack
        steps={steps}
        max={8}
        more={(n) => {
          seenCounts.push(n);
          return `${n} more`;
        }}
        onMore={() => opened++}
      />,
    );
    expect(seenCounts).toEqual([5]);
    const moreBtn = container.querySelector(".ac-track__step.is-more button") as HTMLButtonElement;
    expect(moreBtn.getAttribute("aria-label")).toBe("5 more");
    fireEvent.click(moreBtn);
    expect(opened).toBe(1);
  });
});

describe("Kbd isApple caching", () => {
  test("updates cached result when navigator.platform or userAgent changes", () => {
    const orig = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const setNav = (value: unknown) =>
      Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
    try {
      setNav({ platform: "MacIntel", userAgent: "" });
      expect(isApple()).toBe(true);
      expect(modKey()).toBe("⌘");
      expect(shortcut("K")).toBe("⌘K");

      setNav({ platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" });
      expect(isApple()).toBe(false);
      expect(modKey()).toBe("Ctrl");
      expect(shortcut("K")).toBe("Ctrl+K");

      setNav({ platform: "", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)" });
      expect(isApple()).toBe(true);

      setNav({ platform: "", userAgent: "" });
      expect(isApple()).toBe(false);

      setNav(undefined);
      expect(isApple()).toBe(false);
    } finally {
      if (orig) Object.defineProperty(globalThis, "navigator", orig);
    }
  });
});

describe("DougOutline, OptionList, and UsageDays", () => {
  test("DougOutline preserves exact viewBox and strokeWidth from DOUG_OUTLINE_BOX", () => {
    const side = Math.max(DOUG_OUTLINE_BOX.w, DOUG_OUTLINE_BOX.h);
    const line = side / 7;
    const frame = side + line;
    const expectedViewBox = `${DOUG_OUTLINE_BOX.x + DOUG_OUTLINE_BOX.w / 2 - frame / 2} ${DOUG_OUTLINE_BOX.y + DOUG_OUTLINE_BOX.h / 2 - frame / 2} ${frame} ${frame}`;
    const { container } = renderDetached(<DougOutline size={16} label="Waiting" />);
    const svg = container.querySelector("svg.ac-dougline");
    expect(svg?.getAttribute("viewBox")).toBe(expectedViewBox);
    expect(svg?.getAttribute("aria-label")).toBe("Waiting");
    expect(svg?.querySelector("path")?.getAttribute("stroke-width")).toBe(String(line));
  });

  test("OptionList renders chosen children in both rows and cards layouts", () => {
    const options: OptionListItem<"a" | "b">[] = [
      { value: "a", title: "Alpha", children: <div data-child="a">Alpha settings</div> },
      { value: "b", title: "Beta", children: <div data-child="b">Beta settings</div> },
    ];
    const rows = renderDetached(<OptionList value="a" onValueChange={() => {}} options={options} />);
    expect(rows.container.querySelector("[data-child='a']")?.textContent).toBe("Alpha settings");
    expect(rows.container.querySelector("[data-child='b']")).toBeNull();
    rows.unmount();

    const cards = renderDetached(<OptionList value="b" onValueChange={() => {}} options={options} layout="cards" />);
    expect(cards.container.querySelector(".ac-optrow__more--cards [data-child='b']")?.textContent).toBe(
      "Beta settings",
    );
    expect(cards.container.querySelector("[data-child='a']")).toBeNull();
  });

  test("UsageDays skips non-positive parts, clamps heights at 100%, and marks ahead days", () => {
    const days: UsageDay[] = [
      {
        key: "d1",
        title: "Day 1",
        parts: [
          { key: "p0", value: 0 },
          { key: "p1", value: -5 },
          { key: "p2", value: 42, style: { opacity: 0.8 } },
          { key: "p3", value: 140 },
        ],
      },
      { key: "d2", parts: [{ key: "zero", value: 0 }] },
      { key: "d3", ahead: true, parts: [{ key: "ignored", value: 50 }] },
    ];
    const { container } = renderDetached(<UsageDays days={days} label="Monthly usage" />);
    const cols = [...container.querySelectorAll(".ac-usage-days__day")];
    expect(cols).toHaveLength(3);
    const d1Bars = [...(cols[0]?.querySelectorAll("i") ?? [])] as HTMLElement[];
    expect(d1Bars).toHaveLength(2);
    expect(d1Bars[0]?.style.height).toBe("42%");
    expect(d1Bars[0]?.style.opacity).toBe("0.8");
    expect(d1Bars[1]?.style.height).toBe("100%");
    expect(cols[1]?.querySelectorAll("i")).toHaveLength(0);
    expect(cols[2]?.classList.contains("ac-usage-days__day--ahead")).toBe(true);
    expect(cols[2]?.querySelectorAll("i")).toHaveLength(0);
  });
});
