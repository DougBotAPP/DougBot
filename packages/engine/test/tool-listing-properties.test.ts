import { expect, test } from "bun:test";
import { MCP_ALWAYS_LOAD, MCP_TOOLS_MAX } from "@dougbot/adapters";
import type { Executor } from "@dougbot/db";
import { mcpListing, recordToolsList, toolsListWeight } from "../src/cli-session/weight";

const tool = (i: number) => ({
  name: `tool_${i}`,
  description: `private text ${'😀\n"á'.repeat(i % 7)}`,
  inputSchema: { type: "object" as const, properties: {} },
  upFront: i % 2 === 0,
});

// 0a2370e787
test("bounds disappear only in schemas, never in the sample values a tool provides", () => {
  for (const key of ["examples", "example", "default", "const", "enum"]) {
    for (const maxLength of [3999, 4000, 4001]) {
      const data = { maxLength, minLength: 1, $ref: "ordinary text" };
      const value = key === "examples" || key === "enum" ? [data] : data;
      const field = { type: "string", minLength: 1, maxLength, [key]: value };
      const schema = { type: "object", properties: { maxLength: field } };
      const [listed] = mcpListing([{ ...tool(1), inputSchema: schema }]);
      expect(listed?.inputSchema.properties).toEqual({
        maxLength: { type: "string", ...(maxLength < 4000 ? { maxLength } : {}), [key]: value },
      });
      expect(field.minLength).toBe(1);
    }
  }
});

// 714dbf07f0, 3b6322d399
test("list weights match the exact wire serialization, preserve priority metadata and never log descriptions", () => {
  for (const count of [0, 1, 2, 20, 21, 100, MCP_TOOLS_MAX - 1, MCP_TOOLS_MAX]) {
    const tools = Array.from({ length: count }, (_, i) => tool(i));
    const listed = mcpListing(tools);
    expect(listed.map((t) => t.name)).toEqual(tools.map((t) => t.name));
    expect(listed.map((t) => !!t._meta?.[MCP_ALWAYS_LOAD])).toEqual(tools.map((t) => t.upFront));
    for (const top of [0, 1, 20, count]) {
      const weight = toolsListWeight(listed, top);
      expect(weight.chars).toBe(JSON.stringify(listed).length);
      expect(weight.descriptionChars).toBe(tools.reduce((n, t) => n + t.description.length, 0));
      expect(weight.heaviest).toEqual(
        listed
          .map((t) => [t.name, JSON.stringify(t).length] as const)
          .sort((a, b) => b[1] - a[1])
          .slice(0, top),
      );
      expect(JSON.stringify(weight)).not.toContain("private text");
    }
  }
});

// 714dbf07f0
test("a change in how many tools were truncated is recorded even if the visible list is unchanged", () => {
  for (const n of [1, 2, 5]) {
    const id = { orgId: "workspace", runId: Bun.randomUUIDv7() };
    let writes = 0;
    const db = {
      execute: async () => {
        writes++;
        return [{ seq: writes }];
      },
    } as unknown as Executor;
    const listed = mcpListing(Array.from({ length: MCP_TOOLS_MAX }, (_, i) => tool(i)));
    for (const extra of [0, 0, n, n, n + 1, 0]) recordToolsList(db, id, listed, listed.length + extra);
    expect(writes).toBe(4);
  }
});

test("a failed weight write can be retried while duplicate in-flight writes still coalesce", async () => {
  for (const repeats of [2, 3, 7]) {
    const id = { orgId: "workspace", runId: Bun.randomUUIDv7() };
    let writes = 0;
    const db = {
      execute: async () => {
        if (++writes === 1) throw new Error("offline");
        return [{ seq: writes }];
      },
    } as unknown as Executor;
    const listed = mcpListing([tool(1)]);
    for (let i = 0; i < repeats; i++) recordToolsList(db, id, listed);
    expect(writes).toBe(1);
    await Bun.sleep(0);
    for (let i = 0; i < repeats; i++) recordToolsList(db, id, listed);
    expect(writes).toBe(2);
  }
});

// 0a2370e787, 59c6a08e6a
test("every map of schemas treats its keys as names, including data keywords and inherited names", () => {
  for (const map of ["properties", "patternProperties", "dependentSchemas"]) {
    for (const name of ["default", "enum", "examples", "required", "__proto__", "properties", "maxLength"]) {
      const field = { type: "string", minLength: 1, maxLength: 8000, default: { minLength: 1 } };
      const inputSchema = { type: "object", [map]: { [name]: field } };
      const [listed] = mcpListing([{ ...tool(1), inputSchema }]);
      const wire = JSON.parse(JSON.stringify(listed?.inputSchema));
      expect(wire[map]).toEqual({ [name]: { type: "string", default: { minLength: 1 } } });
      expect(field.maxLength).toBe(8000);
    }
  }
});
