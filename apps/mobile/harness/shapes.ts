/**
 * Empty values of the client's own types (packages/client/src/api/types.ts), for the screen harness's default answers
 * (harness/README.md): each required field of an interface gets its type's empty value (a list `[]`, a number 0, a
 * string "", a union of words its first word, an object its own required fields), so a screen that reads
 * `page.threads.map` or `view.counts.total` draws as an empty workspace. Optional fields are left out. A regexp reader,
 * not a compiler: it knows the shapes this file writes.
 */
import { readFileSync } from "node:fs";

interface Shape {
  /** `{ ... }` body of an interface, or the right side of a type alias. */
  body: string;
  kind: "interface" | "alias";
  extendsList: string[];
}

/** The index of the bracket that closes the one at `open`. */
function closing(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{" || ch === "(" || ch === "[" || ch === "<") depth++;
    else if (ch === "}" || ch === ")" || ch === "]" || (ch === ">" && src[i - 1] !== "=")) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return src.length - 1;
}

/** Drops comments, so a `//` or `/** … *\/` never reads as part of a type. */
const uncomment = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

export function readShapes(files: string[]): Map<string, Shape> {
  const shapes = new Map<string, Shape>();
  for (const file of files) {
    const src = uncomment(readFileSync(file, "utf8"));
    const iface = /export interface (\w+)(?:<[^>{]*>)?(?:\s+extends\s+([^{]+?))?\s*\{/g;
    for (let m = iface.exec(src); m; m = iface.exec(src)) {
      const open = iface.lastIndex - 1;
      const end = closing(src, open);
      const name = m[1] ?? "";
      const ext = (m[2] ?? "")
        .split(/,(?![^<]*>)/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (!shapes.has(name)) shapes.set(name, { body: src.slice(open, end + 1), kind: "interface", extendsList: ext });
    }
    const alias = /export type (\w+)(?:<[^>=]*>)?\s*=\s*/g;
    for (let m = alias.exec(src); m; m = alias.exec(src)) {
      let i = alias.lastIndex;
      let depth = 0;
      for (; i < src.length; i++) {
        const ch = src[i];
        if (ch === "{" || ch === "(" || ch === "[" || ch === "<") depth++;
        else if (ch === "}" || ch === ")" || ch === "]" || (ch === ">" && src[i - 1] !== "=")) depth--;
        else if (ch === ";" && depth <= 0) break;
      }
      const name = m[1] ?? "";
      if (!shapes.has(name))
        shapes.set(name, { body: src.slice(alias.lastIndex, i).trim(), kind: "alias", extendsList: [] });
    }
  }
  return shapes;
}

/** Splits `a | b | c` (or `a; b`) at the top level only. */
function splitTop(type: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let cur = "";
  for (let i = 0; i < type.length; i++) {
    const ch = type[i] ?? "";
    if (quote) {
      cur += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[" || ch === "<") depth++;
    if (ch === "}" || ch === ")" || ch === "]" || (ch === ">" && type[i - 1] !== "=")) depth--;
    if (depth === 0 && type.startsWith(sep, i)) {
      parts.push(cur);
      cur = "";
      i += sep.length - 1;
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

export function emptyValue(shapes: Map<string, Shape>, type: string, depth = 0): unknown {
  let t = type.trim().replace(/^readonly\s+/, "");
  if (depth > 7) return null;
  if (!t) return null;
  while (t.startsWith("(") && closing(t, 0) === t.length - 1) t = t.slice(1, -1).trim();
  const union = splitTop(t, "|");
  if (union.length > 1) {
    if (union.some((u) => u === "null" || u === "undefined")) return null;
    return emptyValue(shapes, union[0] ?? "", depth + 1);
  }
  const inter = splitTop(t, "&");
  if (inter.length > 1) {
    const out: Record<string, unknown> = {};
    for (const part of inter) {
      const v = emptyValue(shapes, part, depth + 1);
      if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(out, v);
    }
    return out;
  }
  if (t.endsWith("[]") || t.startsWith("Array<") || t.startsWith("ReadonlyArray<")) return [];
  if (/^\[.*\]$/.test(t)) return [];
  if (t === "number" || /^-?\d/.test(t)) return /^-?\d/.test(t) ? Number(t) : 0;
  if (t === "string") return "";
  if (t === "boolean") return false;
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^["'`]/.test(t)) return t.slice(1, -1);
  if (t === "null" || t === "undefined" || t === "void" || t === "unknown" || t === "any" || t === "never") return null;
  if (t.startsWith("Record<") || t.startsWith("Partial<") || t.startsWith("Map<")) return {};
  if (t.startsWith("{")) return objectValue(shapes, t, depth);
  if (t.startsWith("typeof ")) return null;
  const name = t.replace(/<[\s\S]*>$/, "").replace(/\[[^\]]*\]$/, "");
  const shape = shapes.get(name);
  if (!shape) return {};
  if (shape.kind === "alias") return emptyValue(shapes, shape.body, depth + 1);
  const out: Record<string, unknown> = {};
  for (const parent of shape.extendsList) {
    const v = emptyValue(shapes, parent, depth + 1);
    if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(out, v);
  }
  return Object.assign(out, objectValue(shapes, shape.body, depth));
}

/** The fields of an object literal's body: name → its type and whether it may be left out. */
function fieldsOfBody(body: string): Map<string, { type: string; optional: boolean }> {
  const inner = body.trim().replace(/^\{/, "").replace(/\}$/, "");
  const out = new Map<string, { type: string; optional: boolean }>();
  for (const field of splitTop(inner.replace(/\n/g, " "), ";").flatMap((f) => splitTop(f, ","))) {
    const m = field.match(/^(?:readonly\s+)?["']?([A-Za-z_$][\w$-]*)["']?(\?)?\s*:\s*([\s\S]+)$/);
    if (m) out.set(m[1] ?? "", { type: m[3] ?? "", optional: Boolean(m[2]) });
  }
  return out;
}

/** A field that holds a moment ("createdAt", "since") or a day ("day", "lastDay"): an empty string isn't a date. */
const STAMP = /(At|Since|Until)$|^(since|until)$/;
const DAY = /^(day|date|lastDay|firstDay)$/;

function objectValue(shapes: Map<string, Shape>, body: string, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, f] of fieldsOfBody(body)) {
    if (f.optional) continue;
    const value = emptyValue(shapes, f.type, depth + 1);
    // A date read from a string field is today, so a screen that formats it draws a date, never "Invalid Date".
    out[name] =
      value === "" && STAMP.test(name)
        ? new Date().toISOString()
        : value === "" && DAY.test(name)
          ? new Date().toISOString().slice(0, 10)
          : value;
  }
  return out;
}

type FieldMap = Map<string, { type: string; optional: boolean }>;

const fieldsCache = new WeakMap<Map<string, Shape>, Map<string, FieldMap | null>>();
const elementCache = new WeakMap<Map<string, Shape>, Map<string, string | null>>();

function cachedMap<V>(cache: WeakMap<Map<string, Shape>, Map<string, V>>, shapes: Map<string, Shape>): Map<string, V> {
  let map = cache.get(shapes);
  if (!map) {
    map = new Map<string, V>();
    cache.set(shapes, map);
  }
  return map;
}

function computeFieldsOf(shapes: Map<string, Shape>, type: string, depth: number): FieldMap | null {
  const t = type.trim().replace(/^readonly\s+/, "");
  if (depth > 6) return null;
  const union = splitTop(t, "|").filter((u) => u !== "null" && u !== "undefined");
  if (union.length !== 1) return null;
  const one = union[0] ?? "";
  const inter = splitTop(one, "&");
  if (inter.length > 1) {
    const out = new Map<string, { type: string; optional: boolean }>();
    for (const part of inter) for (const [k, v] of computeFieldsOf(shapes, part, depth + 1) ?? []) out.set(k, v);
    return out;
  }
  if (one.startsWith("{")) return fieldsOfBody(one);
  const shape = shapes.get(one.replace(/<[\s\S]*>$/, ""));
  if (!shape) return null;
  if (shape.kind === "alias") return computeFieldsOf(shapes, shape.body, depth + 1);
  const out = new Map<string, { type: string; optional: boolean }>();
  for (const parent of shape.extendsList)
    for (const [k, v] of computeFieldsOf(shapes, parent, depth + 1) ?? []) out.set(k, v);
  for (const [k, v] of fieldsOfBody(shape.body)) out.set(k, v);
  return out;
}

/** The fields of a type, an interface's parents' included; null for what isn't an object type. */
export function fieldsOf(shapes: Map<string, Shape>, type: string, depth = 0): FieldMap | null {
  if (depth === 0) {
    const map = cachedMap(fieldsCache, shapes);
    if (map.has(type)) return map.get(type) ?? null;
    const computed = computeFieldsOf(shapes, type, 0);
    map.set(type, computed);
    return computed;
  }
  return computeFieldsOf(shapes, type, depth);
}

function computeElementOf(shapes: Map<string, Shape>, type: string, depth: number): string | null {
  if (depth > 6) return null;
  const t = splitTop(type.trim().replace(/^readonly\s+/, ""), "|").filter((u) => u !== "null" && u !== "undefined")[0];
  if (!t) return null;
  if (t.endsWith("[]")) return t.slice(0, -2).replace(/^\((.*)\)$/, "$1");
  const m = t.match(/^(?:Readonly)?Array<([\s\S]+)>$/);
  if (m) return m[1] ?? null;
  const shape = shapes.get(t);
  return shape?.kind === "alias" ? computeElementOf(shapes, shape.body, depth + 1) : null;
}

/** The element type of a list type (`X[]`, `Array<X>`), or null. */
function elementOf(shapes: Map<string, Shape>, type: string): string | null {
  const map = cachedMap(elementCache, shapes);
  if (map.has(type)) return map.get(type) ?? null;
  const computed = computeElementOf(shapes, type, 0);
  map.set(type, computed);
  return computed;
}

/**
 * A fixture's value completed from its type: every required field it leaves out gets its type's empty value, every
 * object inside it and every list's items the same. What the fixture says always wins.
 */
export function fillValue(shapes: Map<string, Shape>, type: string, value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    const el = elementOf(shapes, type);
    return el ? value.map((v) => fillValue(shapes, el, v, depth + 1)) : value;
  }
  if (typeof value !== "object") return value;
  const fields = fieldsOf(shapes, type);
  if (!fields) return value;
  const out: Record<string, unknown> = {};
  for (const [name, f] of fields) {
    const given = (value as Record<string, unknown>)[name];
    if (given !== undefined) out[name] = fillValue(shapes, f.type, given, depth + 1);
    else if (!f.optional) out[name] = emptyValue(shapes, f.type, depth + 1);
  }
  for (const [k, v] of Object.entries(value)) if (!(k in out)) out[k] = v;
  return out;
}
