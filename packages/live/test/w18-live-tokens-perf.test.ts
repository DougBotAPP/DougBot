import { describe, expect, test } from "bun:test";
import * as encoding from "lib0/encoding";
import { Awareness } from "y-protocols/awareness";
import { writeUpdate } from "y-protocols/sync";
import * as Y from "yjs";
import { imageSize, jpegFrame } from "../../tokens/src/images";
import {
  AGENT_ACCESSORIES,
  AGENT_BOT_ACCESSORIES,
  AGENT_COLORS,
  AGENT_EYES,
  AGENT_FIGURES,
  AGENT_MATERIALS,
  AGENT_SHAPES,
  normalizeAppearance,
} from "../../tokens/src/look";
import { atThisServer, filePath, messagePath, parseFileLink, parseMessageLink } from "../../tokens/src/message-links";
import { readableOn } from "../src/colors";
import { isNewId, newId } from "../src/ids";
import { LOCAL, SYSTEM } from "../src/origins";
import {
  awarenessUpdateMessage,
  isLivePing,
  isLivePong,
  LIVE_PING,
  LIVE_PONG,
  LIVE_PONG_UNSAVED,
  MSG_AWARENESS,
  MSG_QUERY_AWARENESS,
  MSG_SYNC,
  pongUnsaved,
  queryAwarenessMessage,
  readMessage,
  updateMessage,
  writeAwarenessUpdate,
} from "../src/protocol";
import { THEMES, textLook } from "../src/slides/themes";
import type { SlideRole } from "../src/slides/types";
import { initSpreadsheet, sheetIds, sheetMap } from "../src/spreadsheet/doc";
import { cellResult, evaluate } from "../src/spreadsheet/formula/evaluate";
import { canonicalFromPt, foldName, PT_ALTERNATES, PT_NAMES } from "../src/spreadsheet/formula/names-pt";
import { canonicalFunctionName, parseCanonical, parseFormula, parseTokens } from "../src/spreadsheet/formula/parse";
import { canonicalNumber, printCanonical, printDisplay } from "../src/spreadsheet/formula/print";
import { type ArrValue, type Env, ERR, type EvalHost, isArr, MAX_TEXT } from "../src/spreadsheet/formula/runtime";
import { tokenize } from "../src/spreadsheet/formula/tokenize";
import { FormulaError, MAX_FORMULA_DEPTH } from "../src/spreadsheet/formula/types";
import { currencyAfter, localeNames, sheetLocale } from "../src/spreadsheet/locale";
import { mergeRange, setColWidth, setFrozen, setRowHeight, setValues } from "../src/spreadsheet/ops";
import { replaceSpreadsheet } from "../src/spreadsheet/replace";
import { book, cellsOf, EN, PT } from "./formula-helpers";

const CANONICAL_OPTS = { canonical: true, decimal: "." as const, argSep: "," as const };

function parseViaTokens(f: string) {
  return parseTokens(tokenize(f, CANONICAL_OPTS), CANONICAL_OPTS);
}

describe("parse.ts fast path and Pratt parser parity", () => {
  const validFormulas = [
    "0",
    "42",
    "123456789012345",
    "1234567890123456",
    "12345678901234567890",
    ".5",
    "1.",
    "3.14159",
    "1e10",
    "1E+21*2.5E-7",
    '""',
    '"hello"',
    '"a""b""c"',
    '""""',
    "TRUE",
    "FALSE",
    "true",
    "false",
    "TRUE()",
    "A1",
    "foo_bar.baz",
    "{r0,c0}",
    "{$r0,$c0}",
    "{s1!r0,c0}",
    "{s1!$r0,$c0}",
    "{r0,}",
    "{,c0}",
    "{$r0,}",
    "{,$c0}",
    "{r0,c0}:{r9,c2}",
    "{s1!r0,c0}:{r9,c2}",
    "{s1!r0,c0}:{s1!r9,c2}",
    "{r0,c0}:{s1!r9,c2}",
    "{r0,c0}:{r9,}",
    "{r0,c0}:{r1,c1}:{r2,c2}",
    "INDEX({r0,c0}:{r9,c0},2):{r9,c0}",
    "SUM({r1,c2}:{r9,c2},{r1,c3})",
    "SUM({r1,c2} : {r9,c2} , {r1,c3})",
    "SUM()",
    'IF({r0,c0},,"x")',
    "IF({r0,c0},1,)",
    "IF(,,)",
    "sum(1;2)",
    "_xlfn.XLOOKUP({r0,c0},{r0,c1}:{r9,c1},{r0,c2}:{r9,c2})",
    "_xlfn._xlws.FILTER({r0,c0}:{r9,c2},{r0,c0}:{r9,c0}>0)",
    "_xlws.SORT({r0,c0}:{r9,c0})",
    "_xlpm.custom(1)",
    "1+2*3-4/2^3^2",
    "-2^2",
    "2^-3",
    "-5%",
    "10%%",
    "+{r0,c0}",
    "1&2=3<>4<5>6<=7>=8",
    "(1+2)*(3-4)",
    "{ 1,2;3,4 }",
    "#N/A",
    "#REF!+1",
    "1 +\n 2",
    "1 +\t 2",
    "MÉDIA(1,2)",
  ];

  test("parseCanonical matches token parser AST exactly across all valid forms", () => {
    for (const f of validFormulas) {
      expect(parseCanonical(f)).toEqual(parseViaTokens(f));
    }
  });

  const malformedFormulas = [
    "",
    "   ",
    "SUM(",
    "SUM(1,2",
    "SUM(1 2)",
    "1+",
    "1+)",
    ")",
    "(1+2",
    '"unclosed',
    "{r1,c1",
    "{,}",
    "{!r1,c1}",
    "{r1!}",
    "{r1x$y,c1}",
    "1e+",
    "1e309",
    "123abc",
    "{ 1,2;3 }",
    "=".repeat(3),
    `${"(".repeat(MAX_FORMULA_DEPTH + 2)}1${")".repeat(MAX_FORMULA_DEPTH + 2)}`,
    `${"-".repeat(MAX_FORMULA_DEPTH + 2)}1`,
    `${"SUM(".repeat(MAX_FORMULA_DEPTH + 2)}1${")".repeat(MAX_FORMULA_DEPTH + 2)}`,
  ];

  test("parseCanonical throws byte-identical FormulaProblem on malformed inputs", () => {
    for (const f of malformedFormulas) {
      let fastErr: unknown;
      let refErr: unknown;
      try {
        parseCanonical(f);
      } catch (e) {
        fastErr = e;
      }
      try {
        parseViaTokens(f);
      } catch (e) {
        refErr = e;
      }
      expect(fastErr).toBeInstanceOf(FormulaError);
      expect(refErr).toBeInstanceOf(FormulaError);
      expect((fastErr as FormulaError).problem).toEqual((refErr as FormulaError).problem);
    }
  });

  test("canonicalFunctionName handles prefixes, case, and PT names", () => {
    expect(canonicalFunctionName("sum", false)).toBe("SUM");
    expect(canonicalFunctionName("SUM", false)).toBe("SUM");
    expect(canonicalFunctionName("_xlfn.XLOOKUP", false)).toBe("XLOOKUP");
    expect(canonicalFunctionName("_XLFN._XLWS.FILTER", false)).toBe("FILTER");
    expect(canonicalFunctionName("_xlws.sort", false)).toBe("SORT");
    expect(canonicalFunctionName("_xlpm.foo", false)).toBe("FOO");
    expect(canonicalFunctionName("_custom", false)).toBe("_CUSTOM");
    expect(canonicalFunctionName("soma", true)).toBe("SUM");
    expect(canonicalFunctionName("_xlfn.média", true)).toBe("AVERAGE");
  });

  test("parseFormula A1 iterative Pratt parser preserves precedence and errors", () => {
    const resolver = {
      sheet: (name: string) => (name === "Sheet1" ? "s0" : undefined),
      part: (_s: string | undefined, p: { row: number | null; col: number | null }) => ({
        row: p.row === null ? null : `r${p.row}`,
        col: p.col === null ? null : `c${p.col}`,
      }),
    };
    const ast = parseFormula("1+2*3^2-4/2&5=10", {
      canonical: false,
      decimal: ".",
      argSep: ",",
      resolve: resolver,
    });
    expect(printCanonical(ast)).toBe("1+2*3^2-4/2&5=10");
  });
});

describe("evaluate.ts evalDeref, binary fast path, lifted, and cellResult", () => {
  function makeHost(overrides?: Partial<EvalHost>) {
    const sizeCalls: string[] = [];
    const data = new Map<string, unknown>([
      ["s0:0:0", 10],
      ["s0:0:1", 20],
      ["s0:1:0", -5],
      ["s0:1:1", ERR["#DIV/0!"]],
      ["s0:2:0", "hello"],
      ["s0:2:1", null],
      ["s1:0:0", 99],
    ]);
    const host: EvalHost = {
      cell: (s, r, c) => (data.get(`${s}:${r}:${c}`) as ReturnType<EvalHost["cell"]>) ?? null,
      range: (ref) => {
        const rows = ref.r2 - ref.r1 + 1;
        const cols = ref.c2 - ref.c1 + 1;
        const v = [];
        for (let r = ref.r1; r <= ref.r2; r++) {
          for (let c = ref.c1; c <= ref.c2; c++) {
            v.push((data.get(`${ref.sheet}:${r}:${c}`) as ReturnType<EvalHost["cell"]>) ?? null);
          }
        }
        return { k: "arr", rows, cols, v };
      },
      rowPos: (_s, id) => (id.startsWith("r") ? Number(id.slice(1)) : -1),
      colPos: (_s, id) => (id.startsWith("c") ? Number(id.slice(1)) : -1),
      size: (sheet) => {
        sizeCalls.push(sheet);
        return sheet === "gone" ? null : { rows: 10, cols: 10 };
      },
      sheetByName: (name) => (name === "Other" ? "s1" : null),
      formula: () => undefined,
      now: () => new Date(2026, 0, 1),
      random: () => 0.5,
      ...overrides,
    };
    const env: Env = {
      host,
      sheet: "s0",
      row: 0,
      col: 0,
      rowId: "r0",
      colId: "c0",
      steps: 0,
      rand: 0,
      volatile: 0,
      calc: EN,
      evaluate,
    };
    return { env, sizeCalls };
  }

  test("evalDeref still records sheet dependency via env.host.size for single-cell refs", () => {
    const { env, sizeCalls } = makeHost();
    expect(evaluate(parseCanonical("{s1!r0,c0}+1"), env)).toBe(100);
    expect(sizeCalls).toContain("s1");

    sizeCalls.length = 0;
    expect(evaluate(parseCanonical("-{s1!r0,c0}"), env)).toBe(-99);
    expect(sizeCalls).toContain("s1");

    sizeCalls.length = 0;
    expect(evaluate(parseCanonical("ABS({s1!r0,c0})"), env)).toBe(99);
    expect(sizeCalls).toContain("s1");

    expect(evaluate(parseCanonical("{gone!r0,c0}+1"), env)).toEqual(ERR["#REF!"]);
    expect(evaluate(parseCanonical("{missing,c0}+1"), env)).toEqual(ERR["#REF!"]);
    expect(evaluate(parseCanonical("{r0,missing}+1"), env)).toEqual(ERR["#REF!"]);
  });

  test("binary numeric fast path matches Excel rules for every operator", () => {
    const { env } = makeHost();
    expect(evaluate(parseCanonical("10+20"), env)).toBe(30);
    expect(evaluate(parseCanonical("10-10"), env)).toBe(0);
    expect(evaluate(parseCanonical("-0*5"), env)).toBe(0);
    expect(Object.is(evaluate(parseCanonical("-0*5"), env), -0)).toBe(false);
    expect(evaluate(parseCanonical("10/0"), env)).toEqual(ERR["#DIV/0!"]);
    expect(evaluate(parseCanonical("0^0"), env)).toEqual(ERR["#NUM!"]);
    expect(evaluate(parseCanonical("0^-1"), env)).toEqual(ERR["#DIV/0!"]);
    expect(evaluate(parseCanonical("2^3^2"), env)).toBe(64);
    expect(evaluate(parseCanonical("0.1+0.2=0.3"), env)).toBe(true);
    expect(evaluate(parseCanonical("0.1+0.2<>0.3"), env)).toBe(false);
    expect(evaluate(parseCanonical("0.1+0.2<0.3"), env)).toBe(false);
    expect(evaluate(parseCanonical("0.1+0.2>0.3"), env)).toBe(false);
    expect(evaluate(parseCanonical("0.1+0.2<=0.3"), env)).toBe(true);
    expect(evaluate(parseCanonical("0.1+0.2>=0.3"), env)).toBe(true);
    expect(evaluate(parseCanonical("1<2"), env)).toBe(true);
    expect(evaluate(parseCanonical("2>1"), env)).toBe(true);
    expect(evaluate(parseCanonical("1&2"), env)).toBe("12");
    expect(evaluate(parseCanonical("50%"), env)).toBe(0.5);
    expect(evaluate(parseCanonical("+{r0,c0}"), env)).toEqual({ k: "ref", sheet: "s0", r1: 0, c1: 0, r2: 0, c2: 0 });
  });

  test("lifted handles single array, multi-array broadcast, error priority, and takesErrors", () => {
    const { env } = makeHost();
    // Single array with error inside
    const absRes = evaluate(parseCanonical("ABS({r0,c0}:{r1,c1})"), env) as ArrValue;
    expect(isArr(absRes)).toBe(true);
    expect(absRes.v).toEqual([10, 20, 5, ERR["#DIV/0!"]]);

    // Static error BEFORE array wins everywhere
    const errBefore = evaluate(parseCanonical("POWER(#N/A,{r0,c0}:{r1,c0})"), env) as ArrValue;
    expect(errBefore.v).toEqual([ERR["#N/A"], ERR["#N/A"]]);

    // Static error AFTER array: element error in first arg beats trailing static error
    const errAfter = evaluate(parseCanonical("POWER({r0,c1}:{r1,c1},#N/A)"), env) as ArrValue;
    expect(errAfter.v).toEqual([ERR["#N/A"], ERR["#DIV/0!"]]);

    // takesErrors (ISERROR) does not short-circuit errors
    const isErrRes = evaluate(parseCanonical("ISERROR({r0,c0}:{r1,c1})"), env) as ArrValue;
    expect(isErrRes.v).toEqual([false, false, false, true]);

    // Multi-array broadcast (2x1 with 1x2 -> 2x2)
    const multiRes = evaluate(parseCanonical("POWER({ 2;3 },{ 2,3 })"), env) as ArrValue;
    expect(multiRes.rows).toBe(2);
    expect(multiRes.cols).toBe(2);
    expect(multiRes.v).toEqual([4, 8, 9, 27]);

    // Multi-array with mismatched dimensions -> #N/A fill
    const mismatch = evaluate(parseCanonical("ROUND({ 1.23;2.34;3.45 },{ 1;0 })"), env) as ArrValue;
    expect(mismatch.v).toEqual([1.2, 2, ERR["#N/A"]]);

    // Partial lift (VLOOKUP lift: [0])
    const vlook = evaluate(parseCanonical("VLOOKUP({ 10;-5 },{r0,c0}:{r1,c1},2,FALSE)"), env) as ArrValue;
    expect(vlook.v).toEqual([20, ERR["#DIV/0!"]]);
  });

  test("cellResult handles primitives, -0, Infinity, long text, refs, and arrays", () => {
    const { env } = makeHost();
    expect(Object.is(cellResult(-0, env), 0)).toBe(true);
    expect(cellResult(Number.POSITIVE_INFINITY, env)).toEqual(ERR["#NUM!"]);
    expect(cellResult(null, env)).toBe(0);
    expect(cellResult(true, env)).toBe(true);
    expect(cellResult("ok", env)).toBe("ok");
    expect(cellResult("a".repeat(MAX_TEXT + 1), env)).toEqual(ERR["#VALUE!"]);
    expect(cellResult({ k: "ref", sheet: "s0", r1: 0, c1: 0, r2: 0, c2: 0 }, env)).toBe(10);
    expect(cellResult({ k: "ref", sheet: "s0", r1: 2, c1: 1, r2: 2, c2: 1 }, env)).toBe(0);
    expect(cellResult({ k: "arr", rows: 1, cols: 2, v: [42, 99] }, env)).toBe(42);
    expect(cellResult({ k: "arr", rows: 0, cols: 0, v: [] }, env)).toEqual(ERR["#VALUE!"]);
  });

  test("real 50,000-formula spreadsheet cold computation is exact and fast", () => {
    const ROWS = 10_000;
    const b = book(["Sheet1"], { rows: ROWS, cols: 8 });
    const cells = cellsOf(b);
    b.doc.transact(() => {
      for (let i = 0; i < ROWS; i++) {
        const r = `r${i}`;
        cells.set(`${r}:c0`, { v: i });
        cells.set(`${r}:c1`, { f: `{${r},c0}*2` });
        cells.set(`${r}:c2`, { f: `{${r},c1}+{${r},c0}` });
        cells.set(`${r}:c4`, { f: `SUM({${r},c0}:{${r},c2})` });
        cells.set(`${r}:c5`, { f: `IF({${r},c4}>100,{${r},c4},0)` });
        cells.set(`${r}:c6`, { f: `{${r},c5}+{${r},c1}` });
      }
    });
    const t0 = performance.now();
    let total = 0;
    for (let i = 0; i < ROWS; i++) {
      for (const c of [1, 2, 4, 5, 6]) total += b.engine.valueAt(b.first, i, c) as number;
    }
    const elapsed = performance.now() - t0;
    let expected = 0;
    for (let i = 0; i < ROWS; i++) {
      expected += 2 * i + 3 * i + 6 * i + (6 * i > 100 ? 6 * i : 0) + (6 * i > 100 ? 6 * i : 0) + 2 * i;
    }
    expect(total).toBe(expected);
    expect(b.engine.computations()).toBe(50_000);
    expect(elapsed).toBeLessThan(1000);
  });
});

describe("names-pt.ts ASCII short-circuit and single-case lookup", () => {
  test("every PT_NAMES and PT_ALTERNATES entry resolves with or without accents and any case", () => {
    for (const [en, pt] of Object.entries(PT_NAMES)) {
      expect(canonicalFromPt(pt)).toBe(en);
      expect(canonicalFromPt(pt.toLowerCase())).toBe(en);
      expect(canonicalFromPt(foldName(pt))).toBe(en);
      expect(canonicalFromPt(foldName(pt).toLowerCase())).toBe(en);
    }
    for (const [alt, en] of Object.entries(PT_ALTERNATES)) {
      expect(canonicalFromPt(alt)).toBe(en);
      expect(canonicalFromPt(alt.toLowerCase())).toBe(en);
    }
    expect(canonicalFromPt("UNKNOWN")).toBeNull();
    expect(canonicalFromPt("DESCONHECÍDA")).toBeNull();
    expect(foldName("SUM")).toBe("SUM");
    expect(foldName("média")).toBe("MEDIA");
    expect(foldName("ação_ñ")).toBe("ACAO_N");
  });
});

describe("print.ts hoisted direct printers", () => {
  test("canonicalNumber, printCanonical, and printDisplay handle all AST forms", () => {
    expect(canonicalNumber(-0)).toBe("0");
    expect(canonicalNumber(42)).toBe("42");
    expect(canonicalNumber(1e21)).toBe("1E+21");
    expect(canonicalNumber(2.5e-7)).toBe("2.5E-7");

    const b = book(["Sheet1", "Other Sheet"], { rows: 20, cols: 10 });
    const ctxEn = { doc: b.doc, sheetId: b.first, locale: EN };
    const ctxPt = { doc: b.doc, sheetId: b.first, locale: PT };

    expect(printDisplay(parseCanonical("SUM({r4,c2}:{r0,c0})"), ctxEn)).toBe("SUM(A1:C5)");
    expect(printDisplay(parseCanonical("SUM({$r4,c2}:{r0,$c0})"), ctxEn)).toBe("SUM($A1:C$5)");
    expect(printDisplay(parseCanonical("SUM({r0,c0}:{r2,c1},1.5)"), ctxPt)).toBe("SOMA(A1:B3;1,5)");
    expect(printDisplay(parseCanonical("{s1!s1r1,s1c2}+TRUE"), ctxPt)).toBe("'Other Sheet'!C2+VERDADEIRO");
    expect(printDisplay(parseCanonical("{gone!r0,c0}+{r999,c0}"), ctxPt)).toBe("#REF!+#REF!");
    expect(printDisplay(parseCanonical("{ 1,2;3,4 }"), ctxPt)).toBe("{1\\2;3\\4}");
    expect(printCanonical(parseCanonical('CONCATENATE("a""b","plain",10%)'))).toBe('CONCATENATE("a""b","plain",10%)');
    expect(printDisplay(parseCanonical("TODAY()"), ctxPt)).toBe("HOJE()");
    expect(printCanonical(parseCanonical("TODAY()"))).toBe("TODAY()");
  });
});

describe("locale.ts pre-seeded names and bounded caches", () => {
  test("seeded tags hit directly and caches stay bounded past 200 distinct tags", () => {
    for (const tag of ["en", "en-US", "en-GB"]) {
      expect(localeNames({ tag }).months[0]).toBe("January");
    }
    for (const tag of ["pt", "pt-BR", "pt-PT"]) {
      expect(localeNames({ tag }).months[0]).toBe("janeiro");
    }
    expect(localeNames({ tag: "en-AU" }).months[0]).toBe("January");
    expect(localeNames({ tag: "pt-AO" }).months[0]).toBe("janeiro");
    expect(localeNames({ tag: "es-ES" }).months).toHaveLength(12);

    // Exercise eviction past 200 entries without throwing or losing seeded tags.
    for (let i = 0; i < 230; i++) {
      const tag = `xx-x${i}`;
      const loc = sheetLocale(tag);
      expect(loc.tag).toBe("en-US");
      expect(currencyAfter(loc)).toBe(false);
      expect(localeNames({ tag }).months[0]).toBe("January");
    }
    expect(localeNames({ tag: "pt-BR" }).months[0]).toBe("janeiro");
    expect(localeNames({ tag: "en-US" }).months[0]).toBe("January");
  });
});

describe("replace.ts single-pass cell/merge/size patching", () => {
  test("handles unchanged, modified, added, deleted, styled, bordered, and malformed cells", () => {
    const doc = new Y.Doc();
    initSpreadsheet(doc, "Sheet 1");
    const sid = sheetIds(doc)[0] as string;
    setValues(
      doc,
      { sheet: sid, row: 0, col: 0 },
      [
        [1, "text", true],
        ["=A1+1", 2, 3],
      ],
      EN,
      LOCAL,
    );
    mergeRange(doc, { sheet: sid, r1: 2, c1: 0, r2: 3, c2: 1 }, LOCAL);
    setColWidth(doc, sid, 0, 140, LOCAL);
    setRowHeight(doc, sid, 0, 32, LOCAL);
    setFrozen(doc, sid, 1, 1, LOCAL);

    // Add bordered style + dirty cell in source snapshot
    const cells = (sheetMap(doc, sid) as Y.Map<unknown>).get("cells") as Y.Map<unknown>;
    doc.transact(() => {
      cells.set("extra_styled", {
        v: 7,
        s: { b: 1, i: 1, fc: "#112233", ha: "c", va: "m", nf: "#,##0", fs: 12, bd: { t: { w: 2, c: "#000000" } } },
      });
    }, LOCAL);

    const snap = new Y.Doc();
    Y.applyUpdate(snap, Y.encodeStateAsUpdate(doc));

    // Restore identical doc -> 0 bytes emitted
    let zeroBytes = 0;
    const onZero = (u: Uint8Array) => {
      zeroBytes += u.length;
    };
    doc.on("update", onZero);
    replaceSpreadsheet(doc, snap, SYSTEM);
    doc.off("update", onZero);
    expect(zeroBytes).toBe(0);

    // Mutate target: modify one cell, delete one, add an extra one, inject malformed entries in source
    const snapCells = (sheetMap(snap, sid) as Y.Map<unknown>).get("cells") as Y.Map<unknown>;
    snap.transact(() => {
      snapCells.set("dirty_bool", { v: 10, s: { b: true, nf: "General" }, junk: 1 });
      snapCells.set("invalid_empty", { v: "" });
    });
    doc.transact(() => {
      cells.set("temp_to_delete", { v: "bye" });
      cells.set("invalid_empty", { v: "must_be_deleted" });
      cells.set("dirty_bool", { v: 10, s: { b: 1 } });
    });

    replaceSpreadsheet(doc, snap, SYSTEM);
    expect(cells.has("temp_to_delete")).toBe(false);
    expect(cells.has("invalid_empty")).toBe(false);
    expect(cells.get("dirty_bool")).toEqual({ v: 10, s: { b: 1 } });
    expect(cells.get("extra_styled")).toEqual({
      v: 7,
      s: { b: 1, i: 1, fc: "#112233", ha: "c", va: "m", nf: "#,##0", fs: 12, bd: { t: { w: 2, c: "#000000" } } },
    });
    doc.destroy();
    snap.destroy();
  });
});

describe("ids.ts pooled CSPRNG IDs", () => {
  test("produces unique unbiased 10-char base-36 IDs across many pool refills", () => {
    const n = 20_000;
    const seen = new Set<string>();
    const counts = new Uint32Array(36);
    for (let i = 0; i < n; i++) {
      const id = newId();
      expect(isNewId(id)).toBe(true);
      seen.add(id);
      for (let k = 0; k < 10; k++) {
        const c = id.charCodeAt(k);
        const idx = c <= 57 ? c - 48 : c - 87;
        counts[idx] = (counts[idx] ?? 0) + 1;
      }
    }
    expect(seen.size).toBe(n);
    const expected = (n * 10) / 36;
    for (let i = 0; i < 36; i++) {
      expect(counts[i] as number).toBeGreaterThan(expected * 0.85);
      expect(counts[i] as number).toBeLessThan(expected * 1.15);
    }
    expect(isNewId("0123456789")).toBe(true);
    expect(isNewId("abcdefghij")).toBe(true);
    expect(isNewId("ABCDEFGH01")).toBe(false);
    expect(isNewId("short")).toBe(false);
    expect(isNewId("012345678-")).toBe(false);
    expect(isNewId(1234567890)).toBe(false);
  });
});

describe("protocol.ts single-allocation framing and control fast paths", () => {
  test("updateMessage, awarenessUpdateMessage, and queryAwarenessMessage match lib0/y-protocols byte-for-byte", () => {
    for (const len of [0, 1, 127, 128, 16_383, 16_384, 65_536]) {
      const payload = new Uint8Array(len);
      for (let i = 0; i < len; i++) payload[i] = i & 0xff;

      const refSync = encoding.createEncoder();
      encoding.writeVarUint(refSync, MSG_SYNC);
      writeUpdate(refSync, payload);
      expect(updateMessage(payload)).toEqual(encoding.toUint8Array(refSync));

      const refAw = encoding.createEncoder();
      encoding.writeVarUint(refAw, MSG_AWARENESS);
      encoding.writeVarUint8Array(refAw, payload);
      expect(awarenessUpdateMessage(payload)).toEqual(encoding.toUint8Array(refAw));
    }
    const refQuery = encoding.createEncoder();
    encoding.writeVarUint(refQuery, MSG_QUERY_AWARENESS);
    expect(queryAwarenessMessage()).toEqual(encoding.toUint8Array(refQuery));
  });

  test("ping/pong/unsaved exact-literal fast paths and JSON fallback parity", () => {
    expect(isLivePing(LIVE_PING)).toBe(true);
    expect(isLivePing(' { "type" : "ping" } ')).toBe(true);
    expect(isLivePing(LIVE_PONG)).toBe(false);
    expect(isLivePing(LIVE_PONG_UNSAVED)).toBe(false);

    expect(isLivePong(LIVE_PONG)).toBe(true);
    expect(isLivePong(LIVE_PONG_UNSAVED)).toBe(true);
    expect(isLivePong('{"type":"pong","extra":1}')).toBe(true);
    expect(isLivePong(LIVE_PING)).toBe(false);

    expect(pongUnsaved(LIVE_PONG_UNSAVED)).toBe(true);
    expect(pongUnsaved('{"type":"pong","unsaved":true,"x":1}')).toBe(true);
    expect(pongUnsaved('{"type":"pong","unsaved":false}')).toBe(false);
    expect(pongUnsaved(LIVE_PONG)).toBe(false);
    expect(pongUnsaved(LIVE_PING)).toBe(false);
  });

  test("readSync merges multiple updates emitted under ctx.origin and readAwareness preserves isolation", () => {
    const src = new Y.Doc();
    src.getText("t").insert(0, "a");
    const frame = updateMessage(Y.encodeStateAsUpdate(src));

    const dst = new Y.Doc();
    const aw = new Awareness(dst);
    const origin = Symbol("sync");
    let triggered = false;
    dst.on("update", (_u: Uint8Array, o: unknown) => {
      if (o === origin && !triggered) {
        triggered = true;
        dst.transact(() => dst.getText("t").insert(1, "b"), origin);
      }
    });
    const res = readMessage(frame, { doc: dst, awareness: aw, origin, allowWrite: true });
    expect(res.update).toBeDefined();
    const check = new Y.Doc();
    Y.applyUpdate(check, res.update as Uint8Array);
    expect(check.getText("t").toString()).toBe("ab");

    // Unfiltered awareness returns detached slice; filtered returns freshly encoded buffer
    const awFrame = awarenessUpdateMessage(writeAwarenessUpdate([{ clientId: 7, clock: 1, state: { ok: true } }]));
    const unfiltered = readMessage(awFrame, { doc: dst, awareness: aw, origin, allowWrite: true });
    expect(unfiltered.update).toBeDefined();
    expect(unfiltered.update?.buffer).not.toBe(awFrame.buffer);

    const filtered = readMessage(awFrame, {
      doc: dst,
      awareness: aw,
      origin,
      allowWrite: true,
      filterAwareness: (e) => e,
    });
    expect(filtered.update).toBeDefined();
    expect(filtered.update?.buffer).not.toBe(awFrame.buffer);

    aw.destroy();
    dst.destroy();
    src.destroy();
    check.destroy();
  });
});

describe("slides/themes.ts memoized shape ink and zero-alloc role lookup", () => {
  test("matches readableOn across all themes, roles, custom fills, and past 256-entry cap", () => {
    const roles: (SlideRole | undefined)[] = [undefined, "title", "subtitle", "caption", "number", "quote", "body"];
    for (const theme of Object.values(THEMES)) {
      for (const role of roles) {
        const shape = textLook(theme, { type: "shape", role });
        expect(shape.color).toBe(readableOn(theme.colors.accent, [theme.colors.bg, theme.colors.text]));
        expect(shape.align).toBe("center");
        expect(shape.valign).toBe("middle");
        expect(shape.weight).toBe(600);

        const noneFill = textLook(theme, { type: "shape", role, style: { fill: "none" } });
        expect(noneFill.color).toBe(textLook(theme, { type: "text", role }).color);

        const customColor = textLook(theme, { type: "shape", role, style: { color: "#123456", fill: "#abcdef" } });
        expect(customColor.color).toBe("#123456");
      }
    }
    // Exercise cache eviction (> 256 unique fills)
    const theme = THEMES.sky;
    for (let i = 0; i < 300; i++) {
      const hex = `#${i.toString(16).padStart(6, "0")}`;
      const look = textLook(theme, { type: "shape", style: { fill: hex } });
      expect(look.color).toBe(readableOn(hex, [theme.colors.bg, theme.colors.text]));
    }
  });
});

describe("tokens/message-links.ts hoisted RegExps, fast rejects, and linear slash stripping", () => {
  const ORG = "00000000-0000-4000-8000-000000000001";
  const CH = "00000000-0000-4000-8000-0000000000c1";
  const ART = "00000000-0000-4000-8000-0000000000a1";
  const M = "00000000-0000-4000-8000-0000000000e1";

  test("parseMessageLink, atThisServer, and parseFileLink preserve full parity", () => {
    const origins = ["https://app.example.com////"];
    expect(parseMessageLink(`https://APP.EXAMPLE.COM${messagePath(ORG, { id: M, channelId: CH })}`, origins)).toEqual({
      orgId: ORG,
      messageId: M,
      channelId: CH,
      threadId: null,
    });
    expect(parseMessageLink(`/ORG/${ORG}/threads/${CH}?m=${M}`)).toEqual({
      orgId: ORG,
      messageId: M,
      channelId: null,
      threadId: CH,
    });
    expect(parseMessageLink("https://google.com/search?q=1")).toBeNull();

    expect(parseFileLink(filePath(ORG, ART, 4))).toEqual({ orgId: ORG, artifactId: ART, version: 4 });
    expect(parseFileLink(filePath(ORG, ART))).toEqual({ orgId: ORG, artifactId: ART, version: null });
    expect(
      parseFileLink(
        `https://app.example.com/api/app/organizations/${ORG}/artifacts/${ART}/download?version=7`,
        origins,
      ),
    ).toEqual({ orgId: ORG, artifactId: ART, version: 7 });
    expect(parseFileLink(`/api/app/organizations/${ORG}/artifacts/${ART}/file?version=0`)).toEqual({
      orgId: ORG,
      artifactId: ART,
      version: null,
    });
    expect(parseFileLink("https://other.example/org/x/drive?artifact=y", origins)).toBeNull();

    // Linear trailing slash strip even on pathological slash runs
    const slashes = `https://app.example.com${"/".repeat(50_000)}`;
    expect(atThisServer(`https://old.example/org/${ORG}/drive`, slashes, [ORG])).toBe(
      `https://app.example.com/org/${ORG}/drive`,
    );
  });
});

describe("tokens/look.ts ReadonlySet allow-lists", () => {
  test("normalizeAppearance matches every allow-listed value and exact key presence", () => {
    for (const color of AGENT_COLORS) expect(normalizeAppearance({ color }).color).toBe(color);
    for (const eyes of AGENT_EYES) expect(normalizeAppearance({ eyes }).eyes).toBe(eyes);
    for (const accessory of [...AGENT_ACCESSORIES, ...AGENT_BOT_ACCESSORIES]) {
      expect(normalizeAppearance({ accessory }).accessory).toBe(accessory);
    }
    for (const shape of AGENT_SHAPES) expect(normalizeAppearance({ shape }).shape).toBe(shape);
    for (const figure of AGENT_FIGURES) expect(normalizeAppearance({ figure }).figure).toBe(figure);
    for (const material of AGENT_MATERIALS) expect(normalizeAppearance({ material }).material).toBe(material);

    expect(normalizeAppearance({ color: "#AABBCC" })).toEqual({
      color: "#aabbcc",
      eyes: undefined,
      accessory: undefined,
    });
    expect(normalizeAppearance({ color: "#abc" })).toEqual({ color: undefined, eyes: undefined, accessory: undefined });
    expect(Object.keys(normalizeAppearance(null))).toEqual(["color", "eyes", "accessory"]);
    expect(Object.keys(normalizeAppearance({ shape: "invalid", figure: "invalid", material: "invalid" }))).toEqual([
      "color",
      "eyes",
      "accessory",
    ]);
    expect(normalizeAppearance({ color: "sky", shape: "torre", figure: "gato", material: "pelucia" })).toEqual({
      color: "sky",
      eyes: undefined,
      accessory: undefined,
      shape: "torre",
      figure: "gato",
      material: "pelucia",
    });
  });
});

describe("tokens/images.ts direct magic bytes and jpegFrame limit enforcement", () => {
  test("imageSize reads PNG, GIF, WebP (VP8/VP8L/VP8X), and JPEG and rejects invalid headers", () => {
    // PNG 800x600
    const png = new Uint8Array(24);
    png.set([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 3, 0x20, 0, 0, 2, 0x58,
    ]);
    expect(imageSize(png)).toEqual({ width: 800, height: 600 });
    expect(imageSize(png, "image/png")).toEqual({ width: 800, height: 600 });
    expect(imageSize(png, "image/jpeg")).toBeNull();

    // GIF 320x240
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00]);
    expect(imageSize(gif)).toEqual({ width: 320, height: 240 });

    // WebP VP8 640x480
    const vp8 = new Uint8Array(30);
    vp8.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
    vp8[26] = 0x80;
    vp8[27] = 0x02;
    vp8[28] = 0xe0;
    vp8[29] = 0x01;
    expect(imageSize(vp8)).toEqual({ width: 640, height: 480 });

    // WebP VP8L 100x50 -> (w-1)=99, (h-1)=49
    const vp8l = new Uint8Array(30);
    vp8l.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c]);
    const packed = 99 | (49 << 14);
    vp8l[21] = packed & 0xff;
    vp8l[22] = (packed >>> 8) & 0xff;
    vp8l[23] = (packed >>> 16) & 0xff;
    vp8l[24] = (packed >>> 24) & 0xff;
    expect(imageSize(vp8l)).toEqual({ width: 100, height: 50 });

    // WebP VP8X 1920x1080 -> (w-1)=1919 (0x77f), (h-1)=1079 (0x437)
    const vp8x = new Uint8Array(30);
    vp8x.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58]);
    vp8x[24] = 0x7f;
    vp8x[25] = 0x07;
    vp8x[26] = 0x00;
    vp8x[27] = 0x37;
    vp8x[28] = 0x04;
    vp8x[29] = 0x00;
    expect(imageSize(vp8x)).toEqual({ width: 1920, height: 1080 });

    // JPEG 800x600
    const jpg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 2, 0x58, 3, 0x20, 3, 1, 0x11, 0,
    ]);
    expect(imageSize(jpg)).toEqual({ width: 800, height: 600 });

    // Out-of-bounds dimensions rejected
    const badPng = png.slice();
    badPng[16] = 0;
    badPng[17] = 2;
    badPng[18] = 0;
    badPng[19] = 0; // width = 131072 > 100_000
    expect(imageSize(badPng)).toBeNull();
    expect(imageSize(new Uint8Array(4))).toBeNull();
  });

  test("jpegFrame enforces maxBytes limit during scan indexOf", () => {
    const big = new Uint8Array(4 * 1024 * 1024);
    big[0] = 0xff;
    big[1] = 0xd8;
    big[2] = 0xff;
    big[3] = 0xda;
    big[4] = 0;
    big[5] = 2; // SOS segment, puts parser into scan mode
    big[big.length - 2] = 0xff;
    big[big.length - 1] = 0xd9;
    const seen: number[] = [];
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      jpegFrame(big, (m) => seen.push(m), true, 64);
    }
    const elapsed = performance.now() - t0;
    expect(seen.length).toBe(1000); // only SOS visited each call
    expect(elapsed).toBeLessThan(100);
  });
});
