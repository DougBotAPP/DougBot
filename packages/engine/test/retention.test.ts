import { afterEach, beforeEach, expect, test } from "bun:test";
import { type Database, eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { pruneFinishedJobs, pruneRunSteps } from "../src";

let db: Database;
let close: () => Promise<void>;
let orgId: string;
const now = new Date("2026-12-18T12:00:00Z");
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);

beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
  const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
  orgId = org?.id ?? "";
});
afterEach(() => close());

test("finished jobs past their time go, except the ones whose key keeps something from happening twice", async () => {
  const old = { orgId, payload: {}, status: "done", createdAt: ago(100), completedAt: ago(100) } as const;
  await db.insert(schema.outbox).values([
    { ...old, kind: "message.posted", dedupeKey: "message.posted:1" },
    { ...old, kind: "agent_run.execute", dedupeKey: "agent_run.execute:1", status: "failed", completedAt: null },
    { ...old, kind: "no.key" },
    // Kept: a welcome said once, a job still to run, one that ended lately, a recent one.
    { ...old, kind: "right_hand.welcome", dedupeKey: "right_hand.welcome:1" },
    { ...old, kind: "waiting", status: "pending", completedAt: null },
    { ...old, kind: "ended.lately", completedAt: ago(5) },
    { ...old, kind: "recent", createdAt: ago(10), completedAt: ago(10) },
  ]);
  // The failed one has no end of its own: when it was last due stands for it.
  await db
    .update(schema.outbox)
    .set({ nextAttemptAt: ago(99) })
    .where(eq(schema.outbox.status, "failed"));
  const kinds = async () =>
    (await db.select({ kind: schema.outbox.kind }).from(schema.outbox)).map((r) => r.kind).sort();
  expect(await pruneFinishedJobs(db, { days: 0, now })).toBe(0);
  expect(await pruneFinishedJobs(db, { days: 90, now, stop: () => true })).toBe(0);
  expect(await kinds()).toHaveLength(7);
  // Smaller pages than rows, all made at the same moment: none is skipped between two pages.
  expect(await pruneFinishedJobs(db, { days: 90, now, batch: 2 })).toBe(3);
  expect(await kinds()).toEqual(["ended.lately", "recent", "right_hand.welcome", "waiting"]);
  expect(await pruneFinishedJobs(db, { days: 90, now })).toBe(0);
});

test("the steps of runs that ended past their time go; the runs, and work still going on, stay whole", async () => {
  const [agent] = await db
    .insert(schema.agents)
    .values({ orgId, name: "Dev", handle: "dev", model: "claude-sonnet-5-5" })
    .returning();
  const [channel] = await db.insert(schema.channels).values({ orgId, name: "general" }).returning();
  const base = { orgId, agentId: agent?.id as string, channelId: channel?.id as string };
  const [work] = await db
    .insert(schema.agentWorks)
    .values({
      ...base,
      anchorMessageId: crypto.randomUUID(),
      ownThread: false,
      title: "A long one",
      status: "live",
      how: "agent",
      lastUpdateAt: ago(1),
    })
    .returning();
  const run = async (values: Partial<typeof schema.agentRuns.$inferInsert>) => {
    const message = crypto.randomUUID();
    const [made] = await db
      .insert(schema.agentRuns)
      .values({
        ...base,
        threadRootId: message,
        triggerMessageId: message,
        trigger: "mention",
        hop: 1,
        status: "done",
        createdAt: ago(100),
        finishedAt: ago(100),
        ...values,
      })
      .returning();
    const runId = made?.id as string;
    await db.insert(schema.agentRunSteps).values(
      [0, 1].map((seq) => ({
        orgId,
        runId,
        seq,
        kind: "tool_call" as const,
        data: {},
        createdAt: made?.createdAt ?? ago(100),
      })),
    );
    return runId;
  };
  const gone = [await run({}), await run({ status: "failed" }), await run({ status: "canceled" })];
  const kept = [
    await run({ status: "waiting_approval", finishedAt: null }),
    await run({ workId: work?.id }),
    await run({ finishedAt: ago(3) }),
    await run({ createdAt: ago(3), finishedAt: ago(3) }),
  ];
  expect(await pruneRunSteps(db, { days: 0, now })).toBe(0);
  expect(await pruneRunSteps(db, { days: 90, now, batch: 1 })).toBe(6);
  const left = await db.selectDistinct({ runId: schema.agentRunSteps.runId }).from(schema.agentRunSteps);
  expect(left.map((r) => r.runId).sort()).toEqual([...kept].sort());
  expect(await db.select({ id: schema.agentRuns.id }).from(schema.agentRuns)).toHaveLength(gone.length + kept.length);
});
