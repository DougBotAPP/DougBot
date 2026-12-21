import { expect, test } from "bun:test";
import {
  type BrainTool,
  DISCOVERY_TOOLS,
  describeTools,
  discoveryTools,
  rankTools,
  searchTools,
  type ToolDefinition,
  toolRanker,
  unwrapToolCall,
  WORKSPACE_ACTIONS,
  withToolGroup,
} from "../src";
import { CONNECTOR_CATALOG } from "../src/connectors/catalog";
import { exposedToolName } from "../src/connectors/mcp";
import { GOOGLE_GMAIL_SEND_SCOPE } from "../src/connectors/native/google/oauth";
import { signInCoversTool } from "../src/connectors/native/oauth-scopes";
import { NATIVE_SERVICES } from "../src/connectors/native/services";
import { noteToolHunt, TOOL_HUNT, type ToolHuntState } from "../src/tool-hunt";
import { presentTools, resolveCall, searchGaps } from "../src/tools/directory";

import { toolWords, waysToSay } from "../src/tools/tool-words";

// Only published definitions, including the actual descriptions and schemas. Never open a connection.
const groups = Object.entries(NATIVE_SERVICES).map(([id, service]) => {
  const prefix = id.replaceAll("-", "_");
  const connector = CONNECTOR_CATALOG[id];
  if (!connector) throw new Error(id);
  const tools = Object.entries(service.tools).map(([verb, tool]) => {
    const name = exposedToolName(prefix, verb);
    return withToolGroup({ name, description: tool.description, inputSchema: tool.input }, connector.label);
  });
  return { prefix, tools, connector };
});
const noExecution = async (): Promise<never> => {
  throw new Error("discovery cannot execute a tool");
};
const all = groups.flatMap((g) => g.tools);
const actions = WORKSPACE_ACTIONS.map((a) => ({ name: a.id, description: a.does, inputSchema: a.input }));

test("every native connector subset: both discovery paths return the requested definition and no other account", () => {
  // 59c6a08e6a. A qualified name used to find a different action, even on a different service.
  expect(new Set(all.map((t) => t.name)).size).toBe(all.length);
  for (let mask = 0; mask < 2 ** groups.length; mask++) {
    const available = groups.flatMap((g, i) => (mask & (1 << i) ? g.tools : []));
    for (const tools of [available, [...available].reverse()]) {
      const rank = toolRanker(tools, "");
      for (const t of tools) {
        for (const query of [t.name, `mcp__agentes__${t.name}`, `default_api:${t.name}`]) {
          expect(rank(query)).toEqual([t]);
          const result = searchTools(tools, { query });
          expect(result.map((r) => r.name)).toEqual([t.name]);
          expect(result[0]?.inputSchema).toBe(t.inputSchema);
        }
      }
    }
  }
});

test("connector-local names, workspace actions and spaced names rank first on both paths", () => {
  for (const { prefix, tools } of groups) {
    for (const t of tools) {
      const local = t.name.slice(prefix.length + 1);
      expect(rankTools(tools, prefix, local)[0]).toBe(t);
    }
  }
  for (const tools of [all, actions]) {
    const rank = toolRanker(tools, "");
    for (const t of tools) {
      const query = t.name.replaceAll("_", " ");
      expect(rank(query)[0]?.name).toBe(t.name);
      expect(searchTools(tools, { query })[0]?.name).toBe(t.name);
    }
  }
});

test("a batch is independent of query order, prior lookups and connector listing order", () => {
  // Exercise literal words, repeated words and synonyms on production definitions.
  const forward = toolRanker(all, "");
  const reverse = toolRanker([...all].reverse(), "");
  for (const t of all) {
    const query = t.description.split(/[.!?]/)[0] ?? "";
    const expected = rankTools(all, "", query);
    expect(expected).toContain(t);
    expect(forward(query)).toEqual(expected);
    expect(reverse(query)).toEqual(expected);
    expect(reverse(`${query} ${query}`)).toEqual(expected);
  }
});

test("a new listing never reuses a removed tool's schema and discovery cannot invoke itself", () => {
  const hidden = discoveryTools(all);
  const listed: BrainTool[] = [...all, ...hidden];
  for (const { tools } of groups) {
    const rest = listed.filter((t) => !tools.includes(t));
    const rank = toolRanker(
      rest.filter((t) => !DISCOVERY_TOOLS.has(t.name)),
      "",
    );
    for (const t of tools) {
      const query = t.name;
      expect(rank(query)).not.toContain(t);
      expect(searchTools(rest, { query }).some((r) => r.name === query)).toBe(false);
      expect(describeTools(rest, { name: query })[0]?.inputSchema).toBeUndefined();
    }
  }
  for (const tool of hidden) {
    for (const name of [tool.name, `mcp__agentes__${tool.name}`, `default_api:${tool.name}`]) {
      expect(searchTools(listed, { query: name }).some((r) => DISCOVERY_TOOLS.has(String(r.name)))).toBe(false);
      expect(unwrapToolCall({ name }).ok).toBe(false);
    }
  }
});

test("object and JSON arguments preserve the same approval reason, with inner fields taking precedence", () => {
  for (const tool of all) {
    for (const args of [{}, { why: tool.description }]) {
      const input = { name: tool.name, why: tool.name };
      const decoded = unwrapToolCall({ ...input, arguments: args });
      expect(decoded).toEqual({ ok: true, name: tool.name, input: { why: tool.name, ...args } });
      expect(unwrapToolCall({ ...input, arguments: JSON.stringify(args) })).toEqual(decoded);
    }
  }
});

test("2d3504f4e8: a missing account never resolves to the same action on another account", () => {
  for (const { prefix, tools } of groups) {
    for (const t of tools) {
      const verb = t.name.slice(prefix.length + 1);
      const accounts = [prefix, ...[2, 3, 10, 100].map((n) => `${prefix}_${n}`)];
      const definitions: ToolDefinition[] = accounts.map((account) => ({
        ...t,
        scope: "",
        name: exposedToolName(account, verb),
        execute: noExecution,
      }));
      for (const missing of definitions) {
        const present = definitions.filter((t) => t !== missing);
        const byName = new Map(present.map((t) => [t.name, t]));
        for (const name of [missing.name, `mcp__agentes__${missing.name}`, `default_api:${missing.name}`]) {
          const result = resolveCall(present, byName, { name, input: {} });
          expect("error" in result && result.error).toContain("other accounts");
          expect(describeTools(present, { name })[0]?.inputSchema).toBeUndefined();
        }
      }
    }
  }
});

test("7075d5bb51: every subset of published Google scopes allows sending exactly when gmail.send was granted", () => {
  const connector = "google-workspace";
  const service = NATIVE_SERVICES[connector];
  if (!service) throw new Error(connector);
  const scopes = [...new Set(Object.values(service.tools).flatMap((t) => t.requiredOAuthScopes ?? []))];
  expect(scopes).toContain(GOOGLE_GMAIL_SEND_SCOPE);
  for (const name of ["gmail_send", "gmail_reply", "gmail_forward"]) {
    expect(service.tools[name]).toBeDefined();
    for (let i = 0; i < 2 ** scopes.length; i++) {
      const granted = scopes.filter((_, bit) => i & (1 << bit));
      for (const separator of [" ", ",", "\n", ", "]) {
        const oauthScopes = granted.join(separator);
        expect(signInCoversTool({ connector, oauthScopes }, name)).toBe(granted.includes(GOOGLE_GMAIL_SEND_SCOPE));
      }
    }
    expect(signInCoversTool({ connector, oauthScopes: null }, name)).toBe(true);
  }
});

test("43721776d7: no translation or cognate matches a catalog term as strongly as the word itself", () => {
  const vocabulary = new Set(all.flatMap((t) => toolWords(`${t.name} ${t.description}`)));
  for (const word of vocabulary) {
    const [literal, ...alternatives] = waysToSay(word, vocabulary);
    expect(literal).toEqual({ w: word, share: 1 });
    for (const { share, w } of alternatives) {
      expect(share).toBeLessThan(1);
      expect(vocabulary.has(w)).toBe(true);
    }
  }
});

test("892209bffd: a batch reports only the missing permissions per query and never exposes a denied schema", () => {
  const catalog = groups.flatMap(({ tools, prefix, connector }) =>
    tools.map((t) => {
      const scope = connector.tools[t.name.slice(prefix.length + 1)]?.scope;
      if (!scope) throw new Error(t.name);
      const permission = { id: `${connector.id}:${scope}`, label: connector.scopes[scope]?.label ?? scope };
      const tool: ToolDefinition = { ...t, scope: permission.id, execute: noExecution };
      return { tool, permissions: [permission] };
    }),
  );
  for (const { tool, permissions } of catalog) {
    const usable = catalog.filter((x) => x.tool !== tool).map((x) => x.tool);
    const blocked = { tools: [{ tool, permissions }], ask: "request_permission" };
    const query = tool.name;
    const gaps = searchGaps(query, usable, blocked);
    expect(gaps.join("\n")).toContain(`permission "${tool.scope}"`);
    expect(gaps.join("\n")).toContain(`- ${query}:`);
    expect(gaps.join("\n")).not.toContain("input:");
    const batch = [usable[0]?.name ?? "", query, tool.description, query];
    expect(searchGaps(batch, usable, blocked)).toEqual(batch.flatMap((q) => searchGaps(q, usable, blocked)));
    expect(searchGaps(query, [...usable, tool], { tools: [], ask: null })).toEqual([]);
  }
});

test("Gemini's default_api: prefix resolves to the same call and authority, directly and through use_tool", () => {
  const definitions: ToolDefinition[] = all.map((t) => ({ ...t, scope: t.name, execute: noExecution }));
  const allTools = new Map(definitions.map((t) => [t.name, t]));
  for (const tool of definitions)
    for (const allowed of [true, false]) {
      const visible = allowed ? definitions : definitions.filter((t) => t !== tool);
      const shown = presentTools(visible, undefined, ["*"]);
      const args = { why: tool.description };
      const name = `default_api:${tool.name}`;
      const expected = { call: { name: tool.name, input: args } };
      expect(resolveCall(shown, allTools, { name, input: args })).toEqual(expected);
      const input: Record<string, unknown> = { tool: name, arguments: args };
      expect(resolveCall(shown, allTools, { name: "use_tool", input })).toEqual(expected);
      const available = new Map(visible.map((t) => [t.name, t]));
      if (!allowed) expect("error" in resolveCall(shown, available, { name, input: args })).toBe(true);
      expect("error" in resolveCall(shown, allTools, { name: `other_api:${tool.name}`, input: args })).toBe(true);
    }
});

// e098905069. The loop detector must use the same names as the gateway, or useful work ends a run.
test("a successful tool closes its own search under every accepted directory key and harness prefix", () => {
  for (const { prefix, tools } of groups)
    for (const tool of tools) {
      const search = {
        name: "find_tools",
        input: { query: tool.name },
        content: `- ${tool.name}: ${tool.description}`,
        isError: false,
      };
      const open = noteToolHunt(undefined, [search]).state;
      for (const harness of ["", "mcp__agentes__", "default_api:"]) {
        const full = `${harness}${tool.name}`;
        const local = `${harness}${tool.name.slice(prefix.length + 1)}`;
        const aliases = ["tool", "name", "tool_name"].flatMap((key) => [
          { name: `${harness}use_tool`, input: { [key]: full, arguments: {} } },
          { name: "use_tool", input: { arguments: { [key]: full, arguments: {} } } },
          { name: `${prefix}_use_tool`, input: { [key]: local, arguments: {} } },
        ]);
        for (const c of [{ name: full, input: {} }, ...aliases]) {
          for (const isError of [false, true]) {
            const result = { ...c, content: "", isError };
            const state = noteToolHunt(open, [result, search]).state;
            expect(state.vain).toBe(isError ? 1 : 0);
            expect(open.vain).toBe(0);
          }
        }
        const wrong = {
          name: `${prefix}_2_use_tool`,
          input: { tool: local, arguments: {} },
          content: "",
          isError: false,
        };
        expect(noteToolHunt(open, [wrong, search]).state.vain).toBe(1);
      }
    }
});

test("e098905069: every unsuccessful hunt warns once and stops at the limit even across saved states", () => {
  for (const t of all) {
    let state: ToolHuntState | undefined;
    for (let i = 1; i <= TOOL_HUNT.end; i++) {
      const missing = {
        name: "default_api:use_tool",
        input: { tool: t.name },
        content: `Unknown tool ${t.name}.`,
        isError: true,
      };
      const next = noteToolHunt(state, [missing]);
      expect(next.action).toBe(i === TOOL_HUNT.note ? "note" : i === TOOL_HUNT.end ? "end" : null);
      state = JSON.parse(JSON.stringify(next.state));
    }
  }
});
