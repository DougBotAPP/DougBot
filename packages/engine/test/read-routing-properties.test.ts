import { expect, test } from "bun:test";
import { asc, countQueries, eq, schema } from "@dougbot/db";
import {
  createIssueToolSource,
  createToolGateway,
  createWebToolSource,
  enableCaches,
  grantScopes,
  insertMessage,
  isParallelReadCall,
  setAgentScopes,
  startOrJoinRun,
  type ToolContext,
  type ToolDefinition,
  type ToolSource,
} from "../src";
import { pgSafeJson } from "../src/format";
import { directoryQueries, EVERY_TOOL, presentTools, resolveCall } from "../src/tools/directory";
import { type Fixture, setup } from "./fixtures";

const prefixes = ["", "default_api:", "mcp__agentes__"];
const keys = ["tool", "name", "tool_name"];
const args = { url: "https://go.dev/ref/spec" };
const webTools = async () => {
  const web = await createWebToolSource().tools({} as ToolContext);
  const reader = web.find((t) => t.name === "web_fetch");
  if (!reader) throw Error("missing reader");
  return reader;
};

test("3b13f42bf7: loaded and deferred page reads agree with the exact tool the gateway resolves", async () => {
  const reader = await webTools();
  for (const scope of [reader.scope, "pages:read"]) {
    for (const sensitive of [false, true]) {
      const t = { ...reader, scope, sensitive };
      const all = new Map([[t.name, t]]);
      for (const loaded of [[], [EVERY_TOOL], ["pages"]]) {
        const shown = presentTools([t], undefined, loaded, undefined, true);
        for (const prefix of prefixes) {
          for (const key of keys) {
            const field = { [key]: prefix + t.name, arguments: args };
            for (const input of [field, { arguments: field }]) {
              for (const name of ["use_tool", "default_api:use_tool"]) {
                const call = { name, input: input as Record<string, unknown> };
                expect(resolveCall(shown, all, call)).toEqual({ call: { name: t.name, input: args } });
                expect(isParallelReadCall(shown, call)).toBe(!sensitive);
                expect(isParallelReadCall(presentTools([], undefined, loaded, undefined, true), call)).toBe(false);
              }
            }
          }
        }
        if (shown.includes(t)) {
          expect(isParallelReadCall(shown, { name: "default_api:web_fetch", input: args })).toBe(!sensitive);
        }
      }
    }
  }
});

test("approval, unknown names, connector collisions and progress lines stay sequential", async () => {
  const read = await webTools();
  const write: ToolDefinition = { ...read, name: "save", scope: "drive:write" };
  const collision = { ...write, name: "mcp__agentes__web_fetch", connectionId: "other" };
  const shown = presentTools([read, write, collision], undefined, [], undefined, true);
  for (const tool of ["save", "other_api:web_fetch", "web-fetch", "fetch", "WebFetch", "use_tool", ""]) {
    for (const key of keys) {
      expect(isParallelReadCall(shown, { name: "use_tool", input: { [key]: tool, arguments: args } })).toBe(false);
    }
  }
  for (const t of [
    collision,
    { ...read, whyAsks: true },
    { ...read, name: "extra__say_now", scope: "custom:read", connectionId: "other" },
  ]) {
    expect(isParallelReadCall([t], { name: t.name, input: args })).toBe(false);
  }
  for (const name of ["use_tool", "find_tools"]) {
    const exact = { ...write, name, connectionId: "other" };
    const catalog = presentTools([read, exact], undefined, ["drive"], undefined, true);
    expect(isParallelReadCall(catalog, { name, input: { tool: read.name, arguments: args } })).toBe(false);
  }
});

test("direct calls to deferred read tools behind find_tools/use_tool run in parallel while writes, sensitive and ask tools stay sequential", () => {
  const mk = (name: string, scope: string, extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
    scope,
    execute: async () => ({ content: "ok" }),
    ...extra,
  });
  const catalog: ToolDefinition[] = [
    mk("search_context", "context:read"),
    mk("list_artifacts", "drive:read"),
    mk("read_artifact", "drive:read"),
    mk("list_issues", "issues:read"),
    mk("list_events", "calendar:read"),
    mk("create_issue", "issues:write"),
    mk("sensitive_read", "drive:read", { sensitive: true }),
    mk("asking_read", "drive:read", { whyAsks: true }),
  ];
  const shown = presentTools(catalog, undefined, []);
  // Deferred read tools are behind find_tools/use_tool, not directly listed in shown.
  for (const name of ["list_artifacts", "read_artifact", "list_issues", "list_events"]) {
    expect(shown.some((t) => t.name === name)).toBe(false);
    expect(isParallelReadCall(shown, { name, input: {} })).toBe(true);
    expect(isParallelReadCall(shown, { name: `default_api:${name}`, input: {} })).toBe(true);
    expect(isParallelReadCall(shown, { name: `mcp__agentes__${name}`, input: {} })).toBe(false);
  }
  // Deferred writes, sensitive reads, ask-gated reads, and unknown tools stay strictly sequential.
  for (const name of ["create_issue", "sensitive_read", "asking_read", "unknown_read", "list-artifacts"]) {
    expect(isParallelReadCall(shown, { name, input: {} })).toBe(false);
  }
});

test("119bbeb6ce: classification uses the key the gateway keeps after JSON cleanup", async () => {
  const read = { ...(await webTools()), scope: "pages:read" };
  const write = { ...read, name: "save", scope: "drive:write" };
  const shown = presentTools([read, write], undefined, []);
  const all = new Map([
    [read.name, read],
    [write.name, write],
  ]);
  for (const key of keys) {
    for (const bad of ["\0", "\ud800", "\udfff"]) {
      for (const order of [
        [read, write],
        [write, read],
      ] as const) {
        const input: Record<string, unknown> = { [key]: order[0].name, [key + bad]: order[1].name, arguments: args };
        const call = { name: "use_tool", input };
        expect(resolveCall(shown, all, pgSafeJson(call))).toEqual({ call: { name: order[1].name, input: args } });
        expect(isParallelReadCall(shown, call)).toBe(order[1] === read);
      }
    }
  }
});

async function context(f: Fixture) {
  const { db, org, agent, general, owner } = f;
  const message = await insertMessage(db, {
    orgId: org.id,
    channelId: general.id,
    author: { type: "person", userId: owner.id },
    body: "issues",
  });
  const run = await startOrJoinRun(db, message, agent.id, "mention");
  if (!run || !("created" in run)) throw Error("missing run");
  return {
    db,
    orgId: org.id,
    agentId: agent.id,
    channelId: general.id,
    runId: run.created.id,
    threadRootId: message.id,
    triggerMessageId: message.id,
  };
}
test("e2197b2f49: every spelling of a known read honors fresh grants and records the real tool and arguments", async () => {
  const f = await setup();
  try {
    const { db, org, agent, owner } = f;
    const ctx = await context(f);
    const gateway = createToolGateway({ sources: [createIssueToolSource(f.artifactDeps)] });
    const expected: string[] = [];
    for (const allowed of [true, false]) {
      await setAgentScopes(
        db,
        owner.id,
        org.id,
        agent.id,
        allowed ? [{ scope: "issues:read", connectionId: null }] : [],
      );
      for (const loadedGroups of [[], ["issues"], [EVERY_TOOL]]) {
        const scope = { ...ctx, loadedGroups };
        for (const prefix of prefixes) {
          const name = `${prefix}list_issues`;
          const args = { query: "🧭\0" };
          for (const call of [
            { name, input: args },
            { name: "use_tool", input: { tool: name, arguments: args } },
          ]) {
            const toolUseId = crypto.randomUUID();
            const out = await gateway.invoke(scope, { toolUseId, ...call });
            expect(out).toMatchObject({
              type: "result",
              output: allowed ? { content: "No issues." } : { isError: true, data: { refusal: "noAccess" } },
            });
            expected.push(toolUseId);
          }
        }
      }
    }
    const steps = await db
      .select()
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, ctx.runId))
      .orderBy(asc(schema.agentRunSteps.seq));
    const calls = steps.filter((s) => s.kind === "tool_call");
    expect(calls.map((s) => s.data.toolUseId)).toEqual(expected);
    for (const step of calls) expect(step.data).toMatchObject({ name: "list_issues", input: { query: "🧭" } });
  } finally {
    await f.close();
  }
});

test("the same five distinct names reach discovery and recovery even when the first query is repeated", () => {
  const names = ["go", "drive", "wiki", "mail", "issues", "meetings"];
  for (let i = 0; i < names.length; i++) {
    const order = names.slice(i).concat(names.slice(0, i));
    for (const q of [null, 1, "", "  ", order[0]]) {
      const queries = order.flatMap((s) => [q, ` ${s}  `, s]);
      expect(directoryQueries({ query: q, queries })).toEqual(order.slice(0, 5));
      expect(directoryQueries({ queries })).toEqual(order.slice(0, 5));
    }
  }
});

test("only direct built-in reads skip other sources, with identical denials and validation errors", async () => {
  const f = await setup();
  try {
    const ctx = { ...(await context(f)), loadedGroups: [] };
    const web = createWebToolSource();
    const issues = createIssueToolSource(f.artifactDeps);
    let lists = 0;
    const counted: ToolSource = {
      ...issues,
      tools: (ctx, listing) => {
        lists++;
        return issues.tools(ctx, listing);
      },
    };
    const shortcut = createToolGateway({ sources: [web, counted] });
    const full = createToolGateway({ sources: [counted, web] });
    const names = ["web_fetch", "web_search"];
    for (const denied of [false, true]) {
      if (denied)
        await grantScopes(
          f.db,
          ctx.orgId,
          ctx.agentId,
          names.map((name) => ({ connectionId: null, scope: `deny:${name}` })),
        );
      for (const name of names) {
        const args = denied ? (name === "web_fetch" ? { url: "https://go.dev/ref/spec" } : { query: "go" }) : {};
        const direct = { name, input: args, toolUseId: crypto.randomUUID() };
        lists = 0;
        const expected = await full.invoke(ctx, direct);
        expect(lists).toBe(1);
        expect(expected).toMatchObject({
          type: "result",
          output: { isError: true, data: denied ? { refusal: "noAccess" } : { code: "tool.invalid_input" } },
        });
        for (const call of [
          direct,
          { name: `default_api:${name}`, input: args },
          { name: "use_tool", input: { tool: name, arguments: args } },
        ]) {
          lists = 0;
          const result = await shortcut.invoke(ctx, { ...call, toolUseId: crypto.randomUUID() });
          expect(result).toEqual(expected);
          expect(lists).toBe(call === direct ? 0 : 1);
        }
      }
    }
  } finally {
    await f.close();
  }
});

test("an indirect web read retains real directory names and checks dynamic sources on every call", async () => {
  const f = await setup();
  try {
    const ctx = { ...(await context(f)), loadedGroups: [] };
    const web = createWebToolSource();
    const issues = createIssueToolSource(f.artifactDeps);
    let lists = 0;
    const counted: ToolSource = {
      ...issues,
      tools: (ctx, listing) => {
        lists++;
        return issues.tools(ctx, listing);
      },
    };
    const exact = await webTools();
    let collision = "";
    let seen = 0;
    // Refuse malformed input before any external read. Change the exposed names between calls.
    const extra: ToolSource = {
      name: "extension",
      tools: async () => {
        seen++;
        return collision ? [{ ...exact, name: collision }] : [];
      },
    };
    const sources = [web, counted, extra];
    const fast = createToolGateway({ sources, fixedNames: new Set([counted]) });
    const full = createToolGateway({ sources });
    for (const name of ["", "find_tools", "use_tool", ""]) {
      collision = name;
      for (const tool of ["web_search", "web_fetch"]) {
        for (const prefix of prefixes) {
          const call = { name: "use_tool", input: { tool: prefix + tool, arguments: {} } };
          const reference = await full.invoke(ctx, { ...call, toolUseId: crypto.randomUUID() });
          expect(reference).toMatchObject({ type: "result", output: { isError: true } });
          lists = 0;
          seen = 0;
          const result = await fast.invoke(ctx, { ...call, toolUseId: crypto.randomUUID() });
          expect(result).toEqual(reference);
          expect(lists).toBe(name ? 1 : 0);
          expect(seen).toBeGreaterThan(0);
        }
      }
    }
  } finally {
    await f.close();
  }
});

test("f9b9ef2d24 e2197b2f49: parallel calls keep individual denials and audit rows with one set of checks", async () => {
  const f = await setup();
  try {
    enableCaches();
    const ctx = await context(f);
    const gateway = createToolGateway({ sources: [createWebToolSource()] });
    const batch = async (n: number) => {
      const ids = Array.from({ length: n }, () => crypto.randomUUID());
      // An empty input must fail validation before any network access. Denial must take precedence over validation.
      const { result, queries } = await countQueries(() =>
        Promise.all(ids.map((toolUseId) => gateway.invoke({ ...ctx }, { toolUseId, name: "web_fetch", input: {} }))),
      );
      return { ids, result, queries };
    };
    await batch(1);
    const expected: string[] = [];
    for (const denied of [false, true]) {
      if (denied) await grantScopes(f.db, ctx.orgId, ctx.agentId, [{ connectionId: null, scope: "deny:web_fetch" }]);
      const first = await batch(1);
      expected.push(...first.ids);
      for (const size of [2, 3, 6]) {
        const { ids, result, queries } = await batch(size);
        for (const out of result)
          expect(out).toMatchObject({
            type: "result",
            output: { isError: true, data: denied ? { refusal: "noAccess" } : { code: "tool.invalid_input" } },
          });
        if (!denied) expect(queries).toBeLessThanOrEqual(first.queries);
        expected.push(...ids);
      }
    }
    const steps = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, ctx.runId))
      .orderBy(asc(schema.agentRunSteps.seq));
    for (const kind of ["tool_call", "tool_result"]) {
      const actual = steps.filter((s) => s.kind === kind).map((s) => s.data.toolUseId);
      expect(actual.slice(1).sort()).toEqual([...expected].sort());
    }
    for (const id of expected)
      expect(steps.filter((s) => s.data.toolUseId === id).map((s) => s.kind)).toEqual(["tool_call", "tool_result"]);
  } finally {
    enableCaches(false);
    await f.close();
  }
});
