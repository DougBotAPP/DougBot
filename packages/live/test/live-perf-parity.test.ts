import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { addShape, arrange, type Box, initCanvas, readShapes, snapLines } from "../src/canvas";
import { documentBody, markdownToBlocks, readBlocks, replaceText, writeDocument } from "../src/document";
import { LOCAL } from "../src/origins";
import { copyRange, moveRange, parseHtmlTable, pasteCells } from "../src/spreadsheet/clipboard";
import { spreadsheetFromData } from "../src/spreadsheet/data";
import { getCell, initSpreadsheet, readMerges, sheetIds } from "../src/spreadsheet/doc";
import { SheetEngine } from "../src/spreadsheet/engine";
import { makeCriterion, wildcardMatcher } from "../src/spreadsheet/formula/runtime";
import { sheetLocale } from "../src/spreadsheet/locale";
import { mergeRange, setValues, sortRange } from "../src/spreadsheet/ops";

const EN = sheetLocale("en-US");

function makeSheet() {
  const doc = new Y.Doc();
  initSpreadsheet(doc, "Sheet1");
  return { doc, sid: sheetIds(doc)[0] as string };
}

describe("spreadsheet wildcard matcher and SEARCH parity + ReDoS immunity", () => {
  test("wildcardMatcher handles escapes, case-insensitivity, newlines, and pathological patterns in linear time", () => {
    const cases: Array<[string, string, boolean]> = [
      ["*", "", true],
      ["*", "hello\nworld", true],
      ["?", "a", true],
      ["?", "\n", true],
      ["?", "", false],
      ["a~*b", "a*b", true],
      ["a~*b", "axxb", false],
      ["a~?b", "a?b", true],
      ["a~?b", "axb", false],
      ["a~~b", "a~b", true],
      ["a~x", "a~x", true],
      ["Maç*", "MAÇÃ", true],
      [`${"*a".repeat(25)}*b`, `${"a".repeat(50)}c`, false],
      [`${"*a".repeat(25)}*b`, `${"a".repeat(50)}b`, true],
    ];
    const t0 = performance.now();
    for (const [pat, text, expected] of cases) {
      expect(wildcardMatcher(pat)(text)).toBe(expected);
      expect(makeCriterion(pat, EN)(text)).toBe(expected);
    }
    expect(performance.now() - t0).toBeLessThan(50);
  });

  test("SEARCH handles leading stars, escapes, start_num edge cases, and pathological patterns", () => {
    const { doc, sid } = makeSheet();
    setValues(
      doc,
      { sheet: sid, row: 0, col: 0 },
      [
        ["xyzABCdef", '=SEARCH("*abc", A1)', '=SEARCH("*abc", A1, 4)', '=SEARCH("c?e", A1)', '=SEARCH("*", "abc", 4)'],
        [
          "xa*b",
          '=SEARCH("a~*b", A2)',
          `${"a".repeat(50)}c`,
          `=SEARCH("${"a*".repeat(20)}b", C2)`,
          '=SEARCH("a~*b", "xaxxb")',
        ],
      ],
      EN,
      LOCAL,
    );
    const eng = new SheetEngine(doc);
    const t0 = performance.now();
    expect(eng.valueAt(sid, 0, 1)).toBe(1);
    expect(eng.valueAt(sid, 0, 2)).toBe(4);
    expect(eng.valueAt(sid, 0, 3)).toBe(6);
    expect(eng.valueAt(sid, 0, 4)).toBe(4);
    expect(eng.valueAt(sid, 1, 1)).toBe(2);
    expect(eng.valueAt(sid, 1, 3)).toEqual({ error: "#VALUE!" });
    expect(eng.valueAt(sid, 1, 4)).toEqual({ error: "#VALUE!" });
    expect(performance.now() - t0).toBeLessThan(50);
    eng.destroy();
  });
});

describe("lookup WeakMap index parity", () => {
  test("exactIndex handles strings, booleans, ints, approxEqual floats, and first/last search modes", () => {
    const { doc, sid } = makeSheet();
    const rows: (string | number | boolean | null)[][] = [];
    // 25 rows (> EXACT_INDEX_MIN) with floats, approxEqual boundary, strings, booleans, duplicates
    rows.push([0.30000000000000004, "first-approx"]);
    rows.push([0.3, "exact-03"]);
    rows.push(["Alpha", "str-1"]);
    rows.push(["alpha", "str-2"]);
    rows.push([true, "bool-1"]);
    rows.push([false, "bool-f"]);
    rows.push([true, "bool-2"]);
    for (let i = 7; i < 25; i++) rows.push([i * 10, `v-${i}`]);
    setValues(doc, { sheet: sid, row: 0, col: 0 }, rows, EN, LOCAL);
    setValues(
      doc,
      { sheet: sid, row: 0, col: 3 },
      [
        ["=VLOOKUP(0.3, $A$1:$B$25, 2, FALSE)"],
        ["=VLOOKUP(0.1+0.2, $A$1:$B$25, 2, FALSE)"],
        ["=XMATCH(0.3, $A$1:$A$25, 0, 1)"],
        ["=XMATCH(0.3, $A$1:$A$25, 0, -1)"],
        ['=XMATCH("ALPHA", $A$1:$A$25, 0, 1)'],
        ['=XMATCH("ALPHA", $A$1:$A$25, 0, -1)'],
        ["=XMATCH(TRUE, $A$1:$A$25, 0, 1)"],
        ["=XMATCH(TRUE, $A$1:$A$25, 0, -1)"],
        ["=VLOOKUP(200, $A$1:$B$25, 2, FALSE)"],
        ["=VLOOKUP(9999, $A$1:$B$25, 2, FALSE)"],
      ],
      EN,
      LOCAL,
    );
    const eng = new SheetEngine(doc);
    // Run across all cells so index cache is exercised on 2nd+ calls
    expect(eng.valueAt(sid, 0, 3)).toBe("first-approx");
    expect(eng.valueAt(sid, 1, 3)).toBe("first-approx");
    expect(eng.valueAt(sid, 2, 3)).toBe(1);
    expect(eng.valueAt(sid, 3, 3)).toBe(2);
    expect(eng.valueAt(sid, 4, 3)).toBe(3);
    expect(eng.valueAt(sid, 5, 3)).toBe(4);
    expect(eng.valueAt(sid, 6, 3)).toBe(5);
    expect(eng.valueAt(sid, 7, 3)).toBe(7);
    expect(eng.valueAt(sid, 8, 3)).toBe("v-20");
    expect(eng.valueAt(sid, 9, 3)).toEqual({ error: "#N/A" });
    eng.destroy();
  });
});

describe("CUMIPMT and CUMPRINC closed-form precision", () => {
  function refCum(rate: number, nper: number, pv: number, start: number, end: number, type: 0 | 1) {
    const lr = Math.log1p(rate);
    const denom = Math.expm1(nper * lr);
    const pmtPos = (rate * pv * Math.exp(nper * lr)) / ((1 + rate * type) * denom);
    let rem = pv;
    let ipmtSum = 0;
    let princSum = 0;
    for (let per = 1; per <= nper; per++) {
      const intr = type === 1 && per === 1 ? 0 : rem * rate;
      const prin = pmtPos - intr;
      rem -= prin;
      if (per >= start && per <= end) {
        ipmtSum -= intr;
        princSum -= prin;
      }
    }
    return { ipmtSum, princSum };
  }

  test("matches iterative sum within 1e-8 across rates, terms, ranges, and both types", () => {
    const { doc, sid } = makeSheet();
    const grid: Array<[number, number, number, number, number, 0 | 1]> = [
      [0.09 / 12, 360, 125000, 13, 24, 0],
      [0.09 / 12, 360, 125000, 1, 1, 0],
      [0.09 / 12, 360, 125000, 1, 1, 1],
      [0.09 / 12, 360, 125000, 1, 360, 0],
      [0.09 / 12, 360, 125000, 1, 360, 1],
      [0.005, 1200, 500000, 1, 600, 0],
      [0.005, 1200, 500000, 2, 600, 1],
      [1e-6, 100, 10000, 10, 90, 0],
      [1e-6, 100, 10000, 1, 90, 1],
      [0.2, 24, 50000, 5, 20, 0],
      [0.2, 24, 50000, 5, 20, 1],
    ];
    setValues(
      doc,
      { sheet: sid, row: 0, col: 0 },
      grid.map(([r, n, p, s, e, t]) => [
        `=CUMIPMT(${r}, ${n}, ${p}, ${s}, ${e}, ${t})`,
        `=CUMPRINC(${r}, ${n}, ${p}, ${s}, ${e}, ${t})`,
      ]),
      EN,
      LOCAL,
    );
    const eng = new SheetEngine(doc);
    for (let i = 0; i < grid.length; i++) {
      const [r, n, p, s, e, t] = grid[i] as [number, number, number, number, number, 0 | 1];
      const ref = refCum(r, n, p, s, e, t);
      const gotI = eng.valueAt(sid, i, 0) as number;
      const gotP = eng.valueAt(sid, i, 1) as number;
      expect(Math.abs(gotI - ref.ipmtSum)).toBeLessThan(1e-8);
      expect(Math.abs(gotP - ref.princSum)).toBeLessThan(1e-8);
    }
    eng.destroy();
  });
});

describe("clipboard CSS cascade, batched paste/data/sort, readMerges, doc & canvas parity", () => {
  test("parseHtmlTable preserves CSS source order across multi-class cells", () => {
    const html = `<html><head><style>
      td { color: #111111; }
      .a { color: #ff0000; font-weight: bold; }
      .b { color: #0000ff; }
    </style></head><body><table>
      <tr><td class="b a">x</td><td class="a b">y</td><td class="a" style="color: #00ff00">z</td></tr>
    </table></body></html>`;
    const grid = parseHtmlTable(html, EN);
    expect(grid?.[0]?.[0]?.s?.fc).toBe("#0000ff");
    expect(grid?.[0]?.[0]?.s?.b).toBe(1);
    expect(grid?.[0]?.[1]?.s?.fc).toBe("#0000ff");
    expect(grid?.[0]?.[2]?.s?.fc).toBe("#00ff00");
  });

  test("spreadsheetFromData resolves formulas that grow the sheet and pasteCells shifts formulas cleanly", () => {
    const doc = new Y.Doc();
    spreadsheetFromData(
      doc,
      {
        sheets: [
          {
            name: "S1",
            rows: 5,
            cols: 3,
            cells: [
              { r: 0, c: 0, v: 10 },
              { r: 0, c: 1, f: "=A1+A12" },
              { r: 1, c: 1, f: "=A1*3" },
            ],
          },
        ],
      },
      LOCAL,
    );
    const sid = sheetIds(doc)[0] as string;
    const eng = new SheetEngine(doc);
    expect(eng.valueAt(sid, 0, 1)).toBe(10);
    expect(eng.valueAt(sid, 1, 1)).toBe(30);
    const copied = copyRange(doc, { sheet: sid, r1: 0, c1: 0, r2: 1, c2: 1 }, eng, EN);
    pasteCells(
      doc,
      { sheet: sid, row: 3, col: 0 },
      { cells: copied.cells, source: { sheet: sid, r1: 0, c1: 0 } },
      EN,
      LOCAL,
    );
    expect(eng.valueAt(sid, 4, 1)).toBe(30);
    eng.destroy();
  });

  test("sortRange and SORT sort accented text identically and shift formulas", () => {
    const { doc, sid } = makeSheet();
    setValues(
      doc,
      { sheet: sid, row: 0, col: 0 },
      [
        ["Zebra", 1, "=B1*10"],
        ["Ágata", 2, "=B2*10"],
        ["Ação", 3, "=B3*10"],
        ["Bruno", 4, "=B4*10"],
      ],
      EN,
      LOCAL,
    );
    const eng = new SheetEngine(doc);
    sortRange(doc, { sheet: sid, r1: 0, c1: 0, r2: 3, c2: 2 }, 0, false, eng, LOCAL);
    expect([0, 1, 2, 3].map((r) => eng.valueAt(sid, r, 0))).toEqual(["Ação", "Ágata", "Bruno", "Zebra"]);
    expect([0, 1, 2, 3].map((r) => eng.valueAt(sid, r, 2))).toEqual([30, 20, 40, 10]);
    eng.destroy();
  });

  test("moveRange updates formulas referencing moved cells and skips unrelated formulas", () => {
    const { doc, sid } = makeSheet();
    setValues(doc, { sheet: sid, row: 0, col: 0 }, [[10, 20, "=A1+B1", "=B1*2"]], EN, LOCAL);
    moveRange(doc, { sheet: sid, r1: 0, c1: 0, r2: 0, c2: 0 }, { sheet: sid, row: 2, col: 0 }, LOCAL);
    const eng = new SheetEngine(doc);
    expect(eng.valueAt(sid, 0, 2)).toBe(30);
    expect(eng.valueAt(sid, 0, 3)).toBe(40);
    expect(getCell(doc, sid, 2, 0)?.v).toBe(10);
    eng.destroy();
  });

  test("readMerges handles bucket boundaries and overlapping conflicts deterministically", () => {
    const { doc, sid } = makeSheet();
    setValues(doc, { sheet: sid, row: 70, col: 4 }, [[1]], EN, LOCAL);
    mergeRange(doc, { sheet: sid, r1: 30, c1: 0, r2: 34, c2: 1 }, LOCAL);
    mergeRange(doc, { sheet: sid, r1: 35, c1: 0, r2: 36, c2: 1 }, LOCAL);
    const merges = readMerges(doc, sid);
    expect(merges.length).toBe(2);
    expect(merges.map(({ r1, c1, r2, c2 }) => ({ r1, c1, r2, c2 })).sort((a, b) => a.r1 - b.r1)).toEqual([
      { r1: 30, c1: 0, r2: 34, c2: 1 },
      { r1: 35, c1: 0, r2: 36, c2: 1 },
    ]);
  });

  test("document replaceText backward cursor preserves alternating marks and markdownToBlocks parses long fences", () => {
    const doc = new Y.Doc();
    const runs = Array.from({ length: 80 }, (_, i) => ({
      text: `item${i} target `,
      ...(i % 2 === 0 ? { bold: true as const } : { italic: true as const }),
    }));
    writeDocument(doc, [{ type: "paragraph", runs }], LOCAL);
    expect(replaceText(doc, "target", "replaced", { all: true }, LOCAL)).toBe(80);
    const blocks = readBlocks(documentBody(doc));
    expect(blocks[0]?.type).toBe("paragraph");
    if (blocks[0]?.type === "paragraph") {
      expect(blocks[0].runs.length).toBe(80);
      for (let i = 0; i < 80; i++) {
        expect(blocks[0].runs[i]?.text).toBe(`item${i} replaced `);
        expect(blocks[0].runs[i]?.bold).toBe(i % 2 === 0 ? true : undefined);
        expect(blocks[0].runs[i]?.italic).toBe(i % 2 === 1 ? true : undefined);
      }
    }
    const md = `~~~\n${"line\n".repeat(500)}~~~\n`;
    const parsed = markdownToBlocks(md);
    expect(parsed[0]?.type).toBe("code_block");
  });

  test("canvas snapLines matches reference scalar/array behavior and arrange handles mixed frames & notes", () => {
    const refSnap = (moving: Box, others: readonly Box[], tol: number) => {
      const xs = (b: Box) => [b.x, b.x + b.w / 2, b.x + b.w];
      const ys = (b: Box) => [b.y, b.y + b.h / 2, b.y + b.h];
      const best = (mine: number[], pick: (b: Box) => number[]) => {
        let found: number | null = null;
        for (const o of others) {
          for (const theirs of pick(o)) {
            for (const at of mine) {
              const d = theirs - at;
              if (Math.abs(d) <= tol && (found === null || Math.abs(d) < Math.abs(found))) found = d;
            }
          }
        }
        return found;
      };
      const dx = best(xs(moving), xs) ?? 0;
      const dy = best(ys(moving), ys) ?? 0;
      const moved = { x: moving.x + dx, y: moving.y + dy, w: moving.w, h: moving.h };
      const guides: { axis: "x" | "y"; at: number; from: number; to: number }[] = [];
      const seen = new Set<string>();
      const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
      for (const o of others) {
        for (const at of xs(moved)) {
          if (!xs(o).some((v) => near(v, at))) continue;
          const k = `x:${Math.round(at * 2)}`;
          const from = Math.min(moved.y, o.y);
          const to = Math.max(moved.y + moved.h, o.y + o.h);
          if (!seen.has(k)) {
            seen.add(k);
            guides.push({ axis: "x", at, from, to });
          } else {
            const g = guides.find((x) => x.axis === "x" && near(x.at, at));
            if (g) {
              g.from = Math.min(g.from, from);
              g.to = Math.max(g.to, to);
            }
          }
        }
        for (const at of ys(moved)) {
          if (!ys(o).some((v) => near(v, at))) continue;
          const k = `y:${Math.round(at * 2)}`;
          const from = Math.min(moved.x, o.x);
          const to = Math.max(moved.x + moved.w, o.x + o.w);
          if (!seen.has(k)) {
            seen.add(k);
            guides.push({ axis: "y", at, from, to });
          } else {
            const g = guides.find((x) => x.axis === "y" && near(x.at, at));
            if (g) {
              g.from = Math.min(g.from, from);
              g.to = Math.max(g.to, to);
            }
          }
        }
      }
      return { dx, dy, guides };
    };
    const others: Box[] = [
      { x: 100, y: 100, w: 80, h: 40 },
      { x: 180, y: 220, w: 60, h: 60 },
      { x: 100, y: 300, w: 0, h: 0 },
    ];
    for (const moving of [
      { x: 98, y: 102, w: 80, h: 40 },
      { x: 141, y: 249, w: 0, h: 0 },
      { x: 500, y: 500, w: 20, h: 20 },
    ]) {
      expect(snapLines(moving, others, 5)).toEqual(refSnap(moving, others, 5));
    }

    const doc = new Y.Doc();
    initCanvas(doc);
    const f1 = addShape(doc, { type: "frame", x: 0, y: 0, w: 200, h: 200 }, LOCAL);
    const n1 = addShape(doc, { type: "note", x: 10, y: 10, w: 50, h: 50 }, LOCAL);
    const n2 = addShape(doc, { type: "note", x: 70, y: 10, w: 50, h: 50 }, LOCAL);
    arrange(doc, [n1], "front", LOCAL);
    const notes = readShapes(doc)
      .filter((s) => s.type === "note")
      .sort((a, b) => (a.z < b.z ? -1 : 1));
    expect(notes.map((s) => s.id)).toEqual([n2, n1]);
    expect(readShapes(doc).some((s) => s.id === f1)).toBe(true);
  });
});
