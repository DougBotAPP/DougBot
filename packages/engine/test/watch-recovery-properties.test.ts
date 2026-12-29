import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, rowsOf, schema, sql } from "@dougbot/db";
import { listRoutines, lodiFor, routineFailureEnd, runTeamWatch } from "../src";
import { outsideRoutineFailure } from "../src/routine-ledger";
import { addMember, type Fixture, setupEach } from "./fixtures";
import { notificationsOf } from "./routine-fixtures";
import { waitForWriter, waitUntil } from "./wait-for-writer";

const setup = setupEach(afterEach);
const now = new Date("2026-11-11T15:00:00Z");
const hour = 3600000;
const ago = (ms: number) => new Date(+now - ms);
const watch = (f: Fixture, at = now) => runTeamWatch(f.jobDeps, f.org.id, at);
const resumed = async (f: Fixture) =>
  (await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "routine.resumed")))
    .map((r) => r.targetId)
    .sort();
const receipts = async (f: Fixture) =>
  (await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "right_hand.said")))
    .map((r) => r.dedupeKey)
    .sort();
const active = async (f: Fixture) =>
  (await f.db.select().from(schema.routines).where(eq(schema.routines.active, true))).map((r) => r.id).sort();

async function paused(f: Fixture, n: number) {
  const rows = Array.from({ length: n }, (_, i) => ({
    id: crypto.randomUUID(),
    orgId: f.org.id,
    agentId: f.agent.id,
    name: `check ${i}`,
    prompt: "check",
    target: { type: "channel", channelId: f.general.id },
    triggerType: "schedule",
    cron: "0 9 * * *",
    timezone: "UTC",
    active: false,
    pausedReason: "failing",
    failuresInRow: 5,
    updatedAt: ago(hour),
  }));
  await f.db.insert(schema.routines).values(rows);
  return rows.map((r) => r.id);
}
const failures = (f: Fixture, routineId: string, n = 5) =>
  Array.from({ length: n }, (_, i) => ({
    orgId: f.org.id,
    routineId,
    trigger: "schedule",
    at: ago((i + 2) * hour),
    finishedAt: ago((i + 2) * hour - 100),
    status: "failed",
    code: "lost",
  }));

// 4c09fa0935. Legacy and current CLI failures stay separate from a machine outage.
test("CLI failures never qualify a routine for automatic recovery", () => {
  for (const program of ["claude", "codex", "opencode", "cursor", "grok", "antigravity", "devin"]) {
    for (const error of [`${program}_failed`, `cli_closed: ${program}`, `cli_failed: ${program}: stopped`]) {
      expect(routineFailureEnd(error).code).toBe("cli_failed");
      expect(outsideRoutineFailure("cli_failed", error)).toBe(false);
    }
  }
  for (const error of ["runner_error", "runner_failed", "timeout"])
    expect(outsideRoutineFailure("error", error)).toBe(true);
});

test("only the last five failures after the most recent success count, with bounded reads for a shared agent", async () => {
  const f = await setup({ rightHand: true });
  const ids = await paused(f, 96);
  const wanted: string[] = [];
  await f.db.insert(schema.routineRuns).values(
    ids.flatMap((id, i) => {
      const k = i % 6;
      const rows = failures(f, id, 7);
      const own = rows[k];
      if (own) own.code = "bad_request";
      if (k === 5) wanted.push(id);
      return [
        ...rows,
        {
          ...rows[0],
          orgId: f.org.id,
          routineId: id,
          trigger: "manual",
          at: ago(10 * hour),
          finishedAt: ago(9 * hour),
          status: i % 2 ? "silent" : "reported",
          code: "ok",
        },
      ];
    }),
  );
  await f.db.insert(schema.notifications).values(
    ids.map((id) => ({
      orgId: f.org.id,
      userId: f.owner.id,
      kind: "routine_paused",
      groupKey: `routine_paused:${id}:1`,
      source: { routineId: id },
    })),
  );
  const { queries } = await countQueries(() => watch(f));
  expect(await active(f)).toEqual(wanted.sort());
  expect(await resumed(f)).toEqual(wanted);
  expect(await receipts(f)).toEqual(
    wanted.map((id) => `right_hand.said:${f.org.id}:team_watch.resume:${id}:${+ago(9 * hour)}`).sort(),
  );
  const closed = (await notificationsOf(f, "routine_paused"))
    .filter((r) => r.doneAt)
    .map((r) => r.source.routineId)
    .sort();
  expect(closed).toEqual(wanted);
  expect(queries).toBeLessThan(35);
  await f.db.update(schema.routines).set({ active: false, pausedReason: "failing", updatedAt: ago(hour) });
  const repeat = await countQueries(() => watch(f));
  expect(await active(f)).toEqual([]);
  expect(await resumed(f)).toEqual(wanted);
  expect(repeat.queries).toBeLessThan(16);
});

test("a success inside a millisecond excludes every earlier or simultaneous failure", async () => {
  const f = await setup({ rightHand: true });
  const ids = await paused(f, 6);
  const wanted: string[] = [];
  for (const [i, id] of ids.entries()) {
    const offset = [499, 500, 501][i % 3];
    const ts = (micros: number) =>
      sql`${ago(6 * hour).toISOString()}::timestamptz + ${micros}::int * interval '1 microsecond'`;
    await f.db.insert(schema.routineRuns).values([
      ...failures(f, id, 4),
      {
        orgId: f.org.id,
        routineId: id,
        trigger: "manual",
        at: ago(7 * hour),
        status: i % 2 ? "silent" : "reported",
        finishedAt: ts(500),
      },
      {
        orgId: f.org.id,
        routineId: id,
        trigger: "schedule",
        at: ago(6 * hour),
        status: "failed",
        code: "lost",
        finishedAt: ts(offset ?? 0),
      },
    ]);
    if (offset === 501) wanted.push(id);
  }
  await watch(f);
  expect(await active(f)).toEqual(wanted.sort());
});

test("each scheduled routine must be able to use its own AI before spending its only resume", async () => {
  const f = await setup({ rightHand: true });
  const ids = await paused(f, 4);
  await f.db.insert(schema.routineRuns).values(ids.flatMap((id) => failures(f, id)));
  for (const [i, id] of ids.entries())
    if (i % 2)
      await f.db
        .update(schema.routines)
        .set({ brain: { brain: i === 1 ? "codex" : "claude_code" } })
        .where(eq(schema.routines.id, id));
  await watch(f);
  expect(await active(f)).toEqual(ids.filter((_, i) => !(i % 2)).sort());
  expect(await receipts(f)).toHaveLength(2);
  await f.db.update(schema.routines).set({ brain: null });
  await watch(f);
  expect(await resumed(f)).toEqual(ids.sort());
});

for (const table of ["routines", "audit_log"] as const)
  test(`a failure writing ${table} rolls back the resume and its receipt together`, async () => {
    const f = await setup({ rightHand: true });
    const ids = await paused(f, 3);
    await f.db.insert(schema.routineRuns).values(ids.flatMap((id) => failures(f, id)));
    await f.db.execute(
      sql`create function fail_once() returns trigger language plpgsql as $$begin raise exception 'test failure';end$$`,
    );
    const target = table === "routines" ? schema.routines : schema.auditLog;
    await f.db.execute(
      sql`create trigger fail_once before insert or update on ${target} for each row execute function fail_once()`,
    );
    await expect(watch(f)).rejects.toThrow();
    await f.db.execute(sql`drop trigger fail_once on ${target}`);
    expect(await active(f)).toEqual([]);
    expect(await receipts(f)).toEqual([]);
    expect(await resumed(f)).toEqual([]);
    await watch(f);
    expect(await resumed(f)).toEqual(ids.sort());
    expect(await receipts(f)).toHaveLength(ids.length);
  });

// 0d1d12fcba. Both workers see two deliveries and two new causes before either can write.
test.skipIf(!process.env.TEST_DATABASE_URL)("overlapping watches cannot both spend the last daily slot", async () => {
  const f = await setup({ rightHand: true, budgetNanoUsd: 1000 });
  const orgId = f.org.id;
  const other = await addMember(f.db, orgId, "member", "bia");
  await f.db.insert(schema.notifications).values(
    [0, 1].map((i) => ({
      orgId,
      userId: f.owner.id,
      kind: "team_watch",
      groupKey: `old:${i}`,
      doneAt: now,
      createdAt: ago(hour),
    })),
  );
  await f.db.insert(schema.mailAccounts).values(
    [f.owner.id, other.id].map((createdByUserId, i) => ({
      orgId,
      createdByUserId,
      provider: "imap",
      via: "imap",
      address: `a${i}@example.com`,
      status: "needs_reconnect",
      updatedAt: ago(hour),
    })),
  );
  await f.db
    .insert(schema.agentBudgetPeriods)
    .values({ orgId, agentId: f.agent.id, periodStart: "2026-11-01", spentNanoUsd: 1000 });
  let workers: Promise<void>[] = [];
  try {
    await f.db.transaction(async (tx) => {
      await tx.execute(sql`lock table notifications in share mode`);
      workers = [watch(f), watch(f)];
      await waitUntil(
        async () =>
          rowsOf<{ n: number }>(
            await tx.execute(
              sql`select count(distinct pid)::int n from pg_locks where database=(select oid from pg_database where datname=current_database()) and not granted and (relation='notifications'::regclass or locktype='advisory')`,
            ),
          )[0]?.n === 2,
        "two competing watches",
        10000,
      );
    });
  } finally {
    await Promise.all(workers);
  }
  const rows = await notificationsOf(f, "team_watch");
  expect(rows.filter((r) => r.userId === f.owner.id)).toHaveLength(3);
  expect(rows.filter((r) => r.userId === other.id)).toHaveLength(1);
  expect(await receipts(f)).toHaveLength(2);
  await watch(f, ago(-23 * hour));
  expect(await receipts(f)).toHaveLength(3);
});

// 1c636e9697, 865b9a4abd, 7172339b58. The weekly totals, the strip and the running state
// agree on a handoff, a replaced slot and a stop, independent of their order.
test("routine history counts outcomes without keeping reported turns busy or exposing canceled text", async () => {
  const f = await setup();
  const orgId = f.org.id;
  const ids = await paused(f, 10);
  const statuses = [
    "reported",
    "silent",
    "failed",
    "canceled",
    "superseded",
    "missed",
    "skipped",
    "ok",
    "reported",
    "canceled",
  ];
  const started = Date.now() - hour;
  const agents = ids.map((_, i) => ({
    id: crypto.randomUUID(),
    orgId,
    agentId: f.agent.id,
    channelId: f.general.id,
    threadRootId: crypto.randomUUID(),
    triggerMessageId: crypto.randomUUID(),
    trigger: "mention" as const,
    hop: 0,
    status: i % 2 ? ("running" as const) : ("canceled" as const),
    error: i % 2 ? null : `canceled_by:${f.owner.id}|agent:${f.agent.id}`,
  }));
  await f.db.insert(schema.agentRuns).values(agents);
  const runs = ids.flatMap((id, k) =>
    statuses.map((status, i) => {
      const at = new Date(started + ((i + k) % statuses.length) * 1000);
      return {
        orgId,
        routineId: id,
        at,
        createdAt: at,
        finishedAt: at,
        trigger: "manual",
        status,
        agentRunId: status === "reported" ? agents[1]?.id : status === "canceled" ? agents[0]?.id : null,
        code: status === "canceled" ? "stopped" : null,
        summary: status === "canceled" ? "internal" : "report",
      };
    }),
  );
  await f.db.insert(schema.routineRuns).values(runs);
  const views = await listRoutines(f.db, f.owner.id, orgId);
  expect(views).toHaveLength(ids.length);
  for (const view of views) {
    expect(view.health).toEqual({ ok: 3, silent: 1, failed: 1, skipped: 2, missed: 1, total: 8 });
    expect(view.state).toBe("paused");
    expect(view.recentRuns).toHaveLength(statuses.length);
    for (const stop of view.recentRuns.filter((r) => r.status === "canceled")) {
      expect(stop.summary).toBe("");
      expect(stop.codeParams?.by).toBe(f.owner.name);
    }
  }
});

test.skipIf(!process.env.TEST_DATABASE_URL)("only one worker can resume and audit a given paused version", async () => {
  const f = await setup({ rightHand: true });
  const ids = await paused(f, 24);
  await f.db.insert(schema.routineRuns).values(ids.flatMap((id) => failures(f, id)));
  await Promise.all([watch(f), watch(f), watch(f)]);
  expect(await resumed(f)).toEqual(ids.sort());
  expect(await receipts(f)).toHaveLength(ids.length);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a concurrent AI edit invalidates just the edited routine on commit",
  async () => {
    for (const commit of [true, false]) {
      const f = await setup({ rightHand: true });
      const ids = await paused(f, 3);
      await f.db.insert(schema.routineRuns).values(ids.flatMap((id) => failures(f, id)));
      let checking: Promise<void> | undefined;
      const rollback = new Error("cancel edit");
      try {
        await f.db.transaction(async (tx) => {
          await tx
            .update(schema.routines)
            .set({ brain: { brain: "codex" } })
            .where(eq(schema.routines.id, ids[0] ?? ""));
          checking = watch(f);
          await waitForWriter(tx);
          if (!commit) throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      } finally {
        await checking;
      }
      const wanted = ids.slice(commit ? 1 : 0).sort();
      expect(await active(f)).toEqual(wanted);
      expect(await resumed(f)).toEqual(wanted);
      expect(await receipts(f)).toHaveLength(wanted.length);
    }
  },
);

test("every lane reads its own switch and the current workspace standing in one query", async () => {
  const f = await setup({ rightHand: true });
  const orgId = f.org.id;
  for (const teamWatch of [undefined, true, false]) {
    await f.db.delete(schema.organizationSettings).where(eq(schema.organizationSettings.orgId, orgId));
    if (teamWatch !== undefined)
      await f.db.insert(schema.organizationSettings).values({ orgId, teamWatch, welcomePeople: !teamWatch });
    for (const standing of ["active", "hold", "suspended"] as const) {
      for (const deletionDueAt of [null, now]) {
        await f.db
          .update(schema.organizations)
          .set({ standing, deletionDueAt })
          .where(eq(schema.organizations.id, orgId));
        for (const lane of [undefined, "teamWatch", "welcomePeople"] as const) {
          const enabled = !lane || teamWatch === undefined || (lane === "teamWatch" ? teamWatch : !teamWatch);
          const { queries, result } = await countQueries(() => lodiFor(f.db, orgId, undefined, lane));
          expect(queries).toBe(1);
          expect(!!result).toBe(enabled && !deletionDueAt && standing !== "suspended");
        }
      }
    }
  }
});
