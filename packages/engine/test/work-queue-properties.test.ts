import { afterEach, expect, test } from "bun:test";
import { channelTopic } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  endWork,
  liveWorksByAgent,
  reconcileWorks,
  releaseQueuedWorks,
  reopenWork,
  setWorkOrgCap,
  WORK_LIMITS,
  workRunId,
  workViews,
} from "../src/works";
import { type Fixture, setupEach } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

const setup = setupEach(afterEach);
const { agentWorks, agents, agentRuns, messages, agentQuestions, outbox } = schema;
const id = (n: number) => `0193aaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = new Date("2026-12-01T10:00:00Z");
const work = (f: Fixture, n: number, status = "live", agentId = f.agent.id) => ({
  id: id(n),
  orgId: f.org.id,
  channelId: f.general.id,
  agentId,
  status,
  anchorMessageId: id(10000 + n),
  title: `item ${n}`,
  ownThread: true,
  how: "agent",
  createdAt: now,
  startedAt: now,
  lastUpdateAt: now,
  nextUpdateAt: now,
  updateSeq: n,
});
const run = (w: ReturnType<typeof work>, n: number) => ({
  id: id(n),
  orgId: w.orgId,
  channelId: w.channelId,
  agentId: w.agentId,
  workId: w.id,
  trigger: "mention" as const,
  threadRootId: id(n),
  triggerMessageId: id(n),
  hop: 1,
  status: "running" as const,
  createdAt: now,
});

test("d6ceebb855: active prefixes never hide later abandoned work from the recovery sweep", async () => {
  const f = await setup();
  const active = Array.from({ length: 512 }, (_, n) => work(f, n));
  const lost = [work(f, 520), work(f, 521, "queued")].map((w) => ({ ...w, createdAt: new Date(+now + 1000) }));
  await f.db.insert(agentWorks).values([...active, ...lost]);
  await f.db.insert(agentRuns).values(active.map((w, i) => run(w, 1000 + i)));
  expect(await reconcileWorks(f)).toBe(lost.length);
  for (const w of lost)
    expect((await workViews(f.db, f.org.id, [w.id])).get(w.id)).toMatchObject({ status: "failed", nextUpdateAt: null });
  expect(await reconcileWorks(f)).toBe(0);
});

test("recovering still active work reads one set of run headers, regardless of history depth", async () => {
  const f = await setup();
  const rows = Array.from({ length: 64 }, (_, i) => work(f, i));
  await f.db.insert(agentWorks).values(rows);
  await f.db
    .insert(agentRuns)
    .values(rows.flatMap((w, i) => [{ ...run(w, i), status: "failed" as const }, run(w, 1000 + i)]));
  const { result, queries } = await countQueries(() => reconcileWorks(f));
  expect(result).toBe(0);
  expect(queries).toBe(1);
});

test("12061ce62c: a release fills free slots in queue order, with exactly one timer and wake per work", async () => {
  const f = await setup();
  const team = Array.from({ length: 6 }, (_, i) => ({
    id: id(3000 + i),
    orgId: f.org.id,
    handle: `other${i}`,
    name: "Other",
    model: f.agent.model,
  }));
  await f.db.insert(agents).values(team);
  const live = team.flatMap((a, i) => Array.from({ length: i % 4 }, (_, j) => work(f, 500 + i * 4 + j, "live", a.id)));
  const queue = team
    .flatMap((a, i) => Array.from({ length: 6 }, (_, j) => work(f, i + j * 6, "queued", a.id)))
    .sort((a, b) => a.id.localeCompare(b.id));
  await f.db.insert(agentWorks).values([...live, ...[...queue].reverse()]);
  await f.db.insert(agentRuns).values(queue.map((w, i) => run(w, i)));
  const views = await workViews(f.db, f.org.id, queue.map((w) => w.id).reverse());
  for (const w of queue)
    expect(views.get(w.id)?.queuePosition).toBe(queue.filter((q) => q.agentId === w.agentId && q.id <= w.id).length);
  const release = () => f.db.transaction((tx) => releaseQueuedWorks(tx, f.org.id, now));
  try {
    for (const cap of [live.length, live.length + 4, 30]) {
      setWorkOrgCap(cap);
      const expected = [];
      for (const w of queue)
        if (
          !live.includes(w) &&
          live.length < cap &&
          live.filter((v) => v.agentId === w.agentId).length < WORK_LIMITS.perAgent
        ) {
          expected.push(w.id);
          live.push(w);
        }
      const { queries, result } = await countQueries(release);
      expect(result).toEqual(expected);
      expect(queries).toBeLessThanOrEqual(7);
    }
    expect(await release()).toEqual([]);
    const jobs = await f.db.select().from(outbox);
    for (const [i, w] of queue.entries()) {
      const n = live.includes(w) ? 1 : 0;
      const timers = jobs.filter((j) => j.payload.workId === w.id);
      expect(timers.length).toBe(n);
      if (n) expect(timers[0]?.nextAttemptAt.getTime()).toBe(+now + WORK_LIMITS.nextDefault * 60000);
      expect(jobs.filter((j) => j.payload.runId === id(i) && j.payload.wait === `work_queue:${w.id}`).length).toBe(n);
    }
  } finally {
    setWorkOrgCap(10);
  }
});

test("release targets the same run as stop and display on ties, skipping terminal heads", async () => {
  const f = await setup();
  const queue = [1, 2, 3].map((n) => work(f, n, "queued"));
  await f.db.insert(agentWorks).values(queue);
  await f.db
    .insert(agentRuns)
    .values(
      queue.flatMap((w, i) => [
        run(w, i),
        { ...run(w, 100 + i), status: i === 0 ? ("done" as const) : ("running" as const) },
      ]),
    );
  const ids = await f.db.transaction((tx) => releaseQueuedWorks(tx, f.org.id, now));
  const views = await workViews(f.db, f.org.id, ids);
  const jobs = await f.db.select().from(outbox).where(eq(outbox.kind, "agent_run.execute"));
  expect(ids).toEqual([id(2), id(3)]);
  for (const w of ids) {
    const current = await workRunId(f.db, f.org.id, f.agent.id, w);
    expect(views.get(w)?.runId).toBe(current);
    expect(jobs.find((j) => j.payload.wait === `work_queue:${w}`)?.payload.runId).toBe(current);
  }
});

test("a previous run finishing late cannot close a work whose successor is running", async () => {
  const f = await setup();
  const w = work(f, 1);
  await f.db.insert(agentWorks).values(w);
  const [past] = await f.db
    .insert(agentRuns)
    .values([{ ...run(w, 1), status: "failed" }, run(w, 2)])
    .returning();
  if (!past) throw new Error("Missing first run");
  expect(await endWork(f, past, "failed")).toBeNull();
  expect((await workViews(f.db, f.org.id, [w.id])).get(w.id)).toMatchObject({ status: "live", runId: id(2) });
});

test("2f1e0ae484 12061ce62c d6ceebb855: the latest run owns the outcome, cancellation actor and matching report", async () => {
  const f = await setup();
  const rows = Array.from({ length: 24 }, (_, i) => work(f, i, i % 2 ? "live" : "queued"));
  await f.db.insert(agentWorks).values(rows);
  const states = ["done", "failed", "canceled", "running"] as const;
  await f.db.insert(agentRuns).values(
    rows.flatMap((w, i) => [
      { ...run(w, i), status: "failed" as const, error: "budget_exceeded" },
      {
        ...run(w, 100 + i),
        status: states[i % 4] ?? "running",
        finishedAt: now,
        error: i % 4 === 2 ? `canceled_by:${f.owner.id}|agent:${f.agent.id}` : null,
        replyMessageId: id(200 + i),
      },
    ]),
  );
  await f.db.insert(messages).values(
    rows.map((w, i) => ({
      orgId: w.orgId,
      channelId: w.channelId,
      id: id(200 + i),
      authorType: "agent" as const,
      authorAgentId: w.agentId,
      body: "report",
      meta: { workEnd: { id: i % 3 ? w.id : id(555), status: "failed", errorCode: "run.stuck" } },
    })),
  );
  const views = await workViews(
    f.db,
    f.org.id,
    rows.flatMap((w) => [w.id, w.id]),
  );
  expect(views.size).toBe(rows.length);
  for (const [i, w] of rows.entries()) {
    const status = i % 4 === 3 ? "live" : i % 4 === 2 ? "canceled" : i % 4 === 1 || i % 3 ? "failed" : "done";
    expect(views.get(w.id)).toMatchObject({
      status,
      runId: id(100 + i),
      errorCode: status === "failed" && i % 3 ? "run.stuck" : null,
      canceledByAgentId: status === "canceled" ? f.agent.id : null,
      canceledByUserId: status === "canceled" ? f.owner.id : null,
    });
  }
  expect((await liveWorksByAgent(f.db, f.org.id)).get(f.agent.id)?.length).toBe(6);
});

test("6539c11541: tied questions use the first id in this work's conversation and retain their recipient", async () => {
  const f = await setup();
  const rows = Array.from({ length: 12 }, (_, i) => work(f, i));
  await f.db.insert(agentWorks).values(rows);
  await f.db.insert(agentRuns).values(rows.map((w, i) => ({ ...run(w, i), status: "waiting_input" as const })));
  await f.db.insert(agentQuestions).values(
    rows.flatMap((w, i) =>
      [0, 2, 1].map((n) => ({
        id: id(i * 10 + n),
        orgId: w.orgId,
        agentId: w.agentId,
        channelId: n ? w.channelId : id(9000),
        runId: id(i),
        toolUseId: String(n),
        text: `question ${i}.${n}`,
        requestedForUserId: n === 1 ? f.owner.id : null,
        createdAt: now,
        expiresAt: new Date(+now + 3600000),
      })),
    ),
  );
  const views = await workViews(
    f.db,
    f.org.id,
    rows.map((w) => w.id),
  );
  for (const [i, w] of rows.entries())
    expect(views.get(w.id)?.question).toMatchObject({ text: `question ${i}.1`, requestedForUserId: f.owner.id });
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "overlapping releases skip locked rows, share the cap and never schedule a work twice",
  async () => {
    const f = await setup();
    const rows = Array.from({ length: 10 }, (_, i) => work(f, i, "queued"));
    await f.db.insert(agentWorks).values(rows);
    await f.db.insert(agentRuns).values(rows.map((w, i) => run(w, i)));
    const release = () => f.db.transaction((tx) => releaseQueuedWorks(tx, f.org.id, now));
    await f.db.transaction(async (tx) => {
      await tx
        .select({ id: agentWorks.id })
        .from(agentWorks)
        .where(eq(agentWorks.id, id(0)))
        .for("update");
      const batches = await Promise.all([release(), release()]);
      expect(batches.flat()).toEqual([id(1), id(2), id(3)]);
    });
    expect(await release()).toEqual([]);
    const jobs = await f.db.select().from(outbox);
    expect(jobs.filter((j) => j.kind === "agent_run.execute")).toHaveLength(3);
    expect(jobs.filter((j) => j.kind === "agent_work.check_in")).toHaveLength(3);
  },
);

test("rolling back a release leaves no slots or wake jobs claimed", async () => {
  const f = await setup();
  const rows = [work(f, 1, "queued"), work(f, 2, "queued")];
  await f.db.insert(agentWorks).values(rows);
  await f.db.insert(agentRuns).values(rows.map((w, i) => run(w, i)));
  const abort = new Error("rollback");
  await expect(
    f.db.transaction(async (tx) => {
      expect(await releaseQueuedWorks(tx, f.org.id, now)).toEqual([id(1), id(2)]);
      throw abort;
    }),
  ).rejects.toBe(abort);
  expect(await f.db.select().from(outbox).where(eq(outbox.kind, "agent_run.execute"))).toHaveLength(0);
  expect(await f.db.select().from(outbox).where(eq(outbox.kind, "agent_work.check_in"))).toHaveLength(0);
  expect(await f.db.transaction((tx) => releaseQueuedWorks(tx, f.org.id, now))).toEqual([id(1), id(2)]);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a finish blocked behind a continuation rechecks ownership after the writer commits",
  async () => {
    const f = await setup();
    const w = work(f, 1);
    await f.db.insert(agentWorks).values(w);
    const [past] = await f.db
      .insert(agentRuns)
      .values({ ...run(w, 1), status: "failed" })
      .returning();
    if (!past) throw new Error("Missing first run");
    let finish: ReturnType<typeof endWork> | undefined;
    await f.db.transaction(async (tx) => {
      await tx.insert(agentRuns).values(run(w, 2));
      await reopenWork(tx, w.id);
      finish = endWork(f, past, "failed");
      await Promise.race([
        waitForWriter(tx),
        finish.then(() => {
          throw Error("missing lock");
        }),
      ]);
    });
    expect(await finish).toBeNull();
    expect((await workViews(f.db, f.org.id, [w.id])).get(w.id)).toMatchObject({ status: "live", runId: id(2) });
  },
  20000,
);

test("recovery announces each released work in order with a bounded number of reads", async () => {
  const f = await setup();
  const team = Array.from({ length: 4 }, (_, i) => ({
    id: id(3000 + i),
    orgId: f.org.id,
    handle: `other${i}`,
    name: "Other",
    model: f.agent.model,
  }));
  await f.db.insert(agents).values(team);
  const rows = team.flatMap((agent, i) => [i, i + 4, i + 8].map((n) => work(f, n, "queued", agent.id)));
  await f.db.insert(agentWorks).values([...rows].reverse());
  await f.db.insert(agentRuns).values(rows.map((w, i) => run(w, i)));
  const seen: string[] = [];
  const off = f.pubsub.subscribe(channelTopic(f.general.id), (e) => {
    const event = e as { type: string; work: { id: string } };
    if (event.type === "agent.work") seen.push(event.work.id);
  });
  try {
    const { queries, result } = await countQueries(() => reconcileWorks(f));
    expect(result).toBe(0);
    expect(seen).toEqual(
      rows
        .map((w) => w.id)
        .sort()
        .slice(0, 10),
    );
    expect(queries).toBeLessThanOrEqual(10);
  } finally {
    off();
  }
});
