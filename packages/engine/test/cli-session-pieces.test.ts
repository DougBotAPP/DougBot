import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { type BrainEvent, createIssue, createJobHandlers, drainOutbox, pieceOf, unwrapCatalogEvent } from "../src";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";
import { channelRoutine, fire, minutesFromNow } from "./routine-fixtures";

/**
 * One CLI session per piece of work, across the surfaces (docs/adr/doug-0068-agent-as-cli-session.md, addendum
 * 2026-11-26): a task's session goes on in its conversation and survives a move; a routine keeps one session for all
 * its firings; anything else stays its conversation's.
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

test("a routine: one session for all its firings, its background runs included", async () => {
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
  expect(seen.at(-1)?.session).toMatchObject({ id: seen[0]?.session?.id, resume: true });
  expect((await bindings()).map((b) => b.conversation)).toContain(routine.id);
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
