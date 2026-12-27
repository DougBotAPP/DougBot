import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { sectorMarkSvg } from "../src/brand/sector-marks";
import { clipWhole, cutWhole } from "../src/clip";
import { codeAndBoldParts } from "../src/code-words-parts";
import { AnswerBlock } from "../src/components/AnswerCards";
import { QrCode } from "../src/components/QrCode";
import { ToolLevelStrip } from "../src/components/ToolPixels";
import { widgetIcons } from "../src/home-widgets/icons";
import { validateHomeWidgetSpec } from "../src/home-widgets/spec";
import {
  ALL_HOME_WIDGET_TEMPLATES,
  BLANK_HOME_WIDGET_SPEC,
  HOME_WIDGET_TEMPLATES,
} from "../src/home-widgets/templates";
import { useStripScroll } from "../src/hooks/useStripScroll";
import { extraIcons } from "../src/icons/extra";
import { widgetExtraIcons } from "../src/icons/widget-icons";
import { cutBytes, utf8Bytes } from "../src/mcp-apps";
import { DOUG_FACES, eyeShape } from "../src/motion/doug-face";
import { openingFrame } from "../src/motion/doug-walk";
import { type BadgePresence, badgeCells } from "../src/presence/badge";
import { quoteBlock, quotesIn, withoutQuotes } from "../src/quote";
import { avatarSky, avatarSkyCell, avatarSkyCells, avatarSkyTones } from "../src/sky/avatar";
import { selectionSkyUrl } from "../src/sky/selection";
import { createDougHead, mountDougStage } from "../src/stage/doug-stage";
import { describeToolName } from "../src/tool-names";
import { glassSlices, widgetTileVars, widgetTones } from "../src/widgets/tiles";
import { WidgetBody } from "../src/widgets/WidgetBody";

afterEach(cleanup);

describe("W17 UI performance & parity regressions", () => {
  test("useStripScroll gates non-passive wheel listener behind ResizeObserver and tolerates empty/undefined RO entries", async () => {
    const savedRo = globalThis.ResizeObserver;
    let triggerRo: ((entries?: ResizeObserverEntry[]) => void) | undefined;
    globalThis.ResizeObserver = class {
      cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        triggerRo = (entries) =>
          (cb as (e: ResizeObserverEntry[] | undefined, o: ResizeObserver) => void)(
            entries,
            this as unknown as ResizeObserver,
          );
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    let sw = 400;
    const cw = 400;
    let wheelAdds = 0;
    let wheelRemoves = 0;

    function Strip() {
      const ref = useRef<HTMLDivElement>(null);
      useStripScroll(ref);
      return <div ref={ref} data-testid="strip" />;
    }

    const origAdd = HTMLElement.prototype.addEventListener;
    const origRemove = HTMLElement.prototype.removeEventListener;
    HTMLElement.prototype.addEventListener = function (this: HTMLElement, type: string, ...args: unknown[]) {
      if (type === "wheel" && this.getAttribute?.("data-testid") === "strip") wheelAdds++;
      return Reflect.apply(origAdd, this, [type, ...args]);
    } as typeof HTMLElement.prototype.addEventListener;
    HTMLElement.prototype.removeEventListener = function (this: HTMLElement, type: string, ...args: unknown[]) {
      if (type === "wheel" && this.getAttribute?.("data-testid") === "strip") wheelRemoves++;
      return Reflect.apply(origRemove, this, [type, ...args]);
    } as typeof HTMLElement.prototype.removeEventListener;

    try {
      const view = render(<Strip />);
      const strip = view.getByTestId("strip");
      Object.defineProperty(strip, "scrollWidth", { get: () => sw, configurable: true });
      Object.defineProperty(strip, "clientWidth", { get: () => cw, configurable: true });
      await new Promise((r) => setTimeout(r, 30));

      // Trigger ResizeObserver with undefined and empty entries — must not throw and must detach wheel for fitting strip.
      expect(() => triggerRo?.(undefined)).not.toThrow();
      expect(() => triggerRo?.([])).not.toThrow();
      const addsWhenFitting = wheelAdds;
      expect(wheelRemoves).toBe(addsWhenFitting);

      // Now overflow: ResizeObserver attaches non-passive wheel listener.
      sw = 1000;
      triggerRo?.([{ target: strip } as unknown as ResizeObserverEntry]);
      expect(wheelAdds).toBe(addsWhenFitting + 1);

      // Wheel scrolls horizontally; ctrlKey or horizontal delta early-returns.
      strip.scrollLeft = 100;
      fireEvent.wheel(strip, { deltaY: 50 });
      expect(strip.scrollLeft).toBe(150);
      const ctrlWheel = new WheelEvent("wheel", { deltaY: 50, bubbles: true, cancelable: true });
      Object.defineProperty(ctrlWheel, "ctrlKey", { value: true });
      strip.dispatchEvent(ctrlWheel);
      expect(strip.scrollLeft).toBe(150);
      fireEvent.wheel(strip, { deltaX: 80, deltaY: 20 });
      expect(strip.scrollLeft).toBe(150);

      // Fit again: listener detached.
      sw = 400;
      triggerRo?.([{ target: strip } as unknown as ResizeObserverEntry]);
      expect(wheelRemoves).toBe(wheelAdds);
    } finally {
      HTMLElement.prototype.addEventListener = origAdd;
      HTMLElement.prototype.removeEventListener = origRemove;
      globalThis.ResizeObserver = savedRo;
    }
  });

  test("doug-stage precomputes head URIs, dirty-checks setAttribute, and hides unused blur layers", () => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const head1 = createDougHead(svg, "green");
    const head2 = createDougHead(svg, "green");
    const img1 = head1.g.querySelector("image")?.getAttribute("href");
    const img2 = head2.g.querySelector("image")?.getAttribute("href");
    expect(img1).toBeTruthy();
    expect(img1).toBe(img2);

    const pose = { x: 0.5, y: 0.5, size: 1, turn: 0, squashX: 1, squashY: 1 };
    const eyes = { face: "idle" as const, lookX: 0, lookY: 0, blink: 0 };
    head1.draw(pose, eyes, 1);

    let writes = 0;
    const origSet = head1.g.setAttribute.bind(head1.g);
    head1.g.setAttribute = ((k: string, v: string) => {
      writes++;
      origSet(k, v);
    }) as typeof head1.g.setAttribute;
    head1.draw(pose, eyes, 1);
    expect(writes).toBe(0);

    const stageSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg") as SVGSVGElement;
    const stage = mountDougStage(stageSvg);
    const glow = stageSvg.querySelector(".db-stage__glow");
    const floor = stageSvg.querySelector(".db-stage__floor");
    expect(glow?.getAttribute("display")).toBe("none");
    expect(floor?.getAttribute("display")).toBe("none");

    const waitFrame = openingFrame(5000, null, false);
    stage.draw(waitFrame);
    expect(glow?.getAttribute("display")).toBe("none");
    expect(floor?.getAttribute("display")).toBe("none");

    // Draw a frame with active glow & floor, then back to hidden.
    stage.draw({ ...waitFrame, glow: 0.5, floor: 0.8, outside: 1, dougOpacity: 1 });
    expect(glow?.getAttribute("display")).toBe("inline");
    expect(floor?.getAttribute("display")).toBe("inline");
    stage.draw({ ...waitFrame, glow: 0, floor: 0, outside: 0, doug: null, dougOpacity: 0 });
    expect(glow?.getAttribute("display")).toBe("none");
    expect(floor?.getAttribute("display")).toBe("none");
    stage.destroy();
  });

  test("WidgetBody preserves exact DOM structure for KPI and Goal count-up", () => {
    const view = render(
      <WidgetBody
        spec={{ kind: "kpi", value: 1200, prefix: "R$", suffix: "★", spark: [1, 2, 3, 4] }}
        status="ok"
        color="sky"
        size={{ w: 2, h: 1 }}
        locale="pt-BR"
      />,
    );
    expect(view.container.querySelector(".wk-num")?.getAttribute("data-value")).toBe("1200");
    expect(view.container.querySelector(".wk-num > span")?.textContent).toBe("1.200");
    expect(view.container.querySelector(".wk-spark")).toBeTruthy();

    view.rerender(
      <WidgetBody
        spec={{ kind: "goal", pct: 75, line: "3 de 4" }}
        status="ok"
        color="sky"
        size={{ w: 2, h: 1 }}
        locale="pt-BR"
      />,
    );
    expect(view.container.querySelector(".wk-num > span")?.textContent).toBe("75");
    expect(view.container.querySelector(".wk-num__pct")?.textContent).toBe("%");
  });

  test("badgeCells memoizes all 16 finite combinations", () => {
    const presences: BadgePresence[] = ["online", "away", "busy", "out", "offline", "hidden", "working", "waiting"];
    for (const p of presences) {
      for (const ring of [true, false]) {
        const first = badgeCells(p, ring);
        const second = badgeCells(p, ring);
        expect(second).toBe(first);
        expect(first.size).toBe(ring ? 11 : 9);
        expect(first.cells.length).toBeGreaterThan(0);
      }
    }
  });

  test("codeAndBoldParts iterative loop handles large inputs without stack overflow and matches edge cases", () => {
    expect(codeAndBoldParts("Run `git push` by **Ana** for `foo`", ["Ana", "foo", null, "", "Ana Silva"])).toEqual([
      { text: "Run " },
      { text: "git push", mark: "code" },
      { text: " by **" },
      { text: "Ana" },
      { text: "** for `" },
      { text: "foo" },
      { text: "`" },
    ]);
    expect(codeAndBoldParts("**a** `b` a b a b", ["a", "a b", "b"])).toEqual([
      { text: "**" },
      { text: "a" },
      { text: "** `" },
      { text: "b" },
      { text: "` " },
      { text: "a b" },
      { text: " " },
      { text: "a b" },
    ]);
    const huge = Array.from({ length: 3000 }, (_, i) => `Item ${i}: Ana Silva on \`db-prod\``).join("; ");
    const parts = codeAndBoldParts(huge, ["Ana Silva", "db-prod"]);
    expect(parts.length).toBeGreaterThan(6000);
    expect(
      parts.map((p) => (p.mark === "code" ? `\`${p.text}\`` : p.mark === "bold" ? `**${p.text}**` : p.text)).join(""),
    ).toBe(huge);
  });

  test("clip cutWhole/clipWhole matches Intl.Segmenter on long documents with emoji at boundary", () => {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const emojiDoc = `${"a".repeat(78)}👩🏿‍💻${" rest of a 110KB document. ".repeat(4000)}`;
    const expected = emojiDoc.slice(0, seg.segment(emojiDoc).containing(80)?.index ?? 0);
    expect(cutWhole(emojiDoc, 80)).toBe(expected);
    expect(cutWhole(emojiDoc, 80)).toBe("a".repeat(78));
    expect(clipWhole(emojiDoc, 81)).toBe(`${"a".repeat(78)}…`);
    expect(cutWhole("\u0600ab rest", 1)).toBe("");
    expect(cutWhole("a\r\nb", 2)).toBe("a");
  });

  test("home-widgets static templates and BLANK_HOME_WIDGET_SPEC match validator output exactly", () => {
    for (const template of ALL_HOME_WIDGET_TEMPLATES) {
      const checked = validateHomeWidgetSpec(template.spec);
      expect(checked.ok).toBe(true);
      if (checked.ok) expect(template.spec).toEqual(checked.value);
    }
    expect(HOME_WIDGET_TEMPLATES.length).toBe(7);
    const blankChecked = validateHomeWidgetSpec(BLANK_HOME_WIDGET_SPEC);
    expect(blankChecked.ok).toBe(true);
    if (blankChecked.ok) expect(BLANK_HOME_WIDGET_SPEC).toEqual(blankChecked.value);
  });

  test("QrCode renders crisp per-module path and keeps output stable across re-renders", () => {
    const view = render(<QrCode text="https://dougbot.app/connect" label="QR 1" />);
    const d1 = view.container.querySelector("path")?.getAttribute("d");
    expect(d1).toBeTruthy();
    expect(d1).toContain("h1v1h-1z");
    view.rerender(<QrCode text="https://dougbot.app/connect" label="QR 2" />);
    expect(view.container.querySelector("path")?.getAttribute("d")).toBe(d1);
    expect(view.container.querySelector("svg")?.getAttribute("aria-label")).toBe("QR 2");
  });

  test("widgets/tiles memoizes tones, slices, and CSS vars with bounded eviction", () => {
    expect(widgetTones("#ec4899", false)).toBe(widgetTones("#ec4899", false));
    expect(glassSlices("#ec4899", false)).toBe(glassSlices("#ec4899", false));
    expect(widgetTileVars("#ec4899", false)).toBe(widgetTileVars("#ec4899", false));
    // Evicts oldest entries past 128 without unbounded growth.
    const first = glassSlices("#000001", false);
    for (let i = 2; i <= 200; i++) glassSlices(`#${i.toString(16).padStart(6, "0")}`, false);
    expect(glassSlices("#000001", false)).not.toBe(first);
    expect(glassSlices("#000001", false)).toEqual(first);
  });

  test("sectorMarkSvg memoizes normalized keys and stays safe for prototype keys", () => {
    const skyBolt = sectorMarkSvg({ color: "sky", icon: "bolt" });
    expect(sectorMarkSvg({ color: "sky", icon: "bolt" })).toBe(skyBolt);
    const fallback = sectorMarkSvg({ color: "graphite", icon: "person" });
    expect(sectorMarkSvg({ color: "constructor", icon: "toString" })).toBe(fallback);
  });

  test("ToolLevelStrip counting sort orders levels identically to TOOL_LEVEL_ORDER", () => {
    const { container } = render(
      <ToolLevelStrip
        levels={["off", "approval", "write", "read", "off", "read", "approval", "write"]}
        label="8 tools"
      />,
    );
    const order = [...container.querySelectorAll("i")].map((el) => el.getAttribute("data-level"));
    expect(order).toEqual(["read", "read", "write", "write", "approval", "approval", "off", "off"]);
  });

  test("AnswerCards MapView rAF-coalesces rapid drags and flushes on pointerUp", () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    const queued = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      queued.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      queued.delete(id);
    }) as typeof cancelAnimationFrame;

    try {
      const view = render(
        <AnswerBlock
          directive={{ kind: "map", refs: ["p1", "p2"] }}
          cards={{
            p1: { id: "p1", kind: "place", title: "Café Um", url: null, rating: 4.8, lat: -23.55, lng: -46.63 },
            p2: { id: "p2", kind: "place", title: "Café Dois", url: null, rating: 4.5, lat: -23.56, lng: -46.64 },
          }}
          views={{
            pictureUrl: () => null,
            tileUrl: (z, x, y) => `/tile/${z}/${x}/${y}`,
            language: "pt-BR",
            words: {
              openNow: "Aberto",
              closedNow: "Fechado",
              expandMap: "Expandir",
              mapTitle: "Mapa",
              close: "Fechar",
              zoomIn: "Mais",
              zoomOut: "Menos",
              sources: "Fontes",
              attribution: "OSM",
            },
          }}
        />,
      );
      // Open expanded interactive map
      fireEvent.click(view.getByRole("button", { name: "Expandir" }));
      const mapEl = document.querySelector<HTMLElement>(".ac-answer-map--big .ac-answer-map__view");
      expect(mapEl).toBeTruthy();
      if (mapEl) {
        Object.defineProperty(mapEl, "clientWidth", { value: 600, configurable: true });
        Object.defineProperty(mapEl, "clientHeight", { value: 400, configurable: true });
        act(() => {
          window.dispatchEvent(new Event("resize"));
        });
        fireEvent.pointerDown(mapEl, { pointerId: 1, clientX: 100, clientY: 100 });
        for (let i = 1; i <= 10; i++) {
          fireEvent.pointerMove(mapEl, { pointerId: 1, clientX: 100 + i * 5, clientY: 100 + i * 3 });
        }
        // Only ONE rAF queued for 10 pointermove events!
        expect(queued.size).toBe(1);
        act(() => {
          fireEvent.pointerUp(mapEl, { pointerId: 1, clientX: 150, clientY: 130 });
        });
        // Pending rAF cancelled and flushed cleanly on pointerUp.
        expect(queued.size).toBe(0);
      }
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });

  test("mcp-apps utf8Bytes and cutBytes match TextEncoder/TextDecoder on ASCII, UTF-8, emoji, and surrogates", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const refCut = (text: string, maxBytes: number) => {
      if (text.length * 4 <= maxBytes) return text;
      const bytes = enc.encode(text.length > maxBytes ? text.slice(0, maxBytes) : text);
      if (bytes.byteLength <= maxBytes) return text.length > maxBytes ? text.slice(0, maxBytes) : text;
      let end = maxBytes;
      while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--;
      return dec.decode(bytes.subarray(0, end));
    };

    const samples = [
      "hello world",
      "Olá ação café — 100% €£",
      "🚀👩🏿‍💻🇧🇷日本語テスト",
      "abc\ud800def",
      "a".repeat(20_000),
      `${"Olá 🚀 ".repeat(2000)}fim`,
    ];
    for (const s of samples) {
      expect(utf8Bytes(s)).toBe(enc.encode(s).byteLength);
      for (const max of [0, 1, 4, 5, 6, 7, 8, 9, 100, 4096]) {
        expect(cutBytes(s, max)).toBe(refCut(s, max));
      }
    }
  });

  test("quote.ts withoutQuotes and quoteBlock match behavior on plain, quoted, fenced, and blank-heavy text", () => {
    const plain = "Mensagem comum sem citações\ncom várias linhas.";
    expect(withoutQuotes(plain)).toBe(plain);

    const mixed = "> quoted 1\n> quoted 2\n\nreply\n\n```ts\n> inside code\n```\n\n\u00a0> unicode-space quote\nend";
    expect(quotesIn(mixed).map((q) => q.text)).toEqual(["quoted 1\nquoted 2", "unicode-space quote"]);
    expect(withoutQuotes(mixed)).toBe("\n\nreply\n\n```ts\n> inside code\n```\n\n\nend");

    const blankHeavy = `${"\n".repeat(2000)}first\n\nsecond  \r\n${"\n".repeat(500)}`;
    expect(quoteBlock(blankHeavy)).toBe("> first\n>\n> second");
  });

  test("avatarSky batched run-merged Canvas2D matches per-cell rendering across integer and fractional cell sizes", () => {
    const recorded: { color: string; x: number; y: number; w: number; h: number }[] = [];
    const origCreate = document.createElement.bind(document);
    let currentStyle = "";
    document.createElement = ((tag: string) => {
      const el = origCreate(tag);
      if (tag === "canvas") {
        (el as HTMLCanvasElement).getContext = (() => ({
          set fillStyle(v: string) {
            currentStyle = v;
          },
          get fillStyle() {
            return currentStyle;
          },
          fillRect(x: number, y: number, w: number, h: number) {
            recorded.push({ color: currentStyle, x, y, w, h });
          },
          beginPath() {},
          rect(x: number, y: number, w: number, h: number) {
            recorded.push({ color: currentStyle, x, y, w, h });
          },
          fill() {},
        })) as unknown as HTMLCanvasElement["getContext"];
      }
      return el;
    }) as typeof document.createElement;

    try {
      for (const px of [32, 33, 64]) {
        recorded.length = 0;
        const [top, bottom] = avatarSkyTones("#123456", false);
        const canvas = avatarSky("#123456", px, false);
        expect(canvas).not.toBeNull();
        // Rasterize both recorded optimized ops and reference per-cell ops onto pixel grids and compare!
        const optGrid = new Array<string>(px * px).fill("");
        for (const op of recorded) {
          for (let py = Math.max(0, op.y); py < Math.min(px, op.y + op.h); py++) {
            for (let px0 = Math.max(0, op.x); px0 < Math.min(px, op.x + op.w); px0++) {
              optGrid[py * px + px0] = op.color;
            }
          }
        }
        const refGrid = new Array<string>(px * px).fill("");
        const n = avatarSkyCells(px);
        const cell = px / n;
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const col = avatarSkyCell(x, y, n) ? bottom : top;
            const x0 = Math.floor(x * cell);
            const y0 = Math.floor(y * cell);
            const w = Math.ceil(cell);
            for (let py = y0; py < Math.min(px, y0 + w); py++) {
              for (let px0 = x0; px0 < Math.min(px, x0 + w); px0++) {
                refGrid[py * px + px0] = col;
              }
            }
          }
        }
        expect(optGrid).toEqual(refGrid);
      }
    } finally {
      document.createElement = origCreate;
    }
  });

  test("selectionSkyUrl merges runs into <= 6 grouped <path> elements with zero <rect> nodes", () => {
    for (const color of ["sky", "rose", "violet"] as const) {
      for (const dark of [false, true]) {
        const url = selectionSkyUrl(color, dark);
        expect(selectionSkyUrl(color, dark)).toBe(url);
        const svg = decodeURIComponent(url.slice('url("data:image/svg+xml,'.length, -2));
        expect(svg).not.toContain("<rect");
        const pathCount = (svg.match(/<path /g) ?? []).length;
        expect(pathCount).toBeGreaterThan(0);
        expect(pathCount).toBeLessThanOrEqual(6);
      }
    }
  });

  test("widgetExtraIcons split preserves 100% extraIcons and widgetIcons compatibility", () => {
    expect(Object.keys(widgetExtraIcons)).toHaveLength(29);
    for (const [k, shapes] of Object.entries(widgetExtraIcons)) {
      expect((extraIcons as Record<string, unknown>)[k]).toBe(shapes);
    }
    expect(Object.keys(widgetIcons).length).toBeGreaterThan(50);
    for (const [name, shapes] of Object.entries(widgetIcons)) {
      expect(Array.isArray(shapes)).toBe(true);
      expect(shapes.length).toBeGreaterThan(0);
      expect(name.length).toBeGreaterThan(0);
    }
  });

  test("eyeShape returns precomputed hoisted structs without per-call allocation", () => {
    for (const face of DOUG_FACES) {
      for (const i of [0, 1]) {
        expect(eyeShape(face, i)).toBe(eyeShape(face, i));
      }
    }
    expect(eyeShape("happy", 0)).toBe(eyeShape("happy", 0));
    expect(eyeShape("wink", 1)).toBe(eyeShape("happy", 1));
    expect(eyeShape("wink", 0)).toBe(eyeShape("idle", 0));
  });

  test("describeToolName memoizes results with bounded cache", () => {
    const first = describeToolName("github_create_issue", "github");
    expect(describeToolName("github_create_issue", "github")).toBe(first);
    expect(first).toEqual({ verb: "create", words: ["issue"], subject: "issue" });
    for (let i = 0; i < 600; i++) describeToolName(`svc_get_item_${i}`, "svc");
    const afterEvict = describeToolName("github_create_issue", "github");
    expect(afterEvict).not.toBe(first);
    expect(afterEvict).toEqual(first);
  });
});
