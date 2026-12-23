import { expect, test } from "bun:test";
import {
  CONNECTOR_CATALOG,
  catalogPrefix,
  connectorScope,
  DIRECTORY_MAX_CHARS,
  describeTools,
  exposedToolName,
  presentTools,
  searchAnswer,
  searchTools,
  type ToolDefinition,
  toolRanker,
  withoutDirectories,
  withToolGroup,
} from "../src";
import { googleWorkspace } from "../src/connectors/native/google-workspace";

const service = "google-workspace";
const app = CONNECTOR_CATALOG[service];
if (!app) throw Error(service);
const { label, tools: verbs } = app;

function account(number: number) {
  const toolPrefix = catalogPrefix(service) + (number === 1 ? "" : `_${number}`);
  return Object.entries(googleWorkspace.tools).map(([verb, tool]): ToolDefinition => {
    const mapped = verbs[verb];
    if (!mapped) throw Error(verb);
    return {
      name: exposedToolName(toolPrefix, verb),
      description: tool.description,
      inputSchema: { type: "object", ...tool.input, additionalProperties: false },
      scope: connectorScope(service, mapped.scope),
      connectionId: toolPrefix,
      connectorLabel: label,
      toolPrefix,
      execute: async () => {
        throw Error("Catalog lookups must not invoke Google");
      },
    };
  });
}

test("00a85342ad: crossing the aggregate character limit keeps each original definition exactly once", () => {
  const group = account(1).slice(0, 4);
  const other = account(2).slice(0, 4);
  for (const field of ["description", "schema"]) {
    const tools = group.map((t) => ({ ...t, inputSchema: { ...t.inputSchema, description: "" } }));
    const last = tools.at(-1);
    if (!last) throw Error("Empty app");
    const size = tools.reduce(
      (n, t) => n + t.name.length + t.description.length + JSON.stringify(t.inputSchema).length,
      0,
    );
    const original = last.description;
    for (const delta of [-1, 0, 1, 0]) {
      const padding = " ".repeat(DIRECTORY_MAX_CHARS - size + delta);
      if (field === "description") last.description = original + padding;
      else last.inputSchema.description = padding;
      const interleaved = tools.flatMap((t, i) => [t, ...other.slice(i, i + 1)]);
      const shown = presentTools(interleaved);
      const own = shown.filter((t) => t.connectionId === last.connectionId);
      expect(own.map((t) => t.name)).toEqual(
        delta > 0 ? [`${last.toolPrefix}_find_tools`, `${last.toolPrefix}_use_tool`] : tools.map((t) => t.name),
      );
      const restored = withoutDirectories(shown);
      expect(restored).toHaveLength(interleaved.length);
      for (const t of interleaved) expect(restored.find((r) => r.name === t.name)).toBe(t);
    }
  }
});

test("8eabc9dbb6: qualified lookups never read unrelated descriptions or schemas to rank a match", () => {
  const tools = [...account(1), ...account(2)];
  const read = new Set<string>();
  const observed = tools.map((t) => ({
    name: t.name,
    get description() {
      read.add(t.name);
      return t.description;
    },
    get inputSchema() {
      read.add(t.name);
      return t.inputSchema;
    },
  }));
  const rank = toolRanker(observed, "");
  for (const t of tools) {
    read.clear();
    const query = `mcp__agentes__${t.name}`;
    expect(rank(query)[0]?.name).toBe(t.name);
    expect(searchTools(observed, { query })[0]?.inputSchema).toBe(t.inputSchema);
    expect([...read]).toEqual([t.name]);
  }
});

test("8eabc9dbb6, 00a85342ad: qualified batches beyond the 200-name app summary outrank a sibling account's spaced name", () => {
  const tools = Array.from({ length: 8 }, (_, i) => account(i + 1)).flat();
  const catalog = tools.map((t) => withToolGroup(t, label));
  const perAccount = Object.keys(googleWorkspace.tools).length;
  const summary = 200;
  expect(catalog.length).toBeGreaterThan(summary);
  for (const listed of [catalog, [...catalog].reverse()]) {
    expect(searchAnswer(listed, { query: label })).toMatchObject({
      all: { [label]: listed.slice(0, summary).map((t) => t.name) },
    });
    for (let i = summary; i < listed.length; i += 5) {
      const batch = listed.slice(i, i + 5);
      const names = batch.map((t, j) => (j % 2 ? "default_api:" : "mcp__agentes__") + t.name);
      const sibling = listed[i - perAccount];
      if (!sibling) throw Error("No matching action on the previous account");
      const queries = [sibling.name.replaceAll("_", " "), ...names];
      const found = searchTools(listed, { queries, limit: batch.length });
      expect(found.map((r) => r.name).sort()).toEqual(batch.map((t) => t.name).sort());
      const described = describeTools(listed, { names });
      for (const [j, t] of batch.entries()) {
        expect(described[j]?.name).toBe(t.name);
        expect(described[j]?.inputSchema).toBe(t.inputSchema);
      }
    }
  }
});

test("8eabc9dbb6 59c6a08e6a: batches of exact names behave like individual lookups, in request order", () => {
  const tools = [...account(1), ...account(2)];
  const read = new Set<string>();
  const observed = tools.map((t) => ({
    name: t.name,
    get description() {
      read.add(t.name);
      return t.description;
    },
    get inputSchema() {
      read.add(t.name);
      return t.inputSchema;
    },
  }));
  for (const n of [1, 2, 3, 5, 8, 10]) {
    const batch = tools.slice(-n).reverse();
    const names = batch.map((t) => t.name);
    const queries = names.map((name, i) => ["", "default_api:", "mcp__agentes__"][i % 3] + name);
    if (n < 10) queries.push(names[0] as string);
    for (const limit of [1, 3, 8, 10]) {
      read.clear();
      const found = searchTools(observed, { queries, limit });
      expect(found.map((t) => t.name)).toEqual(names.slice(0, limit));
      expect([...read]).toEqual(names.slice(0, limit));
      for (const [i, t] of found.entries()) expect(t.inputSchema).toBe(i < 2 ? batch[i]?.inputSchema : undefined);
    }
  }
});
