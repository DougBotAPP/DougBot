import { isSchemaObject as isRecord, type JsonSchema, schemaProperties as propsOf, validateJson } from "./json-schema";

/** What a model wraps a call's arguments in by mistake. */
const WRAPPERS = ["arguments", "args", "input", "params", "parameters"];
const plain = (key: string) => key.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "");
const typesOf = (schema: JsonSchema): string[] =>
  (Array.isArray(schema.type) ? schema.type : [schema.type]).filter((t): t is string => typeof t === "string");

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

/** What every item of a list of texts must look like, when its schema says (an email or a pattern); null otherwise. */
function shapeOf(items: JsonSchema): ((part: string) => boolean) | null {
  if (items.format === "email") return (part) => EMAIL.test(part);
  if (typeof items.pattern === "string") {
    try {
      const re = new RegExp(items.pattern, "u");
      return (part) => re.test(part);
    } catch {
      return null;
    }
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

/** Index missing spellings once. An ambiguous spelling must never fall through to a different id field. */
function aliases(known: string[], required: unknown, given: JsonSchema) {
  const names = new Map<string, string | null>();
  function add(alias: string, field: string) {
    names.set(alias, names.has(alias) && names.get(alias) !== field ? null : field);
  }
  for (const field of known) if (!Object.hasOwn(given, field)) add(plain(field), field);
  if (Array.isArray(required))
    for (const field of required) {
      if (typeof field !== "string" || Object.hasOwn(given, field)) continue;
      const name = plain(field);
      if (!name.endsWith("id")) continue;
      add(":id", field);
      add(`:${name.slice(0, -2)}`, field);
      if (name.endsWith("gid")) add(`:${name.slice(0, -3)}`, field);
    }
  return (key: string) => {
    const name = plain(key);
    return name && names.get(names.has(name) ? name : `:${name}`);
  };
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
  let resolve: ReturnType<typeof aliases> | undefined;
  const out = new Map<string, unknown>();
  const required = Array.isArray(schema.required) ? new Set(schema.required) : undefined;
  for (const [key, item] of Object.entries(given)) {
    let name = key;
    if (!Object.hasOwn(props, key) && schema.additionalProperties !== true) {
      resolve ??= aliases(known, schema.required, given);
      const only = resolve(key);
      // Two candidates for the same missing field: leave this object as supplied for validation.
      if (only && out.has(only)) return given;
      if (only) name = only;
    }
    const sub = Object.hasOwn(props, name) ? props[name] : undefined;
    if (item === null && !required?.has(name) && isRecord(sub) && !typesOf(sub).includes("null")) continue;
    out.set(name, isRecord(sub) ? fix(sub, item, depth + 1) : item);
  }
  return Object.fromEntries(out);
}

/** Unwraps a single `arguments`/`params`/`input` wrapper object when the schema doesn't define that key. */
export function unwrapInput(schema: JsonSchema, input: Record<string, unknown>): Record<string, unknown> {
  const [key, ...more] = Object.keys(input);
  const inner = key === undefined ? undefined : input[key];
  if (key && more.length === 0 && WRAPPERS.includes(key) && !Object.hasOwn(propsOf(schema), key)) {
    const read = typeof inner === "string" ? parsed(inner) : inner;
    if (isRecord(read)) return read;
  }
  return input;
}

/**
 * A call that says the right thing in slightly the wrong shape (`file_id` for `fileId`, a number for an id written as
 * text, the arguments wrapped once more), put right. Null when that doesn't make it valid: nothing is guessed, dropped
 * or added, and the agent reads what is wrong. Runs before any approval, so a person sees what will really run.
 */
export function repairInput(schema: JsonSchema, input: Record<string, unknown>): Record<string, unknown> | null {
  const given = unwrapInput(schema, input);
  const fixed = fix(schema, given, 0);
  return isRecord(fixed) && validateJson(schema, fixed).length === 0 ? fixed : null;
}
