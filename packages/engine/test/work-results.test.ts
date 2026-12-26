import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { addRunStep, createIssue, openPersonAgentDm, setReturnRates, workResults } from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});
const rates = { hourly: 50, manual: 20, review: 4, rework: 1, fixed: 100, exchange: 5, restart: 10 };

test("only cost readers, configuration protected and audited, no example values on a fresh workspace", async () => {
  f = await setup();
  const { db, owner, org } = f;
  const m = await addMember(db, org.id, "member");
  expect((await workResults(db, owner.id, org.id)).rates).toBeNull();
  await expect(workResults(db, m.id, org.id)).rejects.toThrow();
  await expect(setReturnRates(db, m.id, org.id, rates)).rejects.toThrow();
  await expect(setReturnRates(db, owner.id, org.id, { ...rates, manual: -1 })).rejects.toThrow();
  await setReturnRates(db, owner.id, org.id, rates);
  expect((await workResults(db, owner.id, org.id)).rates).toEqual(rates);
  expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "usage.return_rates"))).toHaveLength(
    1,
  );
});

test("one task despite two closures and multiple runs, paid spend only, no leaked account or private messages", async () => {
  f = await setup();
  const { db, org, owner, agent, general, pubsub } = f;
  const person = { type: "person" as const, userId: owner.id };
  const task = await createIssue({ db, pubsub }, person, org.id, { title: "Report" });
  const m = await addMember(db, org.id, "member");
  const dm = await openPersonAgentDm(db, org.id, m.id, agent.id);
  const start = new Date(Date.UTC(2026, 1, 7));
  const end = new Date(start.getTime() + 70_000);
  const now = new Date(Date.UTC(2026, 1, 9));
  async function run(channelId: string, status: "done" | "failed" | "waiting_approval" | "waiting_input") {
    const id = crypto.randomUUID();
    const [row] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId,
        issueId: task.id,
        status,
        trigger: "mention",
        hop: 1,
        threadRootId: id,
        triggerMessageId: id,
        createdAt: start,
        updatedAt: end,
        finishedAt: status === "done" ? end : null,
      })
      .returning();
    if (!row) throw Error();
    return row;
  }
  const r = await run(general.id, "done");
  await run(general.id, "done");
  const pending = await run(general.id, "waiting_approval");
  await run(general.id, "waiting_input");
  await run(dm.id, "failed");
  await addRunStep(db, r, "context", { customFallback: { to: "private-account@example.org" } });
  await db
    .update(schema.agentRunSteps)
    .set({ createdAt: new Date(start.getTime() + 10_000) })
    .where(eq(schema.agentRunSteps.runId, r.id));
  for (const billedTo of ["org", "wallet", "house", "plan", "platform"]) {
    await db.insert(schema.usageRecords).values({
      orgId: org.id,
      agentId: agent.id,
      runId: r.id,
      provider: "test",
      model: "actual-model",
      requestedModel: "fallback",
      inputTokens: 20,
      outputTokens: 20,
      costNanoUsd: 1_000_000_000,
      billedTo,
      createdAt: end,
    });
  }
  await db.update(schema.issues).set({ status: "done" }).where(eq(schema.issues.id, task.id));
  for (const plus of [1, 2])
    await db.insert(schema.issueActivity).values({
      orgId: org.id,
      issueId: task.id,
      authorType: "agent",
      authorId: agent.id,
      kind: "event",
      text: "",
      event: "status_changed",
      data: { to: "done" },
      createdAt: new Date(end.getTime() + plus),
    });
  const result = await workResults(db, owner.id, org.id, now);
  expect(result.agents).toEqual([{ id: agent.id, name: agent.name, tasks: 1, autonomous: 1, usd: 3 }]);
  expect(result.continuity).toMatchObject({ resumed: 1, attention: 1 });
  expect(result.continuity.events).toHaveLength(3);
  expect(result.continuity.events.find((e) => e.state === "resumed")).toMatchObject({
    model: "actual-model",
    durationSeconds: 60,
    task: { title: "Report" },
  });
  expect(JSON.stringify(result)).not.toContain("private-account");
  // A person who closes a task after the agent keeps the credit, but changes the autonomy rate.
  const [closure] = await db
    .insert(schema.issueActivity)
    .values({
      orgId: org.id,
      issueId: task.id,
      authorType: "person",
      authorId: owner.id,
      kind: "event",
      event: "status_changed",
      data: { to: "done" },
      text: "",
      createdAt: new Date(end.getTime() + 3),
    })
    .returning();
  if (!closure) throw Error();
  expect((await workResults(db, owner.id, org.id, now)).agents).toEqual([
    { id: agent.id, name: agent.name, tasks: 1, autonomous: 0, usd: 3 },
  ]);
  await db.delete(schema.issueActivity).where(eq(schema.issueActivity.id, closure.id));
  const card = crypto.randomUUID();
  await db.insert(schema.approvals).values({
    orgId: org.id,
    agentId: agent.id,
    runId: pending.id,
    channelId: general.id,
    threadRootId: pending.threadRootId,
    messageId: card,
    toolUseId: "check",
    tool: "review",
    scope: "review",
    params: {},
    actionHash: "check",
    title: "Check changes",
    expiresAt: now,
  });
  const withCard = await workResults(db, owner.id, org.id, now);
  expect(withCard.continuity.events.find((e) => e.state === "approval")?.messageId).toBe(card);
  expect(withCard.agents[0]?.autonomous).toBe(0);
  await db.delete(schema.approvals).where(eq(schema.approvals.runId, pending.id));
  await db.insert(schema.agentQuestions).values({
    orgId: org.id,
    agentId: agent.id,
    runId: r.id,
    channelId: general.id,
    messageId: crypto.randomUUID(),
    toolUseId: "ask",
    text: "",
    expiresAt: now,
  });
  expect((await workResults(db, owner.id, org.id, now)).agents[0]?.autonomous).toBe(0);
  await db.update(schema.issues).set({ status: "in_progress" }).where(eq(schema.issues.id, task.id));
  expect((await workResults(db, owner.id, org.id, now)).agents[0]?.tasks).toBe(0);
  expect((await workResults(db, owner.id, org.id, new Date(Date.UTC(2026, 2, 1)))).agents).toEqual([]);
});
