/**
 * How a spreadsheet function is described (ADR 0196 §2) and the helpers the categories share: reading numbers the way
 * SUM does, arguments that take one value each, criteria (">=10", "maçã*") over ranges, and results that must be
 * finite.
 */
import type { SheetLocale } from "../../locale";
import type { CellError, CellValue } from "../../values";
import {
  type ArrValue,
  approxEqual,
  arrAt,
  type Criterion,
  deref,
  type Env,
  ERR,
  hasWildcards,
  isArr,
  isErr,
  isRef,
  MAX_ARRAY,
  makeArr,
  makeCriterion,
  type RefValue,
  spend,
  textToNumber,
  toBool,
  toNumber,
  toText,
  type Val,
} from "../runtime";
import type { Ast } from "../types";

export interface FnSpec {
  min: number;
  /** `VARIADIC` for Excel's up-to-255 arguments. */
  max: number;
  /**
   * Parameters that take one value: an array or a range there runs the function once per item and makes an array
   * (Excel's lifting, as in `=LEN(A1:A9)`). They arrive as plain values, with an error among them returned at once
   * unless `takesErrors`.
   */
  lift?: "all" | readonly number[];
  takesErrors?: boolean;
  /**
   * An empty argument (`=SEQUENCE(3,,5)`) arrives as `undefined`, the same as one left out, so it takes its default;
   * without this it arrives as an empty value (0, "" or FALSE), as Excel's older functions read it.
   */
  omit?: boolean;
  /** Arguments evaluated; an argument left out is `undefined`. */
  fn?: (args: Val[], env: Env) => Val;
  /** Arguments arrive unevaluated (IF, IFERROR, CHOOSE…), so only the branch taken runs. */
  lazy?: (args: readonly Ast[], env: Env) => Val;
  /** i18n keys, under `live.sheet.args`, of the arguments shown while typing. */
  args: readonly string[];
  /** How many of the last arguments repeat (1 for SUM's number, 2 for SUMIFS's range and criteria). */
  repeat?: number;
}

export const VARIADIC = 255;

/** A finite number, or `#NUM!`; never -0. */
export function num(n: number): CellValue {
  if (!Number.isFinite(n)) return ERR["#NUM!"];
  return n === 0 ? 0 : n;
}

export function numArg(v: Val | undefined, env: Env): number | CellError {
  if (v === undefined) return 0;
  const d = deref(v, env);
  return toNumber(isArr(d) ? (d.v[0] ?? null) : d, env.calc);
}

export function textArg(v: Val | undefined, env: Env): string | CellError {
  if (v === undefined) return "";
  const d = deref(v, env);
  return toText(isArr(d) ? (d.v[0] ?? null) : d, env.calc);
}

export function boolArg(v: Val | undefined, env: Env): boolean | CellError {
  if (v === undefined) return false;
  const d = deref(v, env);
  return toBool(isArr(d) ? (d.v[0] ?? null) : d);
}

/** An optional number: `fallback` when left out. */
export function optNum(v: Val | undefined, env: Env, fallback: number): number | CellError {
  return v === undefined ? fallback : numArg(v, env);
}

/** An optional boolean: `fallback` when left out. */
export function optBool(v: Val | undefined, env: Env, fallback: boolean): boolean | CellError {
  return v === undefined ? fallback : boolArg(v, env);
}

/** One value of an argument (a range's or array's top-left). */
export function oneOf(v: Val | undefined, env: Env): CellValue {
  if (v === undefined) return null;
  const d = deref(v, env);
  return isArr(d) ? (d.v[0] ?? null) : d;
}

/** A function of one number, lifted over arrays. */
export function math1(arg: string, f: (x: number) => number | CellError): FnSpec {
  return {
    min: 1,
    max: 1,
    lift: "all",
    args: [arg],
    fn: ([a], env) => {
      const x = numArg(a, env);
      if (isErr(x)) return x;
      const r = f(x);
      return isErr(r) ? r : num(r);
    },
  };
}

/** A function of numbers (optional ones default as given), lifted over arrays. */
export function mathN(
  args: readonly string[],
  min: number,
  defaults: readonly number[],
  f: (xs: number[]) => number | CellError,
): FnSpec {
  return {
    min,
    max: args.length,
    lift: "all",
    args,
    fn: (vals, env) => {
      const xs: number[] = [];
      for (let i = 0; i < args.length; i++) {
        if (i >= vals.length || vals[i] === undefined) {
          xs.push(defaults[i - min] ?? 0);
          continue;
        }
        const x = numArg(vals[i], env);
        if (isErr(x)) return x;
        xs.push(x);
      }
      const r = f(xs);
      return isErr(r) ? r : num(r);
    },
  };
}

/** Every value of an argument: a reference's or array's items (row by row), or the value itself. */
export function valuesOf(v: Val | undefined, env: Env): CellValue[] {
  if (v === undefined) return [];
  if (isRef(v)) {
    spend(env, (v.r2 - v.r1 + 1) * (v.c2 - v.c1 + 1));
    return env.host.range(v).v;
  }
  if (isArr(v)) return v.v;
  return [v];
}

/**
 * Numbers as SUM, AVERAGE and the statistics read them. In references and arrays only numbers count (with `a`, as
 * AVERAGEA does, TRUE is 1 and text 0); values typed as arguments are coerced (TRUE is 1, "3" is 3, other text is
 * `#VALUE!`). The first error stops it, unless `skipErrors`.
 */
export function numbersOf(
  args: readonly (Val | undefined)[],
  env: Env,
  opts?: { a?: boolean; skipErrors?: boolean },
): number[] | CellError {
  const out: number[] = [];
  for (const arg of args) {
    if (arg === undefined) continue;
    if (isRef(arg) || isArr(arg)) {
      for (const v of valuesOf(arg, env)) {
        if (typeof v === "number") out.push(v);
        else if (v === null) continue;
        else if (isErr(v)) {
          if (!opts?.skipErrors) return v;
        } else if (opts?.a) out.push(typeof v === "boolean" ? (v ? 1 : 0) : 0);
      }
      continue;
    }
    const v = arg as CellValue;
    if (typeof v === "number") out.push(v);
    else if (v === null) out.push(0);
    else if (typeof v === "boolean") out.push(v ? 1 : 0);
    else if (isErr(v)) {
      if (!opts?.skipErrors) return v;
    } else {
      const n = textToNumber(v, env.calc);
      if (n === null) {
        if (!opts?.skipErrors) return ERR["#VALUE!"];
      } else out.push(n);
    }
  }
  return out;
}

/** An array argument's numbers only (LARGE's array, PERCENTILE's array…): errors stop it, the rest is skipped. */
export function arrayNumbers(arg: Val | undefined, env: Env): number[] | CellError {
  if (arg === undefined) return [];
  if (!isRef(arg) && !isArr(arg)) {
    const n = numArg(arg, env);
    return isErr(n) ? n : [n];
  }
  const out: number[] = [];
  for (const v of valuesOf(arg, env)) {
    if (typeof v === "number") out.push(v);
    else if (isErr(v)) return v;
  }
  return out;
}

/** The dimensions of an argument (a reference, an array or one value). */
export function shapeOf(v: Val | undefined): { rows: number; cols: number } {
  if (v !== undefined && isRef(v)) return { rows: v.r2 - v.r1 + 1, cols: v.c2 - v.c1 + 1 };
  if (v !== undefined && isArr(v)) return { rows: v.rows, cols: v.cols };
  return { rows: 1, cols: 1 };
}

/** Values of an argument row by row with its shape. */
export function gridOf(v: Val | undefined, env: Env): ArrValue {
  if (v === undefined) return makeArr(1, 1, [null]);
  if (isArr(v)) return v;
  if (isRef(v)) {
    spend(env, (v.r2 - v.r1 + 1) * (v.c2 - v.c1 + 1));
    return env.host.range(v);
  }
  return makeArr(1, 1, [v]);
}

export function tooBig(rows: number, cols: number): boolean {
  return rows < 1 || cols < 1 || rows * cols > MAX_ARRAY;
}

/** Rounds to `digits` decimals (negative: tens, hundreds…), half away from zero, without binary noise (2.675 → 2.68). */
export function roundTo(x: number, digits: number, mode: "half" | "up" | "down" = "half"): number {
  const d = Math.trunc(digits);
  if (d > 15) return x;
  if (d < -308) return 0;
  const f = 10 ** Math.abs(d);
  const scaled = d >= 0 ? x * f : x / f;
  const clean = Number(Math.abs(scaled).toPrecision(15));
  let r: number;
  if (mode === "half") r = Math.floor(clean + 0.5);
  else if (mode === "up") r = Math.ceil(clean);
  else r = Math.floor(clean);
  const signed = scaled < 0 ? -r : r;
  const out = d >= 0 ? signed / f : signed * f;
  return out === 0 ? 0 : out;
}

/** Floor after removing binary noise, as INT and TRUNC see their argument. */
export function cleanFloor(x: number): number {
  return Math.floor(Number(x.toPrecision(15)));
}

/** Truncation toward zero after removing binary noise. */
export function cleanTrunc(x: number): number {
  return Math.trunc(Number(x.toPrecision(15)));
}

/** A criteria range's values with its shape; a range resized from its top-left to `shape` when given (SUMIF's sum). */
export function criteriaGrid(v: Val | undefined, env: Env, shape?: { rows: number; cols: number }): ArrValue {
  if (shape && v !== undefined && isRef(v)) {
    const ref: RefValue = {
      k: "ref",
      sheet: v.sheet,
      r1: v.r1,
      c1: v.c1,
      r2: v.r1 + shape.rows - 1,
      c2: v.c1 + shape.cols - 1,
    };
    return gridOf(ref, env);
  }
  return gridOf(v, env);
}

/** Smallest index `i` in `[0, a.length]` with `a[i] >= target`. */
export function lowerBound(a: ArrayLike<number>, target: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((a[mid] as number) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Smallest index `i` in `[0, a.length]` with `a[i] > target`. */
export function upperBound(a: ArrayLike<number>, target: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((a[mid] as number) <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

type ParsedCriterion =
  | { k: "zero" }
  | { k: "num"; v: number }
  | { k: "bool"; v: boolean }
  | { k: "str"; lower: string }
  | { k: "null" }
  | { k: "blank" }
  | { k: "never" }
  | { k: "cmp"; op: "<" | "<=" | ">" | ">="; v: number }
  | { k: "scan" };

export interface CompiledCriterion {
  test: Criterion;
  spec: ParsedCriterion;
}

export interface CriteriaPair {
  range: ArrValue;
  crit: CompiledCriterion;
}

interface CriteriaIndex {
  strMap: Map<string, number[]>;
  eqNumVals: Float64Array;
  eqNumOff: Int32Array;
  eqNumPos: Int32Array;
  zeroNums: number[];
  truePos: number[];
  falsePos: number[];
  nullPos: number[];
  blankPos: number[];
  pureNumVals: Float64Array | null;
  pureNumPos: Int32Array | null;
}

const EMPTY_I32 = new Int32Array(0);
const EMPTY_F64 = new Float64Array(0);
const seenCriteria = new WeakSet<ArrValue>();
const criteriaCache = new WeakMap<ArrValue, Map<string, CriteriaIndex>>();

function localeKey(calc: SheetLocale): string {
  return `${calc.decimal}|${calc.group}|${calc.currency}|${calc.dateOrder}`;
}

function buildCriteriaIndex(arr: ArrValue, calc: SheetLocale): CriteriaIndex {
  const strMap = new Map<string, number[]>();
  const eqNumMap = new Map<number, number[]>();
  const parsedStr = new Map<string, number | null>();
  const zeroNums: number[] = [];
  const truePos: number[] = [];
  const falsePos: number[] = [];
  const nullPos: number[] = [];
  const blankPos: number[] = [];
  const items = arr.v;
  let totalEq = 0;
  const addEqNum = (n: number, pos: number) => {
    const key = n === 0 ? 0 : n;
    let list = eqNumMap.get(key);
    if (!list) {
      list = [];
      eqNumMap.set(key, list);
    }
    list.push(pos);
    totalEq++;
  };
  for (let i = 0; i < items.length; i++) {
    const v = items[i];
    if (v === null) {
      nullPos.push(i);
      blankPos.push(i);
    } else if (typeof v === "number") {
      if (v === 0) zeroNums.push(i);
      addEqNum(v, i);
    } else if (typeof v === "string") {
      if (v === "") blankPos.push(i);
      const lower = v.toLowerCase();
      let list = strMap.get(lower);
      if (!list) {
        list = [];
        strMap.set(lower, list);
      }
      list.push(i);
      let n = parsedStr.get(v);
      if (n === undefined) {
        n = textToNumber(v, calc);
        parsedStr.set(v, n);
      }
      if (n !== null) addEqNum(n, i);
    } else if (typeof v === "boolean") {
      if (v) truePos.push(i);
      else falsePos.push(i);
    }
  }
  const distinct = eqNumMap.size;
  const eqNumVals = distinct > 0 ? new Float64Array(distinct) : EMPTY_F64;
  let k = 0;
  for (const key of eqNumMap.keys()) eqNumVals[k++] = key;
  eqNumVals.sort();
  const eqNumOff = new Int32Array(distinct + 1);
  const eqNumPos = totalEq > 0 ? new Int32Array(totalEq) : EMPTY_I32;
  let off = 0;
  for (let i = 0; i < distinct; i++) {
    eqNumOff[i] = off;
    const list = eqNumMap.get(eqNumVals[i] as number) as number[];
    for (let j = 0; j < list.length; j++) eqNumPos[off++] = list[j] as number;
  }
  eqNumOff[distinct] = off;
  return {
    strMap,
    eqNumVals,
    eqNumOff,
    eqNumPos,
    zeroNums,
    truePos,
    falsePos,
    nullPos,
    blankPos,
    pureNumVals: null,
    pureNumPos: null,
  };
}

/** Lazy 2nd-hit criteria index keyed by locale, so 1-shot criteria ranges pay zero index cost. */
function getCriteriaIndex(arr: ArrValue, calc: SheetLocale): CriteriaIndex | null {
  let byLocale = criteriaCache.get(arr);
  if (byLocale) {
    const key = localeKey(calc);
    let idx = byLocale.get(key);
    if (!idx) {
      idx = buildCriteriaIndex(arr, calc);
      byLocale.set(key, idx);
    }
    return idx;
  }
  if (!seenCriteria.has(arr)) {
    seenCriteria.add(arr);
    return null;
  }
  const idx = buildCriteriaIndex(arr, calc);
  byLocale = new Map([[localeKey(calc), idx]]);
  criteriaCache.set(arr, byLocale);
  return idx;
}

function queryEqNum(idx: CriteriaIndex, target: number): readonly number[] | Int32Array {
  const vals = idx.eqNumVals;
  const m = vals.length;
  if (m === 0) return EMPTY_I32;
  const delta = Math.abs(target) * 2 ** -47;
  const hiBound = target + delta;
  let i = lowerBound(vals, target - delta);
  let firstStart = -1;
  let firstEnd = -1;
  let merged: number[] | null = null;
  while (i < m) {
    const v = vals[i] as number;
    if (v > hiBound) break;
    if (approxEqual(target, v)) {
      const start = idx.eqNumOff[i] as number;
      const end = idx.eqNumOff[i + 1] as number;
      if (firstStart < 0) {
        firstStart = start;
        firstEnd = end;
      } else {
        if (!merged) {
          merged = [];
          for (let k = firstStart; k < firstEnd; k++) merged.push(idx.eqNumPos[k] as number);
        }
        for (let k = start; k < end; k++) merged.push(idx.eqNumPos[k] as number);
      }
    }
    i++;
  }
  if (firstStart < 0) return EMPTY_I32;
  if (merged) {
    merged.sort((a, b) => a - b);
    return merged;
  }
  return idx.eqNumPos.subarray(firstStart, firstEnd);
}

function ensurePureNums(arr: ArrValue, idx: CriteriaIndex): { vals: Float64Array; pos: Int32Array } {
  if (idx.pureNumVals && idx.pureNumPos) return { vals: idx.pureNumVals, pos: idx.pureNumPos };
  const rawVals: number[] = [];
  const rawPos: number[] = [];
  for (let i = 0; i < arr.v.length; i++) {
    const v = arr.v[i];
    if (typeof v === "number") {
      rawVals.push(v === 0 ? 0 : v);
      rawPos.push(i);
    }
  }
  const m = rawVals.length;
  if (m === 0) {
    idx.pureNumVals = EMPTY_F64;
    idx.pureNumPos = EMPTY_I32;
    return { vals: EMPTY_F64, pos: EMPTY_I32 };
  }
  const order = new Array<number>(m);
  for (let i = 0; i < m; i++) order[i] = i;
  order.sort((a, b) => (rawVals[a] as number) - (rawVals[b] as number) || a - b);
  const vals = new Float64Array(m);
  const pos = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const k = order[i] as number;
    vals[i] = rawVals[k] as number;
    pos[i] = rawPos[k] as number;
  }
  idx.pureNumVals = vals;
  idx.pureNumPos = pos;
  return { vals, pos };
}

function queryCmpSlice(
  arr: ArrValue,
  idx: CriteriaIndex,
  op: "<" | "<=" | ">" | ">=",
  target: number,
): { pos: Int32Array; start: number; end: number } {
  const { vals, pos } = ensurePureNums(arr, idx);
  const m = vals.length;
  if (m === 0) return { pos, start: 0, end: 0 };
  const delta = Math.abs(target) * 2 ** -47;
  if (op === "<" || op === ">=") {
    let cut = lowerBound(vals, target - delta);
    while (cut < m && (vals[cut] as number) < target && !approxEqual(vals[cut] as number, target)) cut++;
    return op === "<" ? { pos, start: 0, end: cut } : { pos, start: cut, end: m };
  }
  let cut = upperBound(vals, target);
  const hiBound = target + delta;
  while (cut < m && (vals[cut] as number) <= hiBound && approxEqual(vals[cut] as number, target)) cut++;
  return op === "<=" ? { pos, start: 0, end: cut } : { pos, start: cut, end: m };
}

function queryEqSpec(
  idx: CriteriaIndex,
  spec: Exclude<ParsedCriterion, { k: "cmp" } | { k: "scan" } | { k: "never" }>,
): readonly number[] | Int32Array {
  switch (spec.k) {
    case "zero":
      return idx.zeroNums;
    case "num":
      return queryEqNum(idx, spec.v);
    case "bool":
      return spec.v ? idx.truePos : idx.falsePos;
    case "str":
      return idx.strMap.get(spec.lower) ?? EMPTY_I32;
    case "null":
      return idx.nullPos;
    case "blank":
      return idx.blankPos;
  }
}

function compileCriterion(c: CellValue, calc: SheetLocale): CompiledCriterion {
  if (c === null) return { test: (v) => typeof v === "number" && v === 0, spec: { k: "zero" } };
  if (typeof c === "number") {
    const numVal = c === 0 ? 0 : c;
    return {
      test: (v) => {
        if (typeof v === "number") return approxEqual(v, numVal);
        if (typeof v === "string") {
          const n = textToNumber(v, calc);
          return n !== null && approxEqual(n, numVal);
        }
        return false;
      },
      spec: { k: "num", v: numVal },
    };
  }
  if (typeof c === "boolean") return { test: (v) => v === c, spec: { k: "bool", v: c } };
  if (isErr(c)) return { test: makeCriterion(c, calc), spec: { k: "scan" } };
  const m = /^(<=|>=|<>|=|<|>)?([\s\S]*)$/.exec(c) as RegExpExecArray;
  const op = m[1] ?? "=";
  const rest = m[2] as string;
  if (rest === "") {
    if (op === "=") {
      return m[1]
        ? { test: (v) => v === null, spec: { k: "null" } }
        : { test: (v) => v === null || v === "", spec: { k: "blank" } };
    }
    if (op === "<>") return { test: (v) => v !== null && v !== "", spec: { k: "scan" } };
    return { test: () => false, spec: { k: "never" } };
  }
  if (op === "<>") return { test: makeCriterion(c, calc), spec: { k: "scan" } };
  const numVal = textToNumber(rest, calc);
  if (op === "=") {
    if (numVal !== null) {
      const target = numVal === 0 ? 0 : numVal;
      return {
        test: (v) => {
          if (typeof v === "number") return approxEqual(v, target);
          if (typeof v === "string") {
            const n = textToNumber(v, calc);
            return n !== null && approxEqual(n, target);
          }
          return false;
        },
        spec: { k: "num", v: target },
      };
    }
    const upper = rest.trim().toUpperCase();
    if (upper === "TRUE" || upper === "VERDADEIRO") return { test: (v) => v === true, spec: { k: "bool", v: true } };
    if (upper === "FALSE" || upper === "FALSO") return { test: (v) => v === false, spec: { k: "bool", v: false } };
    if (upper.startsWith("#") || hasWildcards(rest)) return { test: makeCriterion(c, calc), spec: { k: "scan" } };
    const lower = rest.toLowerCase();
    return { test: (v) => typeof v === "string" && v.toLowerCase() === lower, spec: { k: "str", lower } };
  }
  if (numVal !== null) {
    const target = numVal === 0 ? 0 : numVal;
    const cmpOp = op as "<" | "<=" | ">" | ">=";
    return {
      test: (v) => {
        if (typeof v !== "number") return false;
        const cmp = approxEqual(v, target) ? 0 : v < target ? -1 : 1;
        return cmpOp === "<" ? cmp < 0 : cmpOp === ">" ? cmp > 0 : cmpOp === "<=" ? cmp <= 0 : cmp >= 0;
      },
      spec: { k: "cmp", op: cmpOp, v: target },
    };
  }
  return { test: makeCriterion(c, calc), spec: { k: "scan" } };
}

/**
 * The positions (row-major, in the first range's shape) where every (range, criterion) pair holds, for SUMIFS,
 * AVERAGEIFS, MINIFS, MAXIFS and the rest; `#VALUE!` when the ranges differ in shape.
 */
export function matchPositions(pairs: readonly CriteriaPair[], env: Env): readonly number[] | Int32Array | CellError {
  const first = pairs[0];
  if (!first) return EMPTY_I32;
  const { rows, cols } = first.range;
  for (const p of pairs) if (p.range.rows !== rows || p.range.cols !== cols) return ERR["#VALUE!"];
  const n = rows * cols;
  spend(env, n * pairs.length);
  for (const p of pairs) if (p.crit.spec.k === "never") return EMPTY_I32;
  let bestPair = -1;
  let bestList: readonly number[] | Int32Array | null = null;
  let bestCmp: { pos: Int32Array; start: number; end: number } | null = null;
  let bestCount = n + 1;
  for (let j = 0; j < pairs.length; j++) {
    const p = pairs[j] as CriteriaPair;
    const spec = p.crit.spec;
    if (spec.k === "scan" || spec.k === "never") continue;
    const idx = getCriteriaIndex(p.range, env.calc);
    if (!idx) continue;
    if (spec.k === "cmp") {
      const slice = queryCmpSlice(p.range, idx, spec.op, spec.v);
      const c = slice.end - slice.start;
      if (c === 0) return EMPTY_I32;
      if (c < bestCount && c <= n >>> 2) {
        bestCount = c;
        bestPair = j;
        bestList = null;
        bestCmp = slice;
      }
      continue;
    }
    const list = queryEqSpec(idx, spec);
    if (list.length === 0) return EMPTY_I32;
    if (list.length < bestCount) {
      bestCount = list.length;
      bestPair = j;
      bestList = list;
      bestCmp = null;
    }
  }
  if (bestPair >= 0) {
    let candidates: readonly number[] | Int32Array;
    if (bestList !== null) {
      candidates = bestList;
    } else {
      const slice = bestCmp as { pos: Int32Array; start: number; end: number };
      const sorted = new Int32Array(bestCount);
      for (let k = 0; k < bestCount; k++) sorted[k] = slice.pos[slice.start + k] as number;
      sorted.sort();
      candidates = sorted;
    }
    if (pairs.length === 1) return candidates;
    const out: number[] = [];
    for (let k = 0; k < candidates.length; k++) {
      const i = candidates[k] as number;
      let ok = true;
      for (let j = 0; j < pairs.length; j++) {
        if (j === bestPair) continue;
        const p = pairs[j] as CriteriaPair;
        if (!p.crit.test(p.range.v[i] as CellValue)) {
          ok = false;
          break;
        }
      }
      if (ok) out.push(i);
    }
    return out;
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    let ok = true;
    for (const p of pairs) {
      if (!p.crit.test(p.range.v[i] as CellValue)) {
        ok = false;
        break;
      }
    }
    if (ok) out.push(i);
  }
  return out;
}

/** Count of positions where every (range, criterion) pair holds, for COUNTIF and COUNTIFS. */
export function countMatches(pairs: readonly CriteriaPair[], env: Env): number | CellError {
  const first = pairs[0];
  if (!first) return 0;
  const { rows, cols } = first.range;
  for (const p of pairs) if (p.range.rows !== rows || p.range.cols !== cols) return ERR["#VALUE!"];
  const n = rows * cols;
  spend(env, n * pairs.length);
  for (const p of pairs) if (p.crit.spec.k === "never") return 0;
  let bestPair = -1;
  let bestList: readonly number[] | Int32Array | null = null;
  let bestCmp: { pos: Int32Array; start: number; end: number } | null = null;
  let bestCount = n + 1;
  for (let j = 0; j < pairs.length; j++) {
    const p = pairs[j] as CriteriaPair;
    const spec = p.crit.spec;
    if (spec.k === "scan" || spec.k === "never") continue;
    const idx = getCriteriaIndex(p.range, env.calc);
    if (!idx) continue;
    if (spec.k === "cmp") {
      const slice = queryCmpSlice(p.range, idx, spec.op, spec.v);
      const c = slice.end - slice.start;
      if (c === 0) return 0;
      if (pairs.length === 1) return c;
      if (c < bestCount) {
        bestCount = c;
        bestPair = j;
        bestList = null;
        bestCmp = slice;
      }
      continue;
    }
    const list = queryEqSpec(idx, spec);
    if (list.length === 0) return 0;
    if (pairs.length === 1) return list.length;
    if (list.length < bestCount) {
      bestCount = list.length;
      bestPair = j;
      bestList = list;
      bestCmp = null;
    }
  }
  if (bestPair >= 0) {
    let total = 0;
    if (bestList !== null) {
      for (let k = 0; k < bestList.length; k++) {
        const i = bestList[k] as number;
        let ok = true;
        for (let j = 0; j < pairs.length; j++) {
          if (j === bestPair) continue;
          const p = pairs[j] as CriteriaPair;
          if (!p.crit.test(p.range.v[i] as CellValue)) {
            ok = false;
            break;
          }
        }
        if (ok) total++;
      }
    } else {
      const slice = bestCmp as { pos: Int32Array; start: number; end: number };
      for (let k = slice.start; k < slice.end; k++) {
        const i = slice.pos[k] as number;
        let ok = true;
        for (let j = 0; j < pairs.length; j++) {
          if (j === bestPair) continue;
          const p = pairs[j] as CriteriaPair;
          if (!p.crit.test(p.range.v[i] as CellValue)) {
            ok = false;
            break;
          }
        }
        if (ok) total++;
      }
    }
    return total;
  }
  let total = 0;
  for (let i = 0; i < n; i++) {
    let ok = true;
    for (const p of pairs) {
      if (!p.crit.test(p.range.v[i] as CellValue)) {
        ok = false;
        break;
      }
    }
    if (ok) total++;
  }
  return total;
}

/**
 * Runs `f` once per criterion, or once per item when criteria are arrays or ranges (`=COUNTIF(A:A,C1:C3)` is three
 * counts), broadcasting them together.
 */
export function perCriteria(
  criteria: readonly (Val | undefined)[],
  env: Env,
  f: (crits: CompiledCriterion[]) => CellValue,
): Val {
  const vals = criteria.map((c) => (c === undefined ? null : deref(c, env)));
  let rows = 1;
  let cols = 1;
  let any = false;
  for (const v of vals) {
    if (isArr(v)) {
      any = true;
      rows = Math.max(rows, v.rows);
      cols = Math.max(cols, v.cols);
    }
  }
  if (!any) return f(vals.map((v) => compileCriterion(v as CellValue, env.calc)));
  if (rows * cols > MAX_ARRAY) return ERR["#NUM!"];
  const out: CellValue[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      out.push(f(vals.map((v) => compileCriterion(isArr(v) ? arrAt(v, r, c) : (v as CellValue), env.calc))));
    }
  }
  return makeArr(rows, cols, out);
}

/** The first error among values, if any. */
export function firstError(values: readonly CellValue[]): CellError | null {
  for (const v of values) if (isErr(v)) return v;
  return null;
}
