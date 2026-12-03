import { describe, expect, test } from "bun:test";
import { inlineRefs, nestsTooDeep, SCHEMA_LIMITS, validateJson } from "../src";

const isRef = (schema: unknown) => JSON.stringify(schema).includes("$ref");

describe("a schema that names itself", () => {
  test("validating follows no ref: a self-referencing schema checks what it says and nothing more", () => {
    expect(validateJson({ $ref: "#" }, { a: { b: 1 } })).toEqual([]);
    const tree = { type: "object", properties: { next: { $ref: "#" } } };
    expect(validateJson(tree, { next: { next: {} } })).toEqual([]);
    expect(validateJson({ type: "object", $ref: "#/$defs/a", additionalProperties: false }, { x: 1 })).toEqual([]);
  });

  test("validating stops at its depth, even over a schema that holds itself", () => {
    const loop: Record<string, unknown> = { type: "array" };
    loop.items = loop;
    let value: unknown = 1;
    for (let i = 0; i < 100_000; i++) value = [value];
    expect(validateJson(loop, value)).toEqual([]);
  });

  test("a key like `constructor` names no property of the schema's", () => {
    expect(validateJson({ type: "object", properties: {} }, { constructor: 1 })).toEqual([]);
  });

  test("`#`, `#/$defs`, `#/definitions` and any pointer in a circle become anything", () => {
    expect(inlineRefs({ $ref: "#" })).toEqual({ schema: {}, lossy: true });
    const around = inlineRefs({
      type: "object",
      definitions: {
        a: { type: "object", properties: { b: { $ref: "#/definitions/b" } } },
        b: { $ref: "#/definitions/a" },
      },
      properties: { a: { $ref: "#/definitions/a" }, own: { type: "array", items: { $ref: "#/properties/own" } } },
    });
    expect(around.lossy).toBe(true);
    expect(isRef(around.schema)).toBe(false);
    expect(around.schema.properties).toEqual({
      a: { type: "object", properties: { b: {} } },
      own: { type: "array", items: {} },
    });
  });

  test("a ref that goes somewhere loses nothing; a property or a default may be spelled like a keyword", () => {
    const out = inlineRefs({
      type: "object",
      $defs: { id: { type: "string" } },
      properties: {
        definitions: { $ref: "#/$defs/id" },
        same: { $ref: "#/properties/definitions" },
        raw: { default: { $ref: "#" }, enum: [{ $ref: "#" }] },
      },
    });
    expect(out.lossy).toBe(false);
    expect(out.schema.properties).toEqual({
      definitions: { type: "string" },
      same: { type: "string" },
      raw: { default: { $ref: "#" }, enum: [{ $ref: "#" }] },
    });
  });

  test("refs that multiply stay within the budget", () => {
    const $defs: Record<string, unknown> = { d30: { type: "string" } };
    for (let i = 0; i < 30; i++) {
      const next = { $ref: `#/$defs/d${i + 1}` };
      $defs[`d${i}`] = { type: "object", properties: { x: next, y: next } };
    }
    const started = performance.now();
    const out = inlineRefs({ type: "object", $defs, properties: { root: { $ref: "#/$defs/d0" } } });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(out.lossy).toBe(true);
    expect(JSON.stringify(out.schema).length).toBeLessThan(SCHEMA_LIMITS.expanded * 100);
    expect(out.schema.properties).toHaveProperty("root");
  });

  test("nesting is measured without recursion", () => {
    let deep: unknown = {};
    for (let i = 0; i < 200_000; i++) deep = { items: deep };
    expect(nestsTooDeep(deep)).toBe(true);
    expect(nestsTooDeep({ type: "object", properties: { a: { type: "string" } } })).toBe(false);
  });
});
