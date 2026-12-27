/**
 * Writes a formula's tree back out (ADR 0196 §2): canonically, as the document stores it (English names, `,` and
 * `.`, references by ids), or for a person, in A1 with the names and separators of their language
 * (`=SOMA(B2:B9;C1)`). Parentheses come from the tree's own `paren` nodes and, for trees built by code, wherever
 * precedence needs them.
 */
import type * as Y from "yjs";
import { colName, quoteSheetName } from "../a1";
import type { SheetLocale } from "../locale";
import { booleanText, errorText } from "../values";
import { type Axis, axisOf, colsArray, rowsArray, sheetOf } from "./grid";
import { ptNameOf } from "./names-pt";
import type { Ast, BinOp, CellRefId } from "./types";

const BIN_LEVEL: Record<BinOp, number> = {
  "=": 1,
  "<>": 1,
  "<": 1,
  ">": 1,
  "<=": 1,
  ">=": 1,
  "&": 2,
  "+": 3,
  "-": 3,
  "*": 4,
  "/": 4,
  "^": 5,
  ":": 8,
};

function level(ast: Ast): number {
  switch (ast.t) {
    case "bin":
      return BIN_LEVEL[ast.op];
    case "un":
      return ast.op === "%" ? 6 : 7;
    case "num":
      return ast.v < 0 || Object.is(ast.v, -0) ? 7 : 9;
    default:
      return 9;
  }
}

function wrap(text: string, child: Ast, min: number): string {
  return level(child) < min ? `(${text})` : text;
}

/** A number as the canonical form writes it: shortest round-trip digits, `E` for exponents. */
export function canonicalNumber(v: number): string {
  if (Object.is(v, -0)) return "0";
  const s = String(v);
  return s.includes("e") ? s.replace("e", "E") : s;
}

function canonicalRef(ref: CellRefId): string {
  const sheet = ref.sheet === undefined ? "" : `${ref.sheet}!`;
  const row = ref.row === null ? "" : `${ref.absRow ? "$" : ""}${ref.row}`;
  const col = ref.col === null ? "" : `${ref.absCol ? "$" : ""}${ref.col}`;
  return `{${sheet}${row},${col}}`;
}

function printCanonicalNode(ast: Ast): string {
  switch (ast.t) {
    case "num":
      return canonicalNumber(ast.v);
    case "str":
      return ast.v.includes('"') ? `"${ast.v.replace(/"/g, '""')}"` : `"${ast.v}"`;
    case "bool":
      return ast.v ? "TRUE" : "FALSE";
    case "err":
      return ast.v;
    case "ref":
      return canonicalRef(ast.ref);
    case "range":
      return `${canonicalRef(ast.from)}:${canonicalRef(ast.to)}`;
    case "name":
      return ast.name;
    case "missing":
      return "";
    case "paren":
      return `(${printCanonicalNode(ast.a)})`;
    case "un":
      if (ast.op === "%") return `${wrap(printCanonicalNode(ast.a), ast.a, 6)}%`;
      return `${ast.op}${wrap(printCanonicalNode(ast.a), ast.a, 7)}`;
    case "bin": {
      const p = BIN_LEVEL[ast.op];
      const left = wrap(printCanonicalNode(ast.a), ast.a, p);
      const right = wrap(printCanonicalNode(ast.b), ast.b, p + 1);
      return `${left}${ast.op}${right}`;
    }
    case "call": {
      const args = ast.args;
      const n = args.length;
      if (n === 0) return `${ast.fn}()`;
      let out = `${ast.fn}(${printCanonicalNode(args[0] as Ast)}`;
      for (let i = 1; i < n; i++) out += `,${printCanonicalNode(args[i] as Ast)}`;
      return `${out})`;
    }
    case "arr": {
      let out = "{ ";
      for (let r = 0; r < ast.rows.length; r++) {
        if (r > 0) out += ";";
        const row = ast.rows[r] as Ast[];
        for (let c = 0; c < row.length; c++) {
          if (c > 0) out += ",";
          out += printCanonicalNode(row[c] as Ast);
        }
      }
      return `${out} }`;
    }
  }
}

/** The canonical text of a tree (no "="): `SUM({r1,c2}:{r9,c2})`. */
export function printCanonical(ast: Ast): string {
  return printCanonicalNode(ast);
}

export interface DisplayContext {
  doc: Y.Doc;
  sheetId: string;
  locale: SheetLocale;
}

interface DisplayState {
  doc: Y.Doc;
  sheetId: string;
  locale: SheetLocale;
  pt: boolean;
  decComma: boolean;
  sep: string;
  colSep: string;
  refError: string;
  ownLoaded: boolean;
  ownRows: Axis | null;
  ownCols: Axis | null;
}

function loadOwnAxes(st: DisplayState): void {
  st.ownLoaded = true;
  const sheet = sheetOf(st.doc, st.sheetId);
  if (sheet) {
    st.ownRows = axisOf(rowsArray(sheet));
    st.ownCols = axisOf(colsArray(sheet));
  }
}

function a1Part(row: number | null, col: number | null, absRow: boolean, absCol: boolean): string {
  const c = col === null ? "" : absCol ? `$${colName(col)}` : colName(col);
  const r = row === null ? "" : absRow ? `$${row + 1}` : `${row + 1}`;
  return c + r;
}

function printDisplayRef(ref: CellRefId, st: DisplayState): string {
  let prefix = "";
  let rows: Axis | null;
  let cols: Axis | null;
  if (ref.sheet === undefined) {
    if (!st.ownLoaded) loadOwnAxes(st);
    rows = st.ownRows;
    cols = st.ownCols;
  } else {
    const sheet = sheetOf(st.doc, ref.sheet);
    if (!sheet) return st.refError;
    const rawName = sheet.get("name");
    prefix = `${quoteSheetName(typeof rawName === "string" ? rawName : "")}!`;
    rows = axisOf(rowsArray(sheet));
    cols = axisOf(colsArray(sheet));
  }
  if (!rows || !cols) return st.refError;
  const row = ref.row === null ? null : rows.pos.get(ref.row);
  const col = ref.col === null ? null : cols.pos.get(ref.col);
  if (row === undefined || col === undefined) return st.refError;
  return prefix + a1Part(row, col, ref.absRow === true, ref.absCol === true);
}

function printDisplayRange(from: CellRefId, to: CellRefId, st: DisplayState): string {
  let prefix = "";
  let rowsA: Axis | null;
  let colsA: Axis | null;
  if (from.sheet === undefined) {
    if (!st.ownLoaded) loadOwnAxes(st);
    rowsA = st.ownRows;
    colsA = st.ownCols;
  } else {
    const sheet = sheetOf(st.doc, from.sheet);
    if (!sheet) return st.refError;
    const rawName = sheet.get("name");
    prefix = `${quoteSheetName(typeof rawName === "string" ? rawName : "")}!`;
    rowsA = axisOf(rowsArray(sheet));
    colsA = axisOf(colsArray(sheet));
  }
  if (!rowsA || !colsA) return st.refError;
  const ra = from.row === null ? null : rowsA.pos.get(from.row);
  const ca = from.col === null ? null : colsA.pos.get(from.col);
  if (ra === undefined || ca === undefined) return st.refError;

  let rowsB: Axis | null = rowsA;
  let colsB: Axis | null = colsA;
  const toSheet = to.sheet ?? from.sheet;
  if (toSheet !== from.sheet) {
    if (toSheet === undefined) {
      if (!st.ownLoaded) loadOwnAxes(st);
      rowsB = st.ownRows;
      colsB = st.ownCols;
    } else {
      const sheet = sheetOf(st.doc, toSheet);
      if (!sheet) return st.refError;
      rowsB = axisOf(rowsArray(sheet));
      colsB = axisOf(colsArray(sheet));
    }
    if (!rowsB || !colsB) return st.refError;
  }
  const rb = to.row === null ? null : rowsB.pos.get(to.row);
  const cb = to.col === null ? null : colsB.pos.get(to.col);
  if (rb === undefined || cb === undefined) return st.refError;

  // Rows or columns moved past each other still read top-left to bottom-right, each `$` with its own edge.
  let r1 = ra;
  let c1 = ca;
  let r2 = rb;
  let c2 = cb;
  let absR1 = from.absRow === true;
  let absC1 = from.absCol === true;
  let absR2 = to.absRow === true;
  let absC2 = to.absCol === true;
  if (r1 !== null && r2 !== null && r1 > r2) {
    const tr = r1;
    r1 = r2;
    r2 = tr;
    const ta = absR1;
    absR1 = absR2;
    absR2 = ta;
  }
  if (c1 !== null && c2 !== null && c1 > c2) {
    const tc = c1;
    c1 = c2;
    c2 = tc;
    const ta = absC1;
    absC1 = absC2;
    absC2 = ta;
  }
  return `${prefix}${a1Part(r1, c1, absR1, absC1)}:${a1Part(r2, c2, absR2, absC2)}`;
}

function printDisplayNode(ast: Ast, st: DisplayState): string {
  switch (ast.t) {
    case "num": {
      const text = canonicalNumber(ast.v);
      return st.decComma && text.includes(".") ? text.replace(".", ",") : text;
    }
    case "str":
      return ast.v.includes('"') ? `"${ast.v.replace(/"/g, '""')}"` : `"${ast.v}"`;
    case "bool":
      return booleanText(ast.v, st.locale);
    case "err":
      return errorText(ast.v, st.locale);
    case "ref":
      return printDisplayRef(ast.ref, st);
    case "range":
      return printDisplayRange(ast.from, ast.to, st);
    case "name":
      return ast.name;
    case "missing":
      return "";
    case "paren":
      return `(${printDisplayNode(ast.a, st)})`;
    case "un":
      if (ast.op === "%") return `${wrap(printDisplayNode(ast.a, st), ast.a, 6)}%`;
      return `${ast.op}${wrap(printDisplayNode(ast.a, st), ast.a, 7)}`;
    case "bin": {
      const p = BIN_LEVEL[ast.op];
      const left = wrap(printDisplayNode(ast.a, st), ast.a, p);
      const right = wrap(printDisplayNode(ast.b, st), ast.b, p + 1);
      return `${left}${ast.op}${right}`;
    }
    case "call": {
      const fn = st.pt ? ptNameOf(ast.fn) : ast.fn;
      const args = ast.args;
      const n = args.length;
      if (n === 0) return `${fn}()`;
      let out = `${fn}(${printDisplayNode(args[0] as Ast, st)}`;
      for (let i = 1; i < n; i++) out += `${st.sep}${printDisplayNode(args[i] as Ast, st)}`;
      return `${out})`;
    }
    case "arr": {
      let out = "{";
      for (let r = 0; r < ast.rows.length; r++) {
        if (r > 0) out += ";";
        const row = ast.rows[r] as Ast[];
        for (let c = 0; c < row.length; c++) {
          if (c > 0) out += st.colSep;
          out += printDisplayNode(row[c] as Ast, st);
        }
      }
      return `${out}}`;
    }
  }
}

/** A tree as a person reads it, in A1 and their language (no "="). */
export function printDisplay(ast: Ast, ctx: DisplayContext): string {
  const { locale } = ctx;
  const st: DisplayState = {
    doc: ctx.doc,
    sheetId: ctx.sheetId,
    locale,
    pt: locale.fnNames === "pt",
    decComma: locale.decimal === ",",
    sep: locale.argSep,
    colSep: locale.argSep === ";" ? "\\" : ",",
    refError: errorText("#REF!", locale),
    ownLoaded: false,
    ownRows: null,
    ownCols: null,
  };
  return printDisplayNode(ast, st);
}
