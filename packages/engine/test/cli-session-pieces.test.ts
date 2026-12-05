import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { type BrainEvent, createIssue, createJobHandlers, drainOutbox, pieceOf, unwrapCatalogEvent } from "../src";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";
import { channelRoutine, fire, minutesFromNow } from "./routine-fixtures";

/**
 * One CLI session per piece of work, across the surfaces (docs/adr/doug-0068-agent-as-cli-session.md, addendum
 * 2026-11-26): a task's session goes on in its conversation and survives a move; a routine binds a new session at each
 * firing (addendum 2026-12-05); anything else stays its conversation's.
 */

let f: Fixture;
afterEach(() => f?.close());

const cli = () => {
  const { brain, seen } = scriptedCli(() => [
    { type: "usage", input: 40, output: 5, source: "plan", model: "claude-sonnet-5-5" },
    { type: "done", text: "ok" },
  ]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  return { seen, handlers };
};
const bindings = () => f.db.select().from(schema.agentCliSessions);

test("a task: its session is bound to the task, so a follow-up in its thread resumes it", async () => {
  f = await setup();
  await cliAgent(f);
  const { seen, handlers } = cli();
  const issue = await createIssue({ db: f.db, pubsub: f.pubsub }, { type: "person", userId: f.owner.id }, f.org.id, {
    title: "Relatório da semana",
  });
  const root = await post(f, "Tarefa: relatório da semana");
  await f.db.update(schema.issues).set({ threadRootId: root.id }).where(eq(schema.issues.id, issue.id));
  await drainOutbox(f.db, handlers);

  await post(f, "@dev começa por favor", root.id);
  await drainOutbox(f.db, handlers);
  await post(f, "@dev o cliente pediu um ajuste", root.id);
  await drainOutbox(f.db, handlers);
  expect(seen).toHaveLength(2);
  expect(seen[1]?.session).toMatchObject({ id: seen[0]?.session?.id, resume: true });
  const [bound] = await bindings();
  expect(bound?.conversation).toBe(issue.id);
});

test("a routine: each firing starts a new session, still bound to the routine (doug-0068 addendum 2026-12-05)", async () => {
  f = await setup();
  await cliAgent(f);
  const { seen, handlers } = cli();
  const routine = await channelRoutine(f);
  await fire(f, routine.id, minutesFromNow(-2), "manual");
  await drainOutbox(f.db, handlers);
  await fire(f, routine.id, minutesFromNow(-1), "manual");
  await drainOutbox(f.db, handlers);
  const runs = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, f.agent.id));
  expect(runs.filter((r) => r.background).length).toBeGreaterThanOrEqual(2);
  expect(seen.length).toBeGreaterThanOrEqual(2);
  const first = seen[0]?.session;
  const last = seen.at(-1)?.session;
  expect(first?.resume).toBe(false);
  expect(last?.resume).toBe(false);
  expect(last?.id).not.toBe(first?.id);
  // Bound all the same: the turn keeps the CLI session's lean text and skills, and the binding follows the firing.
  expect((seen.at(-1) as { cliSession?: boolean }).cliSession).toBe(true);
  const bound = (await bindings()).find((b) => b.conversation === routine.id);
  expect(bound?.sessionId).toBe(last?.id);
});

test("a conversation still resumes its session from one message to the next", async () => {
  f = await setup();
  await cliAgent(f);
  const { seen, handlers } = cli();
  await post(f, "@dev oi, tudo bem?");
  await drainOutbox(f.db, handlers);
  await post(f, "@dev e o relatório?");
  await drainOutbox(f.db, handlers);
  expect(seen).toHaveLength(2);
  expect(seen[1]?.session).toMatchObject({ id: seen[0]?.session?.id, resume: true });
});

/**
 * Ten firings of a routine through a CLI that keeps what each session read (what a resumed session re-reads on every
 * call). The numbers are the measure in docs/adr/doug-0068 addendum 2026-12-05: a call reads the session's history
 * plus the turn; each firing adds the production's measured growth (~1.6k tokens of tool results and answers) and
 * makes `CALLS` calls (production: 3 to 8 a turn).
 */
test("ten routine firings: the input tokens a resumed session would read, and what a session per firing reads", async () => {
  f = await setup();
  await cliAgent(f);
  const CALLS = 4;
  const GROWTH = 1600;
  const read = new Map<string, number>();
  const perFiring: number[] = [];
  const tokens = (text: string | undefined) => Math.ceil((text?.length ?? 0) / 4);
  const { brain } = scriptedCli((_n, turn) => {
    const id = turn.session?.id ?? "none";
    const t = turn as typeof turn & { thisTurn?: string };
    const history = turn.session?.resume ? (read.get(id) ?? 0) : 0;
    const sent = tokens(turn.system) + tokens(t.thisTurn) + tokens(turn.messages.map((m) => m.content).join(""));
    let input = 0;
    for (let call = 0; call < CALLS; call++) input += history + sent + (GROWTH * call) / CALLS;
    perFiring.push(input);
    read.set(id, history + sent + GROWTH);
    return [
      { type: "usage", input, output: 5, source: "plan", model: "claude-sonnet-5-5" },
      { type: "done", text: "ok" },
    ];
  });
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  const routine = await channelRoutine(f);
  for (let i = 10; i >= 1; i--) {
    await fire(f, routine.id, minutesFromNow(-i), "manual");
    await drainOutbox(f.db, handlers);
  }
  const total = perFiring.reduce((a, b) => a + b, 0);
  console.log(`routine x10: ${perFiring.length} turns, input ${total} tokens, per firing ${perFiring.join(", ")}`);
  expect(perFiring.length).toBeGreaterThanOrEqual(10);
  // A session per firing: the tenth reads no more than the first.
  expect(perFiring.at(-1) ?? 0).toBeLessThanOrEqual((perFiring[0] ?? 0) * 1.05);
});

test("pieceOf: a routine's brief or call, a task's ids, else the conversation", async () => {
  f = await setup();
  const run = { orgId: f.org.id, channelId: f.general.id, issueId: null };
  const routineId = crypto.randomUUID();
  expect(
    await pieceOf(f.db, run, f.general.id, {
      routineBrief: { routineId, routineRunId: crypto.randomUUID(), deliverTo: { channelId: f.general.id } },
    }),
  ).toEqual({ kind: "routine", id: routineId });
  expect(await pieceOf(f.db, run, f.general.id, { routine: { id: routineId, name: "x" } })).toEqual({
    kind: "routine",
    id: routineId,
  });
  const issueId = crypto.randomUUID();
  expect(await pieceOf(f.db, run, f.general.id, { issueId })).toEqual({ kind: "task", id: issueId });
  expect(await pieceOf(f.db, { ...run, issueId }, f.general.id, {})).toEqual({ kind: "task", id: issueId });
  expect(await pieceOf(f.db, run, f.general.id, {})).toEqual({ kind: "conversation", id: f.general.id });
});

test("the apps read a catalog call as the tool it called; searches and waits aren't shown", () => {
  const call = (name: string, input: unknown): BrainEvent => ({
    type: "tool_call",
    id: "t",
    name,
    input,
    executed: { content: "ok" },
  });
  expect(unwrapCatalogEvent(call("tool_call", { name: "create_issue", arguments: { title: "x" } }))).toMatchObject({
    name: "create_issue",
    input: { title: "x" },
  });
  expect(unwrapCatalogEvent(call("send_message", { to: "@nino", text: "fotos?" }))).toMatchObject({
    name: "ask_agent",
    input: { agent: "@nino", question: "fotos?" },
  });
  expect(unwrapCatalogEvent(call("send_message", { to: "@nino", text: "capas", expect_reply: false }))).toMatchObject({
    name: "tell_agent",
  });
  for (const hidden of ["tool_search", "tool_describe", "await_event"])
    expect(unwrapCatalogEvent(call(hidden, {}))).toBeNull();
  expect(unwrapCatalogEvent({ type: "tool_started", id: "t", name: "tool_call" })).toBeNull();
  expect(unwrapCatalogEvent(call("Bash", { command: "ls" }))).toMatchObject({ name: "Bash" });
});
