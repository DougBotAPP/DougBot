import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { LOCAL, SYSTEM } from "../src/origins";
import {
  cellAt,
  fillRange,
  getCell,
  initSpreadsheet,
  rowIds,
  SheetEngine,
  setInput,
  setValues,
  sheetIds,
  sheetLocale,
  spreadsheetFromData,
} from "../src/spreadsheet";
import { MAX_DATE_SERIAL, serialDate } from "../src/spreadsheet/dates";
import { newSheetMap, sheetOrderArray, sheetsMap } from "../src/spreadsheet/doc";
import { axisOf, forgetChanged, rowsArray, sheetOf } from "../src/spreadsheet/formula/grid";
import { approxEqual, compareValues, ERR, isErr, makeCriterion } from "../src/spreadsheet/formula/runtime";
import type { CellValue } from "../src/spreadsheet/values";
import { book, cellsOf, put, putAll, same, val } from "./formula-helpers";

const EN = sheetLocale("en-US");
const PT = sheetLocale("pt-BR");

/** Deterministic PRNG (Mulberry32) so every fuzz case is reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

function makeDocWithRows(ids: readonly string[]): {
  doc: Y.Doc;
  sheetId: string;
  rows: Y.Array<unknown>;
  cells: Y.Map<unknown>;
} {
  const doc = new Y.Doc();
  const sheetId = "s1";
  doc.transact(() => {
    sheetsMap(doc).set(sheetId, newSheetMap("Sheet 1", ids, ["c0", "c1"]));
    sheetOrderArray(doc).push([sheetId]);
  }, SYSTEM);
  const sheet = sheetOf(doc, sheetId) as Y.Map<unknown>;
  return {
    doc,
    sheetId,
    rows: rowsArray(sheet) as Y.Array<unknown>,
    cells: sheet.get("cells") as Y.Map<unknown>,
  };
}

function refExactIndex(lookup: CellValue, items: readonly CellValue[], wildcards: boolean, fromEnd = false): number {
  if (lookup === null || isErr(lookup)) return -1;
  const n = items.length;
  for (let k = 0; k < n; k++) {
    const i = fromEnd ? n - 1 - k : k;
    const item = items[i] as CellValue;
    if (item === null || isErr(item)) continue;
    if (typeof lookup !== typeof item) continue;
    if (typeof lookup === "number") {
      if (approxEqual(lookup, item as number)) return i;
    } else if (typeof lookup === "string") {
      if (wildcards && /[*?~]/.test(lookup)) {
        // Defer wildcard cases to direct check via formulas; ref helper used for non-wildcard fuzz
        continue;
      }
      if (lookup.toLowerCase() === (item as string).toLowerCase()) return i;
    } else if (lookup === item) {
      return i;
    }
  }
  return -1;
}

function refSortedIndex(lookup: CellValue, items: readonly CellValue[], descending: boolean): number {
  const at: number[] = [];
  for (let i = 0; i < items.length; i++) if (items[i] !== null && !isErr(items[i])) at.push(i);
  let lo = 0;
  let hi = at.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = compareValues(items[at[mid] as number] as CellValue, lookup);
    if (descending ? c >= 0 : c <= 0) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found < 0 ? -1 : (at[found] as number);
}

function refWorkdays(start: number, end: number, weekend: boolean[], holidays: Set<number>): number {
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  let n = 0;
  for (let d = lo; d <= hi; d++) {
    if (!weekend[serialDate(d).weekday] && !holidays.has(d)) n++;
  }
  return n === 0 ? 0 : start <= end ? n : -n;
}

function refAddWorkdays(start: number, days: number, weekend: boolean[], holidays: Set<number>): CellValue {
  let d = start;
  let left = Math.abs(days);
  const step = days < 0 ? -1 : 1;
  while (left > 0) {
    d += step;
    if (d < 1 || d > MAX_DATE_SERIAL) return ERR["#NUM!"];
    if (!weekend[serialDate(d).weekday] && !holidays.has(d)) left--;
  }
  return d;
}

describe("grid.ts axisOf local-tx tracking — all 7 adversarial Y.Array edge cases", () => {
  test("1. push inside open tx invalidates cached axis", () => {
    const { doc, rows } = makeDocWithRows(["r0", "r1", "r2"]);
    expect(axisOf(rows).ids).toEqual(["r0", "r1", "r2"]);
    doc.transact(() => {
      rows.push(["r3"]);
      const a1 = axisOf(rows);
      expect(a1.ids).toEqual(["r0", "r1", "r2", "r3"]);
      rows.push(["r4"]);
      const a2 = axisOf(rows);
      expect(a2.ids).toEqual(["r0", "r1", "r2", "r3", "r4"]);
      expect(a2.pos.get("r4")).toBe(4);
    });
    expect(axisOf(rows).ids).toEqual(["r0", "r1", "r2", "r3", "r4"]);
  });

  test("2. delete inside open tx invalidates cached axis", () => {
    const { doc, rows } = makeDocWithRows(["r0", "r1", "r2", "r3"]);
    doc.transact(() => {
      rows.push(["r4"]);
      expect(axisOf(rows).ids).toEqual(["r0", "r1", "r2", "r3", "r4"]);
      rows.delete(1, 2);
      const after = axisOf(rows);
      expect(after.ids).toEqual(["r0", "r3", "r4"]);
      expect(after.pos.get("r3")).toBe(1);
      expect(after.pos.get("r1")).toBeUndefined();
    });
  });

  test("3. same-length delete + insert (start, middle split, end) inside open tx", () => {
    const { doc, rows, cells } = makeDocWithRows(["r0", "r1", "r2", "r3", "r4"]);
    doc.transact(() => {
      // Touch array so axisOf enters open-tx tracking mode
      rows.push(["r5"]);
      expect(axisOf(rows).ids).toEqual(["r0", "r1", "r2", "r3", "r4", "r5"]);
      // Interleave cell writes so structs has non-array items after array
      for (let i = 0; i < 10; i++) cells.set(`r0:c${i}`, { v: i });
      const cached = axisOf(rows);
      expect(cached.ids).toEqual(["r0", "r1", "r2", "r3", "r4", "r5"]);

      // Middle split delete + insert keeping exact same length (6)
      rows.delete(2, 1);
      rows.insert(2, ["r2_new"]);
      const mid = axisOf(rows);
      expect(mid.ids).toEqual(["r0", "r1", "r2_new", "r3", "r4", "r5"]);
      expect(mid.pos.get("r2_new")).toBe(2);
      expect(mid.pos.get("r2")).toBeUndefined();

      // Start delete + insert keeping exact same length (6)
      rows.delete(0, 1);
      rows.insert(0, ["r0_new"]);
      expect(axisOf(rows).ids).toEqual(["r0_new", "r1", "r2_new", "r3", "r4", "r5"]);

      // End delete + insert keeping exact same length (6)
      rows.delete(5, 1);
      rows.push(["r5_new"]);
      expect(axisOf(rows).ids).toEqual(["r0_new", "r1", "r2_new", "r3", "r4", "r5_new"]);
    });
  });

  test("4. same-length delete + push and tail-struct length change (tail merge guard)", () => {
    const { doc, rows } = makeDocWithRows(["r0", "r1", "r2"]);
    doc.transact(() => {
      rows.push(["r3"]);
      const before = axisOf(rows);
      expect(before.ids).toEqual(["r0", "r1", "r2", "r3"]);
      // Delete first element and push a new one at the tail (same length 4)
      rows.delete(0, 1);
      rows.push(["r4"]);
      const after = axisOf(rows);
      expect(after).not.toBe(before);
      expect(after.ids).toEqual(["r1", "r2", "r3", "r4"]);

      // Exercise the tailLen check directly: if the tail struct's length ever changes without structs.length growing,
      // axisOf must miss and rebuild.
      const snap = axisOf(rows);
      const structs = doc.store.clients.get(doc.clientID) as Y.Item[];
      const tail = structs[structs.length - 1] as Y.Item;
      const origLen = tail.length;
      tail.length = origLen + 1;
      try {
        const rebuilt = axisOf(rows);
        expect(rebuilt).not.toBe(snap);
        expect(rebuilt.ids).toEqual(["r1", "r2", "r3", "r4"]);
      } finally {
        tail.length = origLen;
      }
    });
  });

  test("5. interleaved cell writes keep the exact same cached Axis object inside an open tx", () => {
    const doc = new Y.Doc();
    doc.transact(() => {
      const sheet = newSheetMap("Sheet 1", 200, 5);
      sheetsMap(doc).set("s1", sheet);
      sheetOrderArray(doc).push(["s1"]);
      const rows = rowsArray(sheet) as Y.Array<unknown>;
      const cells = sheet.get("cells") as Y.Map<unknown>;
      const first = axisOf(rows);
      expect(first.ids).toHaveLength(200);
      for (let i = 0; i < 100; i++) {
        cells.set(`${first.ids[i]}:c0`, { v: i });
        // Must return the EXACT same cached Axis instance (O(1) hit, no rebuild)
        expect(axisOf(rows)).toBe(first);
      }
      // Now mutate rows: must immediately invalidate and return a new Axis
      rows.delete(50, 1);
      rows.insert(50, ["r_replaced"]);
      const after = axisOf(rows);
      expect(after).not.toBe(first);
      expect(after.ids[50]).toBe("r_replaced");
      // Subsequent cell writes reuse `after`
      cells.set("r_replaced:c0", { v: 999 });
      expect(axisOf(rows)).toBe(after);
    });
  });

  test("6. post-tx forgetChanged and created-in-tx transition to lasting cache", () => {
    const doc = new Y.Doc();
    let rows!: Y.Array<unknown>;
    let inTxAxis!: ReturnType<typeof axisOf>;
    doc.transact(() => {
      const sheet = newSheetMap("Sheet 1", ["a", "b", "c"], ["c0"]);
      sheetsMap(doc).set("s1", sheet);
      sheetOrderArray(doc).push(["s1"]);
      rows = rowsArray(sheet) as Y.Array<unknown>;
      inTxAxis = axisOf(rows);
      expect(inTxAxis.ids).toEqual(["a", "b", "c"]);
    });
    // After tx1 ends, axisOf transitions cleanly to lasting (tx: null) cache
    const afterTx1 = axisOf(rows);
    expect(afterTx1).not.toBe(inTxAxis);
    expect(afterTx1.ids).toEqual(["a", "b", "c"]);
    expect(axisOf(rows)).toBe(afterTx1);

    // Next transaction that changes rows drops the cache on commit via beforeObserverCalls / forgetChanged
    doc.transact((tr) => {
      rows.insert(1, ["x"]);
      expect(axisOf(rows).ids).toEqual(["a", "x", "b", "c"]);
      forgetChanged(tr);
    });
    expect(axisOf(rows).ids).toEqual(["a", "x", "b", "c"]);
  });

  test("7. remote applyUpdate and non-local transaction fallback", () => {
    const a = makeDocWithRows(["r0", "r1", "r2"]);
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a.doc));
    const bRows = rowsArray(sheetOf(b, "s1")) as Y.Array<unknown>;
    const cachedBefore = axisOf(bRows);
    expect(cachedBefore.ids).toEqual(["r0", "r1", "r2"]);

    // Remote same-length delete + insert on doc `a`
    a.doc.transact(() => {
      a.rows.delete(1, 1);
      a.rows.insert(1, ["r1_remote"]);
    });
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a.doc));
    const afterRemote = axisOf(bRows);
    expect(afterRemote).not.toBe(cachedBefore);
    expect(afterRemote.ids).toEqual(["r0", "r1_remote", "r2"]);

    // Explicit non-local transaction (tr.local === false) falls back to txVersion
    Y.transact(
      b,
      () => {
        bRows.delete(0, 1);
        bRows.insert(0, ["r0_nonlocal"]);
        expect(axisOf(bRows).ids).toEqual(["r0_nonlocal", "r1_remote", "r2"]);
        bRows.delete(2, 1);
        bRows.push(["r2_nonlocal"]);
        expect(axisOf(bRows).ids).toEqual(["r0_nonlocal", "r1_remote", "r2_nonlocal"]);
      },
      null,
      false,
    );
    expect(axisOf(bRows).ids).toEqual(["r0_nonlocal", "r1_remote", "r2_nonlocal"]);
  });

  test("doc.ts getCell, sheetParts, setInput, setValues, fillRange agree with axisOf on dirty & grown arrays", () => {
    const { doc, sheetId, rows } = makeDocWithRows(["r0", "r1", "r2"]);
    // Inject dirty entries (empty string, non-string, duplicate id)
    doc.transact(() => {
      rows.insert(1, ["", 42 as unknown as string, "r0"]);
    });
    expect(axisOf(rows).ids).toEqual(["r0", "r1", "r2"]);
    expect(rowIds(doc, sheetId)).toEqual(["r0", "r1", "r2"]);
    // sheetParts cleans the dirty rows array and setInput writes to the exact clean row
    const res = setInput(doc, { sheet: sheetId, row: 2, col: 0 }, "123", EN, LOCAL);
    expect(res).toEqual({ ok: true });
    expect(rows.length).toBe(3);
    expect(getCell(doc, sheetId, 2, 0)).toEqual({ v: 123 });
    expect(cellAt(doc, sheetId, "r2", "c0")).toEqual({ v: 123 });

    // setValues triggering growSheets (formula pointing past at.row + height) inside one tx
    setValues(doc, { sheet: sheetId, row: 0, col: 1 }, [["=A50+1"], ["=A51+2"]], EN, LOCAL);
    expect(rowIds(doc, sheetId).length).toBeGreaterThanOrEqual(51);
    const engine = new SheetEngine(doc);
    setInput(doc, { sheet: sheetId, row: 49, col: 0 }, "10", EN, LOCAL);
    setInput(doc, { sheet: sheetId, row: 50, col: 0 }, "20", EN, LOCAL);
    expect(engine.valueAt(sheetId, 0, 1)).toBe(11);
    expect(engine.valueAt(sheetId, 1, 1)).toBe(22);

    // fillRange growing the sheet and shifting formulas
    fillRange(
      doc,
      { sheet: sheetId, r1: 0, c1: 1, r2: 0, c2: 1 },
      { sheet: sheetId, r1: 0, c1: 1, r2: 60, c2: 1 },
      null,
      LOCAL,
    );
    expect(rowIds(doc, sheetId).length).toBeGreaterThanOrEqual(61);
    expect(engine.valueAt(sheetId, 1, 1)).toBe(21); // shifted =A51+1
    engine.destroy();
  });

  test("spreadsheetFromData imports formulas cleanly with open-tx axis caching", () => {
    const doc = new Y.Doc();
    initSpreadsheet(doc, "Init", SYSTEM);
    spreadsheetFromData(
      doc,
      {
        sheets: [
          {
            name: "Imported",
            rows: 300,
            cols: 4,
            cells: [
              ...Array.from({ length: 300 }, (_, r) => ({ r, c: 0, v: r + 1 })),
              ...Array.from({ length: 200 }, (_, r) => ({ r, c: 1, f: `A${r + 1}*2+A300` })),
            ],
          },
        ],
      },
      SYSTEM,
    );
    const engine = new SheetEngine(doc);
    const sheet = sheetIds(doc)[0] as string;
    expect(engine.valueAt(sheet, 0, 1)).toBe(302);
    expect(engine.valueAt(sheet, 199, 1)).toBe(700);
    engine.destroy();
  });
});

describe("stats.ts lazy sorted cache parity (RANK, LARGE, SMALL, PERCENTILE, QUARTILE, PERCENTRANK)", () => {
  test("exact parity on toPrecision(15) ties, -0, blanks, text, firstError order, and 1-cell invalidation", () => {
    const b = book(["Sheet1"], { rows: 30, cols: 10 });
    const cells = cellsOf(b);
    const values: (number | string | boolean | null)[] = [
      0.3,
      0.1 + 0.2,
      -0,
      0,
      10,
      10,
      -5.5,
      "text",
      true,
      null,
      100,
      1 + 1e-16,
      1,
      25,
      25,
      25,
      -100,
      0.30000000000000004,
      50,
      75,
    ];
    b.doc.transact(() => {
      values.forEach((v, i) => {
        if (v !== null) cells.set(`r${i}:c0`, { v });
      });
      // Multiple formulas over the exact same range ($A$1:$A$20) so RangeEntry.cache and SortedNumbers activate
      for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (typeof v !== "number") continue;
        cells.set(`r${i}:c1`, { f: `RANK({r${i},c0},{$r0,$c0}:{$r19,$c0},0)` });
        cells.set(`r${i}:c2`, { f: `RANK({r${i},c0},{$r0,$c0}:{$r19,$c0},1)` });
        cells.set(`r${i}:c3`, { f: `RANK.AVG({r${i},c0},{$r0,$c0}:{$r19,$c0},0)` });
        cells.set(`r${i}:c4`, { f: `RANK.AVG({r${i},c0},{$r0,$c0}:{$r19,$c0},1)` });
        cells.set(`r${i}:c5`, { f: `PERCENTRANK({$r0,$c0}:{$r19,$c0},{r${i},c0})` });
      }
      for (let k = 1; k <= 17; k++) {
        cells.set(`r${k - 1}:c6`, { f: `LARGE({$r0,$c0}:{$r19,$c0},${k})` });
        cells.set(`r${k - 1}:c7`, { f: `SMALL({$r0,$c0}:{$r19,$c0},${k})` });
      }
      for (let q = 0; q <= 4; q++) {
        cells.set(`r${q}:c8`, { f: `QUARTILE({$r0,$c0}:{$r19,$c0},${q})` });
      }
      for (let i = 0; i <= 10; i++) {
        cells.set(`r${i}:c9`, { f: `PERCENTILE({$r0,$c0}:{$r19,$c0},${i / 10})` });
      }
    });

    const nums = values.filter((v): v is number => typeof v === "number");
    const sortedNums = [...nums].sort((a, b2) => a - b2);

    // Reference check for every RANK / RANK.AVG / PERCENTRANK
    values.forEach((v, i) => {
      if (typeof v !== "number") return;
      const target = Number(v.toPrecision(15));
      for (const [col, order, avg] of [
        [1, 0, false],
        [2, 1, false],
        [3, 0, true],
        [4, 1, true],
      ] as const) {
        let before = 0;
        let sameCount = 0;
        for (const x of nums) {
          const c = Number(x.toPrecision(15));
          if (c === target) sameCount++;
          else if (order === 0 ? c > target : c < target) before++;
        }
        const expected = avg ? before + (sameCount + 1) / 2 : before + 1;
        expect(b.engine.valueAt(b.first, i, col)).toBe(expected);
      }
      // Reference PERCENTRANK
      let below = 0;
      while (below < sortedNums.length && (sortedNums[below] as number) < v) below++;
      const r = below / (sortedNums.length - 1);
      const expectedPr = Math.floor(Number((r * 1000).toPrecision(15))) / 1000;
      expect(b.engine.valueAt(b.first, i, 5)).toBe(expectedPr);
    });

    for (let k = 1; k <= nums.length; k++) {
      const largeExp = sortedNums[nums.length - k] as number;
      const smallExp = sortedNums[k - 1] as number;
      expect(b.engine.valueAt(b.first, k - 1, 6)).toBe(largeExp === 0 ? 0 : largeExp);
      expect(b.engine.valueAt(b.first, k - 1, 7)).toBe(smallExp === 0 ? 0 : smallExp);
    }

    for (let i = 0; i <= 10; i++) {
      const k = i / 10;
      const pos = k * (sortedNums.length - 1);
      const lo = Math.floor(pos);
      const frac = pos - lo;
      const a = sortedNums[lo] as number;
      const hi = sortedNums[Math.min(lo + 1, sortedNums.length - 1)] as number;
      same(b.engine.valueAt(b.first, i, 9), a + frac * (hi - a));
    }

    // 1-cell edit invalidates the cached range and updates all ranks & LARGE/SMALL
    put(b, "A1", 999);
    expect(b.engine.valueAt(b.first, 0, 1)).toBe(1); // 999 is now #1 descending
    expect(b.engine.valueAt(b.first, 0, 6)).toBe(999); // LARGE(..., 1) = 999
  });

  test("firstError scan order and precedence over subsequent bad arguments", () => {
    const b = book(["Sheet1"], { rows: 10, cols: 6 });
    putAll(b, {
      A1: 5,
      A2: "=1/0",
      A3: "=NA()",
      A4: 10,
      B1: "=LARGE($A$1:$A$4,1)",
      B2: "=LARGE($A$1:$A$4,99)",
      B3: '=LARGE($A$1:$A$4,"bad")',
      B4: "=RANK(5,$A$1:$A$4,NA())",
      B5: "=PERCENTILE($A$1:$A$4,5)",
      B6: "=PERCENTRANK($A$1:$A$4,5,0)",
    });
    for (const cell of ["B1", "B2", "B3", "B4", "B5", "B6"]) {
      expect(val(b, cell)).toEqual(ERR["#DIV/0!"]);
    }
    // Fix A2 -> now A3 (#N/A) must become the first error
    put(b, "A2", 7);
    for (const cell of ["B1", "B2", "B3", "B4", "B5", "B6"]) {
      expect(val(b, cell)).toEqual(ERR["#N/A"]);
    }
  });
});

describe("lookup & criteria deterministic adversarial fuzz (>=1,000 cases, 0 mismatches vs linear reference)", () => {
  test("exact & approx lookup fuzz (420+ cases) across approxEqual 2^-48 boundaries, -0, ties, types, blanks, errors", () => {
    const rand = rng(20261225);
    // Build a tricky 80-row lookup table with floats near 2^-48, duplicates, -0, strings, booleans, blanks, errors
    const eps = 2 ** -48;
    const baseKeys: CellValue[] = [
      0.3,
      0.1 + 0.2,
      1.0 - 2 * eps,
      1.0 - eps,
      1.0 - 0.5 * eps,
      1.0,
      1.0 + 0.5 * eps,
      1.0 + eps,
      1.0 + 2 * eps,
      -0,
      0,
      "0",
      "1",
      "123",
      123,
      true,
      false,
      "TRUE",
      "FALSE",
      "Apple",
      "apple",
      "APPLE",
      "banana",
      "Ágata",
      null,
      "",
      ERR["#DIV/0!"],
      -1e100,
      -1e100 * (1 - 0.5 * eps),
      1e-300,
      1e-300 * (1 + 0.5 * eps),
      Number.MIN_VALUE,
      Number.MAX_VALUE,
    ];
    // Duplicate & shuffle deterministically to 80 entries
    const keys: CellValue[] = [];
    for (let i = 0; i < 80; i++) {
      keys.push(baseKeys[Math.floor(rand() * baseKeys.length)] as CellValue);
    }
    // Also build a sorted ascending array with interspersed blanks & errors for approx mode
    const sortedKeys: CellValue[] = [];
    for (let i = 0; i < 80; i++) {
      if (i % 7 === 0) sortedKeys.push(null);
      else if (i % 19 === 0) sortedKeys.push(ERR["#N/A"]);
      else sortedKeys.push(i * 1.5 - 30);
    }
    const descKeys: CellValue[] = [...sortedKeys].reverse();

    const b = book(["Sheet1"], { rows: 500, cols: 12 });
    const cells = cellsOf(b);
    b.doc.transact(() => {
      for (let i = 0; i < 80; i++) {
        const k = keys[i];
        if (k !== null) {
          if (isErr(k)) cells.set(`r${i}:c0`, { f: k.error });
          else cells.set(`r${i}:c0`, { v: k });
        }
        cells.set(`r${i}:c1`, { v: i + 1000 });
        const sk = sortedKeys[i];
        if (sk !== null) {
          if (isErr(sk)) cells.set(`r${i}:c2`, { f: sk.error });
          else cells.set(`r${i}:c2`, { v: sk });
        }
        const dk = descKeys[i];
        if (dk !== null) {
          if (isErr(dk)) cells.set(`r${i}:c3`, { f: dk.error });
          else cells.set(`r${i}:c3`, { v: dk });
        }
      }
    });

    // Generate 120 diverse lookup queries (floats at k*2^-49 around 1.0, 0.3, -0, 0, strings, booleans, misses)
    const probes: CellValue[] = [
      0.3,
      0.1 + 0.2,
      -0,
      0,
      123,
      "123",
      "0",
      "1",
      true,
      false,
      "true",
      "FALSE",
      "apple",
      "APPLE",
      "Banana",
      "ágata",
      "",
      "missing",
      999999,
      -1e100,
      1e-300,
      Number.MIN_VALUE,
      Number.MAX_VALUE,
      ...Array.from({ length: 21 }, (_, k) => 1.0 + (k - 10) * 2 ** -50),
      ...Array.from({ length: 15 }, (_, k) => 0.3 + (k - 7) * 2 ** -50),
      ...Array.from({ length: 61 }, (_, k) => k * 2 - 40.25),
    ];

    // Write 4 formulas per probe (>450 formulas) over the shared cached ranges
    b.doc.transact(() => {
      for (let i = 0; i < probes.length; i++) {
        const p = probes[i];
        if (p !== null && !isErr(p)) cells.set(`r${i}:c4`, { v: p });
        cells.set(`r${i}:c5`, { f: `MATCH({r${i},c4},{$r0,$c0}:{$r79,$c0},0)` });
        cells.set(`r${i}:c6`, { f: `VLOOKUP({r${i},c4},{$r0,$c0}:{$r79,$c1},2,FALSE)` });
        cells.set(`r${i}:c7`, { f: `XMATCH({r${i},c4},{$r0,$c0}:{$r79,$c0},0,-1)` });
        cells.set(`r${i}:c8`, { f: `XLOOKUP({r${i},c4},{$r0,$c0}:{$r79,$c0},{$r0,$c1}:{$r79,$c1},-1,0,-1)` });
        cells.set(`r${i}:c9`, { f: `MATCH({r${i},c4},{$r0,$c2}:{$r79,$c2},1)` });
        cells.set(`r${i}:c10`, { f: `MATCH({r${i},c4},{$r0,$c3}:{$r79,$c3},-1)` });
      }
    });

    // Normalize stored keys the way engine reads them (note: empty string "" isn't stored by readCell -> reads as null!)
    const storedKeys: CellValue[] = Array.from({ length: 80 }, (_, i) => b.engine.valueAt(b.first, i, 0));
    const storedSorted: CellValue[] = Array.from({ length: 80 }, (_, i) => b.engine.valueAt(b.first, i, 2));
    const storedDesc: CellValue[] = Array.from({ length: 80 }, (_, i) => b.engine.valueAt(b.first, i, 3));

    let checked = 0;
    for (let i = 0; i < probes.length; i++) {
      const q = b.engine.valueAt(b.first, i, 4);
      const expFirst = refExactIndex(q, storedKeys, false, false);
      const expLast = refExactIndex(q, storedKeys, false, true);
      const expAsc = refSortedIndex(q, storedSorted, false);
      const expDesc = refSortedIndex(q, storedDesc, true);

      expect(b.engine.valueAt(b.first, i, 5)).toEqual(expFirst < 0 ? ERR["#N/A"] : expFirst + 1);
      expect(b.engine.valueAt(b.first, i, 6)).toEqual(expFirst < 0 ? ERR["#N/A"] : expFirst + 1000);
      expect(b.engine.valueAt(b.first, i, 7)).toEqual(expLast < 0 ? ERR["#N/A"] : expLast + 1);
      expect(b.engine.valueAt(b.first, i, 8)).toEqual(expLast < 0 ? -1 : expLast + 1000);
      expect(b.engine.valueAt(b.first, i, 9)).toEqual(expAsc < 0 ? ERR["#N/A"] : expAsc + 1);
      expect(b.engine.valueAt(b.first, i, 10)).toEqual(expDesc < 0 ? ERR["#N/A"] : expDesc + 1);
      checked += 6;
    }
    expect(checked).toBeGreaterThanOrEqual(700);

    // Live 1-cell edit invalidation on cached lookup range
    put(b, "A1", "brand_new_key");
    put(b, "E1", "brand_new_key");
    expect(b.engine.valueAt(b.first, 0, 5)).toBe(1);
    expect(b.engine.valueAt(b.first, 0, 6)).toBe(1000);
  });

  test("criteria fuzz (600+ cases across en-US & pt-BR, 2^-48, null vs 0 vs '0', wildcards, <>, errors, SUMIFS)", () => {
    const rand = rng(987654321);
    const eps = 2 ** -48;
    const poolA: CellValue[] = [
      0,
      -0,
      "0",
      "-0",
      1,
      1.0 + 0.5 * eps,
      1.0 + 2 * eps,
      1.0 - 0.5 * eps,
      1.0 - 2 * eps,
      0.3,
      0.1 + 0.2,
      1.5,
      "1,5",
      "1.5",
      "1.000",
      1000,
      "R$10",
      "r$10",
      10,
      "10",
      true,
      false,
      "apple",
      "Apple",
      "apricot",
      "Ágata",
      "Bruno",
      "a*b",
      null,
      ERR["#DIV/0!"],
      ERR["#N/A"],
    ];
    const poolB: CellValue[] = ["North", "South", "East", "West", 1, 2, 0, null, true];
    const N = 90;
    const colA: CellValue[] = Array.from({ length: N }, () => poolA[Math.floor(rand() * poolA.length)] as CellValue);
    const colB: CellValue[] = Array.from({ length: N }, () => poolB[Math.floor(rand() * poolB.length)] as CellValue);
    const colSum: CellValue[] = Array.from({ length: N }, (_, i) => (i % 37 === 0 ? "skip" : ((i * 13) % 100) - 25));

    const criteriaA: CellValue[] = [
      null,
      0,
      -0,
      "0",
      "=0",
      1,
      1 + 0.5 * eps,
      1 - 0.5 * eps,
      0.3,
      0.1 + 0.2,
      1.5,
      "1,5",
      "1.5",
      "1.000",
      "=1.000",
      "R$10",
      "r$10",
      10,
      "10",
      true,
      false,
      "TRUE",
      "VERDADEIRO",
      "FALSE",
      "FALSO",
      "apple",
      "APPLE",
      "ap*",
      "a~*b",
      "?????",
      "",
      "=",
      "<>",
      "<",
      ">",
      "<>0",
      "<>apple",
      "<>1",
      ">0",
      ">=0",
      "<0",
      "<=0",
      ">1",
      ">=1",
      "<1",
      "<=1",
      `>${1 + 0.5 * eps}`,
      `<=${1 + 0.5 * eps}`,
      ">0.3",
      "<=0.3",
      ">1.5",
      "<1000",
      ">=1000",
      "<c",
      ">=Ágata",
      "#DIV/0!",
      "#N/A",
      ERR["#DIV/0!"],
    ];

    for (const locale of [EN, PT]) {
      const b = book(["Sheet1"], { rows: Math.max(N, criteriaA.length) + 10, cols: 10, locale: locale.tag });
      const cells = cellsOf(b);
      b.doc.transact(() => {
        for (let i = 0; i < N; i++) {
          const a = colA[i];
          if (a !== null) cells.set(`r${i}:c0`, isErr(a) ? { f: a.error } : { v: a });
          const bv = colB[i];
          if (bv !== null) cells.set(`r${i}:c1`, isErr(bv) ? { f: bv.error } : { v: bv });
          const sv = colSum[i];
          if (sv !== null) cells.set(`r${i}:c2`, isErr(sv) ? { f: sv.error } : { v: sv });
        }
        for (let i = 0; i < criteriaA.length; i++) {
          const c = criteriaA[i];
          if (c !== null) cells.set(`r${i}:c3`, isErr(c) ? { f: c.error } : { v: c });
          const c2 = poolB[i % poolB.length];
          if (c2 !== null) cells.set(`r${i}:c4`, isErr(c2) ? { f: c2.error } : { v: c2 });
          cells.set(`r${i}:c5`, { f: `COUNTIF({$r0,$c0}:{$r${N - 1},$c0},{r${i},c3})` });
          cells.set(`r${i}:c6`, { f: `SUMIF({$r0,$c0}:{$r${N - 1},$c0},{r${i},c3},{$r0,$c2}:{$r${N - 1},$c2})` });
          cells.set(`r${i}:c7`, {
            f: `COUNTIFS({$r0,$c0}:{$r${N - 1},$c0},{r${i},c3},{$r0,$c1}:{$r${N - 1},$c1},{r${i},c4})`,
          });
          cells.set(`r${i}:c8`, {
            f: `SUMIFS({$r0,$c2}:{$r${N - 1},$c2},{$r0,$c0}:{$r${N - 1},$c0},{r${i},c3},{$r0,$c1}:{$r${N - 1},$c1},{r${i},c4})`,
          });
          cells.set(`r${i}:c9`, { f: `AVERAGEIF({$r0,$c0}:{$r${N - 1},$c0},{r${i},c3},{$r0,$c2}:{$r${N - 1},$c2})` });
        }
      });

      const storedA = Array.from({ length: N }, (_, i) => b.engine.valueAt(b.first, i, 0));
      const storedB = Array.from({ length: N }, (_, i) => b.engine.valueAt(b.first, i, 1));
      const storedS = Array.from({ length: N }, (_, i) => b.engine.valueAt(b.first, i, 2));

      for (let i = 0; i < criteriaA.length; i++) {
        const critA = b.engine.valueAt(b.first, i, 3);
        const critB = b.engine.valueAt(b.first, i, 4);
        const testA = makeCriterion(critA, locale);
        const testB = makeCriterion(critB, locale);

        let expCount = 0;
        let expSum = 0;
        let expAvgCount = 0;
        let expCount2 = 0;
        let expSum2 = 0;
        for (let r = 0; r < N; r++) {
          const av = storedA[r] as CellValue;
          const bv = storedB[r] as CellValue;
          const sv = storedS[r] as CellValue;
          if (testA(av)) {
            expCount++;
            if (typeof sv === "number") {
              expSum += sv;
              expAvgCount++;
            }
            if (testB(bv)) {
              expCount2++;
              if (typeof sv === "number") expSum2 += sv;
            }
          }
        }
        const expAvg: CellValue = expAvgCount === 0 ? ERR["#DIV/0!"] : expSum / expAvgCount;
        expect(b.engine.valueAt(b.first, i, 5)).toBe(expCount);
        expect(b.engine.valueAt(b.first, i, 6)).toBe(expSum === 0 ? 0 : expSum);
        expect(b.engine.valueAt(b.first, i, 7)).toBe(expCount2);
        expect(b.engine.valueAt(b.first, i, 8)).toBe(expSum2 === 0 ? 0 : expSum2);
        same(b.engine.valueAt(b.first, i, 9), expAvg);
      }

      // Live incremental 1-cell invalidation check
      const beforeNullCount = b.engine.valueAt(b.first, 0, 5) as number;
      put(b, "A1", 0);
      const afterZero = b.engine.valueAt(b.first, 0, 5) as number;
      put(b, "A1", "0");
      const afterStrZero = b.engine.valueAt(b.first, 0, 5) as number;
      // null criterion matches numeric 0, NOT string "0"
      expect(afterZero).toBe(afterStrZero + 1);
      expect(typeof beforeNullCount).toBe("number");
    }
  });

  test("SUMIF / SUMIFS preserves row-major first error order on numeric inequality criteria", () => {
    const b = book(["Sheet1"], { rows: 10, cols: 5 });
    putAll(b, {
      A1: 100,
      A2: 50,
      A3: 200,
      B1: "=1/0",
      B2: "=NA()",
      B3: 10,
      C1: '=SUMIF($A$1:$A$3,">40",$B$1:$B$3)',
      C2: '=SUMIF($A$1:$A$3,">40",$B$1:$B$3)',
      C3: '=SUMIF($A$1:$A$3,">40",$B$1:$B$3)',
    });
    // Row 1 (value 100, #DIV/0!) comes BEFORE Row 2 (value 50, #N/A) in row-major order even though 50 < 100
    expect(val(b, "C1")).toEqual(ERR["#DIV/0!"]);
    expect(val(b, "C2")).toEqual(ERR["#DIV/0!"]);
    expect(val(b, "C3")).toEqual(ERR["#DIV/0!"]);
  });

  test("switching locale on an existing engine re-evaluates criteria with separate locale index", () => {
    const b = book(["Sheet1"], { rows: 10, cols: 4, locale: "en-US" });
    putAll(b, {
      A1: "1.000",
      A2: 1,
      A3: 1000,
      B1: "=COUNTIF($A$1:$A$3,1)",
      B2: "=COUNTIF($A$1:$A$3,1000)",
      B3: "=COUNTIF($A$1:$A$3,1)",
    });
    // In en-US, "1.000" is 1
    expect(val(b, "B1")).toBe(2);
    expect(val(b, "B2")).toBe(1);
    expect(val(b, "B3")).toBe(2);

    b.engine.setLocale("pt-BR");
    // In pt-BR, "1.000" is 1000
    expect(val(b, "B1")).toBe(1);
    expect(val(b, "B2")).toBe(2);
    expect(val(b, "B3")).toBe(1);
  });
});

describe("datetime.ts workdays & addWorkdays 2,000-case deterministic fuzz", () => {
  test("2,000+ deterministic cases across serials 0..90, reversed dates, all 127 7-bit weekend masks, and overlapping holidays", () => {
    const rand = rng(19000229);
    const b = book(["Sheet1"], { rows: 20, cols: 4 });
    const cells = cellsOf(b);

    // Precompute all 127 valid 7-bit weekend masks (Monday-first: "0000000" .. "1111110")
    const masks: { str: string; arr: boolean[] }[] = [];
    for (let bits = 0; bits < 127; bits++) {
      let str = "";
      const arr = [false, false, false, false, false, false, false];
      for (let i = 0; i < 7; i++) {
        const isW = ((bits >> i) & 1) === 1;
        str += isW ? "1" : "0";
        arr[(i + 1) % 7] = isW;
      }
      masks.push({ str, arr });
    }

    let cases = 0;

    // 1. Exhaustive serial 0..90 boundary checks around Excel's fake 1900-02-29 (serial 60) + reversed + holidays
    for (let i = 0; i < 1_000; i++) {
      const mask = masks[i % masks.length] as { str: string; arr: boolean[] };
      let s: number;
      let e: number;
      if (i < 500) {
        s = Math.floor(rand() * 91); // 0..90
        e = Math.floor(rand() * 91); // 0..90
      } else if (i < 750) {
        s = Math.floor(rand() * 91); // 0..90
        e = 61 + Math.floor(rand() * 2000);
        if (rand() < 0.5) [s, e] = [e, s];
      } else if (i < 950) {
        s = 40_000 + Math.floor(rand() * 10_000);
        e = 40_000 + Math.floor(rand() * 10_000);
      } else {
        s = MAX_DATE_SERIAL - Math.floor(rand() * 100);
        e = MAX_DATE_SERIAL - Math.floor(rand() * 100);
      }
      const holCount = Math.floor(rand() * 8);
      const holList: number[] = [];
      for (let h = 0; h < holCount; h++) {
        const pick = rand();
        if (pick < 0.25)
          holList.push(60); // fake 1900-02-29
        else if (pick < 0.5) holList.push(Math.min(s, e) + Math.floor(rand() * (Math.abs(e - s) + 3)) - 1);
        else if (pick < 0.75 && holList.length > 0)
          holList.push(holList[0] as number); // duplicate holiday
        else holList.push(Math.floor(rand() * 120));
      }
      const holSet = new Set(holList);
      const holArg = holList.length > 0 ? `,{ ${holList.join(",")} }` : "";
      b.doc.transact(() => {
        cells.set("r0:c0", { f: `NETWORKDAYS.INTL(${s},${e},"${mask.str}"${holArg})` });
      });
      const actual = b.engine.valueAt(b.first, 0, 0);
      const expected = refWorkdays(s, e, mask.arr, holSet);
      expect(actual).toBe(expected);
      cases++;
    }

    // 2. 1,000+ WORKDAY.INTL cases: crossing 60 both ways, 0 days, huge jumps, consecutive holiday blocks, #NUM! bounds
    for (let i = 0; i < 1_050; i++) {
      const mask = masks[i % masks.length] as { str: string; arr: boolean[] };
      let s: number;
      let delta: number;
      if (i < 400) {
        s = Math.floor(rand() * 91); // 0..90
        delta = Math.floor(rand() * 161) - 80; // -80..+80 (crosses 60 & hits < 1)
      } else if (i < 750) {
        s = 200 + Math.floor(rand() * 45_000);
        delta = Math.floor(rand() * 4001) - 2000;
      } else if (i < 950) {
        // Near MAX_DATE_SERIAL boundary (testing exact #NUM! vs valid landing)
        s = MAX_DATE_SERIAL - Math.floor(rand() * 40);
        delta = Math.floor(rand() * 61) - 20;
      } else {
        // Near 0/1 boundary
        s = Math.floor(rand() * 25);
        delta = Math.floor(rand() * 41) - 30;
      }
      const holList: number[] = [];
      const holKind = rand();
      if (holKind < 0.3) {
        // Consecutive 10-day holiday block overlapping travel path
        const anchor = Math.max(0, s + (delta >= 0 ? Math.floor(rand() * 30) : -Math.floor(rand() * 30)));
        for (let k = 0; k < 10; k++) holList.push(anchor + k);
      } else if (holKind < 0.7) {
        const cnt = 1 + Math.floor(rand() * 8);
        for (let k = 0; k < cnt; k++) {
          const offset = Math.floor(rand() * 120) - 60;
          holList.push(Math.max(0, s + offset));
        }
        holList.push(60); // always test serial 60 holiday interaction
      }
      const holSet = new Set(holList);
      const holArg = holList.length > 0 ? `,{ ${holList.join(",")} }` : "";
      b.doc.transact(() => {
        cells.set("r0:c0", { f: `WORKDAY.INTL(${s},${delta},"${mask.str}"${holArg})` });
      });
      const actual = b.engine.valueAt(b.first, 0, 0);
      const expected = refAddWorkdays(s, delta, mask.arr, holSet);
      expect(actual).toEqual(expected);
      cases++;
    }

    expect(cases).toBeGreaterThanOrEqual(2_000);
  });
});
