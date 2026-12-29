/**
 * Statistics (ADR 0196 §2), counting the way Excel does: in ranges only numbers count (the "A" variants also count
 * TRUE as 1 and text as 0), values typed as arguments are coerced, the *IF and *IFS functions read criteria, and the
 * sample measures need two numbers (`#DIV/0!` otherwise).
 */
import type { CellError, CellValue } from "../../values";
import { type Env, ERR, isArr, isErr, isRef, makeArr, textToNumber, type Val } from "../runtime";
import {
  arrayNumbers,
  byValues,
  cleanTrunc,
  conditional,
  type FnSpec,
  gridOf,
  num,
  numArg,
  numbersOf,
  oneOf,
  optNum,
  VARIADIC,
  valuesOf,
} from "./spec";

const VALUES = ["value1", "value2"] as const;
const NUMBERS = ["number1", "number2"] as const;

function sum(xs: readonly number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s;
}

function mean(xs: readonly number[]): number {
  return sum(xs) / xs.length;
}

/** Sum of squared deviations from the mean, in two passes for accuracy. */
function devsq(xs: readonly number[]): number {
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) * (x - m);
  return s;
}

function variance(xs: readonly number[], sample: boolean): CellValue {
  const n = xs.length;
  if (n === 0 || (sample && n < 2)) return ERR["#DIV/0!"];
  return num(devsq(xs) / (sample ? n - 1 : n));
}

function stdev(xs: readonly number[], sample: boolean): CellValue {
  const v = variance(xs, sample);
  return typeof v === "number" ? num(Math.sqrt(v)) : v;
}

const sorted = byValues((xs: readonly number[]) => [...xs].sort((a, b) => a - b));

/** First qualifying rank. RANK rounds every comparison to 15 digits, PERCENTRANK uses the raw values. */
function boundary(xs: readonly number[], qualifies: (value: number) => boolean) {
  let lo = 0,
    hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (qualifies(xs[mid] as number)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function median(xs: readonly number[]): CellValue {
  if (xs.length === 0) return ERR["#NUM!"];
  const s = sorted(xs);
  const mid = s.length >> 1;
  const b = s[mid] as number;
  if (s.length % 2) return num(b);
  const a = s[mid - 1] as number;
  return num(Number.isFinite(a + b) ? (a + b) / 2 : a / 2 + b / 2);
}

function mode(xs: readonly number[]): CellValue {
  const counts = new Map<number, number>();
  let best: number | null = null;
  let bestCount = 1;
  for (const x of xs) {
    const c = (counts.get(x) ?? 0) + 1;
    counts.set(x, c);
  }
  // The first value, in the data's order, among the most frequent ones.
  for (const x of xs) {
    const c = counts.get(x) ?? 0;
    if (c > bestCount) {
      best = x;
      bestCount = c;
    }
  }
  return best === null ? ERR["#N/A"] : best;
}

function quantile(xs: readonly number[], k: number, exclusive: boolean): CellValue {
  const n = xs.length;
  const pos = exclusive ? k * (n + 1) - 1 : k * (n - 1);
  if (!n || k < 0 || k > 1 || pos < 0 || pos > n - 1) return ERR["#NUM!"];
  const s = sorted(xs);
  const lo = Math.floor(pos);
  const frac = pos - lo;
  const a = s[lo] as number;
  if (!frac) return num(a);
  const b = s[lo + 1] as number;
  // Opposite signs can overflow the difference while the interpolated result is finite.
  return num(Number.isFinite(b - a) ? a + frac * (b - a) : (1 - frac) * a + frac * b);
}

function count(args: readonly (Val | undefined)[], env: Env): number {
  let n = 0;
  for (const a of args) {
    if (a === undefined) continue;
    if (isRef(a) || isArr(a)) {
      for (const v of valuesOf(a, env)) if (typeof v === "number") n++;
      continue;
    }
    const v = a as CellValue;
    if (typeof v === "number" || typeof v === "boolean") n++;
    else if (typeof v === "string" && textToNumber(v, env.calc) !== null) n++;
  }
  return n;
}

function counta(args: readonly (Val | undefined)[], env: Env): number {
  let n = 0;
  for (const a of args) {
    if (a === undefined) continue;
    if (isRef(a) || isArr(a)) {
      for (const v of valuesOf(a, env)) if (v !== null) n++;
      continue;
    }
    n++;
  }
  return n;
}

function numbersSpec(f: (xs: readonly number[]) => CellValue, opts?: { a?: boolean }): FnSpec {
  return {
    min: 1,
    max: VARIADIC,
    args: opts?.a ? VALUES : NUMBERS,
    repeat: 1,
    fn: (args, env) => {
      const xs = args.length === 1 && !opts?.a ? arrayNumbers(args[0], env) : numbersOf(args, env, opts);
      return isErr(xs) ? xs : f(xs);
    },
  };
}

/** Number pairs of two equally sized arguments where both items are numbers; `#N/A` when the sizes differ. */
function pairs(ys: Val | undefined, xs: Val | undefined, env: Env): { y: number[]; x: number[] } | CellError {
  const gy = gridOf(ys, env);
  const gx = gridOf(xs, env);
  if (gy.v.length !== gx.v.length) return ERR["#N/A"];
  const y: number[] = [];
  const x: number[] = [];
  for (let i = 0; i < gy.v.length; i++) {
    const a = gy.v[i] as CellValue;
    const b = gx.v[i] as CellValue;
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if (typeof a === "number" && typeof b === "number") {
      y.push(a);
      x.push(b);
    }
  }
  return { y, x };
}

interface Fit {
  slope: number;
  intercept: number;
  r: number | null;
}

function fit(p: { y: number[]; x: number[] }): Fit | CellError {
  const n = p.x.length;
  if (n === 0) return ERR["#DIV/0!"];
  const mx = mean(p.x);
  const my = mean(p.y);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (p.x[i] as number) - mx;
    const dy = (p.y[i] as number) - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0) return ERR["#DIV/0!"];
  const slope = sxy / sxx;
  return { slope, intercept: my - slope * mx, r: syy === 0 ? null : sxy / Math.sqrt(sxx * syy) };
}

function covariance(p: { y: number[]; x: number[] }, sample: boolean): CellValue {
  const n = p.x.length;
  if (n === 0 || (sample && n < 2)) return ERR["#DIV/0!"];
  const mx = mean(p.x);
  const my = mean(p.y);
  let s = 0;
  for (let i = 0; i < n; i++) s += ((p.x[i] as number) - mx) * ((p.y[i] as number) - my);
  return num(s / (sample ? n - 1 : n));
}

function correl(ys: Val | undefined, xs: Val | undefined, env: Env): CellValue {
  const p = pairs(ys, xs, env);
  if (isErr(p)) return p;
  if (p.x.length < 2) return ERR["#DIV/0!"];
  const f = fit(p);
  if (isErr(f)) return f;
  return f.r === null ? ERR["#DIV/0!"] : num(f.r);
}

function largeSmall(large: boolean): FnSpec {
  return {
    min: 2,
    max: 2,
    lift: [1],
    args: ["array", "k"],
    fn: ([array, kArg], env) => {
      const xs = arrayNumbers(array, env);
      if (isErr(xs)) return xs;
      const kv = numArg(kArg, env);
      if (isErr(kv)) return kv;
      const k = Math.ceil(Number(kv.toPrecision(15)));
      if (k < 1 || k > xs.length) return ERR["#NUM!"];
      const s = sorted(xs);
      return (large ? s[s.length - k] : s[k - 1]) as number;
    },
  };
}

function rank(avg: boolean): FnSpec {
  return {
    min: 2,
    max: 3,
    lift: [0],
    args: ["number", "ref", "order"],
    fn: ([numberArg, ref, orderArg], env) => {
      const x = numArg(numberArg, env);
      if (isErr(x)) return x;
      const xs = arrayNumbers(ref, env);
      if (isErr(xs)) return xs;
      const order = optNum(orderArg, env, 0);
      if (isErr(order)) return order;
      const target = Number(x.toPrecision(15));
      const s = sorted(xs);
      const lo = boundary(s, (v) => Number(v.toPrecision(15)) >= target);
      const hi = boundary(s, (v) => Number(v.toPrecision(15)) > target);
      if (lo === hi) return ERR["#N/A"];
      const before = order === 0 ? s.length - hi : lo;
      return avg ? before + (hi - lo + 1) / 2 : before + 1;
    },
  };
}

function percentile(exc: boolean, quartile = false): FnSpec {
  return {
    min: 2,
    max: 2,
    lift: [1],
    args: ["array", quartile ? "quart" : "k"],
    fn: ([array, k], env) => {
      const xs = arrayNumbers(array, env);
      if (isErr(xs)) return xs;
      const kv = numArg(k, env);
      if (isErr(kv)) return kv;
      return quantile(xs, quartile ? cleanTrunc(kv) / 4 : kv, exc);
    },
  };
}

function percentRank(): FnSpec {
  return {
    min: 2,
    max: 3,
    lift: [1, 2],
    args: ["array", "x", "significance"],
    fn: ([array, xArg, sigArg], env) => {
      const xs = arrayNumbers(array, env);
      if (isErr(xs)) return xs;
      const x = numArg(xArg, env);
      if (isErr(x)) return x;
      const sig = optNum(sigArg, env, 3);
      if (isErr(sig)) return sig;
      const digits = cleanTrunc(sig);
      if (digits < 1) return ERR["#NUM!"];
      if (xs.length === 0) return ERR["#NUM!"];
      const s = sorted(xs);
      const n = s.length;
      if (x < (s[0] as number) || x > (s[n - 1] as number)) return ERR["#N/A"];
      if (n === 1) return 1;
      const below = boundary(s, (v) => v >= x);
      let r: number;
      if (below < n && s[below] === x) r = below / (n - 1);
      else {
        const lo = s[below - 1] as number;
        const hi = s[below] as number;
        // The interval can overflow even when both endpoints and the result are finite.
        const fraction = Number.isFinite(hi - lo) ? (x - lo) / (hi - lo) : (x / 2 - lo / 2) / (hi / 2 - lo / 2);
        r = (below - 1 + fraction) / (n - 1);
      }
      const f = 10 ** digits;
      if (!Number.isFinite(f)) return r;
      return Math.floor(Number((r * f).toPrecision(15))) / f;
    },
  };
}

function average(xs: readonly number[]) {
  return xs.length === 0 ? ERR["#DIV/0!"] : num(mean(xs));
}

/** SUBTOTAL's codes (1–11, and 101–111 that also skip hidden rows, which a live sheet doesn't have). */
const SUBTOTALS: Record<number, (xs: number[]) => CellValue> = {
  1: average,
  4: (xs) => minMax(xs, true),
  5: (xs) => minMax(xs, false),
  6: (xs) => (xs.length === 0 ? 0 : num(xs.reduce((p, x) => p * x, 1))),
  7: (xs) => stdev(xs, true),
  8: (xs) => stdev(xs, false),
  9: (xs) => num(sum(xs)),
  10: (xs) => variance(xs, true),
  11: (xs) => variance(xs, false),
};

/** A reference's values with the cells that are themselves subtotals left out, so totals don't count twice. */
function withoutSubtotals(v: Val | undefined, env: Env): Val | undefined {
  if (v === undefined || !isRef(v)) return v;
  const grid = gridOf(v, env);
  const out = grid.v.slice();
  let i = 0;
  for (let r = v.r1; r <= v.r2; r++) {
    for (let c = v.c1; c <= v.c2; c++, i++) {
      const f = env.host.formula(v.sheet, r, c);
      if (f !== undefined && /(^|[^A-Z0-9_.])(SUBTOTAL|AGGREGATE)\(/i.test(f)) out[i] = null;
    }
  }
  return makeArr(grid.rows, grid.cols, out);
}

function minMax(xs: readonly number[], max: boolean): number {
  if (xs.length === 0) return 0;
  let m = xs[0] as number;
  for (const x of xs) if (max ? x > m : x < m) m = x;
  return m;
}

export const STATS: Record<string, FnSpec> = {
  AVERAGE: numbersSpec(average),
  AVERAGEA: numbersSpec(average, { a: true }),
  AVERAGEIF: conditional("average"),
  AVERAGEIFS: conditional("average", true),
  MINIFS: conditional("min", true),
  MAXIFS: conditional("max", true),
  COUNT: { min: 1, max: VARIADIC, args: VALUES, repeat: 1, fn: (args, env) => count(args, env) },
  COUNTA: { min: 1, max: VARIADIC, args: VALUES, repeat: 1, fn: (args, env) => counta(args, env) },
  COUNTBLANK: {
    min: 1,
    max: 1,
    args: ["range"],
    fn: ([range], env) => {
      if (range !== undefined && !isRef(range) && !isArr(range)) return ERR["#VALUE!"];
      let n = 0;
      for (const v of valuesOf(range, env)) if (v === null || v === "") n++;
      return n;
    },
  },
  COUNTIF: conditional("count"),
  COUNTIFS: conditional("count", true),
  MIN: numbersSpec((xs) => minMax(xs, false)),
  MAX: numbersSpec((xs) => minMax(xs, true)),
  MINA: numbersSpec((xs) => minMax(xs, false), { a: true }),
  MAXA: numbersSpec((xs) => minMax(xs, true), { a: true }),
  MEDIAN: numbersSpec(median),
  MODE: numbersSpec(mode),
  "MODE.SNGL": numbersSpec(mode),
  STDEV: numbersSpec((xs) => stdev(xs, true)),
  "STDEV.S": numbersSpec((xs) => stdev(xs, true)),
  "STDEV.P": numbersSpec((xs) => stdev(xs, false)),
  STDEVP: numbersSpec((xs) => stdev(xs, false)),
  STDEVA: numbersSpec((xs) => stdev(xs, true), { a: true }),
  VAR: numbersSpec((xs) => variance(xs, true)),
  "VAR.S": numbersSpec((xs) => variance(xs, true)),
  "VAR.P": numbersSpec((xs) => variance(xs, false)),
  VARP: numbersSpec((xs) => variance(xs, false)),
  VARA: numbersSpec((xs) => variance(xs, true), { a: true }),
  DEVSQ: numbersSpec((xs) => (xs.length === 0 ? ERR["#NUM!"] : num(devsq(xs)))),
  AVEDEV: numbersSpec((xs) => {
    if (xs.length === 0) return ERR["#NUM!"];
    const m = mean(xs);
    let s = 0;
    for (const x of xs) s += Math.abs(x - m);
    return num(s / xs.length);
  }),
  GEOMEAN: numbersSpec((xs) => {
    if (xs.length === 0 || xs.some((x) => x <= 0)) return ERR["#NUM!"];
    let s = 0;
    for (const x of xs) s += Math.log(x);
    return num(Math.exp(s / xs.length));
  }),
  HARMEAN: numbersSpec((xs) => {
    if (xs.length === 0 || xs.some((x) => x <= 0)) return ERR["#NUM!"];
    let s = 0;
    for (const x of xs) s += 1 / x;
    return num(xs.length / s);
  }),
  TRIMMEAN: {
    min: 2,
    max: 2,
    args: ["array", "percent"],
    fn: ([array, p], env) => {
      const xs = arrayNumbers(array, env);
      if (isErr(xs)) return xs;
      const pct = numArg(p, env);
      if (isErr(pct)) return pct;
      if (pct < 0 || pct >= 1 || xs.length === 0) return ERR["#NUM!"];
      const cut = Math.floor((xs.length * pct) / 2);
      const kept = sorted(xs).slice(cut, xs.length - cut);
      return kept.length === 0 ? ERR["#NUM!"] : num(mean(kept));
    },
  },
  STANDARDIZE: {
    min: 3,
    max: 3,
    lift: "all",
    args: ["x", "mean", "standard_dev"],
    fn: ([x, m, sd], env) => {
      const a = numArg(x, env);
      if (isErr(a)) return a;
      const b = numArg(m, env);
      if (isErr(b)) return b;
      const c = numArg(sd, env);
      if (isErr(c)) return c;
      return c <= 0 ? ERR["#NUM!"] : num((a - b) / c);
    },
  },
  LARGE: largeSmall(true),
  SMALL: largeSmall(false),
  RANK: rank(false),
  "RANK.EQ": rank(false),
  "RANK.AVG": rank(true),
  PERCENTILE: percentile(false),
  "PERCENTILE.INC": percentile(false),
  "PERCENTILE.EXC": percentile(true),
  QUARTILE: percentile(false, true),
  "QUARTILE.INC": percentile(false, true),
  "QUARTILE.EXC": percentile(true, true),
  PERCENTRANK: percentRank(),
  "PERCENTRANK.INC": percentRank(),
  CORREL: { min: 2, max: 2, args: ["array1", "array2"], fn: ([a, b], env) => correl(a, b, env) },
  PEARSON: { min: 2, max: 2, args: ["array1", "array2"], fn: ([a, b], env) => correl(a, b, env) },
  RSQ: {
    min: 2,
    max: 2,
    args: ["known_ys", "known_xs"],
    fn: ([a, b], env) => {
      const r = correl(a, b, env);
      return typeof r === "number" ? num(r * r) : r;
    },
  },
  SLOPE: regression("slope"),
  INTERCEPT: regression("intercept"),
  FORECAST: forecastSpec(),
  "FORECAST.LINEAR": forecastSpec(),
  "COVARIANCE.P": covarianceSpec(false),
  "COVARIANCE.S": covarianceSpec(true),
  SUBTOTAL: {
    min: 2,
    max: VARIADIC,
    args: ["function_num", "ref1", "ref2"],
    repeat: 1,
    fn: ([codeArg, ...refs], env) => {
      const codeValue = numArg(oneOf(codeArg, env), env);
      if (isErr(codeValue)) return codeValue;
      const code = cleanTrunc(codeValue);
      const op = code > 100 ? code - 100 : code;
      if (op < 1 || op > 11) return ERR["#VALUE!"];
      const args = refs.map((r) => withoutSubtotals(r, env));
      // COUNT ignores errors in a range and COUNTA counts them. Neither coerces the range to numbers.
      if (op === 2 || op === 3) return (op === 2 ? count : counta)(args, env);
      const xs = numbersOf(args, env);
      return isErr(xs) ? xs : (SUBTOTALS[op]?.(xs) ?? ERR["#VALUE!"]);
    },
  },
};

function covarianceSpec(sample: boolean): FnSpec {
  return {
    min: 2,
    max: 2,
    args: ["array1", "array2"],
    fn: ([a, b], env) => {
      const p = pairs(a, b, env);
      return isErr(p) ? p : covariance(p, sample);
    },
  };
}

function regression(key: "slope" | "intercept"): FnSpec {
  return {
    min: 2,
    max: 2,
    args: ["known_ys", "known_xs"],
    fn: ([ys, xs], env) => {
      const p = pairs(ys, xs, env);
      if (isErr(p)) return p;
      const f = fit(p);
      return isErr(f) ? f : num(f[key]);
    },
  };
}

function forecastSpec(): FnSpec {
  return {
    min: 3,
    max: 3,
    lift: [0],
    args: ["x", "known_ys", "known_xs"],
    fn: ([x, ys, xs], env) => {
      const at = numArg(x, env);
      if (isErr(at)) return at;
      const p = pairs(ys, xs, env);
      if (isErr(p)) return p;
      const f = fit(p);
      return isErr(f) ? f : num(f.intercept + f.slope * at);
    },
  };
}
