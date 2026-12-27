import { describe, expect, test } from "bun:test";
import { generateKeyBetween } from "fractional-indexing";
import * as Y from "yjs";
import { readShape, readShapes, shapesMapOf } from "../src/canvas/store";
import { contrastRatio, hexRgb, readableOn, relativeLuminance } from "../src/colors";
import { isOrderKey, keysBetween } from "../src/fractional";
import { initLiveDoc } from "../src/kinds";
import { writeRich } from "../src/rich/yjs";
import { addSlide, moveSlide, updateElement } from "../src/slides/ops";
import { readDeck, readSlide, slideIdsOf, slideMapOf, slideOrderOf, slidesMapOf } from "../src/slides/store";
import { colName, parseA1 } from "../src/spreadsheet/a1";
import { addMonths, dateSerial, serialDate } from "../src/spreadsheet/dates";
import { evaluate } from "../src/spreadsheet/formula/evaluate";
import { LOGIC } from "../src/spreadsheet/formula/functions/logic";
import { type Env, ERR, makeArr, type Val } from "../src/spreadsheet/formula/runtime";
import { tokenize } from "../src/spreadsheet/formula/tokenize";
import type { Ast } from "../src/spreadsheet/formula/types";
import { sheetLocale } from "../src/spreadsheet/locale";
import { formulaFormat } from "../src/spreadsheet/write";

const EN = sheetLocale("en-US");
const PT = sheetLocale("pt-BR");

describe("canvas store WeakMap cache invariants", () => {
  test("invalidates on scalar edit, nested Y.XmlText edit, remote applyUpdate, undo/redo, delete, and bypasses mid-tx", () => {
    const doc = new Y.Doc();
    initLiveDoc(doc, "canvas");
    const shapes = shapesMapOf(doc);
    let noteMap!: Y.Map<unknown>;
    let frag!: Y.XmlFragment;

    doc.transact(() => {
      noteMap = new Y.Map<unknown>();
      noteMap.set("type", "note");
      noteMap.set("x", 10);
      noteMap.set("y", 20);
      noteMap.set("w", 200);
      noteMap.set("h", 200);
      noteMap.set("z", "a0");
      noteMap.set("color", "yellow");
      frag = new Y.XmlFragment();
      writeRich(frag, [{ runs: [{ text: "hello" }] }]);
      noteMap.set("text", frag);
      shapes.set("n1", noteMap);
    }, "local");

    const undo = new Y.UndoManager(shapes, { trackedOrigins: new Set(["local"]) });

    // Prime full and geom caches and ensure mutating returned arrays does not poison cache.
    const full1 = readShapes(doc);
    const geom1 = readShapes(doc, { text: false });
    expect(full1[0]?.x).toBe(10);
    expect(full1[0]?.text?.[0]?.runs?.[0]?.text).toBe("hello");
    expect(geom1[0]?.text).toBeUndefined();
    full1.pop();
    expect(readShapes(doc).length).toBe(1);

    // 1. Scalar prop edit
    doc.transact(() => {
      noteMap.set("x", 42);
    }, "local");
    expect(readShapes(doc)[0]?.x).toBe(42);
    expect(readShapes(doc, { text: false })[0]?.x).toBe(42);

    // 2. Undo and redo
    undo.undo();
    expect(readShapes(doc)[0]?.x).toBe(10);
    undo.redo();
    expect(readShapes(doc)[0]?.x).toBe(42);

    // 3. Nested Y.XmlText inside Y.XmlElement inside Y.XmlFragment
    doc.transact(() => {
      const p = frag.get(0) as Y.XmlElement;
      const xt = p.get(0) as Y.XmlText;
      xt.insert(5, " world");
    }, "local");
    expect(readShapes(doc)[0]?.text?.[0]?.runs?.[0]?.text).toBe("hello world");

    // 4. Remote Y.applyUpdate
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
    const remoteMap = shapesMapOf(remote).get("n1") as Y.Map<unknown>;
    const remoteFrag = remoteMap.get("text") as Y.XmlFragment;
    remote.transact(() => {
      const p = remoteFrag.get(0) as Y.XmlElement;
      const xt = p.get(0) as Y.XmlText;
      xt.format(0, 5, { bold: {} });
      remoteMap.set("y", 99);
    });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
    const afterRemote = readShapes(doc)[0];
    expect(afterRemote?.y).toBe(99);
    expect(afterRemote?.text?.[0]?.runs?.[0]?.bold).toBe(true);

    // 5. Mid-transaction reads observe uncommitted values and do not pollute cache
    doc.transact(() => {
      noteMap.set("x", 777);
      expect(readShapes(doc)[0]?.x).toBe(777);
      expect(readShape("n1", noteMap)?.x).toBe(777);
      noteMap.set("x", 888);
      expect(readShapes(doc)[0]?.x).toBe(888);
    });
    expect(readShapes(doc)[0]?.x).toBe(888);

    // 6. Delete shape
    doc.transact(() => {
      shapes.delete("n1");
    });
    expect(readShapes(doc)).toEqual([]);
  });
});

describe("slides store WeakMap cache invariants", () => {
  test("invalidates on notes Y.Text, nested element Y.XmlText, reorders, remote applyUpdate, orphans, and mid-tx", () => {
    const doc = new Y.Doc();
    initLiveDoc(doc, "slides");
    const s2 = addSlide(doc, { layout: "title-body", title: "Second", body: "Body 2", notes: "Note 2" }, null);
    const s3 = addSlide(doc, { layout: "title-body", title: "Third", body: "Body 3" }, null);

    // Mutating returned slideIdsOf and elements arrays must not poison cache
    const ids1 = slideIdsOf(doc);
    expect(ids1.length).toBe(3);
    ids1.pop();
    expect(slideIdsOf(doc).length).toBe(3);

    const view2 = readSlide(doc, s2);
    expect(view2?.index).toBe(1);
    const origElCount = view2?.elements.length ?? 0;
    view2?.elements.pop();
    expect(readSlide(doc, s2)?.elements.length).toBe(origElCount);

    // 1. Notes Y.Text mutation
    const s2Map = slideMapOf(doc, s2) as Y.Map<unknown>;
    doc.transact(() => {
      (s2Map.get("notes") as Y.Text).insert(6, " updated");
    });
    expect(readSlide(doc, s2)?.notes).toBe("Note 2 updated");

    // 2. Deeply nested element Y.XmlText mutation
    const elId = readSlide(doc, s2)?.elements[0]?.id as string;
    const elMap = (s2Map.get("elements") as Y.Map<Y.Map<unknown>>).get(elId) as Y.Map<unknown>;
    const frag = elMap.get("text") as Y.XmlFragment;
    doc.transact(() => {
      const p = frag.get(0) as Y.XmlElement;
      const xt = p.get(0) as Y.XmlText;
      xt.insert(0, "Edited ");
    });
    expect(readSlide(doc, s2)?.elements[0]?.text?.[0]?.runs?.[0]?.text).toBe("Edited Second");

    // 3. Reorder updates live index on cached slide bodies
    moveSlide(doc, s3, 0, null);
    expect(readSlide(doc, s3)?.index).toBe(0);
    expect(readSlide(doc, s2)?.index).toBe(2);
    const deckAfterMove = readDeck(doc);
    expect(deckAfterMove.slides.map((s) => [s.id, s.index])).toEqual([
      [s3, 0],
      [slideIdsOf(doc)[1] as string, 1],
      [s2, 2],
    ]);

    // 4. Remote Y.applyUpdate
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
    updateElement(remote, s2, elId, { x: 333 }, null);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
    expect(readSlide(doc, s2)?.elements[0]?.x).toBe(333);

    // 5. Mid-transaction reads see uncommitted mutations
    doc.transact(() => {
      elMap.set("y", 444);
      expect(readSlide(doc, s2)?.elements[0]?.y).toBe(444);
      expect(readDeck(doc).slides[2]?.elements[0]?.y).toBe(444);
    });
    expect(readSlide(doc, s2)?.elements[0]?.y).toBe(444);

    // 6. Orphan slide & duplicate order entry handled and invalidated
    doc.transact(() => {
      const orphan = new Y.Map<unknown>();
      orphan.set("layout", "blank");
      slidesMapOf(doc).set("orphan-z", orphan);
      slideOrderOf(doc).push([s3]);
    });
    expect(slideIdsOf(doc).at(-1)).toBe("orphan-z");
    expect(readSlide(doc, "orphan-z")?.index).toBe(3);
  });
});

describe("fractional isOrderKey parity with fractional-indexing", () => {
  function refIsOrderKey(key: unknown): boolean {
    if (typeof key !== "string" || key.length === 0 || key.length > 1024) return false;
    try {
      generateKeyBetween(key, null);
      return true;
    } catch {
      return false;
    }
  }

  test("matches generateKeyBetween(key, null) across generated keys and all head/length boundaries", () => {
    const valid = keysBetween(null, null, 200);
    const frac = keysBetween(valid[0] ?? null, valid[1] ?? null, 100);
    const neg = keysBetween(null, "a0", 100);
    const edges: unknown[] = [
      "",
      null,
      undefined,
      123,
      "a",
      "Z",
      "a0",
      "a00",
      "a01",
      "a010",
      "b0",
      "b00",
      "b000",
      "b001",
      "Y00",
      "Y0",
      "Y000",
      "Y001",
      "0a",
      "9a",
      "@a",
      "[a",
      "`a",
      "{a",
      "!a0",
      `A${"0".repeat(26)}`,
      `A${"0".repeat(26)}1`,
      `A${"0".repeat(26)}0`,
      `A${"0".repeat(25)}`,
      `z${"z".repeat(26)}`,
      `z${"z".repeat(26)}1`,
      `z${"z".repeat(26)}0`,
      `a0${"1".repeat(1022)}`,
      `a0${"1".repeat(1023)}`,
      "a!",
      "a\u0100",
      "a0\u0100",
      "bad-key",
      "   ",
      ...valid,
      ...frac,
      ...neg,
    ];
    for (const k of edges) {
      expect(isOrderKey(k)).toBe(refIsOrderKey(k));
    }
  });
});

describe("formulaFormat prefix fast-path parity", () => {
  test("implies formats for all 10 date/time functions (incl parens, spaces, case, _xlfn) and rejects non-matching", () => {
    const dateFns = [
      "TODAY()",
      "DATE(2026,1,1)",
      "EDATE(1,2)",
      "EOMONTH(1,0)",
      'DATEVALUE("2026-01-01")',
      "WORKDAY(1,5)",
      "WORKDAY.INTL(1,5)",
    ];
    for (const fn of dateFns) {
      expect(formulaFormat(fn, EN)).toBeDefined();
      expect(formulaFormat(`  (( ${fn} )) `, PT)).toBeDefined();
      expect(formulaFormat(fn.toLowerCase(), EN)).toBeDefined();
      expect(formulaFormat(`_xlfn.${fn}`, EN)).toBeDefined();
    }
    expect(formulaFormat("NOW()", EN)).toBeDefined();
    expect(formulaFormat("((now()))", PT)).toBeDefined();
    expect(formulaFormat("TIME(12,0,0)", EN)).toBeDefined();
    expect(formulaFormat('TIMEVALUE("12:00")', PT)).toBeDefined();

    for (const nonImplied of [
      "",
      "1+2",
      "{r0,c0}+{r0,c1}",
      "SUM({r0,c0}:{r9,c0})",
      "IF({r0,c0}>0,TODAY(),0)",
      "TODAY()+1",
      "(TODAY())+1",
      "DATE(2026,1,1)-DATE(2025,1,1)",
      "TODAY",
      "TODAY((",
      'TRIM("x")',
      'TEXT(1,"0")',
      "DAYS(2,1)",
      "NOT(TRUE)",
      "WORKDAY.INTL",
    ]) {
      expect(formulaFormat(nonImplied, EN)).toBeUndefined();
    }
  });
});

describe("logic.ts array loops and streaming logicals", () => {
  const dummyHost = {
    cell: () => null,
    range: () => makeArr(1, 1, [null]),
    rowPos: () => 0,
    colPos: () => 0,
    size: () => ({ rows: 1, cols: 1 }),
    sheetByName: () => null,
    formula: () => undefined,
    now: () => new Date(),
    random: () => 0,
  };
  const makeEnv = (): Env => ({
    host: dummyHost,
    sheet: "s",
    row: 0,
    col: 0,
    rowId: "r0",
    colId: "c0",
    steps: 0,
    rand: 0,
    volatile: 0,
    calc: EN,
    evaluate,
  });

  test("AND / OR / XOR preserve Excel error scanning semantics (errors win even after FALSE / TRUE)", () => {
    const run = (name: "AND" | "OR" | "XOR", args: (Val | undefined)[]) => LOGIC[name]?.fn?.(args as Val[], makeEnv());

    expect(run("AND", [makeArr(3, 1, [false, ERR["#DIV/0!"], true])])).toEqual(ERR["#DIV/0!"]);
    expect(run("OR", [makeArr(3, 1, [true, ERR["#N/A"], false])])).toEqual(ERR["#N/A"]);
    expect(run("XOR", [makeArr(3, 1, [true, ERR["#REF!"], true])])).toEqual(ERR["#REF!"]);
    expect(run("AND", [false, "not-a-bool"])).toEqual(ERR["#VALUE!"]);
    expect(run("OR", [true, "not-a-bool"])).toEqual(ERR["#VALUE!"]);
    expect(run("AND", [makeArr(3, 1, ["text", null, ""])])).toEqual(ERR["#VALUE!"]);
    expect(run("OR", [makeArr(3, 1, ["text", null, ""])])).toEqual(ERR["#VALUE!"]);
    expect(run("XOR", [makeArr(3, 1, ["text", null, ""])])).toEqual(ERR["#VALUE!"]);
    expect(run("AND", [makeArr(3, 1, [1, true, "ignored"])])).toBe(true);
    expect(run("AND", [makeArr(3, 1, [1, 0, true])])).toBe(false);
    expect(run("OR", [makeArr(3, 1, [0, false, 5])])).toBe(true);
    expect(run("OR", [makeArr(3, 1, [0, false, "ignored"])])).toBe(false);
    expect(run("XOR", [makeArr(4, 1, [true, false, 1, 0])])).toBe(false);
    expect(run("XOR", [makeArr(4, 1, [true, false, 1, 2])])).toBe(true);
  });

  test("IF / IFERROR / IFNA handle same-shape arrays, scalar fallbacks, and broadcasting", () => {
    const cond = makeArr(2, 2, [true, false, ERR["#DIV/0!"], 1]);
    const yes = makeArr(2, 2, [10, 20, 30, 40]);
    const no = makeArr(2, 2, [100, 200, 300, 400]);
    const rowOnly = makeArr(1, 2, [7, 8]);
    const host = {
      ...dummyHost,
      range: (ref: { c1: number }) => (ref.c1 === 0 ? cond : ref.c1 === 1 ? yes : ref.c1 === 2 ? no : rowOnly),
      rowPos: (_s: string, id: string) => (id === "r0" ? 0 : 1),
      colPos: (_s: string, id: string) => Number(id.slice(1)),
      size: () => ({ rows: 2, cols: 4 }),
    };
    const env = () => ({ ...makeEnv(), host });

    const rangeAst = (c: number, r2 = "r1", c2 = c): Ast => ({
      t: "range",
      from: { row: "r0", col: `c${c}` },
      to: { row: r2, col: `c${c2}` },
    });

    // IF with 3 same-shape arrays
    const r3 = evaluate({ t: "call", fn: "IF", args: [rangeAst(0), rangeAst(1), rangeAst(2)] }, env());
    expect(r3).toEqual(makeArr(2, 2, [10, 200, ERR["#DIV/0!"], 40]));

    // IF with scalar branches
    const rScalar = evaluate(
      { t: "call", fn: "IF", args: [rangeAst(0), { t: "num", v: 1 }, { t: "num", v: 0 }] },
      env(),
    );
    expect(rScalar).toEqual(makeArr(2, 2, [1, 0, ERR["#DIV/0!"], 1]));

    // IF with broadcast 1x2 branch
    const rBcast = evaluate(
      { t: "call", fn: "IF", args: [rangeAst(0), rangeAst(3, "r0", 4), { t: "num", v: -1 }] },
      env(),
    );
    expect(rBcast).toEqual(makeArr(2, 2, [7, -1, ERR["#DIV/0!"], 8]));

    // IFERROR & IFNA
    const withErrs = makeArr(2, 2, [1, ERR["#N/A"], ERR["#DIV/0!"], 4]);
    const altArr = makeArr(2, 2, [9, 99, 999, 9999]);
    const errHost = { ...host, range: (ref: { c1: number }) => (ref.c1 === 0 ? withErrs : altArr) };
    const eEnv = () => ({ ...makeEnv(), host: errHost });
    expect(evaluate({ t: "call", fn: "IFERROR", args: [rangeAst(0), { t: "num", v: 0 }] }, eEnv())).toEqual(
      makeArr(2, 2, [1, 0, 0, 4]),
    );
    expect(evaluate({ t: "call", fn: "IFNA", args: [rangeAst(0), { t: "num", v: 0 }] }, eEnv())).toEqual(
      makeArr(2, 2, [1, 0, ERR["#DIV/0!"], 4]),
    );
    expect(evaluate({ t: "call", fn: "IFERROR", args: [rangeAst(0), rangeAst(1)] }, eEnv())).toEqual(
      makeArr(2, 2, [1, 99, 999, 4]),
    );
    expect(evaluate({ t: "call", fn: "IFNA", args: [rangeAst(0), rangeAst(1)] }, eEnv())).toEqual(
      makeArr(2, 2, [1, 99, ERR["#DIV/0!"], 4]),
    );
  });
});

describe("dates.ts integer proleptic-Gregorian parity", () => {
  const DAY_MS = 86_400_000;
  const EPOCH = Date.UTC(1899, 11, 30);

  function refDateSerial(year: number, month: number, day: number): number {
    if (year === 1900 && month === 2 && day === 29) return 60;
    const d = new Date(0);
    d.setUTCFullYear(year, month - 1, day);
    d.setUTCHours(0, 0, 0, 0);
    const days = Math.round((d.getTime() - EPOCH) / DAY_MS);
    return days < 61 ? days - 1 : days;
  }

  function refSerialDate(serial: number) {
    const days = Math.floor(serial);
    const weekday = (((days + 6) % 7) + 7) % 7;
    if (days === 60) return { year: 1900, month: 2, day: 29, weekday };
    if (days === 0) return { year: 1900, month: 1, day: 0, weekday };
    const d = new Date(EPOCH + (days < 60 ? days + 1 : days) * DAY_MS);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday };
  }

  test("serialDate matches JS Date across negative, 1900 serial 0/60, modern, 9999, and overflow boundaries", () => {
    for (let s = -5000; s <= 80_000; s += 3) {
      expect(serialDate(s)).toEqual(refSerialDate(s));
    }
    for (let s = 2_958_400; s <= 2_958_500; s++) {
      expect(serialDate(s)).toEqual(refSerialDate(s));
    }
    const edgeSerials = [
      -700_000,
      -1,
      -0,
      0,
      0.5,
      1,
      59,
      60,
      60.9,
      61,
      46343.75,
      Number.NaN,
      Infinity,
      -Infinity,
      1e9,
      -1e9,
    ];
    for (const s of edgeSerials) {
      const got = serialDate(s);
      const exp = refSerialDate(s);
      expect(Object.is(got.year, exp.year)).toBe(true);
      expect(Object.is(got.month, exp.month)).toBe(true);
      expect(Object.is(got.day, exp.day)).toBe(true);
      expect(Object.is(got.weekday, exp.weekday)).toBe(true);
    }
  });

  test("dateSerial matches JS Date across years 0..99, negative years, rollover months/days, fractions, and overflow", () => {
    for (const y of [-500, -1, 0, 1, 50, 99, 100, 1899, 1900, 1901, 1970, 2000, 2024, 2100, 2400, 9999]) {
      for (const m of [-14, -1, 0, 0.5, 1, 2, 3, 12, 13, 25]) {
        for (const d of [-40, -1, 0, 1, 28, 29, 30, 31, 32, 400]) {
          expect(Object.is(dateSerial(y, m, d), refDateSerial(y, m, d))).toBe(true);
        }
      }
    }
    for (const [y, m, d] of [
      [2024.7, 2.9, 29.8],
      [Number.NaN, 1, 1],
      [2024, Infinity, 1],
      [1e7, 1, 1],
      [2024, 1, 200_000_000],
    ] as const) {
      expect(Object.is(dateSerial(y, m, d), refDateSerial(y, m, d))).toBe(true);
    }
    expect(addMonths(dateSerial(2024, 1, 31) + 0.25, 1)).toBe(dateSerial(2024, 2, 29) + 0.25);
  });
});

describe("tokenize A1 ASCII fast-path parity", () => {
  test("matches general tokenizer token-for-token in EN, PT, strict, and loose modes", () => {
    const formulas = [
      "SUM(A1:A100,B2:C50)",
      "IF(A1>0,SUM(B1:B10)*C1+AVERAGE(E1:E10),0)",
      "SOMA(A1:A10;1,5;,5;1,5e+2)",
      "=$A$1+A$2+$B3+XFD1048576+ZZZ9999999".slice(1),
      "SUM(A:C)+SUM($A:$C)+SUM(1:5)+SUM($1:$5)",
      "'Sheet 2'!A1:B2+'It''s'!$A$1+Sheet1!A:B+A1!B2",
      'CONCAT("a""b", "", "café")',
      "{1,2;3,4}",
      "{1\\2;3\\4}",
      "{1.2;3.4}",
      "LOG10(A1)+ATAN2(B1,C1)+A1B+A1.5+A12345678+ABCD1+A01+A:B1+A:BCDE+1:12345678+1:5.2+0:5",
      "1+2-3*4/5^6&7=8<>9<10>11<=12>=13%14",
      ".5+1.+1.5e-3+1e+1e+",
      "  SUM( A1 , B2 )  ",
      "_xlfn.XLOOKUP(A1,B1:B10,C1:C10)",
    ];

    // Append a non-ASCII suffix in a second pass? No: we force fallback by testing with a trailing non-ASCII id and trimming it.
    for (const opts of [
      { canonical: false, decimal: "." as const, argSep: "," as const, loose: false },
      { canonical: false, decimal: "." as const, argSep: "," as const, loose: true },
      { canonical: false, decimal: "," as const, argSep: ";" as const, loose: false },
      { canonical: false, decimal: "," as const, argSep: ";" as const, loose: true },
    ]) {
      for (const f of formulas) {
        let fast: ReturnType<typeof tokenize> | Error;
        try {
          fast = tokenize(f, opts);
        } catch (err) {
          fast = err as Error;
        }
        // Appending "+é" guarantees tokenizeA1Fast returns null (falls back to general tokenizer); strip last 2 tokens ("+", "é").
        let withFallback: ReturnType<typeof tokenize> | Error;
        try {
          withFallback = tokenize(`${f}+é`, opts);
        } catch (err) {
          withFallback = err as Error;
        }
        if (fast instanceof Error || withFallback instanceof Error) {
          expect(fast).toBeInstanceOf(Error);
          expect(withFallback).toBeInstanceOf(Error);
          expect((fast as Error).message).toBe((withFallback as Error).message);
        } else {
          const refPrefix = [...withFallback.slice(0, -3), { k: "end" as const, at: f.length, end: f.length }];
          expect(fast).toEqual(refPrefix);
        }
      }
    }

    // Fallback cases (errors, non-ASCII, curly quotes, invalid syntax) still work identically
    expect(tokenize("MÉDIA(A1:A5)", { canonical: false, decimal: ",", argSep: ";" })[0]).toMatchObject({
      k: "id",
      v: "MÉDIA",
    });
    expect(tokenize("#REF!A1+#N/D", { canonical: false, decimal: ",", argSep: ";" })[0]).toMatchObject({
      k: "err",
      v: "#REF!",
    });
    expect(tokenize("A1é", { canonical: false, decimal: ".", argSep: "," })[0]).toMatchObject({
      k: "id",
      v: "A1é",
    });
    expect(() => tokenize("A1$2", { canonical: false, decimal: ".", argSep: "," })).toThrow();
    expect(() => tokenize("1e999", { canonical: false, decimal: ".", argSep: "," })).toThrow();
  });
});

describe("a1.ts colName LUT & parseA1 edge cases", () => {
  test("colName matches formula across LUT boundary (0..702) and up to XFD", () => {
    function refColName(index: number): string {
      let n = Math.floor(index);
      if (!(n >= 0)) return "";
      let name = "";
      n += 1;
      while (n > 0) {
        const rest = (n - 1) % 26;
        name = String.fromCharCode(65 + rest) + name;
        n = Math.floor((n - 1) / 26);
      }
      return name;
    }
    for (let i = -2; i <= 710; i++) {
      expect(colName(i)).toBe(refColName(i));
    }
    expect(colName(16383)).toBe("XFD");
    expect(colName(0.9)).toBe("A");
    expect(colName(Number.NaN)).toBe("");
  });

  test("parseA1 handles whitespace, $ flags, bounds, and rejects control chars and invalid refs", () => {
    expect(parseA1("A1")).toEqual({ row: 0, col: 0, absRow: false, absCol: false });
    expect(parseA1("$XFD$1048576")).toEqual({ row: 1_048_575, col: 16_383, absRow: true, absCol: true });
    expect(parseA1("\u00A0 $b2 \t\n")).toEqual({ row: 1, col: 1, absRow: false, absCol: true });
    expect(parseA1("a$99")).toEqual({ row: 98, col: 0, absRow: true, absCol: false });
    const badRefs = [
      "",
      " ",
      "\0A1",
      "A1\0",
      "A0",
      "A$0",
      "XFE1",
      "A1048577",
      "AAAA1",
      "A12345678",
      "$1",
      "$A",
      "$A$",
      "A1B",
      "A1!",
    ];
    for (const bad of badRefs) {
      expect(parseA1(bad)).toBeNull();
    }
  });
});

describe("colors.ts LUT & hex parser parity", () => {
  test("hexRgb, relativeLuminance, contrastRatio, and readableOn match exact WCAG math", () => {
    expect(hexRgb("#abc")).toEqual([0xaa, 0xbb, 0xcc]);
    expect(hexRgb(" \u00A0#123456ff\t")).toEqual([0x12, 0x34, 0x56]);
    expect(hexRgb("\0#ffffff")).toBeNull();
    expect(hexRgb("#12345")).toBeNull();
    expect(hexRgb("#1234567")).toBeNull();
    expect(hexRgb("#123456gg")).toBeNull();
    expect(hexRgb("ffffff")).toBeNull();
    expect(hexRgb("")).toBeNull();

    for (let c = 0; c < 256; c++) {
      const hex = `#${c.toString(16).padStart(2, "0").repeat(3)}`;
      const s = c / 255;
      const lin = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      expect(relativeLuminance(hex)).toBeCloseTo(lin, 15);
    }

    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 10);
    expect(contrastRatio("bad", "#ffffff")).toBe(1);
    expect(readableOn("#000000", ["#111111", "#ffffff"])).toBe("#ffffff");
    expect(readableOn("#ffffff", ["#eeeeee", "#111111"])).toBe("#111111");
    expect(readableOn("not-hex", ["#111111", "#ffffff"])).toBe("#111111");
    expect(readableOn("not-hex", [])).toBe("#000000");
    expect(readableOn("#000000", ["bad", "#ffffff"])).toBe("#ffffff");
  });
});
