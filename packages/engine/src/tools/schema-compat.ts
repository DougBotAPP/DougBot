import { canonicalJson, inlineRefs, type JsonSchema } from "./json-schema";

/**
 * Tool input schemas as coding CLIs accept them (Claude Code, Codex: ADR 0032
 * bridge). Some MCP clients reject or mishandle `$ref` and a top-level
 * `oneOf`/`anyOf`/`allOf`, and every tool's schema must be an object. This
 * keeps the meaning as close as it can:
 *
 * - an internal `$ref` (`#`, `#/$defs/…`, any pointer into the schema) is
 *   inlined (cycles and unknown refs become `{}`: anything, `inlineRefs`),
 *   then `$defs`/`definitions`, `$schema` and `$id` are dropped;
 * - a top-level `allOf` is merged (properties and `required` united);
 * - a top-level `oneOf`/`anyOf` becomes one object: the union of the
 *   variants' properties, required only what every variant requires, the
 *   variants' descriptions kept in the description;
 * - the root always has `type: "object"` and `properties`.
 *
 * The Tool Gateway still validates the call against the tool's real schema.
 */
const brainSchemas = new WeakMap<object, JsonSchema>();

/** Rewrites an already-`inlineRefs`-expanded schema into the top-level object shape coding CLIs accept. */
export function toBrainSchemaFromInlined(inlined: JsonSchema): JsonSchema {
  const root = flattenTop(isObject(inlined) ? inlined : {});
  const { $defs: _d, definitions: _defs, $schema: _s, $id: _i, ...rest } = root;
  const out: JsonSchema = { ...rest, type: "object" };
  if (!isObject(out.properties)) out.properties = {};
  Object.freeze(out);
  brainSchemas.set(out, out);
  return out;
}

/** Seeds the `toBrainSchema` WeakMap when a caller already ran `inlineRefs(schema)` (avoids a second expansion). */
export function cacheBrainSchema(schema: JsonSchema, brain: JsonSchema): void {
  if (isObject(schema) && isObject(brain)) brainSchemas.set(schema, brain);
}

export function toBrainSchema(schema: JsonSchema): JsonSchema {
  if (!isObject(schema)) return toBrainSchemaFromInlined({});
  const cached = brainSchemas.get(schema);
  if (cached) return cached;
  const out = toBrainSchemaFromInlined(inlineRefs(schema).schema);
  brainSchemas.set(schema, out);
  return out;
}

function flattenTop(schema: JsonSchema): JsonSchema {
  let root = { ...schema };
  if (Array.isArray(root.allOf)) {
    const parts = root.allOf.filter(isObject).map((p) => flattenTop(p as JsonSchema));
    delete root.allOf;
    for (const part of parts) root = mergeAll(root, part);
    // One part's `additionalProperties: false` would forbid the other parts' keys.
    if (parts.length > 1) delete root.additionalProperties;
  }
  for (const key of ["oneOf", "anyOf"] as const) {
    const variants = root[key];
    if (!Array.isArray(variants)) continue;
    delete root[key];
    const objects = variants.filter(isObject).map((v) => flattenTop(v as JsonSchema));
    if (objects.length === 0) continue;
    const properties: Record<string, unknown> = { ...(isObject(root.properties) ? root.properties : {}) };
    for (const v of objects) {
      for (const [name, prop] of Object.entries(isObject(v.properties) ? v.properties : {})) {
        properties[name] = name in properties ? mergeUnionProperty(properties[name], prop) : prop;
      }
    }
    const requiredOf = (v: JsonSchema) => new Set(Array.isArray(v.required) ? v.required.map(String) : []);
    const sets = objects.map(requiredOf);
    const common = [...(sets[0] ?? [])].filter((name) => sets.every((s) => s.has(name)));
    const required = [...new Set([...(Array.isArray(root.required) ? root.required.map(String) : []), ...common])];
    const notes = objects
      .map((v, i) => (typeof v.description === "string" && v.description ? `(${i + 1}) ${v.description}` : ""))
      .filter(Boolean);
    root = {
      ...root,
      properties,
      ...(required.length ? { required } : {}),
      ...(notes.length
        ? {
            description: [typeof root.description === "string" ? root.description : "", `One of: ${notes.join(" ")}`]
              .filter(Boolean)
              .join(" "),
          }
        : {}),
    };
    // The variants may not all forbid extra keys the same way: the merged object can't promise it.
    delete root.additionalProperties;
  }
  return root;
}

function mergeAll(a: JsonSchema, b: JsonSchema): JsonSchema {
  const properties = {
    ...(isObject(a.properties) ? a.properties : {}),
    ...(isObject(b.properties) ? b.properties : {}),
  };
  const required = [
    ...new Set([
      ...(Array.isArray(a.required) ? a.required.map(String) : []),
      ...(Array.isArray(b.required) ? b.required.map(String) : []),
    ]),
  ];
  const { properties: _p, required: _r, ...restB } = b;
  return { ...a, ...restB, properties, ...(required.length ? { required } : {}) };
}

const ENUM_META_KEYS = new Set(["type", "enum", "const", "description", "title", "default", "examples"]);

/** Allowed values of a pure `enum`/`const` schema (no extra structural constraints); null for anything else. */
function enumValues(schema: Record<string, unknown>): unknown[] | null {
  if (!Object.keys(schema).every((k) => ENUM_META_KEYS.has(k))) return null;
  if (Array.isArray(schema.enum)) return schema.enum;
  if ("const" in schema) return [schema.const];
  return null;
}

function mergeUnionProperty(existing: unknown, next: unknown): unknown {
  if (canonicalJson(existing) === canonicalJson(next)) return existing;
  if (!isObject(existing) || !isObject(next)) return {};
  const aVals = enumValues(existing);
  const bVals = enumValues(next);
  if (aVals && bVals) {
    const seen = new Set<string>();
    const values: unknown[] = [];
    for (const v of [...aVals, ...bVals]) {
      const key = canonicalJson(v);
      if (seen.has(key)) continue;
      seen.add(key);
      values.push(v);
    }
    const sameType = existing.type !== undefined && canonicalJson(existing.type) === canonicalJson(next.type);
    const description =
      typeof existing.description === "string"
        ? existing.description
        : typeof next.description === "string"
          ? next.description
          : undefined;
    return {
      ...(sameType ? { type: existing.type } : {}),
      enum: values,
      ...(description ? { description } : {}),
    };
  }
  const branchesOf = (s: Record<string, unknown>) =>
    Array.isArray(s.anyOf) && Object.keys(s).length === 1 ? s.anyOf : [s];
  const seen = new Set<string>();
  const anyOf: unknown[] = [];
  for (const branch of [...branchesOf(existing), ...branchesOf(next)]) {
    const key = canonicalJson(branch);
    if (seen.has(key)) continue;
    seen.add(key);
    anyOf.push(branch);
  }
  return { anyOf };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
