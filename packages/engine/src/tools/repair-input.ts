import { type JsonSchema, validateJson } from "./json-schema";

/** What a model wraps a call's arguments in by mistake. */
const WRAPPERS = ["arguments", "args", "input", "params", "parameters"];
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plain = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "");
const typesOf = (schema: JsonSchema): string[] =>
  (Array.isArray(schema.type) ? schema.type : [schema.type]).filter((t): t is string => typeof t === "string");
const propsOf = (schema: JsonSchema) =>
  (isRecord(schema.properties) ? schema.properties : {}) as Record<string, JsonSchema>;

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const EMAIL_BAD = /[\s,]/;

/** Linear-time check equivalent to `/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/` without backtracking on dot runs. */
function isEmail(part: string): boolean {
  const at = part.indexOf("@");
  if (at <= 0 || at >= part.length - 3) return false;
  if (part.indexOf("@", at + 1) !== -1) return false;
  if (EMAIL_BAD.test(part)) return false;
  const dot = part.indexOf(".", at + 2);
  return dot !== -1 && dot < part.length - 1;
}

const PATTERN_CACHE = new Map<string, RegExp | null>();
function cachedPattern(src: string): RegExp | null {
  const hit = PATTERN_CACHE.get(src);
  if (hit !== undefined) return hit;
  let re: RegExp | null = null;
  try {
    re = new RegExp(src, "u");
  } catch {
    re = null;
  }
  if (PATTERN_CACHE.size >= 256) PATTERN_CACHE.clear();
  PATTERN_CACHE.set(src, re);
  return re;
}

/** What every item of a list of texts must look like, when its schema says (an email or a pattern); null otherwise. */
function shapeOf(items: JsonSchema): ((part: string) => boolean) | null {
  if (items.format === "email") return isEmail;
  if (typeof items.pattern === "string") {
    const re = cachedPattern(items.pattern);
    return re ? (part) => re.test(part) : null;
  }
  return null;
}

/** A value of the wrong type that says the same thing in the right one; as it came otherwise. */
function cast(schema: JsonSchema, value: unknown): unknown {
  const types = typesOf(schema);
  if (types.includes("string") && typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && !types.includes("string")) {
    const text = value.trim();
    if ((types.includes("number") || types.includes("integer")) && /^-?\d{1,15}(\.\d+)?$/.test(text))
      return Number(text);
    if (types.includes("boolean") && /^(true|false)$/i.test(text)) return text.toLowerCase() === "true";
    if (types.includes("array") || types.includes("object")) {
      const read = /^[[{]/.test(text) ? parsed(text) : undefined;
      if (Array.isArray(read) ? types.includes("array") : isRecord(read) && types.includes("object")) return read;
    }
    const items = isRecord(schema.items) ? schema.items : null;
    if (types.includes("array") && items && typesOf(items).includes("string") && text && !/^[[{]/.test(text)) {
      // One text where a list of texts goes is a list of one: "Rua A, 123" is one address. It is read as several
      // only when the items say what each looks like (an email, a pattern) and every part, and not the whole, fits.
      const parts = text
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      const fits = shapeOf(items);
      return fits && parts.length > 1 && !fits(text) && parts.every(fits) ? parts : [value];
    }
  }
  return value;
}

function fix(schema: JsonSchema, value: unknown, depth: number): unknown {
  if (depth > 6) return value;
  const given = cast(schema, value);
  if (Array.isArray(given)) {
    return isRecord(schema.items) ? given.map((item) => fix(schema.items as JsonSchema, item, depth + 1)) : given;
  }
  if (!isRecord(given)) return given;
  const props = propsOf(schema);
  const known = Object.keys(props);
  if (known.length === 0) return given;
  let plainIndex: Map<string, string[]> | null = null;
  let reqByPlain: Map<string, string[]> | null = null;
  let reqEndsId: string | undefined;
  let reqEndsIdCount = 0;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(given)) {
    let name = key;
    if (!(key in props) && schema.additionalProperties !== true) {
      if (!plainIndex) {
        plainIndex = new Map();
        for (const k of known) {
          if (k in given) continue;
          const p = plain(k);
          const list = plainIndex.get(p);
          if (list) list.push(k);
          else plainIndex.set(p, [k]);
        }
        reqByPlain = new Map();
        if (Array.isArray(schema.required)) {
          for (const raw of schema.required) {
            const k = String(raw);
            if (k in given) continue;
            const p = plain(k);
            const list = reqByPlain.get(p);
            if (list) list.push(k);
            else reqByPlain.set(p, [k]);
            if (p.endsWith("id")) {
              reqEndsId = k;
              reqEndsIdCount++;
            }
          }
        }
      }
      const pk = plain(key);
      const same = plainIndex.get(pk);
      let only: string | undefined;
      if (same && same.length === 1) {
        only = same[0];
      } else if (reqByPlain && reqByPlain.size > 0) {
        // "id" or "workspace" for the only missing "file_id" or "workspace_gid".
        if (pk === "id") {
          if (reqEndsIdCount === 1) only = reqEndsId;
        } else {
          const byId = reqByPlain.get(`${pk}id`);
          const byGid = reqByPlain.get(`${pk}gid`);
          if ((byId?.length ?? 0) + (byGid?.length ?? 0) === 1) only = byId?.[0] ?? byGid?.[0];
        }
      }
      if (only && !(only in out)) name = only;
    }
    const sub = props[name];
    out[name] = isRecord(sub) ? fix(sub, item, depth + 1) : item;
  }
  return out;
}

/**
 * A call that says the right thing in slightly the wrong shape (`file_id` for `fileId`, a number for an id written as
 * text, the arguments wrapped once more), put right. Null when that doesn't make it valid: nothing is guessed, dropped
 * or added, and the agent reads what is wrong. Runs before any approval, so a person sees what will really run.
 */
export function repairInput(schema: JsonSchema, input: Record<string, unknown>): Record<string, unknown> | null {
  let given = input;
  const [key, ...more] = Object.keys(input);
  const inner = key === undefined ? undefined : input[key];
  if (key && more.length === 0 && WRAPPERS.includes(key) && !(key in propsOf(schema))) {
    const read = typeof inner === "string" ? parsed(inner) : inner;
    if (isRecord(read)) given = read;
  }
  const fixed = fix(schema, given, 0);
  return isRecord(fixed) && validateJson(schema, fixed).length === 0 ? fixed : null;
}
