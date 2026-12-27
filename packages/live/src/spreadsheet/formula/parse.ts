/**
 * Reads a formula into its tree (ADR 0196 §2) with Excel's precedence, loosest first: comparisons, `&`, `+ -`,
 * `* /`, `^` (left to right, so `2^3^2` is 64), `%`, negation (tighter than `^`, so `-2^2` is 4) and `:` between
 * references. A formula typed in A1 has its references turned into ids by a resolver, so what is stored never
 * depends on where rows and columns happen to be.
 */
import { canonicalFromPt } from "./names-pt";
import { type A1Part, type Token, type TokenizeOptions, tokenize } from "./tokenize";
import { type Ast, type BinOp, type CellRefId, FormulaError, MAX_FORMULA_DEPTH } from "./types";

/** Turns A1 references into ids, against the document's current order. */
export interface A1Resolver {
  /** A sheet's id by its name; undefined when there is none (the reference becomes `#REF!`), or throw to refuse. */
  sheet(name: string, at: number): string | undefined;
  /**
   * The ids at an A1 part on a sheet (undefined: the formula's own); null when the grid doesn't reach it (the
   * reference becomes `#REF!`), or throw to refuse. `at` is where the reference starts in the text.
   */
  part(sheet: string | undefined, part: A1Part, at: number): { row: string | null; col: string | null } | null;
}

export interface ParseOptions extends TokenizeOptions {
  /** Portuguese function names and booleans are read too (A1 only). */
  pt?: boolean;
  /** Needed for A1. */
  resolve?: A1Resolver;
  /** Refuse a known function called with too few or too many arguments. */
  arity?: (fn: string) => { min: number; max: number } | null;
}

type A1Tok = Extract<Token, { k: "a1" }>;
type Node = Ast | { t: "a1"; tok: A1Tok };

const FILE_PREFIXES = ["_XLFN._XLWS.", "_XLFN.", "_XLWS.", "_XLPM."] as const;

/** Precedence of binary operators (loosest first; `:` is handled in `range`, `%` in `percent`). */
const BIN_PREC: Readonly<Record<string, number>> = {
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
};

/** A function's canonical name: Excel's file prefixes dropped, Portuguese names turned into English ones. */
export function canonicalFunctionName(name: string, pt: boolean): string {
  let up = name.toUpperCase();
  if (up.charCodeAt(0) === 95) {
    for (let i = 0; i < FILE_PREFIXES.length; i++) {
      const prefix = FILE_PREFIXES[i] as string;
      if (up.startsWith(prefix)) {
        up = up.slice(prefix.length);
        break;
      }
    }
  }
  if (pt) {
    const en = canonicalFromPt(up);
    if (en) return en;
  }
  return up;
}

function booleanOf(name: string, pt: boolean): boolean | null {
  const len = name.length;
  if (len === 4) return name.toUpperCase() === "TRUE" ? true : null;
  if (len === 5) {
    const up = name.toUpperCase();
    if (up === "FALSE" || (pt && up === "FALSO")) return false;
    return null;
  }
  if (pt && len === 10) return name.toUpperCase() === "VERDADEIRO" ? true : null;
  return null;
}

class Parser {
  private i = 0;
  private depth = 0;

  constructor(
    private readonly toks: Token[],
    private readonly opts: ParseOptions,
  ) {}

  parse(): Ast {
    const first = this.peek();
    if (first.k === "end") throw new FormulaError({ code: "missing_operand", at: first.at });
    const ast = this.expr(1);
    const t = this.peek();
    if (t.k !== "end") this.unexpected(t);
    return ast;
  }

  private peek(): Token {
    return this.toks[this.i] as Token;
  }

  private next(): Token {
    const t = this.toks[this.i] as Token;
    if (t.k !== "end") this.i++;
    return t;
  }

  private unexpected(t: Token): never {
    if (t.k === "end") throw new FormulaError({ code: "missing_operand", at: t.at });
    if (t.k === "rparen") throw new FormulaError({ code: "unexpected", at: t.at, text: ")" });
    throw new FormulaError({ code: "unexpected", at: t.at, text: t.k === "bad" ? t.v : undefined });
  }

  private enter(at: number): void {
    this.depth++;
    if (this.depth > MAX_FORMULA_DEPTH) throw new FormulaError({ code: "too_deep", at });
  }

  private leave(): void {
    this.depth--;
  }

  /** Iterative Pratt precedence climbing over left-associative binary operators. */
  private expr(minPrec: number): Ast {
    let left = this.percent();
    for (;;) {
      const t = this.peek();
      if (t.k !== "op") break;
      const prec = BIN_PREC[t.v];
      if (prec === undefined || prec < minPrec) break;
      this.next();
      const right = this.expr(prec + 1);
      left = { t: "bin", op: t.v as BinOp, a: left, b: right };
    }
    return left;
  }

  private percent(): Ast {
    let a = this.unary();
    for (let t = this.peek(); t.k === "op" && t.v === "%"; t = this.peek()) {
      this.next();
      a = { t: "un", op: "%", a };
    }
    return a;
  }

  private unary(): Ast {
    const t = this.peek();
    if (t.k === "op" && (t.v === "-" || t.v === "+")) {
      this.next();
      this.enter(t.at);
      const a = this.unary();
      this.leave();
      return { t: "un", op: t.v, a };
    }
    return this.range();
  }

  private range(): Ast {
    let left = this.primary();
    for (let t = this.peek(); t.k === "op" && t.v === ":"; t = this.peek()) {
      const colon = this.next();
      const right = this.primary();
      left = this.join(left, right, colon.at);
    }
    return this.finish(left);
  }

  /** `A1:B9`, `Sheet2!A1:B9`, `{r1,c1}:{r9,c2}`; anything else joined by `:` (like `A1:INDEX(…)`) is an operation. */
  private join(a: Node, b: Node, at: number): Node {
    if (a.t === "a1" && b.t === "a1" && !a.tok.b && !b.tok.b) {
      const sa = a.tok.sheet;
      const sb = b.tok.sheet;
      if (sb !== undefined && (sa === undefined || sa.toLowerCase() !== sb.toLowerCase())) {
        throw new FormulaError({ code: "bad_range", at });
      }
      const tok: A1Tok = { k: "a1", a: a.tok.a, b: b.tok.a, at: a.tok.at, end: b.tok.end };
      if (sa !== undefined) tok.sheet = sa;
      return { t: "a1", tok };
    }
    if (a.t === "ref" && b.t === "ref") {
      const fa = a.ref;
      const fb = b.ref;
      const sameKind = (fa.row === null) === (fb.row === null) && (fa.col === null) === (fb.col === null);
      if (sameKind && (fb.sheet === undefined || fb.sheet === fa.sheet)) {
        const to: CellRefId = { ...fb };
        if (fa.sheet !== undefined) to.sheet = fa.sheet;
        return { t: "range", from: fa, to };
      }
    }
    return { t: "bin", op: ":", a: this.finish(a), b: this.finish(b) };
  }

  private finish(node: Node): Ast {
    if (node.t === "a1") return this.resolveA1(node.tok);
    if (node.t === "ref" && (node.ref.row === null || node.ref.col === null)) {
      return { t: "range", from: node.ref, to: { ...node.ref } };
    }
    return node;
  }

  private resolveA1(tok: A1Tok): Ast {
    const resolver = this.opts.resolve;
    if (!resolver) throw new Error("An A1 formula needs a resolver");
    let sheet: string | undefined;
    if (tok.sheet !== undefined) {
      sheet = resolver.sheet(tok.sheet, tok.at);
      if (sheet === undefined) return { t: "err", v: "#REF!" };
    }
    let a = tok.a;
    let b = tok.b;
    if (b) {
      // Typed corners in any order read as the same range (`B5:A1` is `A1:B5`), each `$` staying with its row or column.
      const rows = a.row !== null && b.row !== null && a.row > b.row;
      const cols = a.col !== null && b.col !== null && a.col > b.col;
      if (rows || cols) {
        const na: A1Part = {
          row: rows ? b.row : a.row,
          absRow: rows ? b.absRow : a.absRow,
          col: cols ? b.col : a.col,
          absCol: cols ? b.absCol : a.absCol,
        };
        const nb: A1Part = {
          row: rows ? a.row : b.row,
          absRow: rows ? a.absRow : b.absRow,
          col: cols ? a.col : b.col,
          absCol: cols ? a.absCol : b.absCol,
        };
        a = na;
        b = nb;
      }
    }
    const ia = resolver.part(sheet, a, tok.at);
    const ib = b ? resolver.part(sheet, b, tok.at) : null;
    if (!ia || (b && !ib)) return { t: "err", v: "#REF!" };
    const from = refId(ia, a, sheet);
    if (!b || !ib) return { t: "ref", ref: from };
    return { t: "range", from, to: refId(ib, b, sheet) };
  }

  private primary(): Node {
    const t = this.next();
    switch (t.k) {
      case "num":
        return { t: "num", v: t.v };
      case "str":
        return { t: "str", v: t.v };
      case "err":
        return { t: "err", v: t.v };
      case "a1":
        return { t: "a1", tok: t };
      case "cref":
        return { t: "ref", ref: t.ref };
      case "lparen": {
        this.enter(t.at);
        const a = this.expr(1);
        const close = this.next();
        if (close.k !== "rparen") {
          if (close.k === "end") throw new FormulaError({ code: "unclosed_paren", at: t.at });
          this.unexpected(close);
        }
        this.leave();
        return { t: "paren", a };
      }
      case "lbrace":
        return this.array(t.at);
      case "id":
        return this.identifier(t);
      default:
        return this.unexpected(t);
    }
  }

  private identifier(t: Extract<Token, { k: "id" }>): Node {
    const pt = this.opts.pt === true;
    if (this.peek().k !== "lparen") {
      const bool = booleanOf(t.v, pt);
      if (bool !== null) return { t: "bool", v: bool };
      return { t: "name", name: t.v };
    }
    const open = this.next();
    this.enter(open.at);
    const fn = canonicalFunctionName(t.v, pt);
    const args: Ast[] = [];
    if (this.peek().k === "rparen") {
      this.next();
    } else {
      for (;;) {
        const p = this.peek();
        args.push(p.k === "sep" || p.k === "rparen" ? { t: "missing" } : this.expr(1));
        const u = this.next();
        if (u.k === "sep") continue;
        if (u.k === "rparen") break;
        if (u.k === "end") throw new FormulaError({ code: "unclosed_paren", at: open.at });
        this.unexpected(u);
      }
    }
    this.leave();
    const arity = this.opts.arity?.(fn);
    if (arity && (args.length < arity.min || args.length > arity.max)) {
      throw new FormulaError({ code: "args", at: t.at, fn: t.v, min: arity.min, max: arity.max });
    }
    return { t: "call", fn, args };
  }

  private array(at: number): Ast {
    const rows: Ast[][] = [[]];
    for (;;) {
      (rows[rows.length - 1] as Ast[]).push(this.arrayItem());
      const t = this.next();
      if (t.k === "colsep") continue;
      if (t.k === "rowsep") {
        rows.push([]);
        continue;
      }
      if (t.k === "rbrace") break;
      if (t.k === "end") throw new FormulaError({ code: "bad_array", at });
      throw new FormulaError({ code: "bad_array", at: t.at });
    }
    const width = (rows[0] as Ast[]).length;
    if (rows.some((r) => r.length !== width)) throw new FormulaError({ code: "bad_array", at });
    return { t: "arr", rows };
  }

  /** A constant inside `{…}`: a number (signed), text, a boolean or an error. */
  private arrayItem(): Ast {
    let sign = 1;
    let t = this.next();
    while (t.k === "op" && (t.v === "-" || t.v === "+")) {
      if (t.v === "-") sign = -sign;
      t = this.next();
    }
    if (t.k === "num") return { t: "num", v: sign * t.v };
    if (sign === 1) {
      if (t.k === "str") return { t: "str", v: t.v };
      if (t.k === "err") return { t: "err", v: t.v };
      if (t.k === "id") {
        const bool = booleanOf(t.v, this.opts.pt === true);
        if (bool !== null) return { t: "bool", v: bool };
      }
    }
    throw new FormulaError({ code: "bad_array", at: t.at });
  }
}

function refId(ids: { row: string | null; col: string | null }, part: A1Part, sheet: string | undefined): CellRefId {
  const ref: CellRefId = { row: ids.row, col: ids.col };
  if (sheet !== undefined) ref.sheet = sheet;
  if (part.absRow && ids.row !== null) ref.absRow = true;
  if (part.absCol && ids.col !== null) ref.absCol = true;
  return ref;
}

/** Parses tokens or text into a tree; throws `FormulaError`. */
export function parseTokens(tokens: Token[], opts: ParseOptions): Ast {
  return new Parser(tokens, opts).parse();
}

export function parseFormula(src: string, opts: ParseOptions): Ast {
  return parseTokens(tokenize(src, opts), opts);
}

const CANONICAL: ParseOptions = { canonical: true, decimal: ".", argSep: "," };

const FLAG_ID = 1;
const FLAG_NAME = 2;
const FLAG_NAME_START = 4;
const CHAR_FLAGS = new Uint8Array(128);
for (let c = 48; c <= 57; c++) CHAR_FLAGS[c] = FLAG_ID | FLAG_NAME;
for (let c = 65; c <= 90; c++) CHAR_FLAGS[c] = FLAG_ID | FLAG_NAME | FLAG_NAME_START;
for (let c = 97; c <= 122; c++) CHAR_FLAGS[c] = FLAG_ID | FLAG_NAME | FLAG_NAME_START;
CHAR_FLAGS[95] = FLAG_ID | FLAG_NAME | FLAG_NAME_START;
CHAR_FLAGS[45] = FLAG_ID;
CHAR_FLAGS[46] = FLAG_NAME;

let fSrc = "";
let fPos = 0;
let fLen = 0;
let fDepth = 0;

function fastSkipSpaces(): void {
  while (fPos < fLen && fSrc.charCodeAt(fPos) === 32) fPos++;
}

function fastReadRef(): CellRefId | null {
  let j = fPos + 1;
  let k = j;
  while (k < fLen) {
    const ch = fSrc.charCodeAt(k);
    if (ch >= 128 || ((CHAR_FLAGS[ch] as number) & FLAG_ID) === 0) break;
    k++;
  }
  if (k >= fLen) return null;
  let sheet: string | undefined;
  let absRow = false;
  let row: string | null;
  const delim = fSrc.charCodeAt(k);
  if (delim === 44) {
    row = k > j ? fSrc.slice(j, k) : null;
  } else {
    if (delim === 33) {
      if (k === j) return null;
      sheet = fSrc.slice(j, k);
      j = k + 1;
      if (j >= fLen) return null;
    } else if (k !== j) {
      return null;
    }
    if (fSrc.charCodeAt(j) === 36) {
      absRow = true;
      j++;
    }
    k = j;
    while (k < fLen) {
      const ch = fSrc.charCodeAt(k);
      if (ch >= 128 || ((CHAR_FLAGS[ch] as number) & FLAG_ID) === 0) break;
      k++;
    }
    if (k >= fLen || fSrc.charCodeAt(k) !== 44) return null;
    row = k > j ? fSrc.slice(j, k) : null;
  }
  j = k + 1;
  if (j >= fLen) return null;
  let absCol = false;
  if (fSrc.charCodeAt(j) === 36) {
    absCol = true;
    j++;
  }
  k = j;
  while (k < fLen) {
    const ch = fSrc.charCodeAt(k);
    if (ch >= 128 || ((CHAR_FLAGS[ch] as number) & FLAG_ID) === 0) break;
    k++;
  }
  if (k >= fLen || fSrc.charCodeAt(k) !== 125) return null;
  const col = k > j ? fSrc.slice(j, k) : null;
  if (row === null && col === null) return null;
  const ref: CellRefId = { row, col };
  if (sheet !== undefined) ref.sheet = sheet;
  if (absRow && row !== null) ref.absRow = true;
  if (absCol && col !== null) ref.absCol = true;
  fPos = k + 1;
  return ref;
}

function fastReadNumber(): Ast | null {
  const start = fPos;
  let j = start;
  let intVal = 0;
  let digits = 0;
  while (j < fLen) {
    const c = fSrc.charCodeAt(j);
    if (c < 48 || c > 57) break;
    intVal = intVal * 10 + (c - 48);
    digits++;
    j++;
  }
  const next = j < fLen ? fSrc.charCodeAt(j) : 0;
  if (digits > 0 && digits <= 15 && next !== 46 && next !== 69 && next !== 101) {
    fPos = j;
    return { t: "num", v: intVal };
  }
  if (next === 46) {
    j++;
    while (j < fLen) {
      const c = fSrc.charCodeAt(j);
      if (c < 48 || c > 57) break;
      j++;
    }
  }
  if (j < fLen) {
    const e = fSrc.charCodeAt(j);
    if (e === 69 || e === 101) {
      let k = j + 1;
      if (k < fLen) {
        const sign = fSrc.charCodeAt(k);
        if (sign === 43 || sign === 45) k++;
      }
      const expStart = k;
      while (k < fLen) {
        const c = fSrc.charCodeAt(k);
        if (c < 48 || c > 57) break;
        k++;
      }
      if (k > expStart) j = k;
    }
  }
  const v = Number(fSrc.slice(start, j));
  if (!Number.isFinite(v)) return null;
  fPos = j;
  return { t: "num", v };
}

function fastReadString(): Ast | null {
  let j = fPos + 1;
  while (j < fLen && fSrc.charCodeAt(j) !== 34) j++;
  if (j >= fLen) return null;
  if (j + 1 >= fLen || fSrc.charCodeAt(j + 1) !== 34) {
    const v = fSrc.slice(fPos + 1, j);
    fPos = j + 1;
    return { t: "str", v };
  }
  let text = `${fSrc.slice(fPos + 1, j)}"`;
  j += 2;
  let from = j;
  for (;;) {
    if (j >= fLen) return null;
    if (fSrc.charCodeAt(j) === 34) {
      text += fSrc.slice(from, j);
      if (j + 1 < fLen && fSrc.charCodeAt(j + 1) === 34) {
        text += '"';
        j += 2;
        from = j;
        continue;
      }
      fPos = j + 1;
      return { t: "str", v: text };
    }
    j++;
  }
}

function fastPrimary(): Ast | null {
  fastSkipSpaces();
  if (fPos >= fLen) return null;
  const c = fSrc.charCodeAt(fPos);
  if (c === 123) {
    // Array literals (`{ ... }`) fall back to the token parser.
    if (fPos + 1 < fLen && fSrc.charCodeAt(fPos + 1) === 32) return null;
    const fa = fastReadRef();
    if (!fa) return null;
    fastSkipSpaces();
    if (fPos < fLen && fSrc.charCodeAt(fPos) === 58) {
      fPos++;
      fastSkipSpaces();
      if (fPos >= fLen || fSrc.charCodeAt(fPos) !== 123 || (fPos + 1 < fLen && fSrc.charCodeAt(fPos + 1) === 32)) {
        return null;
      }
      const fb = fastReadRef();
      if (!fb) return null;
      const sameKind = (fa.row === null) === (fb.row === null) && (fa.col === null) === (fb.col === null);
      if (!sameKind || (fb.sheet !== undefined && fb.sheet !== fa.sheet)) return null;
      fastSkipSpaces();
      if (fPos < fLen && fSrc.charCodeAt(fPos) === 58) return null;
      if (fa.sheet !== undefined) fb.sheet = fa.sheet;
      return { t: "range", from: fa, to: fb };
    }
    if (fa.row === null || fa.col === null) {
      const to: CellRefId = { row: fa.row, col: fa.col };
      if (fa.sheet !== undefined) to.sheet = fa.sheet;
      if (fa.absRow) to.absRow = true;
      if (fa.absCol) to.absCol = true;
      return { t: "range", from: fa, to };
    }
    return { t: "ref", ref: fa };
  }
  let node: Ast | null;
  if (
    (c >= 48 && c <= 57) ||
    (c === 46 && fPos + 1 < fLen && fSrc.charCodeAt(fPos + 1) >= 48 && fSrc.charCodeAt(fPos + 1) <= 57)
  ) {
    node = fastReadNumber();
  } else if (c === 34) {
    node = fastReadString();
  } else if (c === 40) {
    fPos++;
    fDepth++;
    if (fDepth > MAX_FORMULA_DEPTH) return null;
    const inner = fastExpr(1);
    if (!inner) return null;
    fastSkipSpaces();
    if (fPos >= fLen || fSrc.charCodeAt(fPos) !== 41) return null;
    fPos++;
    fDepth--;
    node = { t: "paren", a: inner };
  } else if (c < 128 && ((CHAR_FLAGS[c] as number) & FLAG_NAME_START) !== 0) {
    const start = fPos;
    let hasLower = c >= 97 && c <= 122;
    let j = start + 1;
    while (j < fLen) {
      const ch = fSrc.charCodeAt(j);
      if (ch >= 128) return null;
      if (((CHAR_FLAGS[ch] as number) & FLAG_NAME) === 0) break;
      if (ch >= 97 && ch <= 122) hasLower = true;
      j++;
    }
    const raw = fSrc.slice(start, j);
    fPos = j;
    fastSkipSpaces();
    if (fPos < fLen && fSrc.charCodeAt(fPos) === 40) {
      fPos++;
      fDepth++;
      if (fDepth > MAX_FORMULA_DEPTH) return null;
      const fn = hasLower || c === 95 ? canonicalFunctionName(raw, false) : raw;
      const args: Ast[] = [];
      fastSkipSpaces();
      if (fPos < fLen && fSrc.charCodeAt(fPos) === 41) {
        fPos++;
      } else {
        for (;;) {
          fastSkipSpaces();
          if (fPos >= fLen) return null;
          const ch = fSrc.charCodeAt(fPos);
          if (ch === 44 || ch === 59 || ch === 41) {
            args.push({ t: "missing" });
          } else {
            const arg = fastExpr(1);
            if (!arg) return null;
            args.push(arg);
          }
          fastSkipSpaces();
          if (fPos >= fLen) return null;
          const sep = fSrc.charCodeAt(fPos);
          if (sep === 44 || sep === 59) {
            fPos++;
            continue;
          }
          if (sep === 41) {
            fPos++;
            break;
          }
          return null;
        }
      }
      fDepth--;
      node = { t: "call", fn, args };
    } else if (raw.length === 4 && (raw === "TRUE" || (hasLower && raw.toUpperCase() === "TRUE"))) {
      node = { t: "bool", v: true };
    } else if (raw.length === 5 && (raw === "FALSE" || (hasLower && raw.toUpperCase() === "FALSE"))) {
      node = { t: "bool", v: false };
    } else {
      node = { t: "name", name: raw };
    }
  } else {
    return null;
  }
  if (!node) return null;
  fastSkipSpaces();
  if (fPos < fLen && fSrc.charCodeAt(fPos) === 58) return null;
  return node;
}

function fastUnary(): Ast | null {
  fastSkipSpaces();
  if (fPos >= fLen) return null;
  const c = fSrc.charCodeAt(fPos);
  if (c === 45 || c === 43) {
    fPos++;
    fDepth++;
    if (fDepth > MAX_FORMULA_DEPTH) return null;
    const a = fastUnary();
    if (!a) return null;
    fDepth--;
    return { t: "un", op: c === 45 ? "-" : "+", a };
  }
  return fastPrimary();
}

function fastPercent(): Ast | null {
  let a = fastUnary();
  if (!a) return null;
  for (;;) {
    fastSkipSpaces();
    if (fPos >= fLen || fSrc.charCodeAt(fPos) !== 37) break;
    fPos++;
    a = { t: "un", op: "%", a };
  }
  return a;
}

function fastExpr(minPrec: number): Ast | null {
  let left = fastPercent();
  if (!left) return null;
  for (;;) {
    fastSkipSpaces();
    if (fPos >= fLen) break;
    const c = fSrc.charCodeAt(fPos);
    let prec: number;
    let op: BinOp;
    let step = 1;
    switch (c) {
      case 61:
        prec = 1;
        op = "=";
        break;
      case 60: {
        prec = 1;
        const d = fPos + 1 < fLen ? fSrc.charCodeAt(fPos + 1) : 0;
        if (d === 61) {
          op = "<=";
          step = 2;
        } else if (d === 62) {
          op = "<>";
          step = 2;
        } else {
          op = "<";
        }
        break;
      }
      case 62: {
        prec = 1;
        const d = fPos + 1 < fLen ? fSrc.charCodeAt(fPos + 1) : 0;
        if (d === 61) {
          op = ">=";
          step = 2;
        } else {
          op = ">";
        }
        break;
      }
      case 38:
        prec = 2;
        op = "&";
        break;
      case 43:
        prec = 3;
        op = "+";
        break;
      case 45:
        prec = 3;
        op = "-";
        break;
      case 42:
        prec = 4;
        op = "*";
        break;
      case 47:
        prec = 4;
        op = "/";
        break;
      case 94:
        prec = 5;
        op = "^";
        break;
      default:
        return left;
    }
    if (prec < minPrec) break;
    fPos += step;
    const right = fastExpr(prec + 1);
    if (!right) return null;
    left = { t: "bin", op, a: left, b: right };
  }
  return left;
}

/** Single-pass canonical parser avoiding token array allocation; falls back on uncommon syntax or errors. */
function parseCanonicalFast(src: string): Ast | null {
  fSrc = src;
  fPos = 0;
  fLen = src.length;
  fDepth = 0;
  const ast = fastExpr(1);
  if (ast !== null) {
    fastSkipSpaces();
    if (fPos === fLen) {
      fSrc = "";
      return ast;
    }
  }
  fSrc = "";
  return null;
}

/** A stored formula (no "=") into its tree; throws `FormulaError` when it isn't one. */
export function parseCanonical(f: string): Ast {
  const fast = parseCanonicalFast(f);
  if (fast) return fast;
  return parseTokens(tokenize(f, CANONICAL), CANONICAL);
}
