import { expect, test } from "bun:test";
import {
  type BrainTool,
  createWebToolSource,
  DISCOVERY_TOOLS,
  describeCapabilities,
  describeTools,
  directPageLookup,
  discoveryTools,
  rankTools,
  searchTools,
  type ToolContext,
  type ToolDefinition,
  toolRanker,
  unwrapToolCall,
  WORKSPACE_ACTIONS,
  withToolGroup,
} from "../src";
import { CONNECTOR_CATALOG } from "../src/connectors/catalog";
import { catalogPrefix } from "../src/connectors/connections";
import { exposedToolName } from "../src/connectors/mcp";
import { GOOGLE_GMAIL_SEND_SCOPE } from "../src/connectors/native/google/oauth";
import { signInCoversTool } from "../src/connectors/native/oauth-scopes";
import { NATIVE_SERVICES } from "../src/connectors/native/services";
import type { NativeCall } from "../src/connectors/native/types";
import { noteToolHunt, TOOL_HUNT, type ToolHuntState } from "../src/tool-hunt";
import {
  ANSWER_TOOLS,
  DIRECTORY_MAX_TOOLS,
  deferrableGroups,
  directoryRole,
  EVERY_TOOL,
  isStableTool,
  presentTools,
  queryNames,
  resolveCall,
  searchGaps,
  withoutDirectories,
} from "../src/tools/directory";

import { catalogWords, toolWords, waysToSay } from "../src/tools/tool-words";

// Only published definitions, including the actual descriptions and schemas. Never open a connection.
const groups = Object.entries(NATIVE_SERVICES).map(([id, service]) => {
  const prefix = catalogPrefix(id).replaceAll("-", "_");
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

test("7075d5bb51: every subset of published Google scopes allows sending exactly when gmail.send was granted", async () => {
  const connector = "google-workspace";
  const service = NATIVE_SERVICES[connector];
  if (!service) throw new Error(connector);
  const scopes = [...new Set(Object.values(service.tools).flatMap((t) => t.requiredOAuthScopes ?? []))];
  expect(scopes).toContain(GOOGLE_GMAIL_SEND_SCOPE);
  for (const name of ["gmail_send", "gmail_reply", "gmail_forward"]) {
    const tool = service.tools[name];
    if (!tool) throw new Error(name);
    for (let i = 0; i < 2 ** scopes.length; i++) {
      const granted = scopes.filter((_, bit) => i & (1 << bit));
      for (const separator of [" ", ",", "\n", ", "]) {
        const oauthScopes = granted.join(separator);
        const maySend = granted.includes(GOOGLE_GMAIL_SEND_SCOPE);
        expect(signInCoversTool({ connector, oauthScopes }, name)).toBe(maySend);
        // Direct calls must refuse before reading a message, the account policy or any credentials.
        if (!maySend) {
          const call = { connection: { oauthScopes, label: connector } } as NativeCall;
          await expect(tool.run({}, call)).rejects.toMatchObject({
            code: "connector.refused",
            message: expect.stringContaining("gmail.send"),
          });
        }
      }
    }
    expect(signInCoversTool({ connector, oauthScopes: null }, name)).toBe(true);
  }
});

test("43721776d7: no translation or cognate matches a catalog term as strongly as the word itself", () => {
  const vocabulary = new Set(all.flatMap((t) => toolWords(`${t.name} ${t.description}`)));
  const web = ["web", "site", "website"];
  for (const word of web) vocabulary.add(word);
  for (const word of web) expect(waysToSay(word, vocabulary).map((way) => way.w)).toEqual(expect.arrayContaining(web));
  for (const word of vocabulary) {
    const ways = waysToSay(word, vocabulary);
    expect(new Set(ways.map((way) => way.w)).size).toBe(ways.length);
    const [literal, ...alternatives] = ways;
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

test("0e01fefed7: stable web definitions are identical across question and action lists for every connector subset", async () => {
  const web = await createWebToolSource().tools({} as ToolContext);
  const stable = web.filter(isStableTool);
  expect(stable.map((t) => t.name)).toContain("web_fetch");
  for (let mask = 0; mask < 2 ** groups.length; mask++) {
    const tools = [
      ...web,
      ...groups.flatMap((g, i) =>
        mask & (1 << i) ? g.tools.map((t) => ({ ...t, scope: g.prefix, execute: noExecution })) : [],
      ),
    ];
    for (const loaded of [[], [ANSWER_TOOLS], [EVERY_TOOL]]) {
      const shown = presentTools(tools, undefined, loaded);
      for (const tool of stable) expect(shown.find((t) => t.name === tool.name)).toEqual(tool);
    }
  }
});

test("59c6a08e6a: an exact directory name always wins over a differently spelled tool", () => {
  for (const dir of ["find_tools", "use_tool"]) {
    for (const alias of [dir.toUpperCase(), dir.replace("_", "-")]) {
      const definitions = all.map((t) => ({ ...t, scope: "custom:read", execute: noExecution }));
      const target = definitions[0];
      if (!target) throw new Error("empty catalog");
      const tools = [...definitions, { ...target, name: alias }];
      const shown = presentTools(tools, undefined, []);
      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const prefix of ["", "default_api:", "mcp__agentes__"]) {
        const input = { tool: target.name, arguments: {}, query: target.name };
        const exact = resolveCall(shown, byName, { name: prefix + dir, input });
        expect("call" in exact && (dir === "find_tools" ? exact.find?.name : exact.call.name)).toBe(
          dir === "find_tools" ? dir : target.name,
        );
        const real = resolveCall(shown, byName, { name: prefix + alias, input });
        expect("call" in real && real.call.name).toBe(alias);
      }
    }
  }
});

test("directories retain unique names and account-local calls across repeated collisions and deferred groups", () => {
  for (const prefix of ["mail", "sales_mail", "sales_mail_2"]) {
    const group = all.map((t) => ({
      ...t,
      name: exposedToolName(prefix, t.name),
      toolPrefix: prefix,
      connectionId: prefix,
      scope: "custom:read",
      execute: noExecution,
    }));
    const target = group[0];
    if (!target) throw new Error("empty catalog");
    for (const repeated of [1, 2, 3]) {
      const collisions = ["", "_dir", "_dir_2"].slice(0, repeated).map((suffix, i) => ({
        ...target,
        connectionId: "other",
        name: prefix + suffix + (i % 2 ? "_use_tool" : "_find_tools"),
      }));
      for (const tools of [
        [...collisions, ...group],
        [...group, ...collisions],
      ]) {
        const byName = new Map(tools.map((t) => [t.name, t]));
        for (const loaded of [undefined, [EVERY_TOOL], [`custom:${prefix}`]]) {
          const shown = presentTools(tools, undefined, loaded);
          expect(new Set(shown.map((t) => t.name)).size).toBe(shown.length);
          expect(new Set(withoutDirectories(shown).map((t) => t.name))).toEqual(new Set(byName.keys()));
          const pair = shown.filter((t) => t.connectionId === prefix);
          expect(pair).toHaveLength(2);
          for (const d of pair) {
            expect(byName.has(d.name)).toBe(false);
            expect(d.name.length).toBeLessThanOrEqual(64);
            const local = target.name.slice(prefix.length + 1);
            const resolved = resolveCall(shown, byName, { name: d.name, input: { tool: local, arguments: {} } });
            expect(
              "call" in resolved && (directoryRole(d)?.kind === "find" ? resolved.find?.name : resolved.call.name),
            ).toBe(directoryRole(d)?.kind === "find" ? d.name : target.name);
          }
        }
      }
    }
  }
});

test("2d3504f4e8: a numbered connection cannot inherit a missing account's directory or send a local verb to it", () => {
  for (const prefix of ["sales", "sales_crm"]) {
    for (const n of [2, 3, 10, 100]) {
      const account = `${prefix}_${n}`;
      const definitions = all.map((t) => ({
        ...t,
        name: exposedToolName(account, t.name),
        scope: "custom:read",
        toolPrefix: account,
        connectionId: account,
        execute: noExecution,
      }));
      const shown = presentTools(definitions);
      const byName = new Map(definitions.map((t) => [t.name, t]));
      const local = all[0]?.name;
      if (!local) throw new Error("empty catalog");
      const input = { tool: local, arguments: {} };
      for (const harness of ["", "default_api:", "mcp__agentes__"]) {
        for (const suffix of ["find_tools", "use_tool"]) {
          expect(resolveCall(shown, byName, { name: `${harness}${prefix}_${suffix}`, input })).toHaveProperty("error");
        }
        const fromThisAccount = resolveCall(shown, byName, { name: `${harness}${account}_use_tool`, input });
        expect("call" in fromThisAccount && fromThisAccount.call.name).toBe(`${account}_${local}`);
      }
      const [first, ...others] = definitions;
      if (!first) throw new Error("empty catalog");
      const original = { ...first, name: exposedToolName(prefix, local), toolPrefix: prefix, connectionId: prefix };
      const listed = presentTools([...others, original]);
      const without = new Map([...others, original].map((t) => [t.name, t]));
      const name = `${account}_use_tool`;
      const missing = resolveCall(listed, without, { name, input });
      expect(missing).toHaveProperty("error");
      expect("error" in missing && missing.error).not.toContain(`The exact name is ${original.name}`);
      // A tool refused by policy still goes to its own permission check, even when the other account is usable.
      const refused = resolveCall(listed, without.set(first.name, first), { name, input });
      expect("call" in refused && refused.call.name).toBe(first.name);
    }
  }
});

test("the order of two large connections cannot move a directory onto a sibling's prefix", () => {
  const withPrefix = (prefix: string) =>
    all.map((t) => ({
      ...t,
      name: exposedToolName(prefix, t.name),
      toolPrefix: prefix,
      connectionId: prefix,
      scope: "custom:read",
      execute: noExecution,
    }));
  const main = withPrefix("sales");
  const sibling = withPrefix("sales_dir");
  const first = main[0];
  if (!first) throw new Error("empty catalog");
  const conflict = { ...first, name: "sales_find_tools" };
  for (const tools of [
    [conflict, ...main, ...sibling],
    [...sibling, ...main, conflict],
  ]) {
    const shown = presentTools(tools);
    for (const dir of ["find_tools", "use_tool"]) {
      expect(shown.find((t) => t.name === `sales_dir_${dir}`)?.connectionId).toBe("sales_dir");
      expect(shown.find((t) => t.name === `sales_dir_2_${dir}`)?.connectionId).toBe("sales");
    }
  }
});

// 59c6a08e6a, 587cc16f32: crossing the directory threshold changes how an agent
// calls the tools, never the number of actions the agent is told it can use.
test("the capability count is independent of directories, order and the answering client", () => {
  expect(all.length).toBeGreaterThan(DIRECTORY_MAX_TOOLS);
  const account = (id: string, n: number) =>
    all.slice(0, n).map((t) => ({
      ...t,
      name: exposedToolName(id, t.name),
      connectionId: id,
      connectorLabel: id,
      scope: "custom:read",
      execute: noExecution,
    }));
  for (const n of [1, DIRECTORY_MAX_TOOLS - 1, DIRECTORY_MAX_TOOLS, DIRECTORY_MAX_TOOLS + 1, all.length]) {
    const tools = [...account("first", n), ...account("second", all.length)];
    for (const loaded of [undefined, [EVERY_TOOL], [ANSWER_TOOLS, "custom:first", "custom:second"]]) {
      const shown = presentTools(tools, undefined, loaded);
      for (const list of [shown, [...shown].reverse()]) {
        for (const compact of [false, true]) {
          const prompt = describeCapabilities(list, [], false, { answering: true, compact });
          expect(
            prompt
              .split("\n")
              .filter((line) => line.startsWith("- Connected app:"))
              .sort(),
          ).toEqual([
            `- Connected app: first (${n} tool${n === 1 ? "" : "s"})`,
            `- Connected app: second (${all.length} tools)`,
          ]);
        }
      }
    }
  }
});

test("a scope named after an inherited JS property has a text label in full and deferred lists", () => {
  const entry = all[0];
  if (!entry) throw Error("empty catalog");
  for (const key of Object.getOwnPropertyNames(Object.prototype)) {
    const tools = [{ ...entry, scope: `${key}:read`, execute: noExecution }];
    const label = key.charAt(0).toUpperCase() + key.slice(1);
    expect(deferrableGroups(tools)[0]?.label).toBe(label);
    expect(describeCapabilities(tools)).toContain(`- ${label}: `);
    expect(describeCapabilities(presentTools(tools, undefined, []))).toContain(`${label} (1)`);
  }
});

test("unique local action names are searchable on both paths without discarding other accounts", () => {
  for (const tools of [all, [...all].reverse()]) {
    const rank = toolRanker(tools, "");
    for (const t of tools) {
      const key = t.name.slice(t.name.indexOf("_") + 1);
      const candidates = tools.filter((other) => other.name.slice(other.name.indexOf("_") + 1) === key);
      for (const query of [key, key.replaceAll("_", " ")]) {
        const matches = rank(query);
        const listed = searchTools(tools, { query, limit: 10 }).map((r) => r.name);
        if (candidates.length === 1) {
          expect(matches[0]).toBe(t);
          expect(listed[0]).toBe(t.name);
        } else {
          for (const option of candidates) {
            expect(matches).toContain(option);
            expect(listed).toContain(option.name);
          }
        }
      }
    }
  }
});

test("connector paths are unique lookups even when the verb is a single word", () => {
  for (const separator of [".", "/"]) {
    const tools = groups.flatMap(({ prefix, tools }) =>
      tools.map((t) => ({ ...t, name: prefix + separator + t.name.slice(prefix.length + 1) })),
    );
    expect(tools.some((t) => !t.name.includes("_"))).toBe(true);
    const rank = toolRanker(tools, "");
    for (const t of tools) {
      expect(rank(t.name)).toEqual([t]);
      expect(searchTools(tools, { query: t.name }).map((r) => r.name)).toEqual([t.name]);
      for (const query of [t.name.replace(separator, "_"), t.name.replace(/[._/]/g, " ")]) {
        expect(rank(query)[0]).toBe(t);
        expect(searchTools(tools, { query })[0]?.name).toBe(t.name);
      }
    }
  }
});

test("43721776d7: catalog prefix indexing preserves every literal, synonym and cognate weight in order", () => {
  const sources = [...all, ...actions];
  const queries = new Set(sources.flatMap((t) => toolWords(`${t.name} ${t.description}`)));
  for (const subset of [[], actions, all, ...groups.map((g) => g.tools), sources, [...sources].reverse()]) {
    const vocabulary = new Set(subset.flatMap((t) => toolWords(`${t.name} ${t.description}`)));
    const words = catalogWords(vocabulary);
    for (const query of queries) expect(words(query)).toEqual(waysToSay(query, vocabulary));
  }
});

test("new listings read changed names, descriptions and nested input fields on reused definitions", () => {
  const tools = all.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  for (const [i, t] of tools.entries()) {
    const next = all[(i + 1) % all.length];
    if (!next) throw new Error(t.name);
    const old = { ...t };
    const field = { description: old.description };
    const properties: Record<string, typeof field> = { [old.name]: field };
    const subset = [t, ...tools.slice(i + 2, i + 6)];
    const check = () => {
      for (const query of [old.description, next.description]) {
        const previous = rankTools(subset, "", query).map((r) => r.name);
        const fresh = rankTools(structuredClone(subset), "", query).map((r) => r.name);
        expect(previous).toEqual(fresh);
      }
    };
    check();
    t.name = next.name;
    check();
    t.description = next.description;
    check();
    t.inputSchema = { type: "object", properties };
    check();
    field.description = next.description;
    check();
    delete properties[old.name];
    check();
    Object.assign(t, old);
    check();
  }
});

test("a unique literal description or its first words ranks first when the agent quotes its catalog", () => {
  let checked = 0;
  for (const tools of [all, actions]) {
    const rank = toolRanker(tools, "");
    for (const t of tools) {
      const words = t.description.trim().split(/\s+/);
      for (let n = 2; n <= words.length; n++) {
        const query = words.slice(0, n).join(" ");
        if (new Set(toolWords(query)).size < 2) continue;
        if (tools.some((other) => other !== t && other.description.startsWith(query))) continue;
        expect(rank(query)[0]?.name).toBe(t.name);
        if (n === words.length) expect(searchTools(tools, { query })[0]?.name).toBe(t.name);
        checked++;
      }
    }
  }
  expect(checked).toBeGreaterThan(all.length);
});

// 587cc16f32: URLs are data. Only an explicit reading question with a granted reader
// can bypass group prediction. Even one additional action restores normal selection.
test("a direct reading leaves mixed tasks, missing readers and connector homonyms alone", async () => {
  const web = await createWebToolSource().tools({} as ToolContext);
  const reader = web.find((t) => t.name === "web_fetch");
  if (!reader) throw Error("missing reader");
  const unavailable = [
    web.filter((t) => t !== reader),
    [{ ...reader, connectionId: "other" }],
    [{ ...reader, scope: "custom:read" }],
  ];
  for (const address of [
    "https://www.gnu.org/licenses/agpl-3.0.html",
    "https://www.postgresql.org/docs/current/sql-update.html",
    "https://www.rfc-editor.org/rfc/rfc9110.html#section-9",
  ]) {
    for (const read of ["Leia", "Consulte", "Read", "Check", "Use web_fetch to read", "Use o web_fetch para ler"]) {
      const body = `@dev ${read} ${address}. What changed?`;
      expect(directPageLookup(body, web)).toBe(true);
      expect(directPageLookup(`${body} Qual a taxa de quadros por segundo dos clientes?`, web)).toBe(true);
      for (const catalog of unavailable) expect(directPageLookup(body, catalog)).toBe(false);
      for (const extra of [
        " Create an issue.",
        " Update the spreadsheet.",
        " Envie o resultado.",
        " Avise @bia.",
        " Salve no Drive.",
        " Check my calendar.",
        " Compare com os arquivos do computador.",
        " Read the meeting transcript.",
        " Compare com a última reunião.",
        " Check this against our brand.",
        " Veja também a pasta local.",
        " Confira o terminal.",
        " Compare with the server logs.",
        " Use a planilha anterior.",
        " Compare com as chamadas de ontem.",
        " Post the answer.",
        " Abra uma tarefa.",
        " Também consulte a wiki.",
        " Use o arquivo local.",
        " Consulte a Gestão.",
        " Check the client portal.",
        " E os cards do cronograma?",
        " Não use web_fetch.",
        " Não acesse o endereço.",
        " Don’t open the site.",
        " Without reading the site.",
        " Don't fetch the page.",
      ])
        expect(directPageLookup(body + extra, web)).toBe(false);
      expect(directPageLookup(body.replace(address, ""), web)).toBe(false);
      expect(directPageLookup(body.replace("What changed?", ""), web)).toBe(false);
      expect(directPageLookup(body.replace(read, "Do not read"), web)).toBe(false);
    }
  }
});

test("4ed2c214ea: X alone selects the app, while formulas, dimensions and other letters stay unrelated", () => {
  const x = all.filter((t) => t.name.startsWith("x_"));
  expect(x.length).toBeGreaterThan(0);
  const rank = toolRanker(all, "");
  for (const query of ["X", "x", " +X "]) {
    expect(
      rank(query)
        .map((t) => t.name)
        .sort(),
    ).toEqual(x.map((t) => t.name).sort());
    expect(
      searchTools(all, { query, limit: 10 })
        .map((t) => t.name)
        .sort(),
    ).toEqual(x.map((t) => t.name).sort());
  }
  for (const query of ["2 x 3", "x + y", "X = 0", "screen 800 x 600", "X-ray", "A", "B", "o", "e", "f", "y", "Z"]) {
    expect(toolWords(query)).not.toContain("x");
    expect(queryNames(query)("X")).toBe(false);
  }
});

// 587cc16f32: asking for a configurable limit in public documentation isn't a request to configure a machine.
test("a configurable value in a manual leaves local configuration and mixed tasks on the regular path", async () => {
  const web = await createWebToolSource().tools({} as ToolContext);
  for (const prefix of ["Leia", "Check", "Use web_fetch para consultar"]) {
    for (const q of [
      "Qual o mínimo configurável em dígitos?",
      "Quais os limites configuráveis?",
      "What is the configurable limit in digits?",
    ]) {
      const body = `${prefix} https://docs.python.org/3/library/stdtypes.html — ${q}`;
      expect(directPageLookup(body, web)).toBe(true);
      for (const local of [
        "Compare com a configuração.",
        "Check the config.",
        "Check my configuration.",
        "Configure it.",
        "Use o terminal.",
        "Salve o arquivo.",
        "Veja o configurável local.",
      ]) {
        expect(directPageLookup(`${body} ${local}`, web)).toBe(false);
      }
    }
  }
});
