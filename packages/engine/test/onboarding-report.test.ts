import { afterEach, expect, test } from "bun:test";
import { schema, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { personAgentDmKey } from "../src/dms";
import { onboardingReport, onboardingTable } from "../src/onboarding-report";
import { FIRST_TASK_BODY } from "../src/right-hand-welcome";

let database: Awaited<ReturnType<typeof createTestDatabase>>;
afterEach(async () => {
  await database?.close();
});

test("current steps include legacy names, with an optional creation cohort and no empty rates", async () => {
  database = await createTestDatabase();
  const { db } = database;
  await db.execute(sql`
    insert into organizations (name, onboarding_step, onboarded_at, created_at) values
      ('old', 'workspace', null, '2023-01-01'), ('new', 'brand', null, '2025-01-01'),
      ('another', 'agents', null, '2025-01-01'), ('last', 'ai', null, '2025-01-01')
  `);
  const report = await onboardingReport(db, new Date("2024-01-01"));
  expect(report.workspaces).toBe(3);
  expect(report.steps.filter((r) => r.count)).toEqual([
    { step: "agents", count: 2 },
    { step: "ai", count: 1 },
  ]);
  const empty = await onboardingReport(db, new Date("2026-01-01"));
  expect(empty).toMatchObject({ workspaces: 0, asked: 0, requested: 0, medianSeconds: null });
  expect(onboardingTable(empty)).not.toMatch(/NaN|Infinity/);
});

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

async function conversation() {
  const { db } = database;
  const orgId = crypto.randomUUID();
  const agentId = crypto.randomUUID();
  const channelId = crypto.randomUUID();
  const person = crypto.randomUUID();
  await db.insert(schema.organizations).values({ id: orgId, name: "private-company" });
  await db.insert(schema.users).values({ id: person, name: "private-name", email: `${person}@example.com` });
  await db
    .insert(schema.agents)
    .values({ id: agentId, orgId, name: "Doug", handle: "doug", builtin: "right_hand", model: "fake" });
  await db.insert(schema.channels).values({
    id: channelId,
    orgId,
    name: "private-channel",
    kind: "dm",
    dmKey: personAgentDmKey(person, agentId),
  });
  const send = async (second: number, fields: Partial<typeof schema.messages.$inferInsert> = {}) => {
    const id = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({
      orgId,
      channelId,
      id,
      createdAt: at(second),
      body: "private-message",
      authorType: "person",
      authorUserId: person,
      ...fields,
    });
    return id;
  };
  const doug = (second: number, agentRunId: string | null, meta = {}, deletedAt: Date | null = null) =>
    send(second, { authorType: "agent", authorUserId: null, authorAgentId: agentId, agentRunId, meta, deletedAt });
  const run = async (triggerMessageId: string) => {
    const id = crypto.randomUUID();
    await db.insert(schema.agentRuns).values({
      id,
      orgId,
      channelId,
      agentId,
      triggerMessageId,
      threadRootId: triggerMessageId,
      trigger: "dm",
      hop: 1,
    });
    return id;
  };
  const prompt = () => doug(2, null, { bodyCode: FIRST_TASK_BODY });
  return { send, doug, prompt, run, orgId, person };
}

test("only Doug's reply to the first request counts, and a double send differs from a follow-up", async () => {
  database = await createTestDatabase();
  const { db } = database;
  const a = await conversation();
  await a.send(1);
  await a.prompt();
  await a.prompt();
  await a.send(3, { deletedAt: at(4) });
  const first = await a.run(await a.send(5));
  await a.doug(6, first, { ack: { runId: first } });
  await a.doug(7, first, { notice: { kind: "follow_up" } });
  await a.doug(8, first, { sayNow: { runId: first } });
  await a.doug(9, first, { bodyCode: "provider_wait_failed" });
  await a.doug(9, first, { talker: true });
  await a.doug(9, first, { longWork: { silent: true } });
  await a.doug(10, first, {}, at(11));
  await a.doug(11, null);
  const later = await a.run(await a.send(12));
  await a.doug(13, later);
  expect(await onboardingReport(db)).toMatchObject({
    asked: 1,
    requested: 1,
    answered: 0,
    second: 1,
    continued: 0,
    medianSeconds: null,
  });
  await a.doug(15, first);
  await a.doug(16, first);
  const b = await conversation();
  await b.prompt();
  await b.doug(23, await b.run(await b.send(3)));
  await b.send(24);
  const c = await conversation();
  await c.send(1);
  await c.prompt();
  await c.send(5, { authorUserId: a.person });
  const d = await conversation();
  await d.send(5);
  const report = await onboardingReport(db);
  expect(report).toMatchObject({
    workspaces: 4,
    asked: 3,
    requested: 2,
    answered: 2,
    second: 2,
    continued: 1,
    medianSeconds: 15,
  });
  const table = onboardingTable(report);
  expect(table).toContain("2/3 (66.7%)");
  expect(table).toContain("1/2 (50.0%)");
  expect(table).toContain("15.0 s");
  for (const token of ["private-", a.orgId, a.person, first, "@example.com"]) {
    expect(JSON.stringify(report) + table).not.toContain(token);
  }
});
