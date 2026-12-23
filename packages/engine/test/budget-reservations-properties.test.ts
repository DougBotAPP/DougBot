import { afterEach, expect, test } from "bun:test";
import { noPlatformCredentials } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  agentBudgetState,
  askHomeWidgetForUser,
  assertRunRetryAllowed,
  BudgetExceededError,
  budgetUsedPercent,
  createHomeWidget,
  createModelGateway,
  monthStartUtc,
  setUsageCaps,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());

async function startMonth(budgetNanoUsd: number) {
  f = await setup({ budgetNanoUsd });
  await f.db.delete(schema.agentBudgetPeriods).where(eq(schema.agentBudgetPeriods.agentId, f.agent.id));
}

test("41f4af76bc: a budget snapshot is for the requested UTC month, never a later one", async () => {
  await startMonth(1000);
  const keys = { orgId: f.org.id, agentId: f.agent.id };
  const at = new Date("2026-01-01T00:00:00.000Z");
  await f.db.insert(schema.agentBudgetPeriods).values({ ...keys, periodStart: "2026-01-01", spentNanoUsd: 500 });
  for (const offset of [1, 1000, 86400000]) {
    const prior = new Date(+at - offset);
    expect(await agentBudgetState(f.db, keys.orgId, keys.agentId, prior)).toEqual({
      spentNanoUsd: 0,
      reservedNanoUsd: 0,
    });
  }
  expect((await agentBudgetState(f.db, keys.orgId, keys.agentId, at)).spentNanoUsd).toBe(500);
});

test("d73e620902: the reader and the admission gate agree on expired, pending and live reservations", async () => {
  await startMonth(1000);
  const now = new Date("2026-06-15T12:00:00Z");
  const keys = { orgId: f.org.id, agentId: f.agent.id, periodStart: "2026-06-01" };
  const amounts = [100, 200, 300, 150];
  const offsets = [-1000, -1, 0, 1000];
  await f.db.insert(schema.agentBudgetPeriods).values({ ...keys, spentNanoUsd: 250, reservedNanoUsd: 750 });
  await f.db
    .insert(schema.budgetReservations)
    .values(
      amounts.map((amountNanoUsd, i) => ({ ...keys, amountNanoUsd, expiresAt: new Date(+now + (offsets[i] ?? 0)) })),
    );
  await f.db
    .insert(schema.budgetReservations)
    .values({ ...keys, periodStart: "2026-05-01", amountNanoUsd: 500, expiresAt: new Date(+now - 60000) });
  for (const offset of [-2000, -1000, -999, -1, 0, 1, 999, 1000, 1001]) {
    const at = new Date(+now + offset);
    const held = amounts.reduce((sum, n, i) => sum + ((offsets[i] ?? 0) >= offset ? n : 0), 0);
    const { result, queries } = await countQueries(() => agentBudgetState(f.db, keys.orgId, keys.agentId, at));
    expect(queries).toBe(1);
    expect(result).toEqual({ spentNanoUsd: 250, reservedNanoUsd: held });
    expect(await budgetUsedPercent(f.db, f.agent, at)).toEqual({ spent: 25, held: Math.floor((250 + held) / 10) });
  }
  expect(await f.db.select().from(schema.budgetReservations)).toHaveLength(5);
});

test("c588a5eea7: an abandoned hold cannot block a retry, but a live reservation still can", async () => {
  await startMonth(1000);
  const keys = {
    orgId: f.org.id,
    agentId: f.agent.id,
    periodStart: monthStartUtc(new Date()).toISOString().slice(0, 10),
  };
  await f.db.insert(schema.agentBudgetPeriods).values({ ...keys, spentNanoUsd: 200, reservedNanoUsd: 800 });
  const [entry] = await f.db
    .insert(schema.budgetReservations)
    .values({ ...keys, amountNanoUsd: 800, expiresAt: new Date(Date.now() + 3600000) })
    .returning();
  if (!entry) throw new Error("Missing reservation");
  const retry = () => assertRunRetryAllowed(f.db, keys.orgId, f.agent, f.owner.id);
  await expect(retry()).rejects.toBeInstanceOf(BudgetExceededError);
  await f.db
    .update(schema.budgetReservations)
    .set({ expiresAt: new Date(Date.now() - 10000) })
    .where(eq(schema.budgetReservations.id, entry.id));
  await retry();
  expect(f.provider.calls).toHaveLength(0);
});

test("41f4af76bc: a refusal after reclaiming abandoned holds must not roll back their cleanup", async () => {
  await startMonth(1_000_000_000);
  const keys = {
    orgId: f.org.id,
    agentId: f.agent.id,
    periodStart: monthStartUtc(new Date()).toISOString().slice(0, 10),
  };
  await f.db.insert(schema.agentBudgetPeriods).values({ ...keys, spentNanoUsd: 100, reservedNanoUsd: 1_000_000_000 });
  await f.db.insert(schema.budgetReservations).values(
    [-10000, 3600000].map((delta) => ({
      ...keys,
      amountNanoUsd: delta > 0 ? 999_999_900 : 100,
      expiresAt: new Date(Date.now() + delta),
    })),
  );
  for (const maxTokens of [100, 300]) {
    await expect(
      f.gateway.stream({
        orgId: f.org.id,
        agentId: f.agent.id,
        system: "sys",
        messages: [{ role: "user", content: "hello" }],
        maxTokens,
        onDelta: () => {},
      }),
    ).rejects.toBeInstanceOf(BudgetExceededError);
    const rows = await f.db.select().from(schema.budgetReservations);
    expect(rows.map((r) => r.amountNanoUsd)).toEqual([999_999_900]);
    const [counter] = await f.db.select().from(schema.agentBudgetPeriods);
    expect(counter).toMatchObject({ spentNanoUsd: 100, reservedNanoUsd: 999_999_900 });
  }
  expect(f.provider.calls).toHaveLength(0);
});

test("0b140298b4: refusing background work reclaims expired budget holds and releases only its own usage cap hold", async () => {
  const budget = 1_000_000_000;
  await startMonth(budget);
  const { db, org, owner, agent } = f;
  await setUsageCaps(db, owner.id, org.id, { workspace: { dailyTokens: 1 } });
  const now = new Date("2026-03-01T00:00:00Z");
  const gateway = createModelGateway({
    db,
    now: () => now,
    capHoldWaitMs: 0,
    keyWrappers: [f.keyWrapper],
    platformCredentials: noPlatformCredentials,
    providers: { anthropic: f.provider },
  });
  const keys = { orgId: org.id, agentId: agent.id, periodStart: "2026-03-01" };
  const prior = await db
    .insert(schema.usageCapHolds)
    .values({
      orgId: org.id,
      agentId: null,
      tokens: 1,
      nanoUsd: 0,
      expiresAt: new Date(+now + 1),
    })
    .returning();
  const attempt = (maxTokens: number) =>
    gateway.completeForAgent({
      orgId: org.id,
      agentId: agent.id,
      model: agent.model,
      maxTokens,
      system: "test",
      messages: [{ role: "user", content: "test" }],
    });
  // First establish that this path takes a cap hold before reaching the budget check.
  await expect(attempt(128)).rejects.toMatchObject({ name: "UsageCapExceededError", byHolds: true });
  await setUsageCaps(db, owner.id, org.id, { workspace: { dailyTokens: 2 } });
  for (const spentNanoUsd of [0, budget]) {
    for (const split of [1, budget / 2, budget - 1]) {
      await db.insert(schema.agentBudgetPeriods).values({ ...keys, spentNanoUsd, reservedNanoUsd: budget + 100 });
      await db.insert(schema.budgetReservations).values([
        { ...keys, amountNanoUsd: 100, expiresAt: new Date(+now - 1) },
        { ...keys, amountNanoUsd: split, expiresAt: now },
        { ...keys, amountNanoUsd: budget - split, expiresAt: new Date(+now + 1) },
      ]);
      for (const maxTokens of [128, 512]) {
        await expect(attempt(maxTokens)).rejects.toMatchObject({
          name: "BudgetExceededError",
          spentNanoUsd,
          byReservations: spentNanoUsd === 0,
        });
        expect(await db.select().from(schema.usageCapHolds)).toEqual(prior);
        const remaining = await db
          .select()
          .from(schema.budgetReservations)
          .orderBy(schema.budgetReservations.expiresAt);
        expect(remaining.map((row) => row.amountNanoUsd)).toEqual([split, budget - split]);
        const [counter] = await db.select().from(schema.agentBudgetPeriods);
        expect(counter).toMatchObject({ spentNanoUsd, reservedNanoUsd: budget });
      }
      await db.delete(schema.budgetReservations);
      await db.delete(schema.agentBudgetPeriods);
    }
  }
  expect(f.provider.calls).toHaveLength(0);
});

test("86cca18c4b: a widget counts in-flight reservations through their expiry boundary", async () => {
  await startMonth(1000);
  const cutoff = new Date("2026-03-15T12:00:00Z");
  const keys = { orgId: f.org.id, agentId: f.agent.id, periodStart: "2026-03-01" };
  const widget = await createHomeWidget({ db: f.db, now: () => cutoff }, f.owner.id, keys.orgId, {
    template: "contagem",
    agentId: keys.agentId,
  });
  await f.db.insert(schema.agentBudgetPeriods).values({ ...keys, spentNanoUsd: 100, reservedNanoUsd: 900 });
  await f.db.insert(schema.budgetReservations).values({ ...keys, amountNanoUsd: 900, expiresAt: cutoff });
  for (const ms of [-1, 0, 1]) {
    const ask = askHomeWidgetForUser(
      { db: f.db, now: () => new Date(+cutoff + ms) },
      f.owner.id,
      keys.orgId,
      widget.id,
      "Quantos dias faltam?",
    );
    if (ms > 0) expect((await ask).used).toBe(1);
    else await expect(ask).rejects.toMatchObject({ code: "home_widget.budget_exceeded" });
  }
});
