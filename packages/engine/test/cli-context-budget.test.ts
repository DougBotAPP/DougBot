import { afterEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  BROWSER_SCOPE,
  boundProxySearchAnswer,
  bridgeToolsFor,
  createApprovalRequestToolSource,
  createBrowserToolSource,
  createDynamicToolExposure,
  createJobHandlers,
  createWebToolSource,
  DYNAMIC_DIRECT_TOOLS,
  drainOutbox,
  dynamicCatalogList,
  grantScopes,
  invokeToolForRun,
  MAX_PROXY_SCHEMA_BYTES,
  mcpListing,
  openPersonAgentDm,
  postPersonMessage,
  SANDBOX_SCOPE,
  type ToolDefinition,
  type ToolSource,
} from "../src";
import budget from "../src/cli-session/context-budget.json";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/**
 * Hard CI context & tool-schema budget lock (ADR doug-0251).
 * Any PR that raises bytes above `context-budget.json` fails CI; trim text instead of bumping ceilings.
 */

let f: Fixture;
afterEach(() => f?.close());

const APP = "6b3c1f0e-2a4d-4e8f-9b7a-1c2d3e4f5a61";
function connectedApp(): ToolSource {
  const verbs = ["list", "get", "search", "create", "update", "delete"];
  const things = ["tasks", "projects", "comments", "sections", "attachments"];
  const tools: ToolDefinition[] = verbs.flatMap((verb, i) =>
    things.map((what) => ({
      name: `asana_${verb}_${what}`,
      description: `[Asana] ${verb} ${what} in the workspace's Asana. Filters by assignee, due date and status.`,
      inputSchema: {
        type: "object",
        properties: {
          workspace: { type: "string", description: "Workspace id." },
          project: { type: "string", description: "Project id." },
          limit: { type: "integer", description: "Max items." },
        },
      },
      scope: `custom:${APP}:${i < 3 ? "read" : "write"}`,
      connectionId: APP,
      connectorLabel: "Asana",
      execute: async () => ({ content: "ok" }),
    })),
  );
  return { name: "asana", tools: async () => tools };
}

const utf8Bytes = (v: unknown) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v), "utf8");

async function measureProfile(doug: boolean) {
  const browser = createBrowserToolSource({
    machines: {
      hub: {
        status: async (id) =>
          statusOf(id, {
            orgId: f.org.id,
            protocol: MACHINE_PROTOCOL_VERSION,
            executors: { browser: { available: true, version: "0.39.1" } },
            access: { folders: [], tools: { claude: true, codex: true, commands: true, browser: true } },
          }),
        call: async () => ({}) as never,
      },
    },
    publicUrl: "http://localhost:3000",
  });
  f = await setup({
    contextTools: true,
    askUser: true,
    permissionTools: true,
    askAgent: true,
    react: true,
    sayNow: true,
    artifactTools: true,
    chatTools: true,
    issueTools: true,
    skillTools: true,
    scheduleTools: true,
    wikiTools: true,
    machines: true,
    workTools: true,
    handOff: true,
    rightHand: doug,
    judge: () => undefined,
    toolSources: [createWebToolSource(), createApprovalRequestToolSource(), browser, connectedApp()],
  });
  if (doug) {
    const [hand] = await f.db
      .select()
      .from(schema.agents)
      .where(eq(schema.agents.orgId, f.org.id))
      .then((rows) => rows.filter((a) => a.id !== f.agent.id));
    if (!hand) throw new Error("no right hand");
    f.agent = hand as typeof f.agent;
  }
  const machineId = await cliAgent(
    f,
    doug ? { model: "auto" } : { model: "auto", role: "Social media", instructions: "Posts e legendas da Acme." },
  );
  if (doug) {
    const account = "0193eeee-0000-4000-8000-0000000000d2";
    await f.db.insert(schema.machineAccounts).values({
      id: account,
      orgId: f.org.id,
      machineId,
      kind: "claude_code",
      label: "Claude",
      status: "active",
      createdBy: f.owner.id,
      shared: true,
    });
    await f.db.update(schema.agents).set({ brainAccountId: account }).where(eq(schema.agents.id, f.agent.id));
  }
  await grantScopes(f.db, f.org.id, f.agent.id, [
    { connectionId: null, scope: SANDBOX_SCOPE },
    { connectionId: null, scope: BROWSER_SCOPE },
    { connectionId: null, scope: "issues:read" },
    { connectionId: null, scope: "issues:write" },
    { connectionId: APP, scope: `custom:${APP}:read` },
    { connectionId: APP, scope: `custom:${APP}:write` },
  ]);
  const { brain, seen } = scriptedCli(() => [{ type: "done", text: "ok" }]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id, { protocol: MACHINE_PROTOCOL_VERSION }) },
  });
  const body = "prepara o relatório da semana com os números de vendas";
  if (doug) {
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, { body });
  } else {
    await post(f, `@${f.agent.handle} ${body}`);
  }
  await drainOutbox(f.db, handlers);
  const turn = seen[0];
  if (!turn) throw new Error("no turn");
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, f.agent.id));
  if (!run) throw new Error("no run");
  const id = { orgId: f.org.id, agentId: f.agent.id, runId: run.id, machineId };
  const deps = { db: f.db, pubsub: f.pubsub, tools: f.tools };
  const legacyTools = mcpListing(await bridgeToolsFor(deps, id));
  const dynamicTools = mcpListing(await bridgeToolsFor(deps, id, { exposure: "dynamic" }));
  const proxyTools = mcpListing(await bridgeToolsFor(deps, id, { exposure: "deferred-proxy" }));
  return {
    id,
    deps,
    systemBytes: utf8Bytes(turn.system),
    legacyToolsBytes: utf8Bytes(legacyTools),
    dynamicToolsBytes: utf8Bytes(dynamicTools),
    proxyToolsBytes: utf8Bytes(proxyTools),
    dynamicCount: dynamicTools.length,
    legacyCount: legacyTools.length,
  };
}

test("typical CLI agent stays within context-budget.json and dynamic mode cuts direct tool payload sharply", async () => {
  const m = await measureProfile(false);
  expect(m.systemBytes).toBeLessThanOrEqual(budget.systemAppendBytes);
  expect(m.dynamicToolsBytes).toBeLessThanOrEqual(budget.dynamicDirectToolsJsonBytes);
  expect(m.proxyToolsBytes).toBeLessThanOrEqual(budget.proxyDirectToolsJsonBytes);
  // Dynamic exposure must be substantially leaner than legacy DIRECT_TOOLS.
  expect(m.dynamicToolsBytes).toBeLessThan(m.legacyToolsBytes * 0.5);
  expect(m.dynamicCount).toBeLessThan(m.legacyCount);

  // Calling tool_search dynamically promotes matched Asana tools into subsequent dynamic tools/list!
  const beforeNames = (await bridgeToolsFor(m.deps, m.id, { exposure: "dynamic" })).map((t) => t.name);
  expect(beforeNames).not.toContain("asana_list_tasks");
  const searchRes = await invokeToolForRun(m.deps, m.id, {
    id: "call_1",
    name: "tool_search",
    input: { query: "asana list tasks" },
  });
  expect(searchRes.result.isError).not.toBe(true);
  const afterNames = (await bridgeToolsFor(m.deps, m.id, { exposure: "dynamic" })).map((t) => t.name);
  expect(afterNames).toContain("asana_list_tasks");

  // `auto` resolves dynamically from BrainCapabilities: Claude Code -> dynamic (no tool_call),
  // Antigravity -> deferred-proxy (includes tool_call).
  const autoClaude = (await bridgeToolsFor(m.deps, m.id, { exposure: "auto" })).map((t) => t.name);
  expect(autoClaude).toContain("tool_search");
  expect(autoClaude).not.toContain("tool_call");
  await f.db.update(schema.agents).set({ brain: "antigravity" }).where(eq(schema.agents.id, f.agent.id));
  const autoAgy = (await bridgeToolsFor(m.deps, m.id, { exposure: "auto" })).map((t) => t.name);
  expect(autoAgy).toContain("tool_search");
  expect(autoAgy).toContain("tool_call");
});

test("right-hand agent stays within context-budget.json", async () => {
  const m = await measureProfile(true);
  expect(m.systemBytes).toBeLessThanOrEqual(budget.dougSystemAppendBytes);
  expect(m.dynamicToolsBytes).toBeLessThanOrEqual(budget.dynamicDirectToolsJsonBytes);
});

test("dynamicToolExposure tracks LRU sessions cleanly and boundProxySearchAnswer enforces 8 KB cap", () => {
  const tracker = createDynamicToolExposure(2);
  expect(tracker.record("s1", ["asana_list_tasks", "tool_search"])).toBe(true);
  expect(tracker.record("s1", ["asana_list_tasks"])).toBe(false);
  expect(tracker.loadedFor("s1").has("asana_list_tasks")).toBe(true);
  expect(tracker.loadedFor("s1").has("tool_search")).toBe(false);
  tracker.record("s2", ["github_get_pr"]);
  tracker.record("s3", ["slack_post"]);
  // s1 evicted by LRU bound=2
  expect(tracker.loadedFor("s1").size).toBe(0);
  expect(tracker.loadedFor("s3").has("slack_post")).toBe(true);

  const huge = Array.from({ length: 20 }, (_, i) => ({
    name: `huge_tool_${i}`,
    description: `Tool ${i} description ${"d".repeat(600)}`,
    inputSchema: { type: "object", properties: { payload: { type: "string", description: "x".repeat(1500) } } },
  }));
  const bounded = boundProxySearchAnswer(huge, MAX_PROXY_SCHEMA_BYTES);
  expect(utf8Bytes({ found: bounded.found })).toBeLessThanOrEqual(MAX_PROXY_SCHEMA_BYTES);
  expect(bounded.notice).toContain("omitted");

  const coreTools = [...DYNAMIC_DIRECT_TOOLS].map((name) => ({
    name,
    description: name,
    inputSchema: { type: "object" as const, properties: {} },
  }));
  const dyn = dynamicCatalogList(
    [...coreTools, { name: "asana_list_tasks", description: "list", inputSchema: { type: "object", properties: {} } }],
    "dynamic",
  );
  expect(dyn.some((t) => t.name === "tool_search")).toBe(true);
  expect(dyn.some((t) => t.name === "tool_call")).toBe(false);
  expect(dyn.some((t) => t.name === "asana_list_tasks")).toBe(false);
});
