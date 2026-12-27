/**
 * Logic (ADR 0196 §2). IF, IFS, IFERROR, IFNA and SWITCH run only the branch they take, so `=IF(A1=0,0,1/A1)` never
 * divides by zero and an expensive branch not taken costs nothing; given an array as the condition they decide item
 * by item. AND, OR and XOR read booleans and numbers in ranges and skip text, as Excel does.
 */
import type { CellError, CellValue } from "../../values";
import {
  type ArrValue,
  arrAt,
  deref,
  type Env,
  ERR,
  isArr,
  isErr,
  isRef,
  MAX_ARRAY,
  makeArr,
  sameValue,
  spend,
  toBool,
  type Val,
} from "../runtime";
import type { Ast } from "../types";
import { type FnSpec, oneOf, VARIADIC, valuesOf } from "./spec";

/** An argument's value; an empty one (`=IF(A1,,"x")`) is 0, as in Excel. */
function arg(args: readonly Ast[], i: number, env: Env, fallback: Val): Val {
  const a = args[i];
  if (a === undefined) return fallback;
  if (a.t === "missing") return 0;
  return env.evaluate(a, env);
}

function decide(cond: CellValue): boolean | CellError {
  if (isErr(cond)) return cond;
  return toBool(cond);
}

/** Direct 2-arg array loop for IFERROR / IFNA without per-cell tuple allocation. */
function eachCatch(v: ArrValue, alt: CellValue | ArrValue, only: "#N/A" | null, env: Env): Val {
  const altArr = isArr(alt);
  const rows = Math.max(1, v.rows, altArr ? alt.rows : 1);
  const cols = Math.max(1, v.cols, altArr ? alt.cols : 1);
  if (rows * cols > MAX_ARRAY) return ERR["#NUM!"];
  spend(env, rows * cols);
  const out = new Array<CellValue>(rows * cols);
  if (!altArr && v.rows === rows && v.cols === cols) {
    const src = v.v;
    if (only === null) {
      for (let i = 0; i < src.length; i++) {
        const x = src[i] as CellValue;
        out[i] = isErr(x) ? alt : x;
      }
    } else {
      for (let i = 0; i < src.length; i++) {
        const x = src[i] as CellValue;
        out[i] = isErr(x) && x.error === only ? alt : x;
      }
    }
    return makeArr(rows, cols, out);
  }
  if (altArr && v.rows === rows && v.cols === cols && alt.rows === rows && alt.cols === cols) {
    const src = v.v;
    const altV = alt.v;
    if (only === null) {
      for (let i = 0; i < src.length; i++) {
        const x = src[i] as CellValue;
        out[i] = isErr(x) ? (altV[i] as CellValue) : x;
      }
    } else {
      for (let i = 0; i < src.length; i++) {
        const x = src[i] as CellValue;
        out[i] = isErr(x) && x.error === only ? (altV[i] as CellValue) : x;
      }
    }
    return makeArr(rows, cols, out);
  }
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = arrAt(v, r, c);
      const hit = isErr(x) && (only === null || x.error === only);
      out[idx++] = hit ? (altArr ? arrAt(alt, r, c) : alt) : x;
    }
  }
  return makeArr(rows, cols, out);
}

/** Direct 3-arg array loop for IF without per-cell tuple allocation. */
function eachIf(cond: ArrValue, yes: CellValue | ArrValue, no: CellValue | ArrValue, env: Env): Val {
  const yArr = isArr(yes);
  const nArr = isArr(no);
  const rows = Math.max(1, cond.rows, yArr ? yes.rows : 1, nArr ? no.rows : 1);
  const cols = Math.max(1, cond.cols, yArr ? yes.cols : 1, nArr ? no.cols : 1);
  if (rows * cols > MAX_ARRAY) return ERR["#NUM!"];
  spend(env, rows * cols);
  const out = new Array<CellValue>(rows * cols);
  if (!yArr && !nArr && cond.rows === rows && cond.cols === cols) {
    const cv = cond.v;
    for (let i = 0; i < cv.length; i++) {
      const b = decide(cv[i] as CellValue);
      out[i] = isErr(b) ? b : b ? yes : no;
    }
    return makeArr(rows, cols, out);
  }
  if (
    yArr &&
    nArr &&
    cond.rows === rows &&
    cond.cols === cols &&
    yes.rows === rows &&
    yes.cols === cols &&
    no.rows === rows &&
    no.cols === cols
  ) {
    const cv = cond.v;
    const yv = yes.v;
    const nv = no.v;
    for (let i = 0; i < cv.length; i++) {
      const b = decide(cv[i] as CellValue);
      out[i] = isErr(b) ? b : b ? (yv[i] as CellValue) : (nv[i] as CellValue);
    }
    return makeArr(rows, cols, out);
  }
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const b = decide(arrAt(cond, r, c));
      out[idx++] = isErr(b) ? b : b ? (yArr ? arrAt(yes, r, c) : yes) : nArr ? arrAt(no, r, c) : no;
    }
  }
  return makeArr(rows, cols, out);
}

/**
 * Streaming fold for AND, OR and XOR with zero intermediate array allocation. Scans every argument without
 * short-circuiting on booleans so errors anywhere in the inputs win, matching Excel.
 */
function reduceLogicals(args: readonly (Val | undefined)[], env: Env, mode: "and" | "or" | "xor"): boolean | CellError {
  let seen = false;
  let acc = mode === "and";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (isRef(a) || isArr(a)) {
      const vals = valuesOf(a, env);
      for (let j = 0; j < vals.length; j++) {
        const v = vals[j] as CellValue;
        if (isErr(v)) return v;
        if (typeof v === "boolean") {
          seen = true;
          if (mode === "and") {
            if (!v) acc = false;
          } else if (mode === "or") {
            if (v) acc = true;
          } else if (v) {
            acc = !acc;
          }
        } else if (typeof v === "number") {
          seen = true;
          if (mode === "and") {
            if (v === 0) acc = false;
          } else if (mode === "or") {
            if (v !== 0) acc = true;
          } else if (v !== 0) {
            acc = !acc;
          }
        }
      }
      continue;
    }
    const b = toBool(a as CellValue);
    if (isErr(b)) return b;
    seen = true;
    if (mode === "and") {
      if (!b) acc = false;
    } else if (mode === "or") {
      if (b) acc = true;
    } else if (b) {
      acc = !acc;
    }
  }
  return seen ? acc : ERR["#VALUE!"];
}

function catching(only: "#N/A" | null): FnSpec {
  return {
    min: 2,
    max: 2,
    args: ["value", only ? "value_if_na" : "value_if_error"],
    lazy: (args, env) => {
      const v = deref(env.evaluate(args[0] as Ast, env), env);
      if (isArr(v)) {
        const src = v.v;
        let anyCaught = false;
        for (let i = 0; i < src.length; i++) {
          const x = src[i] as CellValue;
          if (isErr(x) && (only === null || x.error === only)) {
            anyCaught = true;
            break;
          }
        }
        if (!anyCaught) return v;
        const alt = deref(arg(args, 1, env, 0), env);
        return eachCatch(v, alt, only, env);
      }
      return isErr(v) && (only === null || v.error === only) ? arg(args, 1, env, 0) : v;
    },
  };
}

export const LOGIC: Record<string, FnSpec> = {
  IF: {
    min: 1,
    max: 3,
    args: ["logical_test", "value_if_true", "value_if_false"],
    lazy: (args, env) => {
      const cond = deref(env.evaluate(args[0] as Ast, env), env);
      if (isArr(cond)) {
        const yes = deref(arg(args, 1, env, true), env);
        const no = deref(arg(args, 2, env, false), env);
        return eachIf(cond, yes, no, env);
      }
      const b = decide(cond);
      if (isErr(b)) return b;
      return b ? arg(args, 1, env, true) : arg(args, 2, env, false);
    },
  },
  IFS: {
    min: 2,
    max: VARIADIC,
    args: ["logical_test1", "value_if_true1", "logical_test2", "value_if_true2"],
    repeat: 2,
    lazy: (args, env) => {
      if (args.length % 2 !== 0) return ERR["#N/A"];
      for (let i = 0; i < args.length; i += 2) {
        const b = decide(oneOf(env.evaluate(args[i] as Ast, env), env));
        if (isErr(b)) return b;
        if (b) return arg(args, i + 1, env, 0);
      }
      return ERR["#N/A"];
    },
  },
  IFERROR: catching(null),
  IFNA: catching("#N/A"),
  AND: {
    min: 1,
    max: VARIADIC,
    args: ["logical1", "logical2"],
    repeat: 1,
    fn: (args, env) => reduceLogicals(args, env, "and"),
  },
  OR: {
    min: 1,
    max: VARIADIC,
    args: ["logical1", "logical2"],
    repeat: 1,
    fn: (args, env) => reduceLogicals(args, env, "or"),
  },
  XOR: {
    min: 1,
    max: VARIADIC,
    args: ["logical1", "logical2"],
    repeat: 1,
    fn: (args, env) => reduceLogicals(args, env, "xor"),
  },
  NOT: {
    min: 1,
    max: 1,
    lift: "all",
    args: ["logical"],
    fn: ([v]) => {
      const b = toBool((v ?? null) as CellValue);
      return isErr(b) ? b : !b;
    },
  },
  SWITCH: {
    min: 3,
    max: VARIADIC,
    args: ["expression", "value1", "result1", "default_or_value2", "result2"],
    repeat: 2,
    lazy: (args, env) => {
      const expr = oneOf(env.evaluate(args[0] as Ast, env), env);
      if (isErr(expr)) return expr;
      const rest = args.length - 1;
      const pairs = Math.floor(rest / 2);
      for (let i = 0; i < pairs; i++) {
        const value = oneOf(arg(args, 1 + 2 * i, env, null), env);
        if (isErr(value)) return value;
        if (sameValue(expr, value)) return arg(args, 2 + 2 * i, env, 0);
      }
      return rest % 2 === 1 ? arg(args, args.length - 1, env, 0) : ERR["#N/A"];
    },
  },
  TRUE: { min: 0, max: 0, args: [], fn: () => true },
  FALSE: { min: 0, max: 0, args: [], fn: () => false },
};
