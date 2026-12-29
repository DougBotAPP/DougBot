import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { exhaust } from "@dougbot/ui/testing/property";
import {
  calendarRange,
  cancelReminder,
  capPeriodEnd,
  claimJobs,
  createOrganization,
  createReminder,
  ensureRightHand,
  fireDueRoutines,
  getRoutineView,
  listMyReminders,
  listOrgRoutines,
  listReminders,
  listRoutineRuns,
  listRoutines,
  NotFoundError,
  runRoutineNow,
  setRonda,
  setRoutineActive,
  setRoutineBrain,
  setUsageCaps,
  startCooledRoutineRuns,
  updateReminder,
  updateRoutine,
} from "../src";
import { checkRoutine } from "../src/agent-proposals";
import { addMember, type Fixture, setupEach } from "./fixtures";

import { briefs, fire, messagesIn, routineDeps, routineRow } from "./routine-fixtures";

const setup = setupEach(afterEach);
const schedule = (f: Fixture) => ({
  orgId: f.org.id,
  agentId: f.agent.id,
  name: "Digest",
  prompt: "Report",
  target: { type: "dm" },
  triggerType: "schedule",
  cron: "0 9 * * *",
  timezone: "UTC",
  createdByUserId: f.owner.id,
});

// 1c5e45c92c. Both job kinds must follow a widget as it changes between preview and published.
test("only previews can bypass the background cap, even behind a whole probe of other routines", async () => {
  const f = await setup();
  const { db, org, agent, owner, general } = f;
  const orgId = org.id;
  const agentId = agent.id;
  const now = new Date();
  const [board] = await db
    .insert(schema.dashboards)
    .values({ orgId, title: "Preview", ownerUserId: owner.id })
    .returning();
  const [routine] = await db.insert(schema.routines).values(schedule(f)).returning();
  const [run] = await db
    .insert(schema.agentRuns)
    .values({
      orgId,
      agentId,
      channelId: general.id,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
      trigger: "dm",
      hop: 1,
      background: true,
    })
    .returning();
  if (!board || !routine || !run) throw Error("missing widget dependencies");
  const routineId = routine.id;
  await db
    .insert(schema.dashboardWidgets)
    .values({ orgId, agentId, routineId, dashboardId: board.id, title: "Report" });
  const [firing] = await db
    .insert(schema.routineRuns)
    .values({ orgId, routineId, agentRunId: run.id, at: now, trigger: "manual" })
    .returning();
  if (!firing) throw Error("missing firing");
  for (const n of [0, 64, 65])
    for (const draft of [true, false]) {
      await db.update(schema.dashboardWidgets).set({ draft }).where(eq(schema.dashboardWidgets.routineId, routineId));
      await db.delete(schema.outbox);
      await db.insert(schema.outbox).values([
        ...Array.from({ length: n }, () => ({
          orgId,
          kind: "routine.run",
          payload: {},
          nextAttemptAt: new Date(+now - 1),
        })),
        { orgId, kind: "routine.run", payload: { routineRunId: firing.id }, nextAttemptAt: now },
        { orgId, kind: "agent_run.execute", payload: { runId: run.id }, nextAttemptAt: now },
      ]);
      const options = { workerId: "one", now, batchSize: n + 2 };
      const foreground = await claimJobs(db, { ...options, maxBackground: 0 });
      expect(foreground.map((j) => j.kind).sort()).toEqual(draft ? ["agent_run.execute", "routine.run"] : []);
      expect(foreground.every((j) => j.long && !j.background)).toBe(true);
      const rest = await claimJobs(db, options);
      expect(rest).toHaveLength(n + (draft ? 0 : 2));
      expect(rest.every((j) => j.long && j.background)).toBe(true);
    }
});

test("6d9f1689d7 c18a21b315 3653f5d608: a hidden agent's routines stay out of list, calendar, detail and history", async () => {
  const f = await setup();
  const { db, org, agent } = f;
  const person = await addMember(db, org.id, "member");
  const [routine] = await db.insert(schema.routines).values(schedule(f)).returning();
  if (!routine) throw Error("routine");
  for (const [audienceMode, explicit, editor, visible] of [
    ["owner", false, false, false],
    ["everyone", false, false, true],
    ["people", false, false, false],
    ["people", true, false, true],
    ["owner", false, true, true],
  ] as const) {
    await db
      .update(schema.agents)
      .set({ audienceMode, audienceUserIds: explicit ? [person.id] : [], editorUserIds: editor ? [person.id] : [] })
      .where(eq(schema.agents.id, agent.id));
    const args = [db, person.id, org.id] as const;
    expect((await listRoutines(...args)).some((r) => r.id === routine.id)).toBe(visible);
    expect(
      (await calendarRange(f, person.id, org.id, "2027-01-01", "2027-01-02")).routines.some(
        (r) => r.routineId === routine.id,
      ),
    ).toBe(visible);
    if (visible) {
      expect((await getRoutineView(...args, routine.id)).id).toBe(routine.id);
      expect(await listRoutineRuns(...args, routine.id)).toEqual([]);
    } else {
      await expect(getRoutineView(...args, routine.id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(listRoutineRuns(...args, routine.id)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect((await listOrgRoutines(db, org.id, { viewerId: person.id })).some((r) => r.id === routine.id)).toBe(visible);
  }
});

test("a widget's routine follows the current board and draft across every reader, including an administrator", async () => {
  const f = await setup();
  const { db, org, agent, owner } = f;
  const author = await addMember(db, org.id, "member");
  const [board, other] = await db
    .insert(schema.dashboards)
    .values(
      ["private", "workspace"].map((audience) => ({
        orgId: org.id,
        title: "Reports",
        ownerUserId: author.id,
        audience,
      })),
    )
    .returning();
  if (!board || !other) throw Error("boards");
  const [widget] = await db
    .insert(schema.dashboardWidgets)
    .values({ orgId: org.id, agentId: agent.id, createdByUserId: author.id, dashboardId: board.id, title: "Revenue" })
    .returning();
  if (!widget) throw Error("widget");
  const [routine] = await db
    .insert(schema.routines)
    .values({
      ...schedule(f),
      createdByUserId: author.id,
      target: { type: "widget", widgetId: widget.id, dashboardId: board.id },
    })
    .returning();
  if (!routine) throw Error("routine");
  for (const [audience, draft, deleted, moved, visible] of [
    ["private", false, false, false, false],
    ["workspace", false, false, false, true],
    ["workspace", true, false, false, false],
    ["roles", false, false, false, true],
    ["workspace", false, true, false, false],
    ["workspace", false, false, true, false],
  ] as const) {
    await db
      .update(schema.dashboards)
      .set({ audience, deletedAt: deleted ? new Date() : null })
      .where(eq(schema.dashboards.id, board.id));
    await db
      .update(schema.dashboardWidgets)
      .set({ draft, dashboardId: moved ? other.id : board.id })
      .where(eq(schema.dashboardWidgets.id, widget.id));
    const args = [db, owner.id, org.id] as const;
    expect((await listRoutines(...args)).some((r) => r.id === routine.id)).toBe(visible);
    if (visible) {
      expect((await getRoutineView(...args, routine.id)).widget?.id).toBe(widget.id);
      expect(await listRoutineRuns(...args, routine.id)).toEqual([]);
    } else {
      const write = [f, owner.id, org.id, routine.id] as const;
      await expect(updateRoutine(...write, {})).rejects.toBeInstanceOf(NotFoundError);
      await expect(setRoutineActive(...write, false)).rejects.toBeInstanceOf(NotFoundError);
      await expect(runRoutineNow(...write)).rejects.toBeInstanceOf(NotFoundError);
      await expect(getRoutineView(...args, routine.id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(listRoutineRuns(...args, routine.id)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect((await listOrgRoutines(db, org.id, { viewerId: owner.id })).some((r) => r.id === routine.id)).toBe(visible);
    expect((await listRoutines(db, author.id, org.id)).some((r) => r.id === routine.id)).toBe(
      !draft && !deleted && !moved,
    );
  }
});

test("b2725bdf8a: after downtime a worker catches up once, including a slot exactly twelve hours old", async () => {
  const f = await setup();
  const { db } = f;
  const slot = Date.parse("2026-03-08T09:00:00Z");
  const now = slot + 12 * 3600000;
  const rows = await db
    .insert(schema.routines)
    .values(
      ["0 9 * * *", "1 9 * * *", "59 8 * * *", "*/15 * * * *", "* * * * *"].map((cron) => ({
        ...schedule(f),
        cron,
        nextRunAt: new Date(slot - 86400000),
      })),
    )
    .returning();
  const expected = [slot, slot + 60000, null, now, now];
  await fireDueRoutines(f, new Date(now));
  await fireDueRoutines(f, new Date(now));
  const runs = await db.select().from(schema.routineRuns);
  for (const [i, row] of rows.entries()) {
    const mine = runs.filter((r) => r.routineId === row.id);
    expect(mine.filter((r) => r.status === "missed")).toHaveLength(1);
    expect(mine.filter((r) => r.status === "queued").map((r) => +r.at)).toEqual(
      expected[i] ? [Number(expected[i])] : [],
    );
  }
});

test("5545e7f004: proposed minute schedules respect the minimum spacing across the hour", async () => {
  const f = await setup();
  const at = { orgId: f.org.id, personId: f.owner.id, channelId: f.general.id };
  for (const n of [1, 5, 14, 15, 16, 20, 23, 29, 30, 31, 45, 46, 59, 60]) {
    const proposed = checkRoutine(f, at, { prompt: "Report", schedule: `*/${n} * * * *` }, "UTC");
    const last = Math.floor(59 / n) * n;
    if (n < 15 || 60 - last < 15) await expect(proposed).rejects.toThrow("at most every 15 minutes");
    else expect((await proposed).timezone).toBe("UTC");
  }
});

test("27c5dce14d: routine lists distinguish exhausted, borrowed and available usage in constant queries", async () => {
  const f = await setup();
  const { db, agent, owner, org } = f;
  const machineId = crypto.randomUUID(),
    accountId = crypto.randomUUID();
  const full = {
    windows: [{ kind: "five_hour", usedPercent: 100, resetsAt: new Date(Date.now() + 3600000).toISOString() }],
    at: new Date().toISOString(),
    source: "turn",
  };
  await db
    .insert(schema.machines)
    .values({ id: machineId, orgId: org.id, name: "Lab", executors: { ownUsage: { claude_code: full } } as never });
  await db.insert(schema.machineAccounts).values({
    orgId: org.id,
    id: accountId,
    machineId,
    label: "Plan",
    kind: "claude_code",
    usage: { ...full, windows: [...full.windows, { kind: "other", label: "Extra usage", usedPercent: 10 }] } as never,
  });
  const expected = new Map<string, { extraOff: boolean; extraUsedUp: boolean }>();
  let queries = 0;
  for (const count of [1, 16]) {
    const routines = await db
      .insert(schema.routines)
      .values(Array.from({ length: count }, () => schedule(f)))
      .returning();
    const runs = routines.map((routine, i) => {
      const trigger = crypto.randomUUID(),
        id = crypto.randomUUID();
      const borrowed = Boolean(i % 2);
      const ref = [undefined, accountId, "bad", crypto.randomUUID()][Math.floor(i / 2) % 4];
      expected.set(routine.id, { extraOff: borrowed && (!ref || ref === accountId), extraUsedUp: !borrowed && !ref });
      return {
        id,
        orgId: org.id,
        agentId: agent.id,
        channelId: f.general.id,
        threadRootId: trigger,
        triggerMessageId: trigger,
        trigger: "mention" as const,
        hop: 1,
        status: "waiting_input" as const,
        transcript: {
          ...(borrowed ? { accountMove: { lentBy: owner.id } } : {}),
          waitingForBrain: {
            code: "usage_pause",
            kind: "claude_code",
            source: "plan",
            reading: { machineId, accountId: ref },
          },
        } as never,
      };
    });
    await db.insert(schema.agentRuns).values(runs);
    await db.insert(schema.routineRuns).values(
      routines.map((r, i) => ({
        orgId: org.id,
        routineId: r.id,
        agentRunId: runs[i]?.id,
        at: new Date(),
        trigger: "schedule",
        status: "started",
      })),
    );
    const read = await countQueries(() => listRoutines(db, owner.id, org.id));
    expect(read.result).toHaveLength(expected.size);
    for (const r of read.result) {
      const flags = expected.get(r.id);
      if (!flags) throw Error("unexpected routine");
      expect(r.usagePause).toMatchObject(flags);
    }
    if (queries) expect(read.queries).toBe(queries);
    queries = read.queries;
  }
});

test("e80ba74674, bfe9834aea: a spent cap defers agent work but never the plain reminder", async () => {
  const f = await setup();
  const { db, org, owner, agent, credential, general } = f;
  const orgId = org.id;
  await db.insert(schema.usageRecords).values({
    orgId,
    agentId: agent.id,
    credentialId: credential.id,
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    requestedModel: "claude-sonnet-5-5",
    inputTokens: 1500,
    outputTokens: 0,
    costNanoUsd: 0,
  });
  const expected: string[] = [];
  const calls = f.provider.calls.length;
  for (const stops of ["unattended", "everything"])
    for (const period of ["day", "month"] as const) {
      await setUsageCaps(db, owner.id, orgId, {
        stops,
        workspace: period === "day" ? { dailyTokens: 1500 } : { monthlyTokens: 1500 },
      });
      for (const askAgent of [false, true]) {
        const message = `${stops} ${period} ${askAgent}`;
        const { id } = await createReminder(routineDeps(f), owner.id, orgId, {
          agentId: agent.id,
          channelId: general.id,
          threadId: null,
          at: new Date(Date.now() + 60000),
          timezone: "UTC",
          description: "soon",
          message,
          askAgent,
        });
        expect(await routineRow(f, id)).toMatchObject({
          access: "act",
          report: "always",
          target: { reminder: !askAgent },
        });
        const now = new Date();
        const result = await fire(f, id, now, "schedule");
        expect(result).toMatchObject(
          askAgent ? { status: "skipped", code: "usage_cap" } : { status: "reported", code: "reminder_sent" },
        );
        const row = await routineRow(f, id);
        expect(row.active).toBe(askAgent);
        expect(row.nextRunAt).toEqual(askAgent ? capPeriodEnd(period, now) : null);
        if (!askAgent) expected.push(message);
        const posted = (await messagesIn(f, general.id)).filter((m) => m.meta.reminder === true);
        expect(posted.map((m) => m.meta.reminderText)).toEqual(expected);
        expect(f.provider.calls.length).toBe(calls);
      }
    }
});

test("only the creator can change or cancel pending reminders, both lists agree on order and ownership", async () => {
  const f = await setup();
  const { db, org, owner, agent, general } = f;
  const other = await addMember(db, org.id, "member", "Other");
  const deps = routineDeps(f);
  const base = Date.now() + 3600000;
  const expected = new Map<string, number>();
  const check = async () => {
    const pending = [...expected].sort((a, b) => a[1] - b[1]).map(([id]) => id);
    for (const list of [listReminders, listMyReminders]) {
      expect((await list(db, owner.id, org.id)).map((r) => r.id)).toEqual(pending);
      expect(await list(db, other.id, org.id)).toEqual([]);
    }
  };
  for (const n of [4, 1, 3, 2]) {
    const at = new Date(base + n * 60000);
    const { id } = await createReminder(deps, owner.id, org.id, {
      agentId: agent.id,
      channelId: general.id,
      threadId: null,
      at,
      timezone: "UTC",
      description: "soon",
      message: String(n),
      askAgent: n % 2 === 0,
    });
    expected.set(id, +at);
    await expect(updateReminder(deps, other.id, org.id, id, { message: "other" })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(cancelReminder(deps, other.id, org.id, id)).rejects.toBeInstanceOf(NotFoundError);
    await check();
  }
  for (const [id, ms] of expected) {
    const at = new Date(ms - 1200000);
    await updateReminder(deps, owner.id, org.id, id, { at: { at, timezone: "UTC", description: "earlier" } });
    expected.set(id, +at);
    await check();
    await cancelReminder(deps, owner.id, org.id, id);
    expected.delete(id);
    await expect(updateReminder(deps, owner.id, org.id, id, { message: "late" })).rejects.toBeInstanceOf(NotFoundError);
    await check();
  }
});

test("b2725bdf8a, 73413fc90c: each tick locks at most one batch and queues one job per inserted slot", async () => {
  const f = await setup();
  const { db } = f;
  const { organization } = await createOrganization(db, f.owner.id, { name: "Second" });
  const now = new Date("2026-03-08T14:00:00Z");
  const rows = await db
    .insert(schema.routines)
    .values(
      Array.from({ length: 101 }, (_, i) => ({
        ...schedule(f),
        orgId: i % 2 ? f.org.id : organization.id,
        triggerType: "once",
        nextRunAt: new Date(+now - 100 + i),
      })),
    )
    .returning();
  const slots = new Map(rows.map((r) => [r.id, r]));
  const calls = await statementsDuring(async () => {
    expect(await fireDueRoutines(f, now)).toBe(100);
  });
  const remaining = await db.select().from(schema.routines);
  expect(remaining.filter((r) => r.nextRunAt).map((r) => r.nextRunAt)).toEqual([now]);
  expect(await fireDueRoutines(f, now)).toBe(1);
  expect(await fireDueRoutines(f, now)).toBe(0);
  const ledger = await db.select().from(schema.routineRuns);
  const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "routine.run"));
  expect(jobs).toHaveLength(101);
  expect(ledger).toHaveLength(101);
  const byKey = new Map(jobs.map((j) => [j.dedupeKey, j]));
  for (const r of ledger) {
    const slot = slots.get(r.routineId);
    expect(r).toMatchObject({ orgId: slot?.orgId, at: slot?.nextRunAt, status: "queued" });
    expect(byKey.get(`routine.run:${r.id}`)).toMatchObject({
      orgId: r.orgId,
      payload: { routineRunId: r.id },
      maxAttempts: 3,
    });
  }
  expect(calls.some((s) => /for update skip locked/i.test(s))).toBe(true);
  expect(calls.some((s) => /pg_try_advisory_xact_lock/i.test(s))).toBe(true);
  expect(calls.filter((s) => !/^(begin|commit)/i.test(s)).length).toBeLessThanOrEqual(4);
});

test("2a7694bd99: stale and recovered slots conflict independently, including a late slot at the DST gap", async () => {
  const f = await setup();
  const { db } = f;
  const now = new Date("2026-03-08T07:00:00Z"),
    stale = new Date(+now - 86400000);
  const cases = [0, 1, 2, 3].flatMap((mask) => [false, true].map((rule) => ({ mask, rule })));
  const rows = await db
    .insert(schema.routines)
    .values(
      cases.map(({ rule }, i) => ({
        ...schedule(f),
        id: `ba000000-0000-7000-8000-00000000000${i}`,
        nextRunAt: stale,
        cron: "15 2 * * *",
        timezone: "America/New_York",
        rule: rule
          ? { freq: "daily", start: "2026-03-07", timezone: "America/New_York", times: ["02:15", "03:00"], count: 4 }
          : null,
      })),
    )
    .returning();
  const maskOf = (id: string) => cases[Number(id.at(-1))]?.mask ?? 0;
  await db
    .insert(schema.routineRuns)
    .values(
      rows.flatMap((r) =>
        [stale, now].flatMap((at, i) =>
          maskOf(r.id) & (1 << i) ? [{ orgId: r.orgId, routineId: r.id, at, trigger: "manual" }] : [],
        ),
      ),
    );
  const measured = await countQueries(() => fireDueRoutines(f, now));
  expect(measured.result).toBe(4);
  expect(await fireDueRoutines(f, now)).toBe(0);
  const runs = await db.select().from(schema.routineRuns);
  const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "routine.run"));
  expect(jobs).toHaveLength(4);
  for (const row of await db.select().from(schema.routines)) {
    const mask = maskOf(row.id);
    const mine = runs.filter((r) => r.routineId === row.id);
    expect(mine).toHaveLength(2);
    expect(mine.find((r) => +r.at === +stale)).toMatchObject(
      mask & 1 ? { trigger: "manual" } : { trigger: "schedule", status: "missed", finishedAt: now, code: "stale" },
    );
    const recovered = mine.find((r) => +r.at === +now);
    expect(recovered?.trigger).toBe(mask & 2 ? "manual" : "schedule");
    expect(jobs.some((j) => j.payload.routineRunId === recovered?.id)).toBe(!(mask & 2));
    expect(row.nextRunAt?.toISOString()).toBe("2026-03-09T06:15:00.000Z");
  }
});

test("an outbox failure rolls the cursor and every run back before retry", async () => {
  const f = await setup();
  const { db } = f;
  const now = new Date("2026-01-02T09:00:00Z");
  await db
    .insert(schema.routines)
    .values([1, 24].map((h) => ({ ...schedule(f), nextRunAt: new Date(+now - h * 3600000) })));
  const before = await db.select().from(schema.routines).orderBy(schema.routines.id);
  await db.execute(sql`alter table outbox add constraint test_no_routine_job check (kind <> 'routine.run')`);
  await expect(fireDueRoutines(f, now)).rejects.toThrow();
  expect(await db.select().from(schema.routines).orderBy(schema.routines.id)).toEqual(before);
  expect(await db.select().from(schema.routineRuns)).toEqual([]);
  await db.execute(sql`alter table outbox drop constraint test_no_routine_job`);
  expect(await fireDueRoutines(f, now)).toBe(2);
});

test("deleted schedules with a leftover cursor cannot occupy a slot or enter the queue", async () => {
  const f = await setup();
  const now = new Date("2026-01-02T09:00:00Z");
  await f.db.insert(schema.routines).values(
    ["once", "schedule"].map((triggerType) => ({
      ...schedule(f),
      triggerType,
      nextRunAt: new Date(+now - 3600000),
      deletedAt: now,
    })),
  );
  expect(await fireDueRoutines(f, now)).toBe(0);
  expect(await f.db.select().from(schema.routineRuns)).toHaveLength(0);
});

test("8be2f61c0f: a cooldown sweep releases the oldest gathered run once, leaving held, busy and cooling runs alone", async () => {
  const f = await setup();
  const { db } = f;
  const now = new Date("2026-03-08T07:00:00Z");
  const items = Array.from({ length: 100 }, (_, i) => ({
    ...schedule(f),
    id: crypto.randomUUID(),
    triggerType: "event",
    cooldownMinutes: 30,
    lastRunAt: new Date(+now - 1800000 + (i === 0 ? 1 : 0)),
  }));
  await db.insert(schema.routines).values(items);
  const runs = items.flatMap((r, i) =>
    [0, 1].map((j) => ({
      routineId: r.id,
      orgId: r.orgId,
      at: new Date(+now + j),
      createdAt: new Date(+now + j),
      id: crypto.randomUUID(),
      trigger: "event",
      event: i === 1 ? { held: true } : { gathered: true, summary: "updates", dedupeKeys: [String(j)] },
      status: i === 2 && j === 0 ? "starting" : "queued",
    })),
  );
  await db.insert(schema.routineRuns).values(runs.slice().reverse());
  const calls = await statementsDuring(async () => {
    expect(await startCooledRoutineRuns(f, now)).toBe(97);
  });
  expect(await startCooledRoutineRuns(f, now)).toBe(0);
  const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "routine.run"));
  const delivered = new Set(jobs.map((j) => j.payload.routineRunId));
  expect(jobs).toHaveLength(97);
  const saved = new Map((await db.select().from(schema.routineRuns)).map((r) => [r.id, r]));
  exhaust(runs, (r) => {
    const shouldStart =
      r.routineId !== items[0]?.id &&
      r.routineId !== items[1]?.id &&
      r.routineId !== items[2]?.id &&
      +r.createdAt === +now;
    expect(delivered.has(r.id)).toBe(shouldStart);
    expect(saved.get(r.id)?.event).toEqual(shouldStart ? { summary: "updates", dedupeKeys: ["0"] } : r.event);
  });
  expect(await startCooledRoutineRuns(f, new Date(+now + 1))).toBe(1);
  expect(calls.filter((s) => !/^(begin|commit)/i.test(s)).length).toBeLessThanOrEqual(4);
});

test("one rejected job leaves its event gathered and other routines can still start", async () => {
  const f = await setup();
  const { db } = f;
  const items = await db
    .insert(schema.routines)
    .values([1, 2, 3].map(() => ({ ...schedule(f), triggerType: "event", cooldownMinutes: 10 })))
    .returning();
  const reject = "a0000000-0000-7000-8000-000000000001";
  await db.insert(schema.routineRuns).values(
    items.map((r, i) => ({
      id: i === 1 ? reject : crypto.randomUUID(),
      routineId: r.id,
      orgId: r.orgId,
      at: new Date(),
      trigger: "event",
      event: { gathered: true },
    })),
  );
  await db.execute(
    sql`alter table outbox add constraint test_bad_event check (payload->>'routineRunId' <> 'a0000000-0000-7000-8000-000000000001')`,
  );
  expect(await startCooledRoutineRuns(f)).toBe(2);
  const runs = await db.select().from(schema.routineRuns);
  expect(runs.filter((r) => r.event?.gathered).map((r) => r.id)).toEqual([reject]);
  await db.execute(sql`alter table outbox drop constraint test_bad_event`);
  expect(await startCooledRoutineRuns(f)).toBe(1);
  expect(await startCooledRoutineRuns(f)).toBe(0);
  expect(await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "routine.run"))).toHaveLength(3);
});

test("busy routines do not spend the batch limit and eligibility is checked again after selection", async () => {
  const f = await setup();
  const { db } = f;
  const now = new Date("2026-03-08T07:00:00Z");
  const items = Array.from({ length: 200 }, (_, i) => ({
    ...schedule(f),
    id: `ac000000-0000-7000-8000-${String(i).padStart(12, "0")}`,
    triggerType: "event",
    cooldownMinutes: 5,
  }));
  const event = (i: number) => ({ routineId: items[i]?.id ?? "", orgId: f.org.id, at: now, trigger: "event" });
  const busy = (i: number) => ({ ...event(i), at: new Date(+now - 1), status: "starting" });
  await db.insert(schema.routines).values(items);
  await db
    .insert(schema.routineRuns)
    .values([
      ...items.map((_, i) => ({ ...event(i), event: { gathered: true } })),
      ...items.slice(0, 100).map((_, i) => busy(i)),
    ]);
  // A second worker commits between the initial scan and the lock.
  let raced = false;
  const racing = new Proxy(db, {
    get(target, key) {
      if (key === "transaction" && !raced) {
        return async (run: Parameters<typeof db.transaction>[0]) => {
          raced = true;
          await db.insert(schema.routineRuns).values(busy(100));
          await db
            .update(schema.routines)
            .set({ lastRunAt: now })
            .where(eq(schema.routines.id, event(101).routineId));
          return db.transaction(run);
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const calls = await statementsDuring(async () => {
    expect(await startCooledRoutineRuns({ db: racing }, now)).toBe(98);
  });
  expect(raced).toBe(true);
  const lock = calls.findIndex((s) => /pg_advisory_xact_lock/i.test(s));
  expect(lock).toBeGreaterThan(0);
  expect(calls[lock]).toMatch(/order by id/i);
  expect(calls.slice(lock + 1).some((s) => /for update/i.test(s) && /cooldown_minutes/i.test(s))).toBe(true);
  const rows = await db.select().from(schema.routineRuns);
  const pending = rows.filter((r) => r.event?.gathered).map((r) => r.routineId);
  expect(pending.sort()).toEqual(items.slice(0, 102).map((r) => r.id));
  expect(await startCooledRoutineRuns(f, new Date(+now + 5 * 60000))).toBe(1);
});

// e646e2b28b. A spent agent plan must not replace the chosen model on the first slot of the day.
for (const cadence of ["daily", "three_daily", "hourly"] as const) {
  for (const own of [false, true]) {
    test(`opening keeps the ${own ? "routine" : "ronda"} model on the ${cadence} schedule`, async () => {
      const f = await setup();
      const deps = { db: f.db, pubsub: f.pubsub, gateway: f.gateway };
      await ensureRightHand(f.db, f.org.id);
      const [agent] = await f.db.select().from(schema.agents).where(eq(schema.agents.builtin, "right_hand"));
      if (!agent) throw new Error("no right hand");
      const model = "claude-haiku-5-5";
      const override = "claude-sonnet-5-5";
      const { routineId } = await setRonda(deps, f.owner.id, f.org.id, agent.id, cadence, "UTC", model, {
        scheduledAi: true,
      });
      if (!routineId) throw new Error("missing ronda");
      if (own) await setRoutineBrain(deps, f.owner.id, f.org.id, routineId, { model: override });
      const opening = await fire(f, routineId, new Date(), "schedule");
      expect(opening.event?.opening).toBe(true);
      expect(opening.brain).toBe("model");
      const matching = (await briefs(f))
        .map((m) => m.meta.routineBrief as { routineRunId: string; model?: string; brain?: { model?: string } })
        .filter((brief) => brief.routineRunId === opening.id);
      expect(matching).toHaveLength(1);
      expect(matching[0]?.model).toBe(own ? undefined : model);
      if (own) expect(matching[0]?.brain).toMatchObject({ brain: "model", model: override });
      else expect(matching[0]?.brain).toBeUndefined();
    });
  }
}
