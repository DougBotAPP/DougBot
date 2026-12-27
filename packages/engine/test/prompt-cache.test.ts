import { afterEach, expect, test } from "bun:test";
import { CODEX_FOLDER_PROTOCOL, MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { asc, eq, schema } from "@dougbot/db";
import { createAnthropicProvider, type ModelRequest, stableToolsFirst, type ToolSpec } from "@dougbot/providers";
import {
  ANSWER_TOOLS,
  addRunStep,
  type Brain,
  type BrainTurn,
  type CodeSetup,
  computerPrompt,
  createJobHandlers,
  drainOutbox,
  grantScopes,
  isStableTool,
  type MachineStatus,
  postPersonMessage,
  presentTools,
  type ToolDefinition,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

/**
 * The prompt cache (token-cost plan, items A1–A5): the model sees the same words, laid out so the provider can keep
 * them. API brain: the core tools first with a breakpoint after them, a breakpoint after the last block that changes
 * only with settings, an hour for that prefix. Computer brains: one system text per session, the message once.
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** The Anthropic request body a captured request becomes (the transport refuses after reading it: no network). */
async function anthropicBody(request: ModelRequest): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body ?? "{}"));
    throw new Error("captured");
  }) as unknown as typeof fetch;
  await createAnthropicProvider({ fetch: fetcher, maxRetries: 0 })
    .stream(request, { apiKey: "k", onDelta: () => {} })
    .catch(() => {});
  return body;
}

test("API brain: core tools first and cached for an hour whatever group loads; the settled system blocks too", async () => {
  let issues = 0;
  f = await setup({
    toolsOnDemand: true,
    issueTools: true,
    contextTools: true,
    judge: (kind, _id, _state, q) =>
      kind === "tool_groups" && JSON.stringify(q.instructions).includes("Issues") ? issues : 0,
    reply: () => ({ chunks: ["ok"] }),
  });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "issues:read" }]);
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
  await drainOutbox(f.db, f.handlers);
  issues = 0.9;
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev quais issues estão abertas?",
  });
  await drainOutbox(f.db, f.handlers);
  const [greeting, asking] = f.provider.calls.map((c) => c.request);
  if (!greeting || !asking) throw new Error("two calls expected");

  // The engine asks for an hour, and marks the tools every run of the agent lists the same.
  expect(greeting.cacheTtl).toBe("1h");
  const stable = (r: ModelRequest) => (r.tools ?? []).filter((t) => t.stable).map((t) => t.name);
  expect(stable(greeting)).toContain("search_context");
  expect(stable(greeting)).not.toContain("find_tools");
  expect(stable(asking)).toEqual(stable(greeting));
  expect((asking.tools ?? []).map((t) => t.name)).toContain("list_issues");
  expect((greeting.tools ?? []).map((t) => t.name)).not.toContain("list_issues");

  // System: none on the rules, one after the organization's block (shared by its agents), one after the last settled
  // block.
  const system = greeting.system as { text: string; cache?: boolean }[];
  const marked = system.flatMap((b, i) => (b.cache ? [i] : []));
  expect(system[0]?.cache).toBeUndefined();
  expect(marked[0]).toBe(1);
  expect(marked).toHaveLength(2);
  expect(system[marked[1] ?? 0]?.text).toStartWith("# What you can do");

  const [a, b] = await Promise.all([anthropicBody(greeting), anthropicBody(asking)]);
  const hour = { type: "ephemeral", ttl: "1h" };
  for (const body of [a, b]) {
    const tools = body.tools as Record<string, unknown>[];
    // Minimal test catalog (< 1,024 tok stable tools) and base turns never emit a dead tool breakpoint,
    // preserving both org-shared system[1] and agent-settled system[3] even on multi-message turns.
    expect(tools.some((t) => t.cache_control)).toBe(false);
    const marks = (body.system as Record<string, unknown>[]).filter((s) => s.cache_control);
    expect(marks.map((s) => s.cache_control)).toEqual([hour, hour]);
    // The conversation's automatic breakpoint stays at 5 minutes: <= 4 in all.
    expect(body.cache_control).toEqual({ type: "ephemeral" });
  }
  // All core tools (including DEFER_FOR_ANSWER ones like remember/expand) stay contiguous ahead of list_issues.
  expect(stable(greeting)).toContain("remember");
  expect(stable(greeting)).toContain("expand");
  // Loading the Issues group changed none of the bytes up to the end of the stable core tools.
  const upTo = (body: Record<string, unknown>) =>
    JSON.stringify((body.tools as unknown[]).slice(0, stable(greeting).length));
  expect(upTo(b)).toBe(upTo(a));
});

test("two-tier core stability: core tools stay contiguous ahead of wiki+drive, :answer stays a prefix, and system[1] is preserved on base turns", async () => {
  const mk = (name: string, scope: string, pad = 650): ToolDefinition => ({
    name,
    description: `${name} description ${"x".repeat(pad)}`,
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    scope,
    execute: async () => ({ content: "ok" }),
  });
  const catalog: ToolDefinition[] = [
    // Tier-1 non-deferrable core
    mk("search_context", "context:read"),
    mk("web_fetch", ""),
    mk("web_search", ""),
    // Tier-2 DEFER_FOR_ANSWER core (21 realistic core tools so total stable > 4,096 tok)
    mk("ask_agent", ""),
    mk("ask_choices", ""),
    mk("ask_user", ""),
    mk("create_skill", "skills:write"),
    mk("expand", ""),
    mk("follow_up", ""),
    mk("post_message", ""),
    mk("post_update", ""),
    mk("react", ""),
    mk("read_wiki_page", "wiki:read"),
    mk("remember", "memory:write"),
    mk("request_approval", ""),
    mk("request_connection", ""),
    mk("request_permission", ""),
    mk("save_how_to", "memory:write"),
    mk("say_now", ""),
    mk("search_wiki", "wiki:read"),
    mk("send_dm", ""),
    mk("show_block", ""),
    mk("tell_agent", ""),
    mk("vault_list", ""),
    // Dynamic groups that previously interleaved alphabetically before 19 core tools
    mk("create_wiki_page", "wiki:write", 100),
    mk("update_wiki_page", "wiki:write", 100),
    mk("list_artifacts", "drive:read", 100),
    mk("read_artifact", "drive:read", 100),
  ];

  const answer = presentTools(catalog, undefined, [ANSWER_TOOLS]);
  const base = presentTools(catalog, undefined, []);
  const wikiDrive = presentTools(catalog, undefined, ["wiki", "drive"]);

  // (c) :answer cold-turn prefix compatibility: Tier-1 core tools come first in presentTools across all modes.
  const answerCore = answer.filter(isStableTool).map((t) => t.name);
  expect(answerCore).toEqual(["search_context", "web_fetch", "web_search"]);
  expect(base.slice(0, answerCore.length).map((t) => t.name)).toEqual(answerCore);
  expect(wikiDrive.slice(0, answerCore.length).map((t) => t.name)).toEqual(answerCore);

  // (b) All 24 core tools stay contiguous ahead of wiki+drive across all 11+ providers (via stableToolsFirst).
  const toSpecs = (ts: ToolDefinition[]): ToolSpec[] =>
    ts.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      ...(isStableTool(t) ? { stable: true } : {}),
    }));
  const baseWire = stableToolsFirst(toSpecs(base));
  const wikiWire = stableToolsFirst(toSpecs(wikiDrive));
  expect(baseWire.filter((t) => t.stable)).toHaveLength(24);
  expect(wikiWire.slice(0, 24).map((t) => t.name)).toEqual(baseWire.slice(0, 24).map((t) => t.name));
  // create_wiki_page is pushed AFTER all 24 core tools instead of interleaving before expand/remember/etc.
  expect(wikiWire.findIndex((t) => t.name === "create_wiki_page")).toBeGreaterThanOrEqual(24);

  const req = (tools: ToolSpec[]): ModelRequest => ({
    model: "claude-opus-5-6",
    system: [
      { text: "# Conduct\nrules" },
      { text: "# Organization\nAcme", cache: true },
      { text: "You are Dev." },
      { text: "# What you can do", cache: true },
    ],
    messages: [
      { role: "user", content: "earlier" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "now" },
    ],
    notes: { at: 2, text: "# This turn" },
    tools,
    cacheTtl: "1h",
    maxTokens: 100,
  });

  // (a) Multi-message base turn: no redundant tool breakpoint, org-shared system[1] IS preserved!
  const baseBody = await anthropicBody(req(toSpecs(base)));
  expect((baseBody.tools as Record<string, unknown>[]).some((t) => t.cache_control)).toBe(false);
  expect((baseBody.system as Record<string, unknown>[])[1]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  expect((baseBody.system as Record<string, unknown>[])[3]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

  // (d) :answer turn (3 tools < 4,096 tok): never emits a dead tool breakpoint.
  const answerBody = await anthropicBody(req(toSpecs(answer)));
  expect((answerBody.tools as Record<string, unknown>[]).some((t) => t.cache_control)).toBe(false);
  expect((answerBody.system as Record<string, unknown>[])[1]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });

  // Dynamic group loaded with >= 4,096 tok stable core: live breakpoint lands on tools[23].
  const wikiBody = await anthropicBody(req(toSpecs(wikiDrive)));
  const wikiTools = wikiBody.tools as Record<string, unknown>[];
  expect(wikiTools.findIndex((t) => t.cache_control)).toBe(23);
  expect(wikiTools[23]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
});

test("computer brain: one system text per session, recent work and where it starts read per turn, the message once", async () => {
  f = await setup();
  const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
    name: "MacBook",
    hostname: "mac",
    os: "darwin",
    arch: "arm64",
    version: "0.8.0",
    protocol: MACHINE_PROTOCOL_VERSION,
    workspace: "/Users/w/agentes",
    exec: true,
  });
  await f.db
    .update(schema.agents)
    .set({ machineId: paired.machineId, brain: "claude_code" })
    .where(eq(schema.agents.id, f.agent.id));
  const status = (id: string): MachineStatus => ({
    id,
    orgId: f.org.id,
    name: "MacBook",
    online: true,
    execAllowed: true,
    os: "darwin",
    protocol: MACHINE_PROTOCOL_VERSION,
    executors: { claude: { version: "2.1.300", loggedIn: true }, detectedAt: new Date().toISOString() },
  });
  const seen: { prompt: string; system: string; turn: BrainTurn }[] = [];
  const brain: Brain = {
    kind: "claude_code",
    async *run(turn) {
      seen.push({ prompt: computerPrompt(turn), system: turn.system, turn });
      yield { type: "usage", input: 40, output: 5, source: "plan", model: "claude-sonnet-5-5" };
      yield { type: "done", text: "ok" };
    },
  };
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => status(id) },
  });
  const question = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev oi",
  });
  await drainOutbox(f.db, handlers);
  // What the first run did shows in the next run's "# Recent actions".
  const [first] = await f.db.select().from(schema.agentRuns).orderBy(asc(schema.agentRuns.createdAt));
  if (!first) throw new Error("no run");
  await addRunStep(f.db, first, "tool_result", { name: "list_issues", content: "3 open issues", isError: false });
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev e agora?",
    threadId: question.id,
  });
  await drainOutbox(f.db, handlers);

  expect(seen).toHaveLength(2);
  const [one, two] = seen;
  // The same system text on both turns: a resumed session keeps its cached history.
  expect(two?.turn.session?.resume).toBe(true);
  expect(two?.system).toBe(one?.system as string);
  expect(two?.system).not.toContain("# Recent actions");
  expect(two?.prompt).toContain("## Recent actions in this thread\nWhat the agents already did here");
  expect(two?.prompt).toContain("@dev list_issues → 3 open issues (ok)");
  // Found for the trigger: the end of "# This turn", where "You start in …" goes before.
  expect((two?.turn as { thisTurnFound?: string } | undefined)?.thisTurnFound ?? "").toStartWith(
    "## Recent actions in this thread",
  );
  // The person's message once, with its author ("[Owner]: @dev oi" used to come again after "Now answer this").
  expect(one?.prompt.match(/@dev oi/g)).toHaveLength(1);
  expect(two?.prompt.match(/e agora\?/g)).toHaveLength(1);
  expect(two?.prompt).toMatch(/Now answer this:\n\n\[[^\]]+\]: @dev e agora\?$|\n\n\[[^\]]+\]: @dev e agora\?$/);
});

/** The agent on a paired computer with `brain`, the computer reporting `protocol`. */
async function onComputer(brain: "claude_code" | "codex", protocol: number) {
  const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
    name: "MacBook",
    hostname: "mac",
    os: "darwin",
    arch: "arm64",
    version: "0.8.0",
    protocol,
    workspace: "/Users/w/agentes",
    exec: true,
  });
  await f.db.update(schema.agents).set({ machineId: paired.machineId, brain }).where(eq(schema.agents.id, f.agent.id));
  return (id: string): MachineStatus => ({
    id,
    orgId: f.org.id,
    name: "MacBook",
    online: true,
    execAllowed: true,
    os: "darwin",
    protocol,
    executors: {
      claude: { version: "2.1.300", loggedIn: true },
      codex: { version: "codex-cli 0.163.0" },
      detectedAt: new Date().toISOString(),
    },
  });
}

test.each(["billing-api", "web-app"])(
  "c87f1ba055: one early checkout sync, start picked again from the queued correction to %s",
  async (repo) => {
    f = await setup({ quietMs: 1 });
    const status = await onComputer("claude_code", MACHINE_PROTOCOL_VERSION);
    const codes: (CodeSetup | null | undefined)[] = [];
    const brain: Brain = {
      kind: "claude_code",
      async *run(turn) {
        expect(turn.trigger).toContain(`é no ${repo}`);
        codes.push(await turn.code);
        yield { type: "done", text: "ok" };
      },
    };
    const synced: string[] = [];
    const handlers = createJobHandlers({
      ...f.jobDeps,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => status(id) },
      prepareCode: async (turn) => {
        synced.push(turn.trigger);
        return {
          cwd: "repos/acme/web-app",
          prompt: "# Your code",
          start: "You start in repos/acme/web-app.",
          pick: {
            present: [
              { repo: "acme/web-app", dir: "repos/acme/web-app" },
              { repo: "acme/billing-api", dir: "repos/acme/billing-api" },
            ],
            primary: "acme/web-app",
          },
        };
      },
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev o deploy quebrou",
    });
    // Commit the correction to the inbox before the worker starts. It must reach the turn,
    // but not the early checkout request, even when context building uses up the quiet window.
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: `é no ${repo}`,
    });
    await drainOutbox(f.db, handlers);
    expect(synced).toEqual(["@dev o deploy quebrou"]);
    expect(codes).toHaveLength(1);
    expect(codes[0]?.cwd).toBe(`repos/acme/${repo}`);
    expect(codes[0]?.start).toBe(`You start in repos/acme/${repo}.`);
    expect(codes[0]?.prompt).toBe("# Your code");
  },
);

test("no early checkouts sync for Codex on a runner that never uses its checkouts", async () => {
  f = await setup({ quietMs: 50 });
  const status = await onComputer("codex", CODEX_FOLDER_PROTOCOL - 1);
  let ran = 0;
  const brain: Brain = {
    kind: "codex",
    async *run() {
      ran++;
      yield { type: "done", text: "ok" };
    },
  };
  let syncs = 0;
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { codex: () => brain },
    machines: { status: async (id) => status(id) },
    prepareCode: async () => {
      syncs++;
      return null;
    },
  });
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
  await drainOutbox(f.db, handlers);
  expect(ran).toBe(1);
  expect(syncs).toBe(0);
});
