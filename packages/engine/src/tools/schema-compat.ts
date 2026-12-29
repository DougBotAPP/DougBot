import {
  canonicalJson,
  inlineRefs,
  isSchemaObject as isObject,
  type JsonSchema,
  schemaProperties,
} from "./json-schema";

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
export function toBrainSchema(schema: JsonSchema, target: "cli" | "connector" = "cli"): JsonSchema {
  const expanded = inlineRefs(isObject(schema) ? schema : {});
  // Connectors accept intact nested refs. If any failed, reuse the bounded expansion we just checked.
  if (
    target === "connector" &&
    !expanded.lossy &&
    !["$ref", "allOf", "anyOf", "oneOf"].some((k) => schema[k] !== undefined)
  )
    return schema;
  const root = flattenTop(expanded.schema);
  const { $defs: _d, definitions: _defs, $schema: _s, $id: _i, ...rest } = root;
  const out: JsonSchema = { ...rest, type: "object" };
  if (!isObject(out.properties)) out.properties = {};
  return out;
}

const requiredOf = (s: JsonSchema) => (Array.isArray(s.required) ? s.required.map(String) : []);

function flattenTop(root: JsonSchema): JsonSchema {
  // inlineRefs gives us a private tree. Merge each keyword once, without re-copying the growing prefix.
  if (Array.isArray(root.allOf)) {
    const parts = root.allOf.filter(isObject);
    delete root.allOf;
    if (parts.length) {
      const properties = new Map(Object.entries(schemaProperties(root)));
      const required = new Set(requiredOf(root));
      for (const part of parts) {
        const merged = flattenTop(part);
        for (const [k, v] of Object.entries(merged)) {
          if (k !== "properties" && k !== "required")
            Object.defineProperty(root, k, { value: v, enumerable: true, writable: true, configurable: true });
        }
        for (const [k, v] of Object.entries(schemaProperties(merged))) properties.set(k, v);
        for (const name of requiredOf(merged)) required.add(name);
      }
      root.properties = Object.fromEntries(properties);
      if (required.size) root.required = [...required];
      if (parts.length > 1) delete root.additionalProperties;
    }
  }
  for (const key of ["oneOf", "anyOf"] as const) {
    const variants = root[key];
    if (!Array.isArray(variants)) continue;
    delete root[key];
    const objects = variants.filter(isObject).map(flattenTop);
    if (!objects.length) continue;
    const columns = new Map<string, unknown[]>();
    for (const obj of [root, ...objects]) {
      for (const [name, prop] of Object.entries(schemaProperties(obj))) {
        const column = columns.get(name);
        if (column) column.push(prop);
        else columns.set(name, [prop]);
      }
    }
    root.properties = Object.fromEntries(Array.from(columns, ([name, props]) => [name, unionProperty(props)]));
    const sets = objects.map((v) => new Set(requiredOf(v)));
    const common = [...(sets[0] ?? [])].filter((name) => sets.every((s) => s.has(name)));
    const required = new Set([...requiredOf(root), ...common]);
    if (required.size) root.required = [...required];
    const notes = objects
      .map((v, i) => (typeof v.description === "string" && v.description ? `(${i + 1}) ${v.description}` : ""))
      .filter(Boolean);
    if (notes.length)
      root.description = [typeof root.description === "string" ? root.description : "", `One of: ${notes.join(" ")}`]
        .filter(Boolean)
        .join(" ");
    delete root.additionalProperties;
  }
  return root;
}

const ENUM_META_KEYS = new Set(["type", "enum", "const", "description", "title", "default", "examples"]);

function enumValues(schema: JsonSchema): unknown[] | null {
  if (!Object.keys(schema).every((k) => ENUM_META_KEYS.has(k))) return null;
  if (Array.isArray(schema.enum)) return schema.enum;
  return Object.hasOwn(schema, "const") ? [schema.const] : null;
}

const branchesOf = (s: JsonSchema) => (Array.isArray(s.anyOf) && Object.keys(s).length === 1 ? s.anyOf : [s]);

/** Accumulate choices or branches once, in declaration order. The first structural alternative
 * turns a previously combined enum into one branch. Never extend an array owned by the caller. */
function unionProperty(props: unknown[]): unknown {
  let result = props[0];
  if (props.length === 1) return result;
  let mode: "enum" | "anyOf" | undefined;
  const seen = new Set<string>();
  let values: unknown[] = [];
  function add(items: unknown[]) {
    for (const value of items) {
      const key = canonicalJson(value);
      if (seen.has(key)) continue;
      seen.add(key);
      values.push(value);
    }
  }
  for (let i = 1; i < props.length; i++) {
    const next = props[i];
    if (!mode && canonicalJson(result) === canonicalJson(next)) continue;
    if (!isObject(result) || !isObject(next)) {
      result = {};
      mode = undefined;
      continue;
    }
    const a = enumValues(result);
    const b = enumValues(next);
    const kind = a && b ? "enum" : "anyOf";
    if (kind !== mode) {
      mode = kind;
      seen.clear();
      values = [];
      add(a && b ? a : branchesOf(result));
    }
    if (a && b) {
      add(b);
      const sameType = result.type !== undefined && canonicalJson(result.type) === canonicalJson(next.type);
      const description = typeof result.description === "string" ? result.description : next.description;
      result = {
        ...(sameType ? { type: result.type } : {}),
        enum: values,
        ...(typeof description === "string" && description ? { description } : {}),
      };
    } else {
      add(branchesOf(next));
      result = { anyOf: values };
    }
  }
  return result;
}
