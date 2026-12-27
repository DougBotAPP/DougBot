import { afterEach, expect, test } from "bun:test";
import { BRAIN_PREWARM_PROTOCOL, FIRST_TURN_PREWARM_PROTOCOL } from "@dougbot/adapters/machine-protocol";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { addChannelMember, createJobHandlers, drainOutbox, startSession } from "../src";
import { createCliPrewarm, PREWARM_EVERY_MS, PREWARM_RECENT_MS } from "../src/cli-prewarm";
import { reserveFirstTurn, takeFirstTurn } from "../src/cli-session/first-turn";
import { openAgentDm, openPersonAgentDm } from "../src/dms";
import type { MachineHub, MachineStatus } from "../src/machine-hub";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";
import { forAllAsync } from "./generate";

let f: Fixture | undefined;
afterEach(() => f?.close());

const MACHINE = "0193dddd-0000-7000-8000-000000000001";
const SESSION = "0193aaaa-0000-7000-8000-000000000001";

function fakeHub(protocol = BRAIN_PREWARM_PROTOCOL, online = true, paused = false) {
  const calls: { machineId: string; request: Record<string, unknown> }[] = [];
  const hub = {
    status: async (machineId: string) => ({
      id: machineId,
      online,
      protocol,
      paused: paused ? { until: null, timezone: null } : null,
    }),
    call: async (machineId: string, request: Record<string, unknown>) => {
      calls.push({ machineId, request });
      return { status: "started" };
    },
  } as unknown as Pick<MachineHub, "call" | "status">;
  return { hub, calls };
}

function firstHub(fx: Fixture, over: Partial<MachineStatus> = {}) {
  const { hub, calls } = fakeHub();
  hub.status = async (id) =>
    statusOf(id, {
      protocol: FIRST_TURN_PREWARM_PROTOCOL,
      orgId: fx.org.id,
      pairedByUserId: fx.owner.id,
      executors: { claude: { version: "2.1.351 (Claude Code)", loggedIn: true } },
      ...over,
    });
  return { hub, calls, warm: createCliPrewarm({ db: fx.db, hub, toolsOnDemand: true }) };
}

test("a first address reserves no history and the real person turn consumes its empty session once", async () => {
  f = await setup();
  const machineId = await cliAgent(f, {
    role: "Operations",
    brainEffort: "high",
    brainModel: "opus",
    contextTokens: 200000,
    cliAccess: "ask",
  });
  const { hub, calls, warm } = firstHub(f);
  const { org, agent, owner, db, general } = f;
  const where = {
    orgId: org.id,
    channelId: general.id,
    threadId: null,
    mention: { userId: owner.id, agentId: agent.id },
  };
  expect(await Promise.all([warm.typing(where), warm.typing(where)])).toEqual([1, 0]);
  expect(calls).toHaveLength(1);
  const id = calls[0]?.request.session;
  expect(calls[0]).toEqual({
    machineId,
    request: {
      op: "brain.prewarm",
      agent: { id: agent.id, handle: agent.handle, name: agent.name },
      session: expect.any(String),
      first: { mode: "work", readAnswer: true, asks: "always", model: "opus", effort: "high", contextTokens: 200000 },
    },
  });
  expect(await db.select().from(schema.agentCliSessions)).toHaveLength(0);
  expect(await db.select().from(schema.agentRuns)).toHaveLength(0);
  const cli = scriptedCli(() => [
    { type: "usage", input: 100, output: 5, source: "plan", model: "opus" },
    { type: "done", text: "ok" },
  ]);
  const handlers = createJobHandlers({ ...f.jobDeps, brains: { claude_code: () => cli.brain }, machines: hub });
  await post(f, "@dev Quem enviou o último relatório?");
  await drainOutbox(db, handlers);
  expect(cli.seen[0]?.session).toMatchObject({ id, machineId, resume: false });
  expect(
    takeFirstTurn(db, { ...where, ...where.mention, machineId, conversation: general.id }, Date.now()),
  ).toBeUndefined();
  await post(f, "@dev E o anterior?");
  await drainOutbox(db, handlers);
  expect(cli.seen[1]?.session).toMatchObject({ id, resume: true });
});

test("a process warmed for a first turn asks for what that turn then asks for, whatever the agent's settings", async () => {
  f = await setup();
  const fixture = f;
  const { db, org, general, agent, owner, jobDeps } = f;
  await cliAgent(f, { role: "Operations" });
  const cli = scriptedCli(() => [{ type: "done", text: "ok" }]);
  const { hub, calls } = firstHub(f);
  const where = { orgId: org.id, channelId: general.id, threadId: null };
  let settings = 0;
  await forAllAsync(14, async (g) => {
    // The commonest setting first, then any mix of them.
    const some = settings++ > 0;
    const toolsOnDemand = !some || g.bool();
    await db.delete(schema.agentCliSessions);
    await db
      .update(schema.agents)
      .set({
        brainModel: some ? g.pick([null, "auto", "sonnet", "opus", "claude-opus-5-5", "claude-opus-5-6"]) : "auto",
        brainEffort: some ? g.pick([null, "auto", "low", "medium", "high", "max"]) : "auto",
        brainSpeed: some ? g.pick(["standard", "fast"]) : "standard",
        contextTokens: some ? g.pick([null, 200_000]) : null,
        autoCompact: some ? g.bool() : true,
      })
      .where(eq(schema.agents.id, agent.id));
    const warm = createCliPrewarm({ db, hub, toolsOnDemand });
    expect(await warm.typing({ ...where, mention: { userId: owner.id, agentId: agent.id } })).toBe(1);
    const handlers = createJobHandlers({
      ...jobDeps,
      toolsOnDemand,
      brains: { claude_code: () => cli.brain },
      machines: hub,
    });
    await post(fixture, "@dev Quem enviou o último relatório?");
    await drainOutbox(db, handlers);
    const first = calls.at(-1)?.request.first as Record<string, unknown>;
    const turn = cli.seen.at(-1) as unknown as Record<string, unknown>;
    expect(cli.seen).toHaveLength(settings);
    for (const field of ["model", "effort", "speed", "contextTokens", "autoCompact", "readAnswer"])
      expect([field, first[field] ?? null]).toEqual([field, turn[field] ?? null]);
  });
});

test("the first work launch keeps native tools for a programmer or a workspace with tool selection off", async () => {
  f = await setup();
  await cliAgent(f, { role: "Developer" });
  const { db, org, general, agent, owner } = f;
  const where = {
    orgId: org.id,
    channelId: general.id,
    threadId: null,
    mention: { userId: owner.id, agentId: agent.id },
  };
  const { warm, calls, hub } = firstHub(f);
  expect(await warm.typing(where)).toBe(1);
  expect(calls[0]?.request.first).not.toHaveProperty("readAnswer");
  await db.update(schema.agents).set({ role: "Operations" }).where(eq(schema.agents.id, agent.id));
  expect(await createCliPrewarm({ db, hub, toolsOnDemand: false }).typing(where)).toBe(1);
  expect(calls[1]?.request.first).not.toHaveProperty("readAnswer");
});

test("only the same organization, channel, thread, person, agent and machine can take a live reservation", async () => {
  f = await setup();
  const { db, org, owner, agent, general } = f;
  const address = {
    orgId: org.id,
    channelId: general.id,
    userId: owner.id,
    agentId: agent.id,
    conversation: crypto.randomUUID(),
    machineId: MACHINE,
  };
  const id = reserveFirstTurn(db, address, 200);
  for (const field of Object.keys(address)) {
    expect(takeFirstTurn(db, { ...address, [field]: crypto.randomUUID() }, 100)).toBeUndefined();
  }
  expect(takeFirstTurn(db, address, 199)).toBe(id);
  expect(takeFirstTurn(db, address, 199)).toBeUndefined();
  expect(reserveFirstTurn(db, address, 200)).not.toBe(id);
  expect(takeFirstTurn(db, address, 200)).toBeUndefined();
});

test("a first DM needs its authenticated person, the owner's available sign-in, and matching launcher support", async () => {
  f = await setup();
  await cliAgent(f);
  const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
  const where = { orgId: f.org.id, channelId: dm.id, threadId: null, personId: f.owner.id };
  const { warm, calls } = firstHub(f);
  expect(await firstHub(f).warm.typing({ ...where, personId: "outsider" })).toBe(0);
  expect(await firstHub(f).warm.typing({ ...where, threadId: crypto.randomUUID() })).toBe(0);
  const changes: Partial<MachineStatus>[] = [
    { orgId: crypto.randomUUID() },
    { online: false },
    { pairedByUserId: "another" },
    { standby: true },
    { paused: { until: null, timezone: null } },
    { mode: "system" },
    { protocol: FIRST_TURN_PREWARM_PROTOCOL - 1 },
    { executors: { claude: { version: "2.1.350", loggedIn: true } } },
    { executors: { claude: { version: "2.1.351", loggedIn: false } } },
  ];
  for (const change of changes) expect(await firstHub(f, change).warm.typing(where)).toBe(0);
  expect(await warm.typing(where)).toBe(1);
  expect(calls[0]?.request.first).toMatchObject({ mode: "work" });
  await f.db.update(schema.agents).set({ operatorHoldAt: new Date() }).where(eq(schema.agents.id, f.agent.id));
  expect(await firstHub(f).warm.typing(where)).toBe(0);
});

async function session(
  fx: Fixture,
  conversation: string,
  over: Partial<typeof schema.agentCliSessions.$inferInsert> = {},
) {
  await fx.db.insert(schema.agentCliSessions).values({
    id: crypto.randomUUID(),
    orgId: fx.org.id,
    agentId: fx.agent.id,
    conversation,
    brain: "claude_code",
    sessionId: SESSION,
    machineId: MACHINE,
    ...over,
  });
}

test("typing in a DM asks the computer of its agent's session to start it, once a minute", async () => {
  f = await setup();
  const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
  await session(f, dm.id);
  let now = Date.now();
  const { hub, calls } = fakeHub();
  const warm = createCliPrewarm({ db: f.db, hub, now: () => now });
  const where = { orgId: f.org.id, channelId: dm.id, threadId: null };
  expect(await warm.typing(where)).toBe(1);
  expect(calls).toEqual([
    {
      machineId: MACHINE,
      request: { op: "brain.prewarm", agent: { id: f.agent.id, handle: f.agent.handle }, session: SESSION },
    },
  ]);
  // The next frames while they keep typing ask nothing.
  now += 3_000;
  expect(await warm.typing(where)).toBe(0);
  now += PREWARM_EVERY_MS;
  expect(await warm.typing(where)).toBe(1);
  // A reply in a thread of that DM reaches the DM's session too.
  expect(await warm.typing({ ...where, threadId: crypto.randomUUID() })).toBe(1);
});

test("nothing is asked in a shared channel or a DM between agents (someone else may be addressed)", async () => {
  f = await setup();
  const { hub, calls } = fakeHub();
  await session(f, f.general.id);
  expect(
    await createCliPrewarm({ db: f.db, hub }).typing({ orgId: f.org.id, channelId: f.general.id, threadId: null }),
  ).toBe(0);
  const [other] = await f.db
    .insert(schema.agents)
    .values({ orgId: f.org.id, name: "Infra", handle: "infra", model: f.agent.model })
    .returning();
  const between = await openAgentDm(f.db, f.org.id, f.agent.id, other?.id ?? "");
  await session(f, between.id, { sessionId: "0193aaaa-0000-7000-8000-000000000002" });
  expect(
    await createCliPrewarm({ db: f.db, hub }).typing({ orgId: f.org.id, channelId: between.id, threadId: null }),
  ).toBe(0);
  expect(calls).toHaveLength(0);
});

test("a channel address warms only that agent's current session, even after plain typing", async () => {
  f = await setup();
  const machineId = await cliAgent(f);
  const { hub, calls } = fakeHub();
  const warm = createCliPrewarm({ db: f.db, hub });
  const where = { orgId: f.org.id, channelId: f.general.id, threadId: null };
  const mention = { agentId: f.agent.id, userId: f.owner.id };
  await session(f, where.channelId, { machineId });
  expect(await warm.typing(where)).toBe(0);
  expect(await warm.typing({ ...where, mention })).toBe(1);
  expect(await warm.typing({ ...where, mention })).toBe(0);
  const root = await post(f, "Uma questão para a equipe");
  await session(f, root.id, { machineId, sessionId: "thread-session" });
  expect(await warm.typing({ ...where, mention, threadId: root.id })).toBe(1);
  expect(calls.map((c) => c.request.session)).toEqual([SESSION, "thread-session"]);
});

test("a channel hint never selects another conversation, an outsider's run or an old machine", async () => {
  f = await setup();
  const fx = f;
  const machineId = await cliAgent(f);
  const { hub, calls } = fakeHub();
  const mention = { agentId: f.agent.id, userId: f.owner.id };
  const other = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
  const where = { orgId: f.org.id, channelId: f.general.id, threadId: null, mention };
  const warm = () => createCliPrewarm({ db: fx.db, hub });
  await session(f, other.id, { machineId });
  expect(await warm().typing({ ...where, threadId: other.id })).toBe(0);
  await session(f, where.channelId);
  expect(await warm().typing(where)).toBe(0);
  await f.db.update(schema.agentCliSessions).set({ machineId });
  expect(await warm().typing({ ...where, mention: { ...mention, userId: "outsider" } })).toBe(0);
  await f.db.delete(schema.channelMembers).where(eq(schema.channelMembers.agentId, f.agent.id));
  expect(await warm().typing(where)).toBe(0);
  expect(calls).toHaveLength(0);
});

test("two different agents can warm in one minute, once each, and a reset retires the old sessions", async () => {
  f = await setup();
  const machineId = await cliAgent(f);
  const { hub, calls } = fakeHub();
  const { db, org, owner, general, agent } = f;
  const others = await db
    .insert(schema.agents)
    .values(
      ["infra", "design"].map((handle) => ({
        orgId: org.id,
        name: handle,
        handle,
        model: agent.model,
        brain: "claude_code",
        cliSession: true,
        machineId,
      })),
    )
    .returning();
  for (const other of others) {
    await addChannelMember(db, owner.id, org.id, general.id, { agentId: other.id });
    await session(f, general.id, { agentId: other.id, machineId, sessionId: crypto.randomUUID() });
  }
  await session(f, general.id, { machineId });
  let now = Date.now();
  const warm = createCliPrewarm({ db, hub, now: () => now });
  const hint = (agentId: string) =>
    warm.typing({ orgId: org.id, channelId: general.id, threadId: null, mention: { agentId, userId: owner.id } });
  const [second, third] = others;
  if (!second || !third) throw Error("missing teammate");
  expect(await Promise.all([hint(agent.id), hint(agent.id), hint(second.id), hint(third.id)])).toEqual([1, 0, 1, 0]);
  expect(calls).toHaveLength(2);
  now += PREWARM_EVERY_MS;
  expect(await hint(third.id)).toBe(1);
  await startSession(db, owner.id, org.id, general.id);
  expect(await hint(agent.id)).toBe(0);
  expect(calls).toHaveLength(3);
});

test("nothing is asked of an older runner, a computer that is off, a closed session or another conversation", async () => {
  f = await setup();
  const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
  const where = { orgId: f.org.id, channelId: dm.id, threadId: null };
  await session(f, dm.id);
  for (const [protocol, online, paused] of [
    [BRAIN_PREWARM_PROTOCOL - 1, true, false],
    [BRAIN_PREWARM_PROTOCOL, false, false],
    [BRAIN_PREWARM_PROTOCOL, true, true],
  ] as const) {
    const { hub, calls } = fakeHub(protocol, online, paused);
    expect(await createCliPrewarm({ db: f.db, hub }).typing(where)).toBe(0);
    expect(calls).toHaveLength(0);
  }
  const { hub, calls } = fakeHub();
  expect(await createCliPrewarm({ db: f.db, hub }).typing({ ...where, channelId: crypto.randomUUID() })).toBe(0);
  await f.db.update(schema.agentCliSessions).set({ state: "closed" });
  expect(await createCliPrewarm({ db: f.db, hub }).typing(where)).toBe(0);
  await f.db.update(schema.agentCliSessions).set({ state: "live", brain: "codex" });
  expect(await createCliPrewarm({ db: f.db, hub }).typing(where)).toBe(0);
  await f.db.update(schema.agentCliSessions).set({ brain: "claude_code" });
  await f.db.update(schema.agents).set({ archivedAt: new Date() }).where(eq(schema.agents.id, f.agent.id));
  expect(await createCliPrewarm({ db: f.db, hub }).typing(where)).toBe(0);
  expect(calls).toHaveLength(0);
});

test("a person back in the DM the next morning: a session that last answered 14 hours ago is warmed, a 2-day-old not", async () => {
  f = await setup();
  const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
  const where = { orgId: f.org.id, channelId: dm.id, threadId: null };
  await session(f, dm.id, { lastTurnAt: new Date(Date.now() - 14 * 60 * 60_000) });
  const { hub, calls } = fakeHub();
  expect(await createCliPrewarm({ db: f.db, hub }).typing(where)).toBe(1);
  expect(calls).toHaveLength(1);
  await f.db.update(schema.agentCliSessions).set({ lastTurnAt: new Date(Date.now() - PREWARM_RECENT_MS - 60_000) });
  expect(await createCliPrewarm({ db: f.db, hub }).typing(where)).toBe(0);
  expect(calls).toHaveLength(1);
});

test("canWarmAgent bounds messages EXISTS by UUIDv7 created_at and DM query filters agent_id", async () => {
  f = await setup();
  const fx = f;
  const machineId = await cliAgent(fx);
  const root = await post(fx, "Thread root");
  await session(fx, root.id, { machineId });
  const { hub } = fakeHub();

  const mentionStmts = await statementsDuring(async () => {
    const sent = await createCliPrewarm({ db: fx.db, hub }).typing({
      orgId: fx.org.id,
      channelId: fx.general.id,
      threadId: root.id,
      mention: { userId: fx.owner.id, agentId: fx.agent.id },
    });
    expect(sent).toBe(1);
  });
  const existsStmt = mentionStmts.find((s) => s.includes('from "messages"') && s.includes("exists("));
  expect(existsStmt).toBeDefined();
  expect(existsStmt).toContain('"created_at" >=');
  expect(existsStmt).toContain('"created_at" <=');

  const dm = await openPersonAgentDm(fx.db, fx.org.id, fx.owner.id, fx.agent.id);
  await session(fx, dm.id, { machineId, sessionId: "dm-sess" });
  const dmStmts = await statementsDuring(async () => {
    const sent = await createCliPrewarm({ db: fx.db, hub }).typing({
      orgId: fx.org.id,
      channelId: dm.id,
      threadId: null,
    });
    expect(sent).toBe(1);
  });
  const cliSessStmt = dmStmts.find((s) => s.includes('from "agent_cli_sessions"'));
  expect(cliSessStmt).toBeDefined();
  expect(cliSessStmt).toContain('"agent_cli_sessions"."agent_id" =');
});
