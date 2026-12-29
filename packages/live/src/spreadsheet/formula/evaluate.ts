/**
 * Runs a formula's tree (ADR 0196 §2) with Excel's rules: references resolve by id to where their rows and columns
 * are now (a deleted one is `#REF!`), operators work item by item over arrays and ranges, functions take their
 * arguments evaluated (or unevaluated, for IF and the others that run one branch), and the first error wins.
 */
import type { CellValue } from "../values";
import { FUNCTIONS } from "./functions";
import type { FnSpec } from "./functions/spec";
import {
  type ArrValue,
  approxEqual,
  arrAt,
  broadcast,
  compareValues,
  deref,
  type Env,
  ERR,
  isArr,
  isErr,
  isRef,
  MAX_ARRAY,
  MAX_TEXT,
  makeArr,
  mapArr,
  type RefValue,
  spend,
  toNumber,
  toText,
  type Val,
} from "./runtime";
import type { Ast, BinOp, CellRefId } from "./types";

/** A reference by ids to the rectangle it covers now; `#REF!` when a row, column or sheet it names is gone. */
export function resolveRef(from: CellRefId, to: CellRefId, env: Env): RefValue | CellValue {
  const sheet = from.sheet ?? env.sheet;
  const size = env.host.size(sheet);
  if (!size) return ERR["#REF!"];
  let r1: number;
  let r2: number;
  let c1: number;
  let c2: number;
  if (from.row === null || to.row === null) {
    if (size.rows === 0) return ERR["#REF!"];
    r1 = 0;
    r2 = size.rows - 1;
  } else {
    const a = env.host.rowPos(sheet, from.row);
    const b = from.row === to.row ? a : env.host.rowPos(sheet, to.row);
    if (a < 0 || b < 0) return ERR["#REF!"];
    r1 = Math.min(a, b);
    r2 = Math.max(a, b);
  }
  if (from.col === null || to.col === null) {
    if (size.cols === 0) return ERR["#REF!"];
    c1 = 0;
    c2 = size.cols - 1;
  } else {
    const a = env.host.colPos(sheet, from.col);
    const b = from.col === to.col ? a : env.host.colPos(sheet, to.col);
    if (a < 0 || b < 0) return ERR["#REF!"];
    c1 = Math.min(a, b);
    c2 = Math.max(a, b);
  }
  return { k: "ref", sheet, r1, c1, r2, c2 };
}

/** A finite number, `#NUM!` past what a double holds, and never -0. */
function finite(n: number): CellValue {
  if (!Number.isFinite(n)) return ERR["#NUM!"];
  return n === 0 ? 0 : n;
}

function power(x: number, y: number): CellValue {
  if (x === 0 && y === 0) return ERR["#NUM!"];
  if (x === 0 && y < 0) return ERR["#DIV/0!"];
  const r = x ** y;
  if (Number.isNaN(r)) return ERR["#NUM!"];
  return finite(r);
}

function arith(op: BinOp, a: CellValue, b: CellValue, env: Env): CellValue {
  const x = toNumber(a, env.calc);
  if (isErr(x)) return x;
  const y = toNumber(b, env.calc);
  if (isErr(y)) return y;
  switch (op) {
    case "+":
      return finite(x + y);
    case "-":
      return finite(x - y);
    case "*":
      return finite(x * y);
    case "/":
      return y === 0 ? ERR["#DIV/0!"] : finite(x / y);
    default:
      return power(x, y);
  }
}

function concat(a: CellValue, b: CellValue, env: Env): CellValue {
  const x = toText(a, env.calc);
  if (isErr(x)) return x;
  const y = toText(b, env.calc);
  if (isErr(y)) return y;
  return x.length + y.length > MAX_TEXT ? ERR["#VALUE!"] : x + y;
}

function compare(op: BinOp, a: CellValue, b: CellValue): CellValue {
  if (isErr(a)) return a;
  if (isErr(b)) return b;
  const c = compareValues(a, b);
  switch (op) {
    case "=":
      return c === 0;
    case "<>":
      return c !== 0;
    case "<":
      return c < 0;
    case ">":
      return c > 0;
    case "<=":
      return c <= 0;
    default:
      return c >= 0;
  }
}

function scalarOp(op: BinOp, a: CellValue, b: CellValue, env: Env): CellValue {
  switch (op) {
    case "&":
      return concat(a, b, env);
    case "=":
    case "<>":
    case "<":
    case ">":
    case "<=":
    case ">=":
      return compare(op, a, b);
    default:
      return arith(op, a, b, env);
  }
}

/** `A1:INDEX(…)`, `OFFSET(…):C9`: the rectangle spanning two references on one sheet. */
function rangeOp(a: Val, b: Val): Val {
  if (isErr(a)) return a;
  if (isErr(b)) return b;
  if (!isRef(a) || !isRef(b)) return ERR["#VALUE!"];
  if (a.sheet !== b.sheet) return ERR["#REF!"];
  return {
    k: "ref",
    sheet: a.sheet,
    r1: Math.min(a.r1, b.r1),
    c1: Math.min(a.c1, b.c1),
    r2: Math.max(a.r2, b.r2),
    c2: Math.max(a.c2, b.c2),
  };
}

/**
 * Evaluates a node and dereferences it, resolving single-cell `ref` nodes directly without allocating a `RefValue`
 * while still calling `env.host.size(sheet)` to record sheet dependencies.
 */
function evalDeref(ast: Ast, env: Env): CellValue | ArrValue {
  if (ast.t === "num") {
    spend(env, 1);
    return ast.v;
  }
  if (ast.t === "ref") {
    spend(env, 1);
    const ref = ast.ref;
    if (ref.row !== null && ref.col !== null) {
      const sheet = ref.sheet ?? env.sheet;
      if (!env.host.size(sheet)) return ERR["#REF!"];
      const r = env.host.rowPos(sheet, ref.row);
      if (r < 0) return ERR["#REF!"];
      const c = env.host.colPos(sheet, ref.col);
      if (c < 0) return ERR["#REF!"];
      return env.host.cell(sheet, r, c);
    }
    return deref(resolveRef(ref, ref, env), env);
  }
  if (ast.t === "paren") {
    spend(env, 1);
    return evalDeref(ast.a, env);
  }
  const v = evaluate(ast, env);
  return typeof v === "object" && v !== null ? deref(v, env) : v;
}

function binary(ast: Extract<Ast, { t: "bin" }>, env: Env): Val {
  if (ast.op === ":") return rangeOp(evaluate(ast.a, env), evaluate(ast.b, env));
  const a = evalDeref(ast.a, env);
  const b = evalDeref(ast.b, env);
  if (typeof a === "number" && typeof b === "number") {
    switch (ast.op) {
      case "+":
        return finite(a + b);
      case "-":
        return finite(a - b);
      case "*":
        return finite(a * b);
      case "/":
        return b === 0 ? ERR["#DIV/0!"] : finite(a / b);
      case "^":
        return power(a, b);
      case "=":
        return approxEqual(a, b);
      case "<>":
        return !approxEqual(a, b);
      case "<":
        return !approxEqual(a, b) && a < b;
      case ">":
        return !approxEqual(a, b) && a > b;
      case "<=":
        return a < b || approxEqual(a, b);
      case ">=":
        return a > b || approxEqual(a, b);
      default:
        return concat(a, b, env);
    }
  }
  if (isArr(a) || isArr(b)) return broadcast(a, b, env, (x, y) => scalarOp(ast.op, x, y, env));
  return scalarOp(ast.op, a, b, env);
}

function unaryScalar(op: "-" | "+" | "%", v: CellValue, env: Env): CellValue {
  if (op === "+") return v;
  const x = toNumber(v, env.calc);
  if (isErr(x)) return x;
  return finite(op === "-" ? -x : x / 100);
}

function unary(ast: Extract<Ast, { t: "un" }>, env: Env): Val {
  if (ast.op === "+") return evaluate(ast.a, env);
  const d = evalDeref(ast.a, env);
  if (typeof d === "number") return finite(ast.op === "-" ? -d : d / 100);
  if (isArr(d)) return mapArr(d, env, (x) => unaryScalar(ast.op, x, env));
  return unaryScalar(ast.op, d, env);
}

function arrayLiteral(ast: Extract<Ast, { t: "arr" }>, env: Env): Val {
  const rows = ast.rows.length;
  const cols = rows > 0 ? (ast.rows[0] as Ast[]).length : 0;
  if (rows === 0 || cols === 0) return ERR["#VALUE!"];
  const out: CellValue[] = [];
  for (const row of ast.rows) {
    for (const item of row) {
      const v = evalDeref(item, env);
      out.push(isArr(v) ? (v.v[0] ?? ERR["#VALUE!"]) : v);
    }
  }
  return makeArr(rows, cols, out);
}

/** One value out of whatever a function returned for one item (caller guards `typeof v === "object" && v !== null`). */
function oneValueObj(v: Val, env: Env): CellValue {
  const d = deref(v, env);
  return isArr(d) ? (d.v[0] ?? ERR["#VALUE!"]) : d;
}

const LIFT_MASK = new WeakMap<FnSpec, number>();

/** Bitmask of lifted parameter indices (`-1` when every parameter lifts). */
function liftedMask(spec: FnSpec): number {
  if (spec.lift === "all" || spec.lift === undefined) return -1;
  let mask = LIFT_MASK.get(spec);
  if (mask === undefined) {
    mask = 0;
    for (let i = 0; i < spec.lift.length; i++) {
      const idx = spec.lift[i] as number;
      if (idx >= 0 && idx < 31) mask |= 1 << idx;
    }
    LIFT_MASK.set(spec, mask);
  }
  return mask;
}

/**
 * Runs a function whose parameters take one value each over arrays and ranges given there, item by item (Excel's
 * lifting: `=LEN(A1:A9)` is nine lengths), broadcasting a single row or column.
 * Mutates `args` (freshly allocated in `call`) in place.
 */
function lifted(spec: FnSpec, args: (Val | undefined)[], env: Env): Val {
  const fn = spec.fn as (args: Val[], env: Env) => Val;
  const mask = liftedMask(spec);
  const takesErrors = spec.takesErrors === true;
  const n = args.length;
  let rows = 1;
  let cols = 1;
  let arrCount = 0;
  let firstArrIdx = -1;
  let firstScalarErr: CellValue | null = null;
  let firstScalarErrIdx = n;

  for (let i = 0; i < n; i++) {
    const v = args[i];
    if (v === undefined || (mask !== -1 && (i >= 31 || (mask & (1 << i)) === 0))) continue;
    if (typeof v === "object" && v !== null) {
      if (isArr(v)) {
        if (arrCount === 0) firstArrIdx = i;
        arrCount++;
        if (v.rows > rows) rows = v.rows;
        if (v.cols > cols) cols = v.cols;
      } else if (!takesErrors && firstScalarErr === null) {
        firstScalarErr = v as CellValue;
        firstScalarErrIdx = i;
      }
    }
  }

  if (arrCount === 0) {
    return firstScalarErr ?? fn(args as Val[], env);
  }
  const total = rows * cols;
  if (total > MAX_ARRAY) return ERR["#NUM!"];
  spend(env, total);
  const out = new Array<CellValue>(total);

  // A static lifted error earlier than the first array argument wins for every cell.
  if (firstScalarErr !== null && firstScalarErrIdx < firstArrIdx) {
    out.fill(firstScalarErr);
    return makeArr(rows, cols, out);
  }

  if (arrCount === 1) {
    const arrIdx = firstArrIdx;
    const arrV = (args[arrIdx] as ArrValue).v;
    if (firstScalarErr !== null) {
      // Static error sits after `arrIdx`: an element error at `arrIdx` wins, otherwise `firstScalarErr`.
      for (let k = 0; k < total; k++) {
        const el = arrV[k] as CellValue;
        out[k] = typeof el === "object" && el !== null ? el : firstScalarErr;
      }
      return makeArr(rows, cols, out);
    }
    // Reuse `args` directly as the scratch item array (no lifted function retains or mutates `args`).
    if (takesErrors) {
      for (let k = 0; k < total; k++) {
        args[arrIdx] = arrV[k];
        const res = fn(args as Val[], env);
        out[k] = typeof res === "object" && res !== null ? oneValueObj(res, env) : res;
      }
    } else {
      for (let k = 0; k < total; k++) {
        const el = arrV[k] as CellValue;
        if (typeof el === "object" && el !== null) {
          out[k] = el;
        } else {
          args[arrIdx] = el;
          const res = fn(args as Val[], env);
          out[k] = typeof res === "object" && res !== null ? oneValueObj(res, env) : res;
        }
      }
    }
    return makeArr(rows, cols, out);
  }

  const item = args.slice();
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let err: CellValue | null = null;
      for (let i = 0; i < n; i++) {
        if (mask !== -1 && (i >= 31 || (mask & (1 << i)) === 0)) continue;
        const v = args[i];
        if (v === undefined) continue;
        if (typeof v === "object" && v !== null) {
          if (isArr(v)) {
            const el = arrAt(v, r, c);
            item[i] = el;
            if (!takesErrors && typeof el === "object" && el !== null) {
              err = el;
              break;
            }
          } else if (!takesErrors) {
            err = v as CellValue;
            break;
          }
        }
      }
      if (err !== null) {
        out[idx++] = err;
      } else {
        const res = fn(item as Val[], env);
        out[idx++] = typeof res === "object" && res !== null ? oneValueObj(res, env) : res;
      }
    }
  }
  return makeArr(rows, cols, out);
}

function call(ast: Extract<Ast, { t: "call" }>, env: Env): Val {
  const spec = FUNCTIONS[ast.fn];
  if (!spec) return ERR["#NAME?"];
  const n = ast.args.length;
  if (n < spec.min || n > spec.max) return ERR["#VALUE!"];
  if (spec.lazy) return spec.lazy(ast.args, env);
  const args = new Array<Val | undefined>(n);
  if (spec.lift) {
    const mask = liftedMask(spec);
    for (let i = 0; i < n; i++) {
      const a = ast.args[i] as Ast;
      if (a.t === "missing") args[i] = spec.omit ? undefined : null;
      else if (mask === -1 || (i < 31 && (mask & (1 << i)) !== 0)) args[i] = evalDeref(a, env);
      else args[i] = evaluate(a, env);
    }
    return lifted(spec, args, env);
  }
  for (let i = 0; i < n; i++) {
    const a = ast.args[i] as Ast;
    args[i] = a.t === "missing" ? (spec.omit ? undefined : null) : evaluate(a, env);
  }
  return (spec.fn as (args: (Val | undefined)[], env: Env) => Val)(args, env);
}

/** Evaluates a tree to a value, a reference or an array. */
export function evaluate(ast: Ast, env: Env): Val {
  spend(env, 1);
  switch (ast.t) {
    case "num":
      return ast.v;
    case "str":
      return ast.v;
    case "bool":
      return ast.v;
    case "err":
      return ERR[ast.v];
    case "missing":
      return null;
    case "paren":
      return evaluate(ast.a, env);
    case "name":
      return ERR["#NAME?"];
    case "ref":
      return resolveRef(ast.ref, ast.ref, env);
    case "range":
      return resolveRef(ast.from, ast.to, env);
    case "arr":
      return arrayLiteral(ast, env);
    case "un":
      return unary(ast, env);
    case "bin":
      return binary(ast, env);
    case "call":
      return call(ast, env);
  }
}

/**
 * What a cell shows for its formula's result: a reference or an array shows its top-left value (no spilling), a
 * reference to an empty cell shows 0 as in Excel, and numbers past a double's range are `#NUM!`.
 */
export function cellResult(v: Val, env: Env): CellValue {
  if (typeof v === "number") return finite(v);
  if (v === null) return 0;
  if (typeof v === "string") return v.length > MAX_TEXT ? ERR["#VALUE!"] : v;
  if (typeof v === "boolean") return v;
  let out: CellValue;
  if (isRef(v)) out = env.host.cell(v.sheet, v.r1, v.c1);
  else if (isArr(v)) out = v.v.length > 0 ? (v.v[0] as CellValue) : ERR["#VALUE!"];
  else out = v;
  if (out === null) return 0;
  if (typeof out === "number") return finite(out);
  if (typeof out === "string" && out.length > MAX_TEXT) return ERR["#VALUE!"];
  return out;
}
