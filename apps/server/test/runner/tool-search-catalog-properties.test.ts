import { afterEach, expect, test } from "bun:test";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  type BrainTool,
  CONNECTOR_CATALOG,
  catalogList,
  catalogPrefix,
  connectorScope,
  DIRECTORY_MAX_TOOLS,
  describeTools,
  EVERY_TOOL,
  exposedToolName,
  presentTools,
  queryNames,
  searchTools,
  type ToolContext,
  type ToolDefinition,
  toolRanker,
  validateJson,
  withToolGroup,
} from "@dougbot/engine";
import { toolSearchHint } from "../../runner/tool-search";

// Replay the runner's advice against the engine's own listings. Only the discovery tools may run.
const apps = Object.values(CONNECTOR_CATALOG);
const tools = apps.flatMap((app) => {
  const toolPrefix = catalogPrefix(app.id).replaceAll("-", "_");
  return Object.entries(app.tools).map(
    ([verb, spec]): ToolDefinition => ({
      name: exposedToolName(toolPrefix, verb),
      description: `[${app.label}] ${app.scopes[spec.scope]?.description ?? app.description}`,
      scope: connectorScope(app.id, spec.scope),
      connectionId: app.id,
      connectorLabel: app.label,
      toolPrefix,
      sensitive: spec.sensitive,
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        throw Error("ToolSearch must never invoke an app");
      },
    }),
  );
});
const catalog = tools.map((t) => withToolGroup(t, t.connectorLabel ?? ""));
const cli = catalogList(catalog);

function advice<T extends BrainTool>(listed: T[], query: string, hit: string) {
  const hint = toolSearchHint(
    listed.map((t) => `mcp__agentes__${t.name}`),
    {
      tool_input: { query },
      tool_response: { matches: [`mcp__agentes__${hit}`] },
    },
  );
  if (!hint) throw Error(`No next call for ${query}`);
  return Array.from(hint.matchAll(/mcp__agentes__(tool_search|tool_describe|find_tools) (\{[^}]+\})/g), (match) => {
    const tool = listed.find((t) => t.name === match[1]);
    if (!tool || !match[2]) throw Error(hint);
    const input: Record<string, unknown> = JSON.parse(match[2]);
    expect(validateJson(tool.inputSchema, input)).toEqual([]);
    return { tool, input };
  });
}

test("4ed2c214ea: after an unrelated ToolSearch hit, every app label leads to that app in both searches", () => {
  const rank = toolRanker(tools, "");
  for (const app of apps) {
    const [next] = advice(cli, `+${app.label}`, "edit_instructions");
    if (next?.tool.name !== "tool_search") throw Error(app.label);
    expect(next.input.query).toBe(app.label);
    const query = String(next.input.query);
    const [best] = searchTools(catalog, next.input);
    expect(tools.find((t) => t.name === best?.name)?.connectionId).toBe(app.id);
    expect(rank(query)[0]?.connectionId).toBe(app.id);
    expect(queryNames(query)(app.label)).toBe(true);
  }
});

let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
afterEach(async () => {
  await database?.close();
  database = undefined;
});

test("4ed2c214ea, 00a85342ad: following a missed selection reaches the same tools before and after loading GitHub", async () => {
  database = await createTestDatabase();
  const ctx = { db: database.db, orgId: crypto.randomUUID() } as ToolContext;
  const selected = tools.filter((t) => t.connectionId === "github" || t.connectionId === "sentry");
  expect(selected.filter((t) => t.connectionId === "github").length).toBeGreaterThan(DIRECTORY_MAX_TOOLS);
  expect(selected.some((t) => t.connectionId === "sentry")).toBe(true);
  const listings = [[], ["github"], [EVERY_TOOL]].map((groups) => presentTools(selected, undefined, groups));
  for (let i = 0; i < selected.length; i += 10) {
    const names = selected.slice(i, i + 10).map((t) => t.name);
    const query = (hit: string) => `select:mcp__agentes__${hit},${names.map((n) => `mcp__agentes__${n}`).join(",")}`;
    const described = advice(cli, query("tool_search"), "tool_search").flatMap(({ tool, input }) => {
      expect(tool.name).toBe("tool_describe");
      return describeTools(catalog, input)
        .filter((t) => t.inputSchema)
        .map((t) => t.name);
    });
    expect(described).toEqual(names);
    for (const listing of listings) {
      const found = [];
      for (const { tool, input } of advice(listing, query("find_tools"), "find_tools")) {
        expect(tool.name).toBe("find_tools");
        const { content } = await tool.execute(input, ctx);
        for (const match of content.matchAll(/^- ([\w-]+)(?: \([^)]+\))?: .*\n {2}input: /gm)) found.push(match[1]);
      }
      expect(found).toEqual(names);
    }
  }
});
