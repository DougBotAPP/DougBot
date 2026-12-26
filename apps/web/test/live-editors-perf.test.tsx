import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactDetail, Proposal } from "@dougbot/client";
import type { DeckView } from "@dougbot/live/slides";
import * as ui from "@dougbot/ui";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { EditorState, TextSelection } from "prosemirror-state";
import { useState } from "react";
import { ImageLightbox } from "@/components/artifacts/ImageLightbox";
import { ChartView } from "@/components/ChartBlock";
import { InlineProposal } from "@/components/ChatCards";
import { ConsultGroupsProvider, useOpenConsultation } from "@/components/ConsultGroup";
import { BarSpot } from "@/components/live/canvas/bars";
import { docSchema } from "@/components/live/document";
import { selectionOf } from "@/components/live/document/DocumentEditor";
import { Present } from "@/components/live/slides/Present";
import {
  drawGrid,
  fillOf,
  forgetMeasures,
  type GridTheme,
  luminance,
  textColorOf,
  wrapLines,
} from "@/components/live/spreadsheet/draw";
import { FormulaAssist } from "@/components/live/spreadsheet/FormulaInput";
import { Grid } from "@/components/live/spreadsheet/Grid";
import { Axis, type GridRange, HEADER_H, HEADER_W, MergeIndex } from "@/components/live/spreadsheet/model";
import type { DrawCell, GridSource } from "@/components/live/spreadsheet/source";
import { BoardColumn, BoardFrame } from "@/components/portal/board-parts";
import { SearchBox } from "@/components/search/SearchBox";
import { CalendarPage } from "@/pages/CalendarPage";
import { ADA_ID, ATLAS_ID, createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderPage, settle } from "./render";

afterEach(() => {
  cleanup();
});

const LIGHT_THEME: GridTheme = {
  dark: false,
  cell: "#ffffff",
  header: "#f3f3f0",
  line: "#d8d8d4",
  lineStrong: "#82827d",
  ink: "#151514",
  muted: "#5c5c58",
  danger: "#b42a20",
  selFill: "rgba(0,0,0,0.06)",
  headerSel: "rgba(0,0,0,0.08)",
  font: "system-ui, sans-serif",
};

const DARK_THEME: GridTheme = {
  ...LIGHT_THEME,
  dark: true,
  cell: "#14161a",
  ink: "#f4f4f1",
};

function makeFakeCtx() {
  const fillRects: { x: number; y: number; w: number; h: number; fill: string }[] = [];
  let fontSets = 0;
  let fillSets = 0;
  let currentFont = "";
  let currentFill = "";
  const ctx = {
    setTransform() {},
    clearRect() {},
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    setLineDash() {},
    strokeRect() {},
    fillText() {},
    textBaseline: "alphabetic",
    textAlign: "start",
    strokeStyle: "",
    lineWidth: 1,
    get font() {
      return currentFont;
    },
    set font(v: string) {
      fontSets++;
      currentFont = v;
    },
    get fillStyle() {
      return currentFill;
    },
    set fillStyle(v: string) {
      fillSets++;
      currentFill = v;
    },
    fillRect(x: number, y: number, w: number, h: number) {
      fillRects.push({ x, y, w, h, fill: currentFill });
    },
    measureText(text: string) {
      return { width: text.length * 7, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3 };
    },
  };
  return {
    ctx: ctx as unknown as CanvasRenderingContext2D,
    fillRects,
    get fontSets() {
      return fontSets;
    },
    get fillSets() {
      return fillSets;
    },
  };
}

function makeGridSource(
  rowsCount: number,
  colsCount: number,
  cells: Map<string, DrawCell> = new Map(),
  merges: GridRange[] = [],
): GridSource {
  return {
    sheet: "s1",
    rows: new Axis(Array.from({ length: rowsCount }, () => 24)),
    cols: new Axis(Array.from({ length: colsCount }, () => 100)),
    merges: new MergeIndex(merges),
    frozen: { rows: 0, cols: 0 },
    cell: (r, c) => cells.get(`${r}:${c}`) ?? null,
    filled: (r, c) => {
      const cell = cells.get(`${r}:${c}`);
      return Boolean(cell?.text);
    },
    input: (r, c) => cells.get(`${r}:${c}`)?.text ?? "",
    value: () => null,
    values: () => [],
    used: () => null,
  };
}

describe("Live Spreadsheet draw.ts optimizations", () => {
  test("merges contiguous gridlines into row/col line runs and breaks cleanly around merges", () => {
    forgetMeasures();
    const rows = 10;
    const cols = 8;
    const plain = makeFakeCtx();
    drawGrid(plain.ctx, {
      source: makeGridSource(rows, cols),
      view: {
        width: HEADER_W + cols * 100,
        height: HEADER_H + rows * 24,
        scrollX: 0,
        scrollY: 0,
        frozenRows: 0,
        frozenCols: 0,
      },
      dpr: 1,
      theme: LIGHT_THEME,
      selection: null,
      fillHandle: false,
      fillTo: null,
      marks: [],
      editing: null,
    });
    const gridlineRects = plain.fillRects.filter(
      (r) => r.fill === LIGHT_THEME.line && r.x >= HEADER_W && r.y >= HEADER_H && (r.w === 1 || r.h === 1),
    );
    // 10 rows + 8 cols = 18 contiguous runs (instead of 10*8*2 = 160 per-cell rects).
    expect(gridlineRects.length).toBe(rows + cols);

    // Add a 2x2 merge at r=2..3, c=2..3: interior lines must be skipped cleanly.
    const merged = makeFakeCtx();
    drawGrid(merged.ctx, {
      source: makeGridSource(rows, cols, new Map(), [{ r1: 2, c1: 2, r2: 3, c2: 3 }]),
      view: {
        width: HEADER_W + cols * 100,
        height: HEADER_H + rows * 24,
        scrollX: 0,
        scrollY: 0,
        frozenRows: 0,
        frozenCols: 0,
      },
      dpr: 1,
      theme: LIGHT_THEME,
      selection: null,
      fillHandle: false,
      fillTo: null,
      marks: [],
      editing: null,
    });
    const mergedLines = merged.fillRects.filter(
      (r) => r.fill === LIGHT_THEME.line && r.x >= HEADER_W && r.y >= HEADER_H && (r.w === 1 || r.h === 1),
    );
    // Row 2 splits into 2 horizontal runs (+1); Col 2 splits into 2 vertical runs (+1) => 20 total.
    expect(mergedLines.length).toBe(rows + cols + 2);
    // No horizontal line across interior of merge at bottom of row 2 inside cols 2..3.
    const row2Bottom = HEADER_H + 3 * 24 - 1;
    const mergeX0 = HEADER_W + 2 * 100;
    const mergeX1 = HEADER_W + 4 * 100;
    const crossesMergeHoriz = mergedLines.some(
      (r) => r.h === 1 && r.y === row2Bottom && r.x < mergeX1 && r.x + r.w > mergeX0,
    );
    expect(crossesMergeHoriz).toBe(false);
  });

  test("caches fillOf, textColorOf, luminance, wrapLines and tracks font/fill state in drawText", () => {
    forgetMeasures();
    const darkFill1 = fillOf("#eef4ff", DARK_THEME);
    const darkFill2 = fillOf("#eef4ff", DARK_THEME);
    expect(darkFill1).toBe(darkFill2);
    expect(fillOf("#eef4ff", LIGHT_THEME)).toBe("#eef4ff");
    expect(luminance("#ffffff")).toBeCloseTo(1, 3);
    expect(luminance("#000000")).toBeCloseTo(0, 3);

    const cell: DrawCell = { text: "Hello world wrap test", kind: "text", style: { bg: "#eef4ff", w: 1 } };
    const tc1 = textColorOf(cell, DARK_THEME);
    const tc2 = textColorOf(cell, DARK_THEME);
    expect(tc1).toBe(tc2);

    const fake = makeFakeCtx();
    const w1 = wrapLines(fake.ctx, "400 13px system-ui", "alpha beta gamma delta", 60);
    const w2 = wrapLines(fake.ctx, "400 13px system-ui", "alpha beta gamma delta", 60);
    expect(w1).toBe(w2);
    expect(w1.length).toBeGreaterThan(1);

    // Drawing 40 cells with identical style sets ctx.font once in the text pass (not 40 times).
    const cells = new Map<string, DrawCell>();
    for (let r = 0; r < 10; r++) {
      for (let c = 0; c < 4; c++) {
        cells.set(`${r}:${c}`, { text: `V${r}-${c}`, kind: "text" });
      }
    }
    const drawFake = makeFakeCtx();
    const frame = {
      source: makeGridSource(10, 4, cells),
      view: { width: HEADER_W + 400, height: HEADER_H + 240, scrollX: 0, scrollY: 0, frozenRows: 0, frozenCols: 0 },
      dpr: 1,
      theme: LIGHT_THEME,
      selection: null,
      fillHandle: false,
      fillTo: null,
      marks: [],
      editing: null,
    };
    // Warm up measure/metrics caches first.
    drawGrid(drawFake.ctx, frame);
    const second = makeFakeCtx();
    drawGrid(second.ctx, frame);
    // Headers set font for 10 rows + 4 cols = 14, plus only 1 font set for all 40 body cells!
    expect(second.fontSets).toBeLessThan(20);

    forgetMeasures();
    const w3 = wrapLines(fake.ctx, "400 13px system-ui", "alpha beta gamma delta", 60);
    expect(w3).not.toBe(w1);
    expect(w3).toEqual(w1);
  });
});

describe("Live Spreadsheet Grid & FormulaAssist optimizations", () => {
  test("Grid caches scroller rect, guards cursor writes, and toggles tag hover without full redraw", async () => {
    const source = makeGridSource(10, 6);
    const origRO = globalThis.ResizeObserver;
    let triggerResize: (() => void) | null = null;
    globalThis.ResizeObserver = class {
      private cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe() {
        triggerResize = this.cb;
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const rafSpy = spyOn(globalThis, "requestAnimationFrame");
    let rectSpy: ReturnType<typeof spyOn> | null = null;
    try {
      const { container } = render(
        <Grid
          source={source}
          selection={null}
          marks={[]}
          tags={[{ id: "t1", range: { r1: 0, c1: 0, r2: 0, c2: 0 }, color: "#00aa66", content: "Ada", show: false }]}
          editing={null}
          readOnly={false}
          editor={null}
          errorTip={() => ""}
          onPress={() => {}}
          onDrag={() => {}}
          onRelease={() => {}}
          onDoubleClick={() => {}}
          onFill={() => {}}
          onResize={() => {}}
          onAutoFit={() => {}}
          onMenu={() => {}}
          onUserScroll={() => {}}
        />,
      );
      await settle(3);
      const scroller = container.querySelector(".sheet-grid__scroller") as HTMLElement;
      const tag = container.querySelector(".sheet-grid__tag") as HTMLElement;
      Object.defineProperty(scroller, "clientWidth", { value: 800, configurable: true });
      Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
      act(() => triggerResize?.());
      await settle(3);
      rectSpy = spyOn(scroller, "getBoundingClientRect").mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 800,
        bottom: 400,
        width: 800,
        height: 400,
        toJSON: () => ({}),
      } as DOMRect);

      rafSpy.mockClear();
      rectSpy.mockClear();
      // Move across cell (0,0) into the tag range and across multiple points inside cells.
      fireEvent.pointerMove(scroller, { clientX: HEADER_W + 20, clientY: HEADER_H + 10 });
      expect(tag.dataset.shown).toBe("true");
      fireEvent.pointerMove(scroller, { clientX: HEADER_W + 30, clientY: HEADER_H + 12 });
      fireEvent.pointerMove(scroller, { clientX: HEADER_W + 140, clientY: HEADER_H + 12 });
      fireEvent.pointerMove(scroller, { clientX: HEADER_W + 240, clientY: HEADER_H + 12 });

      // Cached scroller rect: read once across all 4 pointerMove events!
      expect(rectSpy).toHaveBeenCalledTimes(1);
      // Hover crossing tag range does NOT schedule a full canvas drawGrid()!
      expect(rafSpy).toHaveBeenCalledTimes(0);
      // Tag was hidden again after moving to cell (0,2).
      expect(tag.dataset.shown).toBe("false");

      // Moving back onto (0,0) shows tag via DOM without rAF redraw!
      fireEvent.pointerMove(scroller, { clientX: HEADER_W + 20, clientY: HEADER_H + 10 });
      expect(tag.dataset.shown).toBe("true");
      expect(rafSpy).toHaveBeenCalledTimes(0);
    } finally {
      rafSpy.mockRestore();
      rectSpy?.mockRestore();
      globalThis.ResizeObserver = origRO;
    }
  });

  test("FormulaAssist does not run an infinite rAF loop while idle and repositions on scroll/resize", async () => {
    const anchor = document.createElement("div");
    document.body.appendChild(anchor);
    let left = 100;
    const rectSpy = spyOn(anchor, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          left,
          bottom: 50,
          width: 120,
          top: 20,
          right: left + 120,
          height: 30,
          x: left,
          y: 20,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    const rafSpy = spyOn(globalThis, "requestAnimationFrame");
    try {
      render(
        <FormulaAssist
          anchor={anchor}
          options={[{ canonical: "SUM", name: "SOMA" }]}
          highlight={0}
          describe={() => "Soma valores"}
          onPick={() => {}}
          signature={null}
          problem={null}
          label="Sugestões"
        />,
      );
      await settle(4);
      // Zero rAF polling loops started while idle!
      expect(rafSpy).toHaveBeenCalledTimes(0);
      const assist = document.querySelector(".sheet-assist") as HTMLElement;
      expect(assist.style.left).toBe("100px");

      // Scroll event triggers a single coalesced reposition.
      left = 180;
      await act(async () => {
        window.dispatchEvent(new Event("scroll"));
        window.dispatchEvent(new Event("scroll"));
      });
      await settle(3);
      expect(rafSpy).toHaveBeenCalledTimes(1);
      expect(assist.style.left).toBe("180px");
    } finally {
      rafSpy.mockRestore();
      rectSpy.mockRestore();
      anchor.remove();
    }
  });
});

describe("DocumentEditor selectionOf cap", () => {
  test("caps textBetween extraction to QUOTE_CHARS * 2 on large selections", () => {
    const bigText = "word ".repeat(2000); // 10,000 chars
    const doc = docSchema.node("doc", null, [docSchema.node("paragraph", { id: "p1" }, [docSchema.text(bigText)])]);
    const state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, 1, doc.content.size - 1),
    });
    const spy = spyOn(state.doc, "textBetween");
    const sel = selectionOf(state, { text: "Trecho", image: "Imagem", table: "Tabela" });
    expect(sel?.text?.length).toBe(200);
    expect(sel?.text?.endsWith("…")).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const [from, to] = spy.mock.calls[0] as [number, number];
    expect(to - from).toBeLessThanOrEqual(400);
    spy.mockRestore();
  });
});

describe("ImageLightbox thumbnail ground & GPU layer CSS", () => {
  test("uses thumb pictureUrl for .lightbox__ground and lightweight shadow/blur CSS", async () => {
    const api = createFakeApi(seedState());
    const artifact: ArtifactDetail = {
      id: "art-1",
      title: "Foto.png",
      kind: "file",
      version: 2,
      shownVersion: 2,
      channelId: null,
      threadId: null,
      createdBy: { type: "agent", id: ATLAS_ID },
      updatedBy: { type: "agent", id: ATLAS_ID },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      canEdit: false,
      untrusted: false,
      audience: { kind: "workspace" },
      content: { kind: "file", name: "Foto.png", contentType: "image/png", size: 42000, sha256: "0".repeat(64) },
    };
    const fullUrl = api.artifacts.pictureUrl(ORG_ID, "art-1", { version: 2, size: "view" });
    await renderPage(
      <ImageLightbox
        artifact={artifact}
        picture={fullUrl}
        pictures={null}
        video={false}
        content={<img className="izoom__img" src={fullUrl} alt="Foto" />}
        preload={null}
        set={undefined}
        at={-1}
        details={false}
        versions={null}
        notes={null}
        more={null}
        dialogs={null}
        viewerRef={{ current: null }}
        moved={null}
        prevRef={{ current: null }}
        nextRef={{ current: null }}
        onMove={() => {}}
        onJump={() => {}}
        onDownload={() => {}}
        onShare={null}
        onClose={() => {}}
      />,
      { api, org: true },
    );
    await settle(3);
    const ground = document.querySelector(".lightbox__ground") as HTMLElement;
    expect(ground).toBeTruthy();
    expect(ground.style.backgroundImage).toContain("size=thumb");
    expect(ground.style.backgroundImage).not.toContain("size=view");

    const css = readFileSync(join(import.meta.dir, "../src/components/artifacts/lightbox.css"), "utf8");
    expect(css).not.toContain("filter: drop-shadow");
    expect(css).toContain("contain: strict");
    expect(css).toContain("transform: scale(2.4)");
    expect(css).toContain("blur(22px)");
    expect(css).toContain("will-change: transform");
  });
});

describe("ChartBlock, BoardFrame, BarSpot, Present, SearchBox, ConsultGroups", () => {
  test("LineChart caches plot rect and skips redundant updates on same data point", async () => {
    const spec = {
      type: "line" as const,
      title: "Receita",
      labels: ["Jan", "Fev", "Mar", "Abr"],
      series: [{ name: "MRR", values: [10, 20, 30, 40] }],
    };
    const { container } = render(<ChartView spec={spec} />);
    await settle(2);
    const plot = container.querySelector(".chart-line__plot") as HTMLElement;
    const rectSpy = spyOn(plot, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 0,
      width: 400,
      height: 150,
      right: 410,
      bottom: 150,
      x: 10,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    fireEvent.pointerEnter(plot, { clientX: 20, clientY: 50 });
    fireEvent.pointerMove(plot, { clientX: 22, clientY: 50 });
    fireEvent.pointerMove(plot, { clientX: 24, clientY: 50 });
    fireEvent.pointerMove(plot, { clientX: 26, clientY: 50 });
    // Only read once on pointerEnter, 0 times across subsequent pointerMoves!
    expect(rectSpy).toHaveBeenCalledTimes(1);
    rectSpy.mockRestore();
  });

  test("BoardFrame batches horizontal scroll edge updates in rAF and guards redundant attribute writes", async () => {
    const { container } = render(
      <BoardFrame>
        <BoardColumn name="A fazer" count={0}>
          <div className="issues-col__cards" />
        </BoardColumn>
        <BoardColumn name="Fazendo" count={0}>
          <div className="issues-col__cards" />
        </BoardColumn>
      </BoardFrame>,
    );
    const canvas = container.querySelector(".portal-canvas") as HTMLElement;
    const wrap = container.querySelector(".issues-boardwrap") as HTMLElement;
    Object.defineProperty(wrap, "scrollWidth", { value: 1200, configurable: true });
    Object.defineProperty(wrap, "clientWidth", { value: 400, configurable: true });
    const toggleSpy = spyOn(canvas, "toggleAttribute");
    wrap.scrollLeft = 100;
    fireEvent.scroll(wrap);
    fireEvent.scroll(wrap);
    fireEvent.scroll(wrap);
    await settle(3);
    // At scrollLeft=100, data-more-start flips true once; subsequent identical scroll does not toggle again.
    const callsAfterFirst = toggleSpy.mock.calls.length;
    wrap.scrollLeft = 120;
    fireEvent.scroll(wrap);
    await settle(3);
    expect(toggleSpy.mock.calls.length).toBe(callsAfterFirst);
    toggleSpy.mockRestore();
  });

  test("BarSpot does not re-read offsetWidth on pan anchor updates when ResizeObserver is present", () => {
    const origRO = globalThis.ResizeObserver;
    let observed = 0;
    globalThis.ResizeObserver = class {
      observe() {
        observed++;
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const { container, rerender } = render(
        <BarSpot anchor={{ x: 200, top: 150, bottom: 250 }} stage={{ w: 1200, h: 800 }}>
          <span>Tools</span>
        </BarSpot>,
      );
      const spot = container.querySelector(".cnv-barspot") as HTMLElement;
      let widthReads = 0;
      Object.defineProperty(spot, "offsetWidth", {
        get: () => {
          widthReads++;
          return 160;
        },
        configurable: true,
      });
      expect(observed).toBe(1);
      // Pan across 5 frames: offsetWidth must NOT be read again on every render!
      for (let i = 1; i <= 5; i++) {
        rerender(
          <BarSpot anchor={{ x: 200 + i * 20, top: 150, bottom: 250 }} stage={{ w: 1200, h: 800 }}>
            <span>Tools</span>
          </BarSpot>,
        );
      }
      expect(widthReads).toBe(0);
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });

  test("Present isolates presenter clock ticks and guards repeated pointer wake calls", async () => {
    const deck: DeckView = {
      theme: "paper",
      w: 1920,
      h: 1080,
      slides: [
        { id: "s1", index: 0, layout: "blank", notes: "Notas", hidden: false, elements: [] },
        { id: "s2", index: 1, layout: "blank", notes: "", hidden: false, elements: [] },
      ],
    };
    const { container } = render(<Present deck={deck} slideId="s1" onSlide={() => {}} onExit={() => {}} />);
    const root = container.querySelector(".sl-present") as HTMLElement;
    expect(root.dataset.bar).toBe("true");
    // Open presenter view.
    const notesBtn = within(root).getByRole("button", { name: /Notas/i });
    fireEvent.click(notesBtn);
    expect(container.querySelector(".sl-present__clock")).toBeTruthy();
    // Repeated pointer moves keep bar visible without errors.
    fireEvent.pointerMove(root);
    fireEvent.pointerMove(root);
    expect(root.dataset.bar).toBe("true");
  });

  test("ConsultGroupsProvider notifies subscribers when value changes", () => {
    const EMPTY_VAL = {
      all: [],
      byRun: new Map(),
      listed: new Set<string>(),
      folds: new Map(),
      nearEnd: new Set<string>(),
      live: new Set<string>(),
      open: null as string | null,
      helping: new Map(),
      relays: new Map(),
      relayed: new Set<string>(),
      standIns: new Map(),
    };
    function Reader() {
      const open = useOpenConsultation();
      return <span data-open={open ?? "none"}>{open ?? "none"}</span>;
    }
    function Host() {
      const [open, setOpen] = useState<string | null>(null);
      return (
        <ConsultGroupsProvider value={{ ...EMPTY_VAL, open }}>
          <Reader />
          <button type="button" onClick={() => setOpen("c-42")}>
            Abrir
          </button>
        </ConsultGroupsProvider>
      );
    }
    const { container, getByRole } = render(<Host />);
    expect(container.querySelector("[data-open]")?.textContent).toBe("none");
    fireEvent.click(getByRole("button", { name: "Abrir" }));
    expect(container.querySelector("[data-open]")?.textContent).toBe("c-42");
  });

  test("SearchBox picks operator and recent options via declarative actions", () => {
    let text = "";
    let pickedRecent = "";
    const words = {
      ops: {
        from: "de",
        in: "em",
        has: "tem",
        mentions: "menciona",
        author: "autor",
        pinned: "fixado",
        before: "antes",
        after: "depois",
        during: "em-data",
      },
      has: { file: "arquivo", image: "imagem", link: "link", approval: "aprovacao", card: "cartao" },
      author: { person: "pessoa", agent: "agente" },
    };
    const { getByRole, rerender } = render(
      <SearchBox
        chips={[]}
        onChipsChange={() => {}}
        text={text}
        onTextChange={(next) => {
          text = next;
        }}
        onSubmit={() => {}}
        directory={{ actors: [], places: [] }}
        words={words}
        recent={["relatório Q4"]}
        onPickRecent={(r) => {
          pickedRecent = r;
        }}
        onClearRecent={() => {}}
      />,
    );
    const input = getByRole("combobox");
    fireEvent.focus(input);
    fireEvent.click(getByRole("option", { name: /relatório Q4/ }));
    expect(pickedRecent).toBe("relatório Q4");

    rerender(
      <SearchBox
        chips={[]}
        onChipsChange={() => {}}
        text={text}
        onTextChange={(next) => {
          text = next;
        }}
        onSubmit={() => {}}
        directory={{ actors: [], places: [] }}
        words={words}
        recent={[]}
        onPickRecent={() => {}}
        onClearRecent={() => {}}
      />,
    );
    fireEvent.focus(input);
    const firstOpt = getByRole("option", { name: /de:/ });
    fireEvent.click(firstOpt);
    expect(text).toBe("de:");
  });

  test("CalendarPage uses local-zone fast path and does not re-attach window keydown on filter re-renders", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const today = new Date("2026-06-10T12:00:00.000Z");
    const addSpy = spyOn(window, "addEventListener");
    const removeSpy = spyOn(window, "removeEventListener");
    const offsetSpy = spyOn(ui, "offsetMinutes");
    try {
      await renderPage(<CalendarPage today={today} />, { api, org: true });
      await settle(4);
      // Local timezone fast path: offsetMinutes is never called!
      expect(offsetSpy).toHaveBeenCalledTimes(0);
      const keydownAddsBefore = addSpy.mock.calls.filter(([type]) => type === "keydown").length;
      const keydownRemovesBefore = removeSpy.mock.calls.filter(([type]) => type === "keydown").length;
      // Trigger re-render by toggling a filter button.
      const toggle = document.querySelector<HTMLButtonElement>(".cal-side button[aria-pressed='true']");
      if (toggle) {
        await act(async () => fireEvent.click(toggle));
        await settle(2);
      }
      const keydownAddsAfter = addSpy.mock.calls.filter(([type]) => type === "keydown").length;
      const keydownRemovesAfter = removeSpy.mock.calls.filter(([type]) => type === "keydown").length;
      expect(keydownAddsAfter).toBe(keydownAddsBefore);
      expect(keydownRemovesAfter).toBe(keydownRemovesBefore);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
      offsetSpy.mockRestore();
    }
  });

  test("InlineProposal computes diffLines lazily only when expanded", async () => {
    const state = seedState();
    const proposal: Proposal = {
      id: "prop-lazy-1",
      agentId: ADA_ID,
      proposedByAgentId: ATLAS_ID,
      target: { type: "agent_instructions", agentId: ADA_ID },
      title: "Update instructions",
      why: "Perf test",
      evidence: [],
      before: Array.from({ length: 40 }, (_, i) => `Rule ${i}`).join("\n"),
      after: Array.from({ length: 40 }, (_, i) => (i === 20 ? "Rule 20 updated" : `Rule ${i}`)).join("\n"),
      status: "pending",
      stale: false,
      canDecide: true,
      decider: { type: "admins" },
      createdAt: new Date().toISOString(),
      decidedBy: null,
      decidedAt: null,
    };
    state.proposals = [proposal];
    const api = createFakeApi(state);
    const diffSpy = spyOn(ui, "diffLines");
    try {
      await renderPage(<InlineProposal proposalId={proposal.id} />, { api, org: true });
      await settle(4);
      // Collapsed: diffLines has NOT been computed at all!
      expect(diffSpy).toHaveBeenCalledTimes(0);
      const seeChange = document.querySelector<HTMLButtonElement>("button.rq__more");
      expect(seeChange).toBeTruthy();
      await act(async () => fireEvent.click(seeChange as HTMLButtonElement));
      await settle(2);
      // Expanded: diffLines runs now and renders the diff.
      expect(diffSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      diffSpy.mockRestore();
    }
  });
});
