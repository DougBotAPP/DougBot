import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { holdUsageCap, setUsageCaps } from "../src";
import { agentTokenTotals } from "../src/team-usage";
import {
  blockingCap,
  capPeriodEnd,
  checkUsageCap,
  dayKeyUtc,
  dayStartUtc,
  evaluateUsageCaps,
  monthKeyUtc,
  normalizeUsageCapsConfig,
  orgUsageCapTotals,
  recordUsageCapActivity,
  teamCapStates,
} from "../src/usage-caps";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);

test("667e518034: UTC reset boundaries agree at the first and last millisecond of every day in a Gregorian cycle", () => {
  const day = 86_400_000;
  const start = Date.UTC(2000, 0, 1);
  // Walk epoch days independently of Date.UTC's calendar overflow, checking both sides of each boundary.
  let months = 0;
  let monthEnd = 0;
  for (let i = 0; i < 146097; i++) {
    const midnight = start + i * day;
    const first = new Date(midnight);
    const last = new Date(midnight + day - 1);
    const next = new Date(midnight + day);
    if (first.getUTCDate() === 1) {
      expect(monthEnd || start).toBe(midnight);
      monthEnd = capPeriodEnd("month", first).getTime();
      months++;
    }
    expect(dayStartUtc(last).getTime()).toBe(midnight);
    expect(capPeriodEnd("day", last)).toEqual(next);
    expect(dayKeyUtc(first)).toBe(dayKeyUtc(last));
    expect(dayKeyUtc(next)).not.toBe(dayKeyUtc(last));
    expect(capPeriodEnd("month", last).getTime()).toBe(monthEnd);
    expect(monthKeyUtc(next) !== monthKeyUtc(last)).toBe(next.getTime() === monthEnd);
  }
  expect(months).toBe(4800);
  expect(monthEnd).toBe(Date.UTC(2400, 0, 1));
});

test("f77fc505e7: a cap query straddling a UTC reset never charges the next period to the previous one", async () => {
  const { db, org, agent } = await setup();
  const boundaries = ["2024-02-29", "2024-03-01", "2025-01-01"].map(Date.parse);
  const rows = boundaries.flatMap((boundary, i) =>
    [-1, 0].map((delta) => ({
      orgId: org.id,
      agentId: agent.id,
      provider: "anthropic",
      model: agent.model,
      requestedModel: agent.model,
      inputTokens: 2 ** (2 * i + delta + 1),
      outputTokens: 1,
      costNanoUsd: 2 ** (2 * i + delta + 1),
      createdAt: new Date(boundary + delta),
    })),
  );
  await db.insert(schema.usageRecords).values(rows);
  for (const { createdAt } of rows) {
    const period = (length: number) =>
      rows.filter((r) => r.createdAt.toISOString().slice(0, length) === createdAt.toISOString().slice(0, length));
    const expected = {
      dayTokens: period(10).reduce((sum, r) => sum + r.inputTokens + r.outputTokens, 0),
      monthTokens: period(7).reduce((sum, r) => sum + r.inputTokens + r.outputTokens, 0),
      dayUsd: period(10).reduce((sum, r) => sum + r.costNanoUsd, 0) / 1e9,
      monthUsd: period(7).reduce((sum, r) => sum + r.costNanoUsd, 0) / 1e9,
    };
    const totals = await orgUsageCapTotals(db, org.id, createdAt);
    expect(totals.workspace, createdAt.toISOString()).toEqual(expected);
    expect(totals.agents.get(agent.id), createdAt.toISOString()).toEqual(expected);
  }
});

test("667e518034, 49ed0f2280: every subset of eight caps waits for the last blocking period, independent of order or warnings", () => {
  const now = new Date("2024-02-28T23:59:59.999Z");
  const totals = { dayUsd: 1, monthUsd: 1, dayTokens: 1, monthTokens: 1 };
  const charges = { workspace: totals, agents: new Map([["current", totals]]) };
  const limits = (bits: number) => ({
    dailyUsd: bits & 1 ? 1 : 2,
    monthlyUsd: bits & 2 ? 1 : 2,
    dailyTokens: bits & 4 ? 1 : 2,
    monthlyTokens: bits & 8 ? 1 : 2,
  });
  for (let mask = 0; mask < 256; mask++) {
    const workspace = limits(mask);
    const agents = { current: limits(mask >> 4), other: limits(15) };
    for (const alertPercents of [[50], [80, 90]]) {
      const states = evaluateUsageCaps(
        { stops: "everything", workspace, agents, alertPercents },
        charges,
        now,
        "current",
      );
      expect(states).toHaveLength(8);
      expect(states.map((s) => s.reached)).toEqual(states.map((_, i) => Boolean(mask & (1 << i))));
      expect(states.every((s) => s.warn)).toBe(alertPercents.includes(50) || mask === 255);
      const reset = mask & 0xaa ? "2024-03-01T00:00:00.000Z" : mask ? "2024-02-29T00:00:00.000Z" : undefined;
      for (const order of [states, [...states].reverse()]) expect(blockingCap(order)?.resetsAt).toBe(reset);
    }
  }
});

test("5a4916ca40: splitting held dollars across callers cannot open a slot at the exact cap", async () => {
  const { db, owner, org, agent } = await setup();
  await setUsageCaps(db, owner.id, org.id, { workspace: { dailyUsd: 0.8 } });
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60_000);
  const request = {
    agentId: agent.id,
    now: () => now,
    waitMs: 0,
    personWaiting: false,
    enforce: true,
    estimate: { nanoUsd: 1, tokens: 0 },
  };
  for (const part of [100_000_000, 1, 7, 200_000_000, 330_000_000, 700_000_000]) {
    for (const gap of [0, 1, -1]) {
      await db.insert(schema.usageCapHolds).values(
        [part, 800_000_000 - part - gap].map((nanoUsd, i) => ({
          orgId: org.id,
          agentId: i === 0 ? agent.id : null,
          nanoUsd,
          tokens: 0,
          expiresAt,
        })),
      );
      if (gap > 0) {
        const ok = await holdUsageCap(db, org.id, request);
        expect(ok).not.toBeNull();
        await ok?.release();
      } else {
        await expect(holdUsageCap(db, org.id, request)).rejects.toMatchObject({ byHolds: true });
      }
      await db.delete(schema.usageCapHolds);
    }
  }
});

test("89db463308 6a6091cbe8 UTC team and cap totals accept every pairing of small and maximum integer counters", async () => {
  const { db, org, agent } = await setup();
  const values = [0, 1, 2 ** 30, 2 ** 31 - 1];
  const rows = values.flatMap((inputTokens, i) =>
    values.map((outputTokens, j) => ({
      orgId: org.id,
      agentId: agent.id,
      provider: "codex",
      model: agent.model,
      requestedModel: agent.model,
      costNanoUsd: 0,
      inputTokens,
      outputTokens,
      billedTo: "plan",
      createdAt: new Date(Date.UTC(2024, 1, i * values.length + j + 1)),
    })),
  );
  await db.insert(schema.usageRecords).values(rows);
  const total = rows.reduce((s, r) => s + r.inputTokens + r.outputTokens, 0);
  for (const row of rows) {
    const totals = await orgUsageCapTotals(db, org.id, row.createdAt);
    expect(totals.workspace.monthTokens).toBe(total);
    const [team] = await agentTokenTotals(db, org.id, { agentId: agent.id }, row.createdAt);
    expect(team?.month.onPlans).toBe(total);
    expect(team?.day.onPlans).toBe(row.inputTokens + row.outputTokens);
    expect(totals.agents.get(agent.id)?.dayTokens).toBe(row.inputTokens + row.outputTokens);
  }
});

test("a587bd9440 between turns and after calls only applicable caps read usage, with the same states as a full ledger", async () => {
  const { db, org, agent } = await setup();
  const now = new Date("2024-02-29T23:59:59.999Z");
  const other = crypto.randomUUID();
  await db
    .insert(schema.agents)
    .values({ orgId: org.id, id: other, handle: "other", name: "Other", model: agent.model });
  const dates = ["2024-01-31T23:59:59.999Z", "2024-02-01", "2024-02-29", "2024-03-01"];
  await db.insert(schema.usageRecords).values(
    [agent.id, other, null].flatMap((agentId, i) =>
      dates.flatMap((date, j) =>
        ["codex", "web"].map((provider) => ({
          orgId: org.id,
          agentId,
          provider,
          model: agent.model,
          requestedModel: agent.model,
          inputTokens: 10 ** i,
          outputTokens: j,
          costNanoUsd: 100000000,
          createdAt: new Date(date),
        })),
      ),
    ),
  );
  const totals = await orgUsageCapTotals(db, org.id, now);
  const log = { warn() {} };
  for (const stops of ["unattended", "everything"] as const)
    for (let mask = 0; mask < 4; mask++) {
      const limits = { dailyTokens: 3, monthlyUsd: 0.25 };
      const config = normalizeUsageCapsConfig({
        stops,
        workspace: mask & 1 ? limits : {},
        agents: { [other]: limits, [agent.id]: mask & 2 ? limits : {}, bad: limits },
        alertPercents: [50, 80],
      });
      await db
        .insert(schema.organizationSettings)
        .values({ orgId: org.id, usageCaps: { ...config } })
        .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { usageCaps: { ...config } } });
      const ids = [agent.id, other, ...Array.from({ length: 10 }, () => crypto.randomUUID())];
      const teamReads = await statementsDuring(async () => {
        const team = await teamCapStates(db, org.id, ids, now);
        for (const id of ids) expect(team.get(id) ?? []).toEqual(evaluateUsageCaps(config, totals, now, id));
      });
      expect(teamReads.filter((q) => q.includes("usage_records"))).toHaveLength(1);
      for (const agentId of [null, agent.id, other, "bad"]) {
        const states = evaluateUsageCaps(config, totals, now, agentId);
        const queries = await statementsDuring(async () => {
          await recordUsageCapActivity(db, org.id, agentId, { now, log });
          for (const personWaiting of [true, false]) {
            const result = await checkUsageCap(db, org.id, { agentId, personWaiting, now, log });
            expect(result).toEqual({
              stops,
              states,
              blocked: personWaiting && stops === "unattended" ? null : blockingCap(states),
            });
          }
        });
        if (!states.length) expect(queries.filter((q) => q.includes("usage_records"))).toEqual([]);
      }
    }
  const marks = await db
    .select({ payload: schema.outbox.payload })
    .from(schema.outbox)
    .where(eq(schema.outbox.orgId, org.id));
  expect(marks.some(({ payload }) => (payload as { agentId?: string }).agentId === agent.id)).toBe(true);
});
