import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  addShape,
  deleteShapes,
  frameAt,
  initCanvas,
  moveShapes,
  readShapeById,
  readShapes,
  resizeShape,
  setParent,
  updateShape,
} from "../src/canvas";
import { readFrames, shapesMapOf } from "../src/canvas/store";
import { LiveEditError } from "../src/errors";
import { LOCAL, SYSTEM } from "../src/origins";
import { plainRich, richText } from "../src/rich/text";
import {
  colIdAt,
  colIds,
  colWidths,
  DEFAULT_COL_WIDTH,
  DEFAULT_ROW_HEIGHT,
  deleteCols,
  deleteRows,
  formatRange,
  frozenOf,
  getCell,
  insertCols,
  insertRows,
  mergeRange,
  readMerges,
  rowHeights,
  rowIdAt,
  rowIds,
  SheetEngine,
  setColWidth,
  setFrozen,
  setInput,
  setRowHeight,
  sheetSize,
  unmergeRange,
} from "../src/spreadsheet";
import { book, cellsOf, EN, PT, put } from "./formula-helpers";

function makeCanvas(): Y.Doc {
  const doc = new Y.Doc();
  initCanvas(doc, SYSTEM);
  return doc;
}

describe("live canvas CRDT hot paths", () => {
  test("readFrames caches between mutations and invalidates inside and across transactions", () => {
    const doc = makeCanvas();
    const f1 = addShape(doc, { type: "frame", x: 0, y: 0, w: 300, h: 300, label: "A" }, LOCAL);
    const f2 = addShape(doc, { type: "frame", x: 100, y: 100, w: 300, h: 300, label: "B" }, LOCAL);
    const rect = addShape(doc, { type: "shape", kind: "rect", x: 150, y: 150, w: 40, h: 40 }, LOCAL);

    const first = readFrames(doc);
    expect(first.map((f) => f.id)).toEqual([f1, f2]);
    // Repeated reads without mutations return the cached snapshot.
    expect(readFrames(doc)).toBe(first);
    // Overlap prefers the topmost frame in stack order.
    expect(frameAt(doc, 160, 160)).toBe(f2);
    expect(frameAt(doc, 160, 160, [f2])).toBe(f1);

    // Mutating a non-frame shape inside a transaction does not invalidate the frame cache.
    doc.transact(() => {
      setParent(doc, [rect], f2, LOCAL);
      expect(readFrames(doc)).toBe(first);
      expect(frameAt(doc, 160, 160)).toBe(f2);
    }, LOCAL);

    // Moving a frame inside a transaction is observed immediately by subsequent frameAt calls.
    doc.transact(() => {
      moveShapes(doc, [f2], 500, 0, LOCAL);
      expect(frameAt(doc, 160, 160)).toBe(f1);
      expect(frameAt(doc, 660, 160)).toBe(f2);
    }, LOCAL);

    // Adding and deleting frames inside a transaction stays exact.
    doc.transact(() => {
      const f3 = addShape(doc, { type: "frame", x: 0, y: 0, w: 300, h: 300, label: "C" }, LOCAL);
      expect(frameAt(doc, 50, 50)).toBe(f3);
      deleteShapes(doc, [f3], LOCAL);
      expect(frameAt(doc, 50, 50)).toBe(f1);
    }, LOCAL);
  });

  test("batch drag-end reparent of 500 shapes on a 2,000-shape board stays fast and exact", () => {
    const doc = makeCanvas();
    const frameIds: string[] = [];
    const rectIds: string[] = [];
    doc.transact(() => {
      for (let i = 0; i < 15; i++) {
        frameIds.push(addShape(doc, { type: "frame", x: i * 400, y: 0, w: 350, h: 350, label: `F${i}` }, LOCAL));
      }
      for (let i = 0; i < 1985; i++) {
        const col = i % 15;
        rectIds.push(
          addShape(
            doc,
            {
              type: "shape",
              kind: "rect",
              x: col * 400 + 20 + (i % 10) * 10,
              y: 20 + (((i / 10) | 0) % 200),
              w: 40,
              h: 40,
            },
            LOCAL,
          ),
        );
      }
    }, SYSTEM);

    const dragged = rectIds.slice(0, 500);
    const knownFrames = readFrames(doc);
    const t0 = performance.now();
    doc.transact(() => {
      for (let i = 0; i < dragged.length; i++) {
        const id = dragged[i] as string;
        const s = readShapeById(doc, id, { text: false });
        if (!s) continue;
        const under = frameAt(doc, s.x + s.w / 2, s.y + s.h / 2, undefined, knownFrames);
        if ((under ?? undefined) !== s.parent) setParent(doc, [id], under, LOCAL);
      }
    }, LOCAL);
    const elapsed = performance.now() - t0;

    for (let i = 0; i < dragged.length; i++) {
      const s = readShapeById(doc, dragged[i] as string, { text: false });
      expect(s?.parent).toBe(frameIds[i % 15]);
    }
    expect(elapsed).toBeLessThan(250);

    // Cycle check in setParent still refuses nesting a frame inside itself or its own descendant.
    const outer = frameIds[0] as string;
    const inner = frameIds[1] as string;
    setParent(doc, [inner], outer, LOCAL);
    expect(() => setParent(doc, [outer], outer, LOCAL)).toThrow(LiveEditError);
    expect(() => setParent(doc, [outer], inner, LOCAL)).toThrow(LiveEditError);
    expect(frameAt(doc, 450, 50, [outer])).toBeNull();
  });

  test("moveShapes fast path for non-frames and full descendant carry for frames", () => {
    const doc = makeCanvas();
    const frame = addShape(doc, { type: "frame", x: 0, y: 0, w: 300, h: 300 }, LOCAL);
    const nestedFrame = addShape(doc, { type: "frame", x: 20, y: 20, w: 120, h: 120, parent: frame }, LOCAL);
    const child = addShape(
      doc,
      { type: "shape", kind: "rect", x: 30, y: 30, w: 40, h: 40, parent: nestedFrame },
      LOCAL,
    );
    const free = addShape(doc, { type: "shape", kind: "rect", x: 500, y: 500, w: 60, h: 60 }, LOCAL);
    const arrow = addShape(
      doc,
      { type: "arrow", x: 0, y: 0, w: 100, h: 100, from: { shape: free }, to: { x: 700, y: 700 } },
      LOCAL,
    );

    doc.transact(() => {
      for (let i = 0; i < 1995; i++) {
        addShape(
          doc,
          { type: "shape", kind: "rect", x: 1000 + (i % 50) * 60, y: ((i / 50) | 0) * 60, w: 40, h: 40 },
          LOCAL,
        );
      }
    }, SYSTEM);

    // 60 frames of dragging non-frame shapes should skip board-wide scans.
    const t0 = performance.now();
    for (let f = 0; f < 60; f++) {
      moveShapes(doc, [free, arrow], 2, 3, LOCAL);
    }
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(150);

    const movedFree = readShapeById(doc, free, { text: false });
    expect(movedFree?.x).toBe(500 + 120);
    expect(movedFree?.y).toBe(500 + 180);

    const movedArrow = readShapeById(doc, arrow, { text: false });
    expect(movedArrow?.from).toEqual({ shape: free });
    expect(movedArrow?.to).toEqual({ x: 700 + 120, y: 700 + 180 });

    // Moving the outer frame carries both the nested frame and its child.
    moveShapes(doc, [frame], 10, -5, LOCAL);
    expect(readShapeById(doc, frame, { text: false })?.x).toBe(10);
    expect(readShapeById(doc, nestedFrame, { text: false })?.x).toBe(30);
    expect(readShapeById(doc, child, { text: false })?.x).toBe(40);
    expect(readShapeById(doc, child, { text: false })?.y).toBe(25);
  });

  test("resizeShape and non-text updateShape skip rich-text parsing and preserve large content", () => {
    const doc = makeCanvas();
    const largeText = Array.from({ length: 200 }, (_, i) => `Paragraph ${i}: The quick brown fox jumps.`).join("\n");
    const note = addShape(doc, { type: "note", x: 10, y: 20, w: 240, h: 180, text: plainRich(largeText) }, LOCAL);

    const t0 = performance.now();
    for (let i = 0; i < 60; i++) {
      resizeShape(doc, note, { x: 10 + i, y: 20 + i, w: 240 + i, h: 180 + i }, LOCAL);
      updateShape(doc, note, { color: i % 2 === 0 ? "yellow" : "blue" }, LOCAL);
    }
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(150);

    const after = readShapeById(doc, note);
    expect(after?.x).toBe(69);
    expect(after?.w).toBe(299);
    expect(after?.color).toBe("blue");
    expect(after?.text ? richText(after.text) : "").toBe(largeText);
  });

  test("deleteShapes removes frame descendants and updates bound arrows cleanly", () => {
    const doc = makeCanvas();
    const frame = addShape(doc, { type: "frame", x: 0, y: 0, w: 300, h: 300 }, LOCAL);
    const inside = addShape(doc, { type: "shape", kind: "rect", x: 40, y: 40, w: 60, h: 40, parent: frame }, LOCAL);
    const outside = addShape(doc, { type: "shape", kind: "rect", x: 400, y: 100, w: 80, h: 40 }, LOCAL);
    const bothInsideArrow = addShape(
      doc,
      { type: "arrow", x: 0, y: 0, w: 10, h: 10, from: { shape: inside }, to: { shape: frame } },
      LOCAL,
    );
    const halfBoundArrow = addShape(
      doc,
      { type: "arrow", x: 0, y: 0, w: 10, h: 10, from: { shape: inside }, to: { shape: outside } },
      LOCAL,
    );

    deleteShapes(doc, [frame], LOCAL);

    const remaining = new Set(readShapes(doc, { text: false }).map((s) => s.id));
    expect(remaining.has(frame)).toBe(false);
    expect(remaining.has(inside)).toBe(false);
    expect(remaining.has(bothInsideArrow)).toBe(false);
    expect(remaining.has(outside)).toBe(true);
    expect(remaining.has(halfBoundArrow)).toBe(true);

    const detached = readShapeById(doc, halfBoundArrow, { text: false });
    expect(detached?.from).toEqual({ x: 70, y: 60 });
    expect(detached?.to).toEqual({ shape: outside });
    expect(shapesMapOf(doc).size).toBe(2);
  });
});

describe("live spreadsheet hot paths", () => {
  test("cached row/col id lists stay exact across structural edits and speed up large-sheet reads/writes", () => {
    const b = book(["Data"], { rows: 19_990, cols: 10 });
    const { doc, first: sid } = b;

    const rIds = rowIds(doc, sid);
    const cIds = colIds(doc, sid);
    expect(rIds.length).toBe(19_990);
    expect(cIds.length).toBe(10);
    expect(rowIdAt(doc, sid, 1234)).toBe(rIds[1234]);
    expect(colIdAt(doc, sid, 5)).toBe(cIds[5]);
    expect(sheetSize(doc, sid)).toEqual({ rows: 19_990, cols: 10 });

    const t0 = performance.now();
    for (let i = 0; i < 500; i++) {
      const res = setInput(doc, { sheet: sid, row: i * 10, col: i % 10 }, String(i), EN, LOCAL);
      expect(res.ok).toBe(true);
      const cell = getCell(doc, sid, i * 10, i % 10);
      expect(cell?.v).toBe(i);
      expect(readMerges(doc, sid, { rows: rIds, cols: cIds })).toEqual([]);
      expect(frozenOf(doc, sid, { rows: rIds.length, cols: cIds.length })).toEqual({ rows: 0, cols: 0 });
    }
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(350);

    // Structural edits immediately invalidate cached row/col lists.
    insertRows(doc, sid, 0, 2, LOCAL);
    expect(sheetSize(doc, sid).rows).toBe(19_992);
    expect(getCell(doc, sid, 2, 0)?.v).toBe(0);

    deleteRows(doc, sid, 0, 2, LOCAL);
    expect(sheetSize(doc, sid).rows).toBe(19_990);
    expect(getCell(doc, sid, 0, 0)?.v).toBe(0);

    insertCols(doc, sid, 0, 1, LOCAL);
    expect(sheetSize(doc, sid).cols).toBe(11);
    deleteCols(doc, sid, 0, 1, LOCAL);
    expect(sheetSize(doc, sid).cols).toBe(10);

    // Sizes, frozen panes, and merges work with both default and known id arrays.
    setRowHeight(doc, sid, 3, 42, LOCAL);
    setColWidth(doc, sid, 2, 180, LOCAL);
    setFrozen(doc, sid, 2, 1, LOCAL);
    mergeRange(doc, { sheet: sid, r1: 1, c1: 1, r2: 2, c2: 3 }, LOCAL);

    const curRows = rowIds(doc, sid);
    const curCols = colIds(doc, sid);
    expect(rowHeights(doc, sid, curRows)[3]).toBe(42);
    expect(rowHeights(doc, sid, curRows)[0]).toBe(DEFAULT_ROW_HEIGHT);
    expect(colWidths(doc, sid, curCols)[2]).toBe(180);
    expect(colWidths(doc, sid, curCols)[0]).toBe(DEFAULT_COL_WIDTH);
    expect(frozenOf(doc, sid, { rows: curRows.length, cols: curCols.length })).toEqual({ rows: 2, cols: 1 });
    expect(readMerges(doc, sid, { rows: curRows, cols: curCols })).toEqual([
      { key: `${curRows[1]}:${curCols[1]}`, r1: 1, c1: 1, r2: 2, c2: 3 },
    ]);

    unmergeRange(doc, { sheet: sid, r1: 1, c1: 1, r2: 2, c2: 3 }, LOCAL);
    expect(readMerges(doc, sid, { rows: curRows, cols: curCols })).toEqual([]);
  });

  test("SheetEngine caches inferred number formats and invalidates format readers without extra formula compute", () => {
    const b = book(["S"], { rows: 10, cols: 5 });
    const s = b.first;
    setInput(b.doc, { sheet: s, row: 0, col: 0 }, "0.25", EN, LOCAL);
    formatRange(b.doc, { sheet: s, r1: 0, c1: 0, r2: 0, c2: 0 }, { nf: "0%" }, LOCAL);
    setInput(b.doc, { sheet: s, row: 0, col: 1 }, "=A1+0.25", EN, LOCAL);
    setInput(b.doc, { sheet: s, row: 0, col: 2 }, "=B1+0.5", EN, LOCAL);
    setInput(b.doc, { sheet: s, row: 1, col: 0 }, "1", EN, LOCAL);
    setInput(b.doc, { sheet: s, row: 1, col: 1 }, "12", EN, LOCAL);
    formatRange(b.doc, { sheet: s, r1: 1, c1: 1, r2: 1, c2: 1 }, { nf: "$#,##0.00" }, LOCAL);
    setInput(b.doc, { sheet: s, row: 1, col: 2 }, "=IF(A2>0,B2,A1)", EN, LOCAL);

    expect(b.engine.display(s, "r0", "c1", EN)).toBe("50%");
    expect(b.engine.display(s, "r0", "c2", EN)).toBe("100%");
    expect(b.engine.display(s, "r1", "c2", EN)).toBe("$12.00");

    // Repeated display calls reuse the inferred format cache without recomputing formulas.
    const compsAfterWarm = b.engine.computations();
    for (let i = 0; i < 200; i++) {
      expect(b.engine.display(s, "r0", "c2", EN)).toBe("100%");
    }
    expect(b.engine.computations()).toBe(compsAfterWarm);

    // Changing only A1's format emits onChange for B1/C1 without forcing formula recomputation.
    const seen: Set<string>[] = [];
    const off = b.engine.onChange((ch) => {
      if (ch.cells) seen.push(new Set(ch.cells));
    });
    formatRange(b.doc, { sheet: s, r1: 0, c1: 0, r2: 0, c2: 0 }, { nf: "$#,##0.00" }, LOCAL);
    off();

    expect(b.engine.computations()).toBe(compsAfterWarm);
    expect(b.engine.display(s, "r0", "c1", EN)).toBe("$0.50");
    expect(b.engine.display(s, "r0", "c2", EN)).toBe("$1.00");
    expect(seen.some((set) => set.has("r0:c1") && set.has("r0:c2"))).toBe(true);

    // Explicit nf on C1 overrides inferred format; clearing restores it.
    formatRange(b.doc, { sheet: s, r1: 0, c1: 2, r2: 0, c2: 2 }, { nf: "0.000" }, LOCAL);
    expect(b.engine.display(s, "r0", "c2", EN)).toBe("1.000");
    formatRange(b.doc, { sheet: s, r1: 0, c1: 2, r2: 0, c2: 2 }, { nf: undefined }, LOCAL);
    expect(b.engine.display(s, "r0", "c2", EN)).toBe("$1.00");

    // Changing the inferred source of IF (B2) updates C2's format without recomputing C2.
    const compsBeforeIfFmt = b.engine.computations();
    formatRange(b.doc, { sheet: s, r1: 1, c1: 1, r2: 1, c2: 1 }, { nf: "0%" }, LOCAL);
    expect(b.engine.computations()).toBe(compsBeforeIfFmt);
    expect(b.engine.display(s, "r1", "c2", EN)).toBe("1200%");
    put(b, "A2", 0);
    expect(b.engine.display(s, "r1", "c2", EN)).toBe("25%");

    // Locale switch invalidates cached format output.
    const ptEngine = new SheetEngine(b.doc);
    expect(ptEngine.display(s, "r0", "c2", PT)).toBe("$1,00");
    ptEngine.destroy();
  });

  test("deleteRows pullRangeEdges skips non-formula cells cleanly on a large styled sheet", () => {
    const b = book(["Big"], { rows: 5000, cols: 4 });
    const { doc, first: sid } = b;
    const rIds = rowIds(doc, sid);
    const cIds = colIds(doc, sid);
    const cells = cellsOf(b);

    doc.transact(() => {
      for (let i = 0; i < 4000; i++) {
        cells.set(`${rIds[i]}:${cIds[0]}`, { v: i + 1, s: { b: 1, nf: "#,##0" } });
      }
      for (let i = 0; i < 100; i++) {
        const end = rIds[100 + i] as string;
        cells.set(`${rIds[i]}:${cIds[1]}`, { f: `SUM({${rIds[0]},${cIds[0]}}:{${end},${cIds[0]}})` });
      }
    }, SYSTEM);

    const t0 = performance.now();
    deleteRows(doc, sid, 0, 1, LOCAL);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(200);

    // Row 0's old formula was deleted with row 0; row 1 (now row 0) had its range start pulled from old r0 to old r1.
    const shiftedFormula = getCell(doc, sid, 0, 1)?.f;
    expect(shiftedFormula).toBe(`SUM({${rIds[1]},${cIds[0]}}:{${rIds[101]},${cIds[0]}})`);
    expect(getCell(doc, sid, 0, 0)?.v).toBe(2);
    expect(getCell(doc, sid, 0, 0)?.s?.b).toBe(1);
  });

  test("SheetEngine display stays fast across repeated cell edits on a 20,000-row workbook", () => {
    const b = book(["Big"], { rows: 20_000, cols: 4 });
    const cells = cellsOf(b);
    b.doc.transact(() => {
      for (let i = 0; i < 20_000; i++) {
        cells.set(`r${i}:c0`, { v: i, s: { nf: "$#,##0.00" } });
        cells.set(`r${i}:c1`, { f: `SUM({r${i},c0}:{r${i},c0})+1` });
      }
    }, SYSTEM);

    // Warm viewport rows 0..49.
    for (let r = 0; r < 50; r++) {
      expect(b.engine.display(b.first, `r${r}`, "c1", EN)).toBe(
        `$${(r + 1).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      );
    }

    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      setInput(b.doc, { sheet: b.first, row: i % 50, col: 0 }, String(i + 1), EN, LOCAL);
      for (let r = 0; r < 50; r++) b.engine.display(b.first, `r${r}`, "c1", EN);
    }
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(500);
  });
});
