import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { opencodeModels, setAccountPolicy, setStandInOrder } from "../src/brain-settings";
import {
  lineHeadLooks,
  RESUME_GAP_MS,
  resumeBudgetWaits,
  usageWaitKey,
  usageWaitPlace,
  wakeAgentsBrainWaits,
  wakeAgentUsageWaits,
  wakeNextInLine,
  wakePlanWaits,
} from "../src/usage-pause";
import { type Fixture, setupEach } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

const setup = setupEach(afterEach);
const { agentRuns, agents, outbox, machineAccounts } = schema;
const now = Date.parse("2026-12-01T10:00:00Z");
const key = usageWaitKey({ code: "plan_limit", machineId: crypto.randomUUID(), kind: "codex" });
const id = (n: number) => `0193aaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
const run = (f: Fixture, n: number, wait: Record<string, unknown> & { model?: string } = {}, agentId = f.agent.id) => ({
  id: id(n),
  orgId: f.org.id,
  agentId,
  channelId: f.general.id,
  threadRootId: id(n),
  triggerMessageId: id(n),
  trigger: "mention" as const,
  hop: 1,
  background: false,
  status: "waiting_input" as const,
  createdAt: new Date(now - 100000 + n),
  transcript: { waitingForBrain: { code: "plan_limit", waitId: id(n), waitKey: key, since: n, ...wait } },
});
const jobs = (f: Fixture) =>
  f.db.select().from(outbox).where(eq(outbox.kind, "agent_run.execute")).orderBy(outbox.nextAttemptAt);

test("5bf90c44eb: tied arrivals have one head per reset and agree on every position", async () => {
  const f = await setup();
  const rows = Array.from({ length: 25 }, (_, i) => ({
    ...run(f, i, { since: 0, model: String(i % 5) }),
    createdAt: new Date(now),
  }));
  await f.db.insert(agentRuns).values([...rows].reverse());
  for (const [i, row] of rows.entries()) {
    expect(await usageWaitPlace(f.db, row, key, 0, String(i % 5))).toEqual({
      place: i,
      head: i < 5,
      behind: rows.filter((_, k) => k > i && k % 5 === i % 5).map((r) => r.id),
    });
  }
  const { queries } = await countQueries(() => lineHeadLooks(f.db, f.org.id, key, now));
  expect((await jobs(f)).map((j) => j.payload.runId).sort()).toEqual(rows.slice(0, 5).map((r) => r.id));
  expect(queries).toBeLessThanOrEqual(2);
});

test("635f08c2ea 9470120da3: a successful turn wakes every matching model behind a long ineligible prefix", async () => {
  const f = await setup();
  const rows = Array.from({ length: 240 }, (_, n) => ({
    ...run(f, n, { until: new Date(now + (n < 110 ? 0 : 3600000)).toISOString(), model: n % 7 ? "a" : "b" }),
    background: n % 3 === 0,
  }));
  await f.db.insert(agentRuns).values(rows);
  for (const model of ["a", "b"]) {
    const expected = rows
      .slice(110)
      .filter((r) => r.transcript.waitingForBrain.model === model)
      .sort((a, b) => Number(a.background) - Number(b.background))
      .map((r) => r.id);
    for (let retry = 0; retry < 2; retry++) {
      const { queries, result } = await countQueries(() => wakePlanWaits(f.db, f.org.id, key, model, now));
      expect(result).toEqual(expected);
      expect(queries).toBeLessThanOrEqual(2);
    }
  }
  expect(await jobs(f)).toHaveLength(130);
});

test("one switch or budget increase covers the whole line, with no gaps for invalid wait tokens", async () => {
  const f = await setup();
  const rows = Array.from({ length: 505 }, (_, i) =>
    run(f, i, { code: "budget", waitId: i === 1 ? null : i === 2 ? 3 : id(i) }),
  );
  await f.db.insert(agentRuns).values(rows);
  const ids = rows.filter((_, i) => i !== 1 && i !== 2).map((r) => r.id);
  for (const resume of [
    () => resumeBudgetWaits(f.db, f.org.id, null, now),
    () => wakeAgentUsageWaits(f.db, f.org.id, f.agent.id, { now }),
  ]) {
    const { result, queries } = await countQueries(resume);
    expect(result).toHaveLength(ids.length);
    expect(result).toEqual(ids);
    expect(queries).toBeLessThanOrEqual(2);
    expect(
      (await jobs(f)).map((j) => [j.payload.runId, j.payload.wait, j.nextAttemptAt.getTime(), j.maxAttempts]),
    ).toEqual(ids.map((id, i) => [id, id, now + i * RESUME_GAP_MS, 4]));
    await f.db.delete(outbox).where(eq(outbox.kind, "agent_run.execute"));
  }
});

test("a bulk change preserves independent lines and never replays an interrupted computer turn", async () => {
  const f = await setup();
  const team = Array.from({ length: 18 }, (_, i) => ({
    id: id(i),
    orgId: f.org.id,
    name: "A",
    model: f.agent.model,
    handle: `worker${i}`,
  }));
  await f.db.insert(agents).values(team);
  const ids = team.slice(1).map((a) => a.id);
  const rows = team.flatMap((a, i) =>
    ["busy", "budget", "plan_limit", "usage_pause", "busy"].map((code, j) => {
      const r = run(f, i * 10 + j, { code }, a.id);
      return {
        ...r,
        transcript: {
          ...r.transcript,
          interruptedTurn: { executed: j === 0 ? [{}] : [], cause: j === 4 ? "plan_limit" : null },
        },
      };
    }),
  );
  await f.db.insert(agentRuns).values(rows);
  const { queries } = await countQueries(() => wakeAgentsBrainWaits(f, f.org.id, [...ids, ...ids], { delayMs: 1000 }));
  const work = await jobs(f);
  expect(work).toHaveLength(3 * ids.length);
  for (let i = 1; i <= ids.length; i++) {
    const line = work.filter((j) => [1, 2, 3].some((k) => j.payload.runId === id(i * 10 + k)));
    expect(line.map((j) => j.nextAttemptAt.getTime() - (line[0]?.nextAttemptAt.getTime() ?? 0))).toEqual([
      0,
      RESUME_GAP_MS,
      2 * RESUME_GAP_MS,
    ]);
  }
  expect(queries).toBeLessThanOrEqual(2);
});

async function accounts() {
  const f = await setup();
  const orgId = f.org.id,
    machineId = crypto.randomUUID(),
    user = f.owner.id;
  await f.db.insert(schema.machines).values({ id: machineId, orgId, name: "Box", pairedByUserId: user });
  await f.db.insert(machineAccounts).values(
    [1, 2, 3].map((n) => ({
      orgId,
      machineId,
      createdBy: user,
      kind: "codex",
      label: "Plan",
      id: id(n),
      useOrder: n,
    })),
  );
  const state = () => f.db.select().from(machineAccounts).orderBy(machineAccounts.id);
  return { f, orgId, machineId, user, state };
}

test("f24c0421b3 c9c925ded5: a fresh reading of a custom fallback matches its actual plan key and respects parking time", async () => {
  const { f, orgId, machineId } = await accounts();
  await f.db.update(agents).set({ fallbackMode: "custom" }).where(eq(agents.id, f.agent.id));
  await f.db
    .insert(schema.agentAiFallbacks)
    .values({ orgId, agentId: f.agent.id, position: 1, kind: "codex", machineId, machineAccountId: id(1) });
  await f.db
    .insert(agentRuns)
    .values([
      run(f, 1, { since: now }),
      run(f, 2, { since: now - 1 }),
      run(f, 3, { since: now - 1, scope: "region" }),
      run(f, 4, { since: now - 1, code: "usage_pause", source: "budget" }),
    ]);
  const read = (accountId?: string) =>
    wakePlanWaits(f.db, orgId, usageWaitKey({ code: "plan_limit", machineId, kind: "codex", accountId }), null, now, {
      at: now,
    });
  expect(await read()).toEqual([]);
  expect(await read(id(2))).toEqual([]);
  expect(await read(id(1))).toEqual([id(2)]);
});

test("9b3e2f0bfd: a rejected audit rolls back every slot and every policy field", async () => {
  const { f, orgId, user, state } = await accounts();
  const initial = await state();
  await f.db.execute(
    sql`alter table audit_log add constraint reject_queue_audit check(action not in ('account.policy_changed','account.stand_in_order'))`,
  );
  for (const write of [
    () => setStandInOrder(f, user, orgId, [id(3), id(1)]),
    () => setAccountPolicy(f, user, orgId, id(2), { accountRole: "paused" }),
  ]) {
    await expect(write()).rejects.toThrow();
    expect(await state()).toEqual(initial);
  }
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a concurrent pause and an unrelated policy edit cannot restore an obsolete slot",
  async () => {
    const { f, user, orgId, state } = await accounts();
    let edit!: ReturnType<typeof setAccountPolicy>;
    await f.db.transaction(async (tx) => {
      await tx
        .update(machineAccounts)
        .set({ accountRole: "paused", useOrder: null })
        .where(eq(machineAccounts.id, id(1)));
      edit = setAccountPolicy(f, user, orgId, id(3), { standInEffort: "low" });
      await Promise.race([
        waitForWriter(tx),
        edit.then(() => {
          throw Error("missing lock");
        }),
      ]);
    });
    await edit;
    expect((await state()).map((r) => [r.accountRole, r.useOrder, r.standInEffort])).toEqual([
      ["paused", null, null],
      ["queue", 1, null],
      ["queue", 2, "low"],
    ]);
  },
  20000,
);

test("89a2c7e6cf: free variants follow their paid models even when the provider lists them first", () => {
  for (let mask = 0; mask < 64; mask++) {
    const paid = Array.from({ length: 6 }, (_, n) => ({ id: `opencode/m-${n}` }));
    const free = paid.filter((_, i) => mask & (1 << i)).map((m) => ({ id: `${m.id}-free`, free: true }));
    const expected = paid.flatMap((m) => [m, ...free.filter((f) => f.id === `${m.id}-free`)]);
    for (const listed of [
      [...paid, ...free],
      [...free.reverse(), ...paid],
    ]) {
      expect(opencodeModels(listed).map((m) => m.value)).toEqual(expected.map((m) => m.id));
    }
  }
});

test("queue permutations and partial edits preserve the other slots and explicit model choices", async () => {
  const { f, user, orgId, state } = await accounts();
  for (const order of [
    [1, 2, 3],
    [2, 1, 3],
    [3, 2, 1],
    [1, 3, 2],
    [3, 1, 2],
    [2, 3, 1],
  ]) {
    const slots = order.map(id);
    const target = slots[1];
    if (!target) throw Error("missing second slot");
    await setStandInOrder(f, user, orgId, slots, { [target]: "low" }, { [target]: "gpt-6-sol" });
    await setAccountPolicy(f, user, orgId, target, { accountRole: "isolated" });
    const remaining = slots.filter((s) => s !== target);
    const list = async () =>
      (await state())
        .filter((r) => r.useOrder !== null)
        .sort((a, b) => Number(a.useOrder) - Number(b.useOrder))
        .map((r) => [r.id, r.useOrder]);
    expect(await list()).toEqual(remaining.map((id, i) => [id, i + 1]));
    await setStandInOrder(f, user, orgId, remaining);
    expect((await state()).find((r) => r.id === target)).toMatchObject({
      standInModel: "gpt-6-sol",
      standInEffort: null,
      useOrder: null,
    });
    await setAccountPolicy(f, user, orgId, target, { accountRole: "queue", makePrimary: true });
    expect(await list()).toEqual([target, ...remaining].map((id, i) => [id, i + 1]));
  }
});

test("5bf90c44eb: a skipped turn advances only the pending job of the current wait", async () => {
  const f = await setup();
  await f.db.insert(agentRuns).values([run(f, 1, { waitId: null }), run(f, 2)]);
  const later = new Date(now + RESUME_GAP_MS);
  await f.db.insert(outbox).values(
    [id(2), "prior"].map((wait) => ({
      orgId: f.org.id,
      kind: "agent_run.execute",
      payload: { runId: id(2), wait },
      nextAttemptAt: later,
    })),
  );
  expect(await wakeNextInLine(f.db, f.org.id, key, null, now)).toBe(id(2));
  expect((await jobs(f)).map((j) => [j.payload.wait, j.nextAttemptAt])).toEqual([
    [id(2), new Date(now)],
    ["prior", later],
  ]);
});

test("1c5e45c92c c9c925ded5: only newer readings below the pause threshold lift long work on an alternate plan", async () => {
  const f = await setup();
  const other = usageWaitKey({ code: "plan_limit", machineId: crypto.randomUUID(), kind: "codex" });
  const rows = [-1, 0, 1].flatMap((offset, i) =>
    ["usage_pause", "plan_limit"].map((code, k) =>
      run(f, 2 * i + k, { code, source: "plan", since: now + offset, wakeKeys: [other] }),
    ),
  );
  await f.db.insert(agentRuns).values(rows);
  for (const usedPercent of [99, 98, 15]) {
    const usage = {
      source: "turn" as const,
      at: new Date(now).toISOString(),
      windows: [{ kind: "five_hour" as const, usedPercent, resetsAt: new Date(now + 3600000).toISOString() }],
    };
    expect(await wakePlanWaits(f.db, f.org.id, other, null, now, { at: now, usage })).toEqual(
      usedPercent < 99 ? [id(0), id(1)] : [id(1)],
    );
  }
  expect(await jobs(f)).toHaveLength(2);
});
