import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { PictureComparison } from "@dougbot/client/lib/picture-comparison";
import type { ShapeView } from "@dougbot/live/canvas";
import { writeBlocks } from "@dougbot/live/document";
import { functionNames, sheetLocale } from "@dougbot/live/spreadsheet";
import { cleanup, render } from "@testing-library/react";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { absolutePositionToRelativePosition, ySyncPlugin, ySyncPluginKey } from "y-prosemirror";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { PicturePair } from "@/components/artifacts/PictureComparison";
import { CropOverlay } from "@/components/live/canvas/crop";
import { ImageView } from "@/components/live/document/image";
import { blocksById, docPresence, docPresenceKey } from "@/components/live/document/presence";
import { docSchema } from "@/components/live/document/schema";
import { type FnOption, fold, matchFunctions } from "@/components/live/spreadsheet/formula-ui";
import { type GridRange, MergeIndex, rangesMeet } from "@/components/live/spreadsheet/model";
import { createFakeApi, seedState } from "./fake-api";
import { renderPage } from "./render";

afterEach(() => {
  cleanup();
});

function createDocHarness(paragraphs: number, broadcast = true) {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment("body");
  writeBlocks(
    fragment,
    Array.from({ length: paragraphs }, (_, i) => ({
      type: "paragraph" as const,
      id: `blk-${String(i).padStart(4, "0")}`,
      runs: [{ text: `Parágrafo ${i}: conteúdo colaborativo de exemplo.` }],
    })),
  );
  const awareness = new Awareness(doc);
  const plugin = docPresence({
    awareness,
    look: (user) => ({ name: user.id, color: "#b5179e", onColor: "#fff" }),
    agentCaret: () => document.createElement("span"),
    broadcast,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const view = new EditorView(container, {
    state: EditorState.create({ schema: docSchema, plugins: [ySyncPlugin(fragment), plugin] }),
  });
  const ystate = ySyncPluginKey.getState(view.state) as {
    binding: { mapping: Map<unknown, unknown> };
  };
  const paraPositions: number[] = [];
  view.state.doc.forEach((node, pos) => {
    if (node.isTextblock) paraPositions.push(pos + 5);
  });
  const relAt = (pmPos: number) =>
    Y.relativePositionToJSON(absolutePositionToRelativePosition(pmPos, fragment, ystate.binding.mapping as never));
  return {
    doc,
    fragment,
    awareness,
    view,
    ystate,
    paraPositions,
    relAt,
    dispose() {
      view.destroy();
      container.remove();
      doc.destroy();
    },
  };
}

describe("live editor text-cursors & doc presence optimizations", () => {
  test("breaks the remote-awareness -> update:send feedback loop while still broadcasting real selection/doc/focus changes", () => {
    const h = createDocHarness(20, true);
    try {
      h.view.focus();
      const targetPos = h.paraPositions[10] as number;
      h.view.dispatch(h.view.state.tr.setSelection(TextSelection.create(h.view.state.doc, targetPos, targetPos)));
      const initialLocal = h.awareness.getLocalState();
      expect(initialLocal?.cursorPm).toBeTruthy();

      const getLocalSpy = spyOn(h.awareness, "getLocalState");
      const setFieldSpy = spyOn(h.awareness, "setLocalStateField");

      // 20 remote awareness redraws with unchanged local doc, selection, and focus: send() must be short-circuited.
      const remoteId = h.awareness.clientID + 1;
      for (let i = 0; i < 20; i++) {
        const pos = h.relAt(h.paraPositions[i % h.paraPositions.length] as number);
        h.awareness.states.set(remoteId, {
          user: { kind: "person", id: "ana" },
          mode: "editing",
          cursorPm: { anchor: pos, head: pos },
        });
        h.view.dispatch(h.view.state.tr.setMeta(docPresenceKey, true));
      }
      expect(getLocalSpy).toHaveBeenCalledTimes(0);
      expect(setFieldSpy).toHaveBeenCalledTimes(0);
      expect(h.awareness.getLocalState()).toBe(initialLocal);

      // Moving local selection must immediately broadcast once.
      getLocalSpy.mockClear();
      setFieldSpy.mockClear();
      const nextPos = h.paraPositions[15] as number;
      h.view.dispatch(h.view.state.tr.setSelection(TextSelection.create(h.view.state.doc, nextPos, nextPos + 4)));
      expect(setFieldSpy).toHaveBeenCalledTimes(1);

      // Local doc edit must run send() (not short-circuited) and broadcast when the Yjs relative position changes.
      setFieldSpy.mockClear();
      h.view.dispatch(h.view.state.tr.insertText("!", nextPos, nextPos + 4));
      expect(setFieldSpy).toHaveBeenCalledTimes(1);

      // Blurring clears our caret; subsequent remote redraws while unfocused also skip send().
      setFieldSpy.mockClear();
      h.view.dom.blur();
      expect(h.awareness.getLocalState()?.cursorPm).toBeNull();
      getLocalSpy.mockClear();
      setFieldSpy.mockClear();
      for (let i = 0; i < 5; i++) {
        h.view.dispatch(h.view.state.tr.setMeta(docPresenceKey, true));
      }
      expect(getLocalSpy).toHaveBeenCalledTimes(0);
      expect(setFieldSpy).toHaveBeenCalledTimes(0);

      getLocalSpy.mockRestore();
      setFieldSpy.mockRestore();
    } finally {
      h.dispose();
    }
  });

  test("read-only (broadcast=false) never calls send() or writes local awareness", () => {
    const h = createDocHarness(5, false);
    try {
      const getLocalSpy = spyOn(h.awareness, "getLocalState");
      const setFieldSpy = spyOn(h.awareness, "setLocalStateField");
      h.view.focus();
      h.view.dispatch(
        h.view.state.tr.setSelection(TextSelection.create(h.view.state.doc, h.paraPositions[2] as number)),
      );
      h.view.dispatch(h.view.state.tr.setMeta(docPresenceKey, true));
      h.view.dom.blur();
      expect(getLocalSpy).toHaveBeenCalledTimes(0);
      expect(setFieldSpy).toHaveBeenCalledTimes(0);
      getLocalSpy.mockRestore();
      setFieldSpy.mockRestore();
    } finally {
      h.dispose();
    }
  });

  test("caches per-peer decoded cursor positions on unchanged state.doc and invalidates on edits", () => {
    const h = createDocHarness(30, false);
    try {
      const peerOffsets = [5, 10, 15, 20, 25];
      const peerIds = peerOffsets.map((_, i) => h.awareness.clientID + 10 + i);
      for (let i = 0; i < peerOffsets.length; i++) {
        const pmPos = h.paraPositions[peerOffsets[i] as number] as number;
        const anchor = h.relAt(pmPos);
        const head = i === 0 ? h.relAt(pmPos + 6) : anchor;
        h.awareness.states.set(peerIds[i] as number, {
          user: { kind: "person", id: `peer-${i}` },
          mode: "editing",
          cursorPm: { anchor, head },
        });
      }

      // First pass decodes all 5 peers.
      h.view.dispatch(h.view.state.tr.setMeta(docPresenceKey, true));
      const initialDecos = docPresenceKey.getState(h.view.state)?.find() ?? [];
      const caretPositions = (decos: typeof initialDecos) =>
        decos
          .filter((d) => d.from === d.to)
          .map((d) => d.from)
          .sort((a, b) => a - b);
      const expectedInitialCarets = [
        (h.paraPositions[5] as number) + 6,
        h.paraPositions[10] as number,
        h.paraPositions[15] as number,
        h.paraPositions[20] as number,
        h.paraPositions[25] as number,
      ].sort((a, b) => a - b);
      expect(caretPositions(initialDecos)).toEqual(expectedInitialCarets);

      // Precompute relative positions before spying on mapping.get (since relAt itself walks mapping).
      const p1Rel = h.relAt(h.paraPositions[10] as number);
      const p0Head = (h.paraPositions[0] as number) + 3;
      const p0Anchor = h.paraPositions[0] as number;
      const p0HeadRel = h.relAt(p0Head);
      const p0AnchorRel = h.relAt(p0Anchor);

      // Spy on binding.mapping.get and apply plugin state transitions directly (isolating peerDecorations from ySyncPlugin.view.update).
      let state = h.view.state;
      const mappingGetSpy = spyOn(h.ystate.binding.mapping, "get");

      // Redraw with ZERO peers moved (including cloned identical JSON objects for peer 1): 0 mapping lookups!
      const cloned = structuredClone(p1Rel);
      h.awareness.states.set(peerIds[1] as number, {
        user: { kind: "person", id: "peer-1" },
        mode: "editing",
        cursorPm: { anchor: cloned, head: structuredClone(cloned) },
      });
      state = state.apply(state.tr.setMeta(docPresenceKey, true));
      expect(mappingGetSpy).toHaveBeenCalledTimes(0);
      expect(caretPositions(docPresenceKey.getState(state)?.find() ?? [])).toEqual(expectedInitialCarets);

      // Move ONLY peer 0 to paragraph 0 (0 preceding paragraphs -> 0 mapping lookups for peer 0 AND 0 for the 4 cached peers!).
      h.awareness.states.set(peerIds[0] as number, {
        user: { kind: "person", id: "peer-0" },
        mode: "editing",
        cursorPm: { anchor: p0HeadRel, head: p0AnchorRel }, // reversed selection (anchor > head)
      });
      state = state.apply(state.tr.setMeta(docPresenceKey, true));
      expect(mappingGetSpy).toHaveBeenCalledTimes(0);
      const afterMove = docPresenceKey.getState(state)?.find() ?? [];
      expect(caretPositions(afterMove)).toEqual(
        [
          p0Anchor,
          h.paraPositions[10] as number,
          h.paraPositions[15] as number,
          h.paraPositions[20] as number,
          h.paraPositions[25] as number,
        ].sort((a, b) => a - b),
      );
      expect(afterMove.filter((d) => d.from < d.to).map((d) => [d.from, d.to])).toEqual([[p0Anchor, p0Head]]);

      // Foreign cursor (another fragment in the same Y.Doc) reads as null and caches without re-decoding.
      const foreign = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(h.doc.getXmlFragment("other"), 0));
      h.awareness.states.set(peerIds[4] as number, {
        user: { kind: "person", id: "peer-4" },
        mode: "editing",
        cursorPm: { anchor: foreign, head: foreign },
      });
      state = state.apply(state.tr.setMeta(docPresenceKey, true));
      mappingGetSpy.mockClear();
      state = state.apply(state.tr.setMeta(docPresenceKey, true));
      expect(mappingGetSpy).toHaveBeenCalledTimes(0);
      expect(caretPositions(docPresenceKey.getState(state)?.find() ?? [])).toHaveLength(4);

      // Editing the doc produces a new PMNode -> cache invalidates automatically and offsets shift accurately.
      const inserted = "NOVO ";
      h.view.dispatch(h.view.state.tr.insertText(inserted, 1));
      mappingGetSpy.mockClear();
      state = h.view.state.apply(h.view.state.tr.setMeta(docPresenceKey, true));
      expect(mappingGetSpy.mock.calls.length).toBeGreaterThan(0);
      const shiftedCarets = caretPositions(docPresenceKey.getState(state)?.find() ?? []);
      expect(shiftedCarets).toEqual(
        [
          p0Anchor + inserted.length,
          (h.paraPositions[10] as number) + inserted.length,
          (h.paraPositions[15] as number) + inserted.length,
          (h.paraPositions[20] as number) + inserted.length,
        ].sort((a, b) => a - b),
      );

      mappingGetSpy.mockRestore();
    } finally {
      h.dispose();
    }
  });

  test("caches blocksById per immutable PMNode and skips redundant doc.forEach scans across agent redraws", () => {
    const h = createDocHarness(40, false);
    try {
      const doc1 = h.view.state.doc;
      const forEachSpy = spyOn(doc1, "forEach");

      // Through docPresence with an agent referencing a block id: 10 redraws scan doc1.forEach only ONCE total.
      h.awareness.states.set(h.awareness.clientID + 50, {
        user: { kind: "agent", id: "atlas" },
        mode: "editing",
        sel: { document: ["blk-missing"] },
      });
      let state = h.view.state;
      for (let i = 0; i < 10; i++) {
        state = state.apply(state.tr.setMeta(docPresenceKey, true));
      }
      expect(forEachSpy).toHaveBeenCalledTimes(1);

      // Direct blocksById calls on the same PMNode return the exact cached Map with 0 additional scans.
      const first = blocksById(doc1);
      const second = blocksById(doc1);
      expect(second).toBe(first);
      expect(forEachSpy).toHaveBeenCalledTimes(1);
      expect(first.size).toBe(40);
      expect(first.get("blk-0039")?.node.textContent).toContain("Parágrafo 39");
      forEachSpy.mockRestore();

      // Agent referencing real blocks still renders 2 block highlights + 1 caret widget.
      h.awareness.states.set(h.awareness.clientID + 50, {
        user: { kind: "agent", id: "atlas" },
        mode: "editing",
        sel: { document: ["blk-0038", "blk-0039"] },
      });
      state = state.apply(state.tr.setMeta(docPresenceKey, true));
      expect(docPresenceKey.getState(state)?.find() ?? []).toHaveLength(3);

      // After an edit, state.doc is a new PMNode -> new cached map with updated positions.
      h.view.dispatch(h.view.state.tr.insertText("Editado: ", 1));
      const doc2 = h.view.state.doc;
      expect(doc2).not.toBe(doc1);
      const third = blocksById(doc2);
      expect(third).not.toBe(first);
      expect(third.get("blk-0039")?.pos).toBe((first.get("blk-0039")?.pos as number) + "Editado: ".length);
    } finally {
      h.dispose();
    }
  });
});

function refAt(list: readonly GridRange[], r: number, c: number): GridRange | undefined {
  for (const m of list) {
    if (r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2) return m;
  }
  return undefined;
}

function refGrow(list: readonly GridRange[], range: GridRange): GridRange {
  if (list.length === 0) return range;
  const out = { ...range };
  for (let changed = true, guard = 0; changed && guard < 64; guard++) {
    changed = false;
    for (const m of list) {
      if (!rangesMeet(m, out)) continue;
      if (m.r1 < out.r1 || m.c1 < out.c1 || m.r2 > out.r2 || m.c2 > out.c2) {
        out.r1 = Math.min(out.r1, m.r1);
        out.c1 = Math.min(out.c1, m.c1);
        out.r2 = Math.max(out.r2, m.r2);
        out.c2 = Math.max(out.c2, m.c2);
        changed = true;
      }
    }
  }
  return out;
}

describe("spreadsheet MergeIndex partitioning and grow() parity", () => {
  test("tall merges (>64 rows) never expand byRow while keeping 100% at() and grow() parity", () => {
    const tall: GridRange[] = Array.from({ length: 20 }, (_, i) => ({
      r1: 0,
      c1: i * 2,
      r2: 9999,
      c2: i * 2 + 1,
    }));
    const index = new MergeIndex(tall);
    const byRow = (index as unknown as { byRow: Map<number, GridRange[]> }).byRow;
    expect(byRow.size).toBe(0);

    for (const r of [-1, 0, 1, 500, 9999, 10000]) {
      for (const c of [-1, 0, 1, 2, 19, 38, 39, 40]) {
        expect(index.at(r, c)).toEqual(refAt(tall, r, c));
      }
    }
    const probes: GridRange[] = [
      { r1: 500, c1: 1, r2: 502, c2: 2 },
      { r1: 500, c1: 42, r2: 505, c2: 45 },
      { r1: 10005, c1: 0, r2: 10010, c2: 5 },
      { r1: 9999, c1: 37, r2: 10002, c2: 38 },
    ];
    for (const probe of probes) {
      expect(index.grow(probe)).toEqual(refGrow(tall, probe));
    }
  });

  test("exact boundary at 64-row span vs 65-row span and mixed short+tall cascading grow() parity", () => {
    const boundaryShort = new MergeIndex([{ r1: 10, c1: 0, r2: 74, c2: 1 }]);
    expect((boundaryShort as unknown as { byRow: Map<number, GridRange[]> }).byRow.size).toBe(65);
    const boundaryTall = new MergeIndex([{ r1: 10, c1: 0, r2: 75, c2: 1 }]);
    expect((boundaryTall as unknown as { byRow: Map<number, GridRange[]> }).byRow.size).toBe(0);

    // Pairwise-disjoint mixed merges with 3-pass cascading chains: short -> tall -> distant short -> another short.
    const mixed: GridRange[] = [
      { r1: 2, c1: 1, r2: 4, c2: 3 },
      { r1: 4, c1: 4, r2: 300, c2: 5 }, // tall bridge adjacent to first merge and connecting down to row 300
      { r1: 298, c1: 2, r2: 302, c2: 3 }, // distant short merge overlapped once tall bridge expands rows
      { r1: 301, c1: 5, r2: 305, c2: 8 }, // second distant short merge overlapped once row reaches 302
      { r1: 500, c1: 20, r2: 503, c2: 22 },
      { r1: 1000, c1: 0, r2: 2500, c2: 1 }, // separate tall merge
    ];
    const index = new MergeIndex(mixed);
    for (const r of [0, 2, 3, 4, 5, 150, 298, 299, 300, 302, 305, 501, 1500, 2500, 2501]) {
      for (const c of [0, 1, 2, 3, 4, 5, 6, 8, 10, 20, 22, 25]) {
        expect(index.at(r, c)).toEqual(refAt(mixed, r, c));
      }
    }
    const ranges: GridRange[] = [
      { r1: 0, c1: 0, r2: 1, c2: 0 }, // outside all merges
      { r1: 2, c1: 2, r2: 4, c2: 4 }, // triggers full short -> tall -> distant short -> distant short cascade
      { r1: 500, c1: 19, r2: 500, c2: 20 }, // isolated short merge
      { r1: 600, c1: 5, r2: 610, c2: 8 }, // inside global bbox, overlaps nothing
      { r1: 0, c1: 0, r2: 2600, c2: 25 }, // spans more rows than list.length
      { r1: 2000, c1: 1, r2: 2002, c2: 5 }, // hits only separate tall merge
    ];
    for (const range of ranges) {
      expect(index.grow(range)).toEqual(refGrow(mixed, range));
    }
    // Verify the full 3-pass cascade reached the final distant merge.
    expect(index.grow({ r1: 2, c1: 2, r2: 4, c2: 4 })).toEqual({ r1: 2, c1: 1, r2: 305, c2: 8 });
  });
});

function refMatchFunctions(word: string, options: readonly FnOption[], limit = 8): FnOption[] {
  const w = fold(word);
  if (!w) return [];
  const own: FnOption[] = [];
  const english: FnOption[] = [];
  for (const option of options) {
    if (fold(option.name).startsWith(w)) own.push(option);
    else if (option.canonical.startsWith(w)) english.push(option);
  }
  const order = (a: FnOption, b: FnOption) => a.name.length - b.name.length || (a.name < b.name ? -1 : 1);
  return [...own.sort(order), ...english.sort(order)].slice(0, limit);
}

describe("spreadsheet formula-ui matchFunctions cache & parity", () => {
  test("100% output parity with uncached reference and avoids per-option NFD normalization on repeated calls", () => {
    const options = functionNames(sheetLocale("pt-BR"));
    const queries = ["", "so", "SO", "méd", "med", "sum", "ind", "pr", "a", "se", "zzz"];
    const limits = [0, 3, 8, 20];
    for (const q of queries) {
      for (const limit of limits) {
        expect(matchFunctions(q, options, limit)).toEqual(refMatchFunctions(q, options, limit));
      }
    }

    // Cache is now warm for `options`: repeated calls should normalize ONLY `word` (1 call per matchFunctions).
    const normSpy = spyOn(String.prototype, "normalize");
    const repeatQueries = ["so", "med", "sum", "ind", "pro"];
    for (const q of repeatQueries) {
      expect(matchFunctions(q, options)).toEqual(refMatchFunctions(q, options));
    }
    // `refMatchFunctions` itself normalizes (1 + options.length) per call, so test `matchFunctions` alone cleanly:
    normSpy.mockClear();
    for (const q of repeatQueries) {
      matchFunctions(q, options);
    }
    expect(normSpy).toHaveBeenCalledTimes(repeatQueries.length);
    normSpy.mockRestore();

    // Mutating options array length refreshes the cached folded names.
    const mutable: FnOption[] = [{ name: "SOMA", canonical: "SUM" }];
    expect(matchFunctions("med", mutable)).toEqual([]);
    mutable.push({ name: "MÉDIA", canonical: "AVERAGE" });
    expect(matchFunctions("med", mutable)).toEqual([{ name: "MÉDIA", canonical: "AVERAGE" }]);
  });
});

describe("lazy loading and async image decoding attributes", () => {
  test("document ImageView sets loading='lazy' and decoding='async'", () => {
    const node = docSchema.node("image", { asset: "img-42", alt: "Diagrama", width: 0.5 });
    const view = new ImageView(node, (asset) => `/api/assets/${asset}`, "Imagem ausente");
    const img = view.dom.querySelector("img") as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.loading).toBe("lazy");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.decoding).toBe("async");
    expect(img.getAttribute("decoding")).toBe("async");
    expect(img.draggable).toBe(false);
    expect(img.getAttribute("src")).toBe("/api/assets/img-42");
    expect(img.alt).toBe("Diagrama");
  });

  test("PicturePair renders comparison images with decoding='async'", async () => {
    const api = createFakeApi(seedState());
    const v1 = {
      version: 1,
      author: { type: "person" as const, id: "u-walter" },
      note: null,
      createdAt: "2026-01-01T00:00:00Z",
    };
    const v2 = {
      version: 2,
      author: { type: "person" as const, id: "u-walter" },
      note: null,
      createdAt: "2026-01-02T00:00:00Z",
    };
    const pictures: PictureComparison = {
      id: "art-1",
      shown: 2,
      comparing: true,
      value: "compare",
      peer: v1,
      pair: [v1, v2],
      others: [v1],
      select: () => {},
      compare: () => {},
    };
    const { container } = await renderPage(
      <div className="lightbox">
        <div className="lightbox__stage">
          <PicturePair pictures={pictures} title="capa.png" />
        </div>
      </div>,
      { api, org: true },
    );
    const images = [...container.querySelectorAll("img")];
    expect(images).toHaveLength(2);
    for (const img of images) {
      expect(img.getAttribute("decoding")).toBe("async");
    }
  });

  test("CropOverlay renders both ghost and window preview images with decoding='async'", () => {
    const shape: ShapeView = {
      id: "s-1",
      type: "image",
      x: 20,
      y: 20,
      w: 160,
      h: 100,
      z: "a0",
      asset: "a-1",
      alt: "Foto",
    };
    const { container } = render(
      <div className="cnv" style={{ width: "100%", height: 200, position: "relative", overflow: "hidden" }}>
        <div className="cnv__plane">
          <CropOverlay
            shape={shape}
            rect={{ x: 30, y: 30, w: 120, h: 70 }}
            cam={{ x: 0, y: 0, z: 1 }}
            src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
            onChange={() => {}}
          />
        </div>
      </div>,
    );
    const ghost = container.querySelector("img.cnv-crop__ghost");
    const picture = container.querySelector("img.cnv-crop__picture");
    expect(ghost?.getAttribute("decoding")).toBe("async");
    expect(picture?.getAttribute("decoding")).toBe("async");
  });
});
