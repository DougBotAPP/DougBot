import { expect, test } from "bun:test";
import { toolInputSchema, usableTools } from "../src/connectors/tool-schema";
import { canonicalJson, inlineRefs, type JsonSchema, validateJson } from "../src/tools/json-schema";
import { madeWhole } from "../src/tools/own-input";
import { repairInput } from "../src/tools/repair-input";
import { toBrainSchema } from "../src/tools/schema-compat";

const names = ["constructor", "toString", "__proto__", "hasOwnProperty", "definitions", "ordinary"];
const text = { type: "string" };
const object = (properties: JsonSchema, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

test("required fields must actually be supplied and repair preserves every named field as data", () => {
  for (const name of names) {
    const schema = object({ [name]: text });
    expect(validateJson(schema, {})).toEqual([`input.${name}: required`]);
    expect(repairInput(schema, {})).toBeNull();
    for (const value of ["", "saved", 31]) {
      const input = { [name]: value };
      const fixed = repairInput(schema, input);
      expect(Object.keys(fixed ?? {})).toEqual([name]);
      expect(fixed?.[name]).toBe(String(value));
      expect(input[name]).toBe(value);
    }
  }
});

test("union properties retain their names through a JSON round trip even for names on Object.prototype", () => {
  for (const name of names)
    for (const op of ["oneOf", "anyOf", "allOf"]) {
      const parts = ["first", "second"].map((v) => object({ [name]: { enum: [v] } }));
      const root = { [op]: parts };
      const copy = structuredClone(root);
      const out = JSON.parse(JSON.stringify(toBrainSchema(root)));
      expect(Object.keys(out.properties)).toEqual([name]);
      expect(out.properties[name]).toEqual({ enum: op === "allOf" ? ["second"] : ["first", "second"] });
      expect(out.required).toEqual([name]);
      expect(root).toEqual(copy);
    }
});

// 7844221811
test("alias repair is independent of field order, refuses ambiguous ids and never replaces an explicit value", () => {
  for (const id of ["fileId", "file_id", "FILE_ID", "fileGid", "file_gid"])
    for (const key of ["file", "id", id])
      for (const wrap of ["arguments", "input", "args", "parameters", "params"]) {
        const schema = object({ [id]: text, other: { type: "integer" } });
        for (const entries of [
          [
            [key, 42],
            ["other", "-3"],
          ],
          [
            ["other", "-3"],
            [key, 42],
          ],
        ]) {
          const given = Object.fromEntries(entries);
          for (const input of [given, { [wrap]: given }, { [wrap]: JSON.stringify(given) }])
            expect(repairInput(schema, input)).toEqual({ [id]: "42", other: -3 });
          if (key !== id) expect(repairInput(schema, { ...given, [id]: "original" })).toBeNull();
        }
        expect(repairInput(object({ [id]: text, teamId: text }), { id: 1 })).toBeNull();
      }
});

test("an ambiguous spelling cannot be guessed, even if a different required key ends in id", () => {
  for (const key of ["my-name", "my name", "MYNAME"]) {
    const schema = object({ my_name: text, myName: text, my_name_id: text }, ["my_name_id"]);
    expect(repairInput(schema, { [key]: "A" })).toBeNull();
  }
});

// 59c6a08e6a, a6075268e5
test("one malformed connector tool cannot discard its siblings, nullable values or required fields", () => {
  for (const field of names)
    for (const bad of [{ type: "number" }, { properties: [] }, false, 42]) {
      const raw = {
        properties: { [field]: { type: "string", nullable: true, enum: [] } },
        required: [field, field, 7],
      };
      const schema = toolInputSchema(raw);
      expect(schema.required).toEqual([field]);
      expect(validateJson(schema, { [field]: null })).toEqual([]);
      expect(validateJson(schema, { [field]: false })).toEqual([`input.${field}: expected string`]);
      const rejected: string[] = [];
      const tools = [raw, bad, raw].map((inputSchema, i) => ({ name: String(i), inputSchema }));
      expect(usableTools(tools, (name) => rejected.push(name)).map((t) => t.name)).toEqual(["0", "2"]);
      expect(rejected).toEqual(["1"]);
    }
});

// fab64d2715, a6075268e5
test("internal pointers expand to their own target and cycles terminate without interpreting data as schemas", () => {
  for (const group of ["definitions", "$defs"])
    for (const name of [...names, "a/b", "a~b", "ä x"]) {
      const ref = `#/${group}/${encodeURIComponent(name.replaceAll("~", "~0").replaceAll("/", "~1"))}`;
      for (const cycle of [false, true]) {
        const target = cycle ? { $ref: ref } : text;
        const root = { [group]: { [name]: target }, properties: { nested: { $ref: ref, default: { $ref: ref } } } };
        const out = inlineRefs(root);
        expect(out.lossy).toBe(cycle);
        expect(out.schema).toEqual({ properties: { nested: { ...(cycle ? {} : text), default: { $ref: ref } } } });
      }
    }
});

// 87298fb109, 3b32b2e1ae
test("length errors identify the exact limit and only the declared short notes may be shortened", () => {
  for (let maxLength = 2; maxLength < 20; maxLength++) {
    const inputSchema = object({ text: { type: "string", maxLength } });
    const input = { text: "a".repeat(maxLength + 1) };
    expect(validateJson(inputSchema, input)).toEqual([`input.text: too long (at most ${maxLength} characters)`]);
    const note = madeWhole({ name: "say_now", inputSchema }, false, input);
    expect(String(note?.input.text).length).toBeLessThanOrEqual(maxLength);
    expect(note?.said.length).toBe(1);
    for (const name of ["send_message", "constructor", "toString", "__proto__"])
      expect(madeWhole({ name, inputSchema }, false, input)).toBeNull();
  }
});

test("object enum membership and union deduplication agree regardless of object key order", () => {
  for (const key of names) {
    const a = { [key]: { n: 1 }, last: [2, 3] },
      b = { last: [2, 3], [key]: { n: 1 } };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(validateJson({ enum: [a] }, b)).toEqual([]);
    expect(validateJson({ enum: [a] }, { ...b, last: [3, 2] })).toHaveLength(1);
  }
});

test("repair never erases non-Latin letters or uses an empty spelling to choose an id", () => {
  for (const [field, key] of [
    ["姓名", "年龄"],
    ["住所", "氏名"],
    ["café", "caf"],
    ["счёт", "имя"],
    ["数Id", "___"],
    ["id", "---"],
  ] as const) {
    const schema = object({ [field]: text });
    expect(repairInput(schema, { [key]: "A" })).toBeNull();
    expect(repairInput(schema, { [field]: "A" })).toEqual({ [field]: "A" });
  }
});

test("in an open schema two candidate values for one missing key cannot be settled by input order", () => {
  for (const a of ["file_id", "FILEID", "file", "id"])
    for (const b of ["file-id", "File_Id"]) {
      const schema = { type: "object", properties: { fileId: text }, required: ["fileId"] };
      expect(repairInput(schema, { [a]: "first", [b]: "second" })).toBeNull();
      expect(repairInput(schema, { [b]: "second", [a]: "first" })).toBeNull();
    }
});

// 61089f2fc9
test("free text containing commas stays whole, while shaped lists split only when every part fits", () => {
  for (let size = 2; size <= 10; size++) {
    const parts = Array.from({ length: size }, (_, i) => String(i));
    for (const separator of [",", ", ", " ,  "]) {
      const joined = parts.join(separator);
      const numeric = object({ items: { type: "array", items: { ...text, pattern: "^[0-9]+$" } } });
      for (const field of [text, { ...text, pattern: ".+" }, { ...text, pattern: "[" }]) {
        const schema = object({ items: { type: "array", items: field } });
        expect(repairInput(schema, { items: joined })).toEqual({ items: [joined] });
      }
      expect(repairInput(numeric, { items: joined })).toEqual({ items: parts });
      for (let pos = 0; pos < size; pos++) {
        const invalid = parts.map((p, i) => (i === pos ? "other" : p)).join(separator);
        expect(repairInput(numeric, { items: invalid })).toEqual({ items: [invalid] });
      }
    }
  }
});

test("many alternatives keep enum choices, then structural constraints in first-seen order", () => {
  for (const key of ["oneOf", "anyOf"]) {
    for (const size of [2, 3, 16, 128]) {
      const choices = Array.from({ length: size }, (_, i) => ({ enum: [i, 0], type: "integer" }));
      const limits = Array.from({ length: size }, (_, i) => ({ minimum: i, type: "integer" }));
      const merged = { enum: choices.map((_, i) => i), type: "integer" };
      for (const extra of [[], [...limits, ...limits]]) {
        const parts = [...choices, ...extra].map((filter) => object({ filter }));
        const input = { [key]: parts };
        const before = structuredClone(input);
        expect(toBrainSchema(input).properties).toEqual({
          filter: extra.length ? { anyOf: [merged, ...limits] } : merged,
        });
        expect(input).toEqual(before);
      }
    }
  }
});
