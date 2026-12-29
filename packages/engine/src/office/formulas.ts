import { colIndexOf, colName, MAX_A1_COLS, MAX_A1_ROWS } from "@dougbot/live";

/**
 * Excel's formulas as files hold them (ADR 0198): A1 references, English names, `,` between arguments, no "=". A
 * shared formula is written once and reused down a range, each copy moved by its offset (`shiftA1`); functions newer
 * than Excel 2007 carry a `_xlfn.` prefix in the file (`stripFunctionPrefixes` when reading, `addFunctionPrefixes`
 * when writing, or Excel shows `#NAME?`).
 */

/** Functions Excel stores as `_xlfn.NAME` (newer than the file format), and the two it stores as `_xlfn._xlws.NAME`. */
const XLFN = new Set([
  "AGGREGATE",
  "BITAND",
  "BITOR",
  "BITXOR",
  "CEILING.MATH",
  "CEILING.PRECISE",
  "CONCAT",
  "COVARIANCE.P",
  "COVARIANCE.S",
  "DAYS",
  "FLOOR.MATH",
  "FLOOR.PRECISE",
  "FORECAST.LINEAR",
  "IFNA",
  "IFS",
  "ISFORMULA",
  "ISOWEEKNUM",
  "LET",
  "MAXIFS",
  "MINIFS",
  "MODE.MULT",
  "MODE.SNGL",
  "NORM.DIST",
  "NORM.INV",
  "NORM.S.DIST",
  "NUMBERVALUE",
  "PERCENTILE.EXC",
  "PERCENTILE.INC",
  "QUARTILE.EXC",
  "QUARTILE.INC",
  "RANDARRAY",
  "RANK.AVG",
  "RANK.EQ",
  "SEQUENCE",
  "SHEET",
  "SHEETS",
  "SORTBY",
  "STDEV.P",
  "STDEV.S",
  "SWITCH",
  "TEXTAFTER",
  "TEXTBEFORE",
  "TEXTJOIN",
  "TEXTSPLIT",
  "UNIQUE",
  "VAR.P",
  "VAR.S",
  "XLOOKUP",
  "XMATCH",
  "XOR",
]);
const XLWS = new Set(["FILTER", "SORT"]);

const PREFIX = /^(?:_xlfn\.|_xlws\.|_xlpm\.)+/i;
/** Fast pre-check so standard formulas (SUM/IF/AVERAGE/...) skip tokenization in `addFunctionPrefixes`. */
const NEEDS_PREFIX = new RegExp(
  `(?:${[...XLFN, ...XLWS].map((name) => name.replace(/\./g, "\\.")).join("|")})\\s*\\(`,
  "i",
);

/** A formula as written in a file, as the apps read it: no leading "=", no `_xlfn.`-style prefixes. */
export function stripFunctionPrefixes(formula: string): string {
  const text = formula.trim().replace(/^=/, "");
  if (!/_xl(?:fn|ws|pm)\./i.test(text)) return text;
  return mapWords(text, (word) => word.replace(PREFIX, ""));
}

/** A formula as Excel wants it in a file: newer functions with their prefix. */
export function addFunctionPrefixes(formula: string): string {
  if (!formula.includes("(") || !NEEDS_PREFIX.test(formula)) return formula;
  return mapWords(formula, (word, call) => {
    if (!call) return word;
    const name = word.toUpperCase();
    if (XLWS.has(name)) return `_xlfn._xlws.${word}`;
    return XLFN.has(name) ? `_xlfn.${word}` : word;
  });
}

const REF = /^(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})$/;
const COL_ONLY = /^(\$?)([A-Za-z]{1,3})$/;
const ERR_Y = /#[A-Za-z0-9/]+[!?]?/y;
const ROWS_Y = /(\$?)(\d{1,7}):(\$?)(\d{1,7})(?![\w.(])/y;
const NUM_Y = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const WORD_Y = /[A-Za-z_\\$][\w.$]*/y;

const isWordStart = (code: number) =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 92 || code === 36;
const isPrevWordOrDot = (code: number) =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 46;
const isPrevIdent = (code: number) =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;

/**
 * Walks a formula's tokens in O(L) via sticky regexes (no per-token `slice(i)`), handing each word (a name, a
 * reference, a function) to `map` with whether a call follows it, and copying everything else untouched.
 */
function mapWords(
  formula: string,
  map: (word: string, call: boolean, nextCh: string) => string,
  rows?: (match: RegExpExecArray) => string,
): string {
  const parts: string[] = [];
  let lastCode = 0;
  let i = 0;
  const n = formula.length;
  while (i < n) {
    const code = formula.charCodeAt(i);
    if (code === 34) {
      let j = i + 1;
      while (j < n) {
        if (formula.charCodeAt(j) === 34) {
          if (formula.charCodeAt(j + 1) === 34) j += 2;
          else break;
        } else j++;
      }
      const seg = formula.slice(i, j + 1);
      parts.push(seg);
      lastCode = seg.charCodeAt(seg.length - 1);
      i = j + 1;
      continue;
    }
    if (code === 39) {
      let j = i + 1;
      while (j < n) {
        if (formula.charCodeAt(j) === 39) {
          if (formula.charCodeAt(j + 1) === 39) j += 2;
          else break;
        } else j++;
      }
      const seg = formula.slice(i, j + 1);
      parts.push(seg);
      lastCode = seg.charCodeAt(seg.length - 1);
      i = j + 1;
      continue;
    }
    if (code === 91) {
      let depth = 0;
      let j = i;
      for (; j < n; j++) {
        const c = formula.charCodeAt(j);
        if (c === 91) depth++;
        else if (c === 93 && --depth === 0) break;
      }
      const seg = formula.slice(i, j + 1);
      parts.push(seg);
      lastCode = seg.charCodeAt(seg.length - 1);
      i = j + 1;
      continue;
    }
    if (code === 35) {
      ERR_Y.lastIndex = i;
      const m = ERR_Y.exec(formula);
      const token = m ? m[0] : "#";
      parts.push(token);
      lastCode = token.charCodeAt(token.length - 1);
      i += token.length;
      continue;
    }
    if (rows && ((code >= 48 && code <= 57) || code === 36) && !isPrevWordOrDot(lastCode)) {
      ROWS_Y.lastIndex = i;
      const m = ROWS_Y.exec(formula);
      if (m) {
        const repl = rows(m);
        parts.push(repl);
        if (repl.length > 0) lastCode = repl.charCodeAt(repl.length - 1);
        i += m[0].length;
        continue;
      }
    }
    if (((code >= 48 && code <= 57) || code === 46) && !isPrevIdent(lastCode)) {
      NUM_Y.lastIndex = i;
      const m = NUM_Y.exec(formula);
      if (m) {
        parts.push(m[0]);
        lastCode = m[0].charCodeAt(m[0].length - 1);
        i += m[0].length;
        continue;
      }
    }
    if (isWordStart(code)) {
      WORD_Y.lastIndex = i;
      const m = WORD_Y.exec(formula) as RegExpExecArray;
      const word = m[0];
      let j = i + word.length;
      while (j < n && formula.charCodeAt(j) === 32) j++;
      const call = j < n && formula.charCodeAt(j) === 40;
      const nextCh = i + word.length < n ? formula.charAt(i + word.length) : "";
      const repl = map(word, call, nextCh);
      parts.push(repl);
      if (repl.length > 0) lastCode = repl.charCodeAt(repl.length - 1);
      i += word.length;
      continue;
    }
    parts.push(formula.charAt(i));
    lastCode = code;
    i++;
  }
  return parts.join("");
}

type ShiftPart =
  | string
  | { kind: "cell"; cAbs: boolean; cIdx: number; rAbs: boolean; rIdx: number }
  | { kind: "col"; cAbs: boolean; cIdx: number }
  | { kind: "rows"; aAbs: boolean; aIdx: number; bAbs: boolean; bIdx: number };

const SHIFT_CACHE_MAX = 256;
const shiftCache = new Map<string, ShiftPart[]>();
const COL_CACHE: string[] = [];

function fastColName(c: number): string {
  let s = COL_CACHE[c];
  if (s === undefined) {
    s = colName(c);
    if (c < 1024) COL_CACHE[c] = s;
  }
  return s;
}

/** Compiles a master formula once into literal runs and parsed ref descriptors, reused across shared-formula copies. */
function compileShift(formula: string): ShiftPart[] {
  const hit = shiftCache.get(formula);
  if (hit) return hit;
  const parts: ShiftPart[] = [];
  const pushLit = (s: string) => {
    if (!s) return;
    const last = parts[parts.length - 1];
    if (typeof last === "string") parts[parts.length - 1] = last + s;
    else parts.push(s);
  };
  let pendingColumn = false;
  let lastCode = 0;
  let i = 0;
  const n = formula.length;
  while (i < n) {
    const code = formula.charCodeAt(i);
    if (code === 34 || code === 39) {
      let j = i + 1;
      while (j < n) {
        if (formula.charCodeAt(j) === code) {
          if (formula.charCodeAt(j + 1) === code) j += 2;
          else break;
        } else j++;
      }
      const seg = formula.slice(i, j + 1);
      pushLit(seg);
      lastCode = seg.charCodeAt(seg.length - 1);
      i = j + 1;
      continue;
    }
    if (code === 91) {
      let depth = 0;
      let j = i;
      for (; j < n; j++) {
        const c = formula.charCodeAt(j);
        if (c === 91) depth++;
        else if (c === 93 && --depth === 0) break;
      }
      const seg = formula.slice(i, j + 1);
      pushLit(seg);
      lastCode = seg.charCodeAt(seg.length - 1);
      i = j + 1;
      continue;
    }
    if (code === 35) {
      ERR_Y.lastIndex = i;
      const m = ERR_Y.exec(formula);
      const token = m ? m[0] : "#";
      pushLit(token);
      lastCode = token.charCodeAt(token.length - 1);
      i += token.length;
      continue;
    }
    if (((code >= 48 && code <= 57) || code === 36) && !isPrevWordOrDot(lastCode)) {
      ROWS_Y.lastIndex = i;
      const m = ROWS_Y.exec(formula);
      if (m) {
        parts.push({
          kind: "rows",
          aAbs: Boolean(m[1]),
          aIdx: Number(m[2]) - 1,
          bAbs: Boolean(m[3]),
          bIdx: Number(m[4]) - 1,
        });
        lastCode = 48;
        i += m[0].length;
        continue;
      }
    }
    if (((code >= 48 && code <= 57) || code === 46) && !isPrevIdent(lastCode)) {
      NUM_Y.lastIndex = i;
      const m = NUM_Y.exec(formula);
      if (m) {
        pushLit(m[0]);
        lastCode = m[0].charCodeAt(m[0].length - 1);
        i += m[0].length;
        continue;
      }
    }
    if (isWordStart(code)) {
      WORD_Y.lastIndex = i;
      const m = WORD_Y.exec(formula) as RegExpExecArray;
      const word = m[0];
      let j = i + word.length;
      while (j < n && formula.charCodeAt(j) === 32) j++;
      const call = j < n && formula.charCodeAt(j) === 40;
      const nextCh = i + word.length < n ? formula.charAt(i + word.length) : "";
      if (call || nextCh === "!") {
        pushLit(word);
      } else {
        const ref = REF.exec(word);
        if (ref) {
          parts.push({
            kind: "cell",
            cAbs: Boolean(ref[1]),
            cIdx: colIndexOf((ref[2] as string).toUpperCase()),
            rAbs: Boolean(ref[3]),
            rIdx: Number(ref[4]) - 1,
          });
        } else {
          // A whole-column range (`A:C`): both sides are bare column letters around a colon.
          const only = COL_ONLY.exec(word);
          if (only && (nextCh === ":" || pendingColumn)) {
            pendingColumn = nextCh === ":";
            parts.push({
              kind: "col",
              cAbs: Boolean(only[1]),
              cIdx: colIndexOf((only[2] as string).toUpperCase()),
            });
          } else {
            pendingColumn = false;
            pushLit(word);
          }
        }
      }
      lastCode = word.charCodeAt(word.length - 1);
      i += word.length;
      continue;
    }
    pushLit(formula.charAt(i));
    lastCode = code;
    i++;
  }
  if (shiftCache.size >= SHIFT_CACHE_MAX) shiftCache.clear();
  shiftCache.set(formula, parts);
  return parts;
}

/**
 * A formula moved `dr` rows and `dc` columns, as Excel moves a shared formula to each cell of its range: relative
 * parts of references move, `$` parts stay; a reference moved off the sheet becomes `#REF!`.
 */
export function shiftA1(formula: string, dr: number, dc: number): string {
  if (dr === 0 && dc === 0) return formula;
  const parts = compileShift(formula);
  if (parts.length === 0 || (parts.length === 1 && typeof parts[0] === "string")) return formula;
  let out = "";
  for (const p of parts) {
    if (typeof p === "string") {
      out += p;
    } else if (p.kind === "cell") {
      const c = p.cAbs ? p.cIdx : p.cIdx + dc;
      const r = p.rAbs ? p.rIdx : p.rIdx + dr;
      out +=
        c < 0 || c >= MAX_A1_COLS || r < 0 || r >= MAX_A1_ROWS
          ? "#REF!"
          : `${p.cAbs ? "$" : ""}${fastColName(c)}${p.rAbs ? "$" : ""}${r + 1}`;
    } else if (p.kind === "col") {
      const c = p.cAbs ? p.cIdx : p.cIdx + dc;
      out += c < 0 || c >= MAX_A1_COLS ? "#REF!" : `${p.cAbs ? "$" : ""}${fastColName(c)}`;
    } else {
      const a = p.aAbs ? p.aIdx : p.aIdx + dr;
      const b = p.bAbs ? p.bIdx : p.bIdx + dr;
      out +=
        a < 0 || a >= MAX_A1_ROWS || b < 0 || b >= MAX_A1_ROWS
          ? "#REF!"
          : `${p.aAbs ? "$" : ""}${a + 1}:${p.bAbs ? "$" : ""}${b + 1}`;
    }
  }
  return out;
}
