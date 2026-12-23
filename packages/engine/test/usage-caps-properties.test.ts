import { expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { holdUsageCap, setUsageCaps } from "../src";
import {
  blockingCap,
  capPeriodEnd,
  dayKeyUtc,
  dayStartUtc,
  evaluateUsageCaps,
  monthKeyUtc,
  orgUsageCapTotals,
} from "../src/usage-caps";
import { setup } from "./fixtures";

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
  const { db, org, agent, close } = await setup();
  try {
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
  } finally {
    await close();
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
  const { db, owner, org, agent, close } = await setup();
  try {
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
  } finally {
    await close();
  }
});
