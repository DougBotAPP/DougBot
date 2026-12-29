import { afterEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { simulateAgentBrain } from "../src/ai-cockpit";
import { listAiAccounts } from "../src/brain-settings";
import { accountWithNonePicked } from "../src/brains/select";
import { withRunReadMemo } from "../src/cache";
import { beginAccountLogin, listMachineAccounts, sharesSignIns } from "../src/machine-accounts";
import { ownSignInPrint } from "../src/own-sign-in";
import { planAccounts } from "../src/plan-access";
import { agentPlanUsage, agentUsageFor, orgPlanUsage } from "../src/plan-usage";
import { addMember, addUser, setupEach } from "./fixtures";
import { storeAudience } from "./store-audience";

const setup = setupEach(afterEach);
const id = (n: number) => `0193eeee-0000-4000-8000-${String(n).padStart(12, "0")}`;
async function scene() {
  const f = await setup();
  const { db, owner, org, agent } = f;
  const machineId = crypto.randomUUID();
  const orgId = org.id;
  const base = { orgId, machineId, kind: "codex", label: "Connected", createdBy: owner.id };
  await db.insert(schema.machines).values({ id: machineId, orgId, name: "Machine", pairedByUserId: owner.id });
  await db
    .update(schema.agents)
    .set({ brain: "codex", machineId, brainAccountId: null, ownerUserId: owner.id })
    .where(eq(schema.agents.id, agent.id));
  const actual = async (ownerUserId: string | null = owner.id) =>
    (await accountWithNonePicked(db, { orgId, ownerUserId }, "codex", machineId))?.id ?? null;
  const preview = async () =>
    (await simulateAgentBrain({ db }, { orgId, userId: owner.id, agentId: agent.id })).chainSteps[0]?.accountId;
  const current = async () => {
    const roster = await orgPlanUsage(db, owner.id, orgId);
    return roster.accounts.filter((a) => a.agents.some((x) => x.agentId === agent.id && x.now)).map((a) => a.accountId);
  };
  return { ...f, machineId, orgId, base, actual, preview, current };
}

test("259ce79e46 a former member's account can retain history but cannot stand in for an agent", async () => {
  const { db, agent, owner, orgId, actual, preview, base, current } = await scene();
  const departed = await addUser(db, "Former");
  const member = await addMember(db, orgId, "member", "Other");
  await db.insert(schema.machineAccounts).values([
    { ...base, id: id(1), createdBy: departed.id, useOrder: 1 },
    { ...base, id: id(2), createdBy: member.id, useOrder: 2 },
  ]);
  for (const user of [owner.id, null]) {
    await db.update(schema.agents).set({ ownerUserId: user }).where(eq(schema.agents.id, agent.id));
    expect(await actual(user)).toBe(id(2));
    expect(await current()).toEqual([id(2)]);
    expect((await agentPlanUsage(db, owner.id, orgId, agent.id)).current?.accountId).toBe(id(2));
    expect(await preview()).toBe(id(2));
  }
});

test("equal ranks use the database instant before the ID, even within a millisecond", async () => {
  const { db, actual, current, base, preview } = await scene();
  await db.insert(schema.machineAccounts).values([1, 2].map((n) => ({ ...base, id: id(n) })));
  for (const [offset, winner] of [
    [-1, 2],
    [0, 1],
    [1, 1],
  ] as const) {
    await db.execute(sql`update machine_accounts set created_at='2026-10-10 12:00:00.000100+00'::timestamptz+
     case when id=${id(2)}::uuid then ${offset}::int else 0 end * interval '1 microsecond' where org_id=${base.orgId}::uuid`);
    expect(await actual()).toBe(id(winner));
    expect(await current()).toEqual([id(winner)]);
    expect(await preview()).toBe(id(winner));
  }
});

test("the simulator and usage screen follow the active queue, when another person connected the terminal", async () => {
  const { db, orgId, base, actual, preview, current, machineId } = await scene();
  const other = await addMember(db, orgId, "member", "Other");
  await db.insert(schema.machineAccounts).values([
    { ...base, id: id(1), useOrder: 1 },
    { ...base, id: id(2), createdBy: other.id, useOrder: 2 },
  ]);
  for (const role of ["isolated", "paused", "queue"] as const) {
    await db
      .update(schema.machineAccounts)
      .set({ accountRole: role })
      .where(eq(schema.machineAccounts.id, id(1)));
    for (const loggedIn of [false, true]) {
      await db
        .update(schema.machines)
        .set({ executors: { codex: { version: "1", loggedIn } }, pairedByUserId: other.id })
        .where(eq(schema.machines.id, machineId));
      const winner = role === "queue" ? id(1) : id(2);
      expect(await actual()).toBe(winner);
      expect(await current()).toEqual([winner]);
      expect(await preview()).toBe(winner);
    }
  }
});

test("the owner's empty text ID and an ownerless agent never share a stand-in", async () => {
  const { db, orgId, base, actual } = await scene();
  await db.insert(schema.users).values({ id: "", name: "Zero", email: "zero@example.org" });
  await db.insert(schema.organizationMembers).values({ orgId, userId: "", role: "member" });
  await db.insert(schema.machineAccounts).values([
    { ...base, id: id(1), createdBy: "", serves: "owner" },
    { ...base, id: id(2), useOrder: 1 },
  ]);
  for (const order of [
    [null, ""],
    ["", null],
  ]) {
    await withRunReadMemo(async () => {
      for (const who of order) expect(await actual(who)).toBe(who === null ? id(2) : id(1));
    });
  }
});

test("9b810f8b50 c1721fffd9 usage stays with its account, including unpriced tokens and only plan-paid routing", async () => {
  const { db, agent, orgId, machineId, base, owner } = await scene();
  const now = new Date("2026-10-25T18:00:00Z");
  const other = crypto.randomUUID();
  await db
    .insert(schema.agents)
    .values({ orgId, id: other, handle: "archive", name: "Archived", model: "test", archivedAt: now });
  const usage = {
    source: "turn" as const,
    at: now.toISOString(),
    windows: [
      { kind: "five_hour" as const, usedPercent: 80 },
      { kind: "seven_day" as const, usedPercent: 50 },
    ],
  };
  const charge = {
    orgId,
    machineId,
    provider: "codex",
    billedTo: "plan",
    requestedModel: "codex",
    costNanoUsd: 0,
    outputTokens: 0,
    createdAt: now,
  };
  const total = 8;
  for (let n = 1; n <= total; n++) {
    const brainAccountId = id(n);
    await db.insert(schema.machineAccounts).values({ ...base, id: brainAccountId, usage, useOrder: n });
    const inputTokens = 10000 * n;
    const record = { ...charge, brainAccountId, inputTokens };
    await db.insert(schema.usageRecords).values([
      { ...record, model: "claude-sonnet-5-5", agentId: agent.id },
      { ...record, kind: "router", model: "codex", agentId: other, cacheReadTokens: inputTokens * (n - 1) },
      { ...record, kind: "router", model: "codex", agentId: agent.id, billedTo: "org" },
      { ...record, kind: "router", model: "codex", agentId: agent.id, billedTo: "platform" },
    ]);
  }
  const view = await orgPlanUsage(db, owner.id, orgId, now);
  expect(view.accounts).toHaveLength(total);
  expect(view.api).toEqual([]);
  for (let n = 1; n <= total; n++) {
    const account = view.accounts.find((a) => a.accountId === id(n));
    expect(account?.monthTokens).toBe(10000 * n * (1 + n));
    expect(account?.agents.find((a) => a.agentId === agent.id)?.now).toBe(n === 1);
    for (const w of account?.usage?.windows ?? []) {
      const own = w.agents?.find((a) => a.agentId === agent.id);
      const old = w.agents?.find((a) => a.agentId === other);
      expect(own?.percent).toBeCloseTo(w.usedPercent / (1 + n), 0);
      expect(old?.percent).toBeCloseTo((w.usedPercent * n) / (1 + n), 0);
      expect(old?.name).toBe("Archived");
    }
    expect(account?.usage?.windows).toHaveLength(2);
  }
  const detail = await agentPlanUsage(db, owner.id, orgId, agent.id, now);
  expect(detail.current).toEqual(view.accounts.find((a) => a.accountId === id(1)) ?? null);
  expect(detail.tokens).toBe((10000 * total * (total + 1)) / 2);
  expect(detail.sources).toHaveLength(total);
});

test("one invalid quota reset cannot hide valid windows or their usage", async () => {
  const { db, orgId, machineId, owner, agent, base } = await scene();
  const now = new Date("2026-10-25T18:00:00Z");
  const key = id(1);
  await db.insert(schema.machineAccounts).values({ ...base, id: key });
  await db.insert(schema.usageRecords).values({
    orgId,
    agentId: agent.id,
    brainAccountId: key,
    provider: "codex",
    model: "codex",
    requestedModel: "codex",
    machineId,
    billedTo: "plan",
    costNanoUsd: 0,
    inputTokens: 100,
    outputTokens: 0,
    createdAt: now,
  });
  for (const resetsAt of ["not a date", "2026-15-05T00:00:00Z"]) {
    await db
      .update(schema.machineAccounts)
      .set({
        usage: {
          source: "turn",
          at: now.toISOString(),
          windows: [
            { kind: "five_hour", usedPercent: 10, resetsAt },
            { kind: "seven_day", usedPercent: 40 },
          ],
        },
      })
      .where(eq(schema.machineAccounts.orgId, orgId));
    const account = (await orgPlanUsage(db, owner.id, orgId, now)).accounts[0];
    expect(account?.usage?.windows.map((w) => w.agents?.map((a) => a.percent) ?? null)).toEqual([null, [40]]);
  }
});

test("one roster read matches independent selection by owner, rank and age on each computer and CLI", async () => {
  const { db, orgId, base, owner } = await scene();
  const other = await addMember(db, orgId, "member", "Other");
  const former = await addUser(db, "Former");
  const machines = Array.from({ length: 6 }, (_, i) => id(1000 + i));
  await db.insert(schema.machines).values(machines.map((id) => ({ id, orgId, name: id })));
  const users = [owner.id, other.id, former.id, null];
  const kinds = ["codex", "claude_code"];
  let seed = 113;
  function choose<T>(values: readonly T[]): T {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[Math.floor((seed / 2 ** 32) * values.length)] as T;
  }
  const rows = Array.from({ length: 320 }, (_, n) => ({
    ...base,
    id: id(n),
    machineId: choose(machines),
    kind: choose(kinds),
    accountRole: choose(["queue", "queue", "isolated", "paused"] as const),
    serves: choose(["owner", "everyone"]),
    status: choose(["active", "active", "signed_out", "removing"]),
    createdBy: choose(users),
    useOrder: choose([null, 1, 2, 3]),
    createdAt: new Date(1700000000000 + choose([1, 2, 3])),
  }));
  await db.insert(schema.machineAccounts).values(rows);
  const { queries } = await countQueries(async () => {
    const { accounts, standIn } = await planAccounts(db, orgId);
    expect(accounts.length).toBe(rows.length);
    for (const machine of [...machines, base.machineId])
      for (const kind of kinds)
        for (const user of users) {
          const expected = rows
            .filter(
              (r) =>
                r.machineId === machine &&
                r.kind === kind &&
                r.status === "active" &&
                r.accountRole === "queue" &&
                (r.createdBy === owner.id || r.createdBy === other.id) &&
                (r.createdBy === user || r.serves === "everyone"),
            )
            .sort(
              (a, b) =>
                Number(b.createdBy === user) - Number(a.createdBy === user) ||
                (a.useOrder ?? Infinity) - (b.useOrder ?? Infinity) ||
                +a.createdAt - +b.createdAt ||
                a.id.localeCompare(b.id),
            )[0];
          expect(standIn(machine, kind, user)?.id).toBe(expected?.id);
        }
  });
  expect(queries).toBe(1);
});

test("44db6cab19 matching logins share seats only on one computer, regardless of who sees the email or costs", async () => {
  const { db, orgId, base, owner } = await scene();
  const other = await addMember(db, orgId, "member", "Other");
  const second = id(1000);
  await db.insert(schema.machines).values({ id: second, orgId, name: "Second" });
  const email = "alice@example.org";
  const seat = { ...base, email, providerOrgId: "team" };
  const rows = [
    seat,
    { ...seat, createdBy: other.id, email: email.toUpperCase() },
    { ...seat, machineId: second },
    { ...seat, providerOrgId: "another" },
    { ...seat, kind: "claude_code" },
    { ...seat, provider: "zai" },
    { ...seat, email: null },
  ].map((row, i) => ({ ...row, id: id(i) }));
  await db.insert(schema.machineAccounts).values(rows);
  const views = await Promise.all([owner, other].map((user) => orgPlanUsage(db, user.id, orgId)));
  const seats = views.map((view, index) => {
    const viewer = index === 0 ? owner : other;
    expect(view.money).toBe(index === 0);
    expect("costBreakdown" in view).toBe(index === 0);
    return rows.map((row) => {
      const account = view.accounts.find((a) => a.accountId === row.id);
      expect(account?.email).toBe(row.createdBy === viewer.id ? row.email : null);
      expect(Object.hasOwn(account ?? {}, "equivalentUsd")).toBe(index === 0);
      return account?.seat;
    });
  });
  expect(seats[0]).toEqual(seats[1]);
  for (const keys of seats) {
    expect(keys[0]).toMatch(/^[a-f0-9]{24}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(new Set(keys.slice(0, 5)).size).toBe(4);
    expect(keys.slice(5)).toEqual([null, null]);
  }
});

const instant = new Date("2026-10-25T18:35:10Z");
const call = {
  createdAt: instant,
  provider: "codex",
  model: "codex",
  requestedModel: "codex",
  billedTo: "plan",
  inputTokens: 100,
  outputTokens: 0,
  costNanoUsd: 0,
};
const metered = {
  at: instant.toISOString(),
  source: "turn" as const,
  windows: [{ kind: "five_hour" as const, usedPercent: 70 }],
};

test("the first hour of an estimate is independent of every other account's windows (ADR 0063)", async () => {
  const { db, agent, base, owner, orgId, machineId } = await scene();
  const other = id(3);
  await db.insert(schema.agents).values({ id: other, orgId, name: "Second", handle: "second", model: "test" });
  await db.insert(schema.machineAccounts).values([
    { ...base, id: id(1), usage: metered, useOrder: 1 },
    { ...base, id: id(2), useOrder: 2 },
  ]);
  const record = { ...call, orgId, machineId, brainAccountId: id(1) };
  const firstHour = Date.parse("2026-10-25T13:00:00Z");
  await db
    .insert(schema.usageRecords)
    .values([
      { ...record, agentId: agent.id },
      ...[-1, 0, 1, 3599999].map((ms) => ({ ...record, agentId: other, createdAt: new Date(firstHour + ms) })),
    ]);
  for (const usage of [{ ...metered, windows: [{ kind: "seven_day" as const, usedPercent: 33 }] }, null]) {
    await db
      .update(schema.machineAccounts)
      .set({ usage })
      .where(eq(schema.machineAccounts.id, id(2)));
    const full = (await orgPlanUsage(db, owner.id, orgId, instant)).accounts.find((a) => a.accountId === id(1));
    const { result, queries } = await countQueries(() => agentPlanUsage(db, owner.id, orgId, agent.id, instant));
    expect(result.current).toEqual(full ?? null);
    expect(result.current?.monthTokens).toBe(500);
    expect(result.current?.usage?.windows[0]?.agents?.map((a) => [a.agentId, a.percent])).toEqual([
      [other, 52.5],
      [agent.id, 17.5],
    ]);
    expect(queries).toBeLessThanOrEqual(9);
  }
});

test("691b6dce3e an agent's current account includes only its own terminal alias, including on a run override", async () => {
  const { db, agent, owner, orgId, machineId, base } = await scene();
  await db.execute(sql`set time zone 'Pacific/Kiritimati'`);
  // Account and computer UUIDs are unique within each table only.
  const login = (n: number) => (n === 1 ? machineId : id(n));
  const other = id(3);
  const kind = "claude_code";
  const email = "example@example.org";
  await db
    .insert(schema.agents)
    .values({ id: other, orgId, handle: "old", name: "Old", model: "test", archivedAt: instant });
  await db
    .insert(schema.machineAccounts)
    .values([1, 2].map((n) => ({ ...base, kind, id: login(n), usage: metered, email, providerOrgId: `team${n}` })));
  const row = { ...call, orgId, agentId: other, machineId, provider: kind, brainAccountId: machineId };
  await db
    .insert(schema.usageRecords)
    .values([
      row,
      { ...row, createdAt: new Date("2026-09-30T23:59:59.999Z") },
      { ...row, brainAccountId: null, createdAt: new Date("2026-09-30T23:59:59.999Z") },
      { ...row, brainAccountId: id(2), inputTokens: 200 },
      { ...row, brainAccountId: null, inputTokens: 300 },
      { ...row, provider: "codex", inputTokens: 400 },
      { ...row, machineId: id(99), inputTokens: 500 },
      { ...row, machineId: null, inputTokens: 600 },
      { ...row, billedTo: "org", inputTokens: 700 },
      { ...row, agentId: agent.id, inputTokens: 800 },
    ]);
  for (const team of [1, 2, 3]) {
    await db
      .update(schema.machines)
      .set({
        executors: {
          claude: {
            version: "1",
            loggedIn: true,
            account: ownSignInPrint(email),
            accountOrg: ownSignInPrint(`team${team}`),
          },
          ownUsage: { claude_code: metered },
        },
      })
      .where(eq(schema.machines.id, machineId));
    for (const accountId of [null, machineId, id(2)]) {
      const key = accountId ?? (team === 3 ? null : login(team));
      const expected =
        (key === machineId ? 900 : key === id(2) ? 200 : 0) + (key === null || key === login(team) ? 300 : 0);
      const thinks = { brain: kind, machineId, accountId, ownerId: owner.id };
      await db
        .update(schema.agents)
        .set({ brain: kind, brainAccountId: accountId })
        .where(eq(schema.agents.id, agent.id));
      const full = (await orgPlanUsage(db, owner.id, orgId, instant)).accounts.find(
        (a) => a.accountId === key && a.kind === kind,
      );
      const current = (await agentPlanUsage(db, owner.id, orgId, agent.id, instant)).current;
      expect(current).toEqual(full ?? null);
      expect(current?.monthTokens).toBe(expected);
      expect(current?.usage?.windows[0]?.agents?.find((a) => a.agentId === other)?.percent).toBeCloseTo(
        (70 * (expected - (key === machineId ? 800 : 0))) / expected,
        0,
      );
      await db
        .update(schema.agents)
        .set({ brain: "model", brainAccountId: null })
        .where(eq(schema.agents.id, agent.id));
      const override = await agentUsageFor(db, null, orgId, agent.id, instant, thinks);
      expect(override.view.current?.monthTokens).toBe(expected);
      expect(override.view.current?.email).toBeNull();
      expect(override.view.tokens).toBe(800);
      expect(override.view.money).toBe(false);
    }
  }
});

test("45813dbadd b30aded893 06cd705148 only visible agents expose API usage and only their own model calls spend budget", async () => {
  const { db, agent, owner, orgId } = await scene();
  const member = await addMember(db, orgId, "member", "Other");
  const agentId = agent.id;
  const api = { ...call, orgId, agentId, billedTo: "org", costNanoUsd: 1000000000 };
  await db
    .insert(schema.usageRecords)
    .values([
      api,
      { ...api, kind: "router" },
      { ...api, kind: "summary" },
      { ...api, kind: "embedding" },
      { ...api, provider: "web" },
    ]);
  for (const budget of [null, 4000000000]) {
    await db.update(schema.agents).set({ monthlyBudgetNanoUsd: budget }).where(eq(schema.agents.id, agentId));
    for (const mode of ["owner", "people", "everyone"] as const) {
      await storeAudience(db, agentId, { mode, userIds: mode === "people" ? [member.id] : [] });
      for (const user of [owner, member]) {
        const { queries, result } = await countQueries(() => orgPlanUsage(db, user.id, orgId, instant));
        const visible = user === owner || mode !== "owner";
        expect(result.api.map((a) => a.agentId)).toEqual(visible ? [agentId] : []);
        expect(result.cacheByAgent.map((a) => a.agentId)).toEqual(visible ? [agentId] : []);
        expect(result.api[0]?.costUsd).toBe(user === owner ? 1 : undefined);
        if (visible) {
          const { api, view } = await agentUsageFor(db, user.id, orgId, agentId, instant);
          expect(api).toEqual(result.api[0] ?? null);
          expect(view.tokens).toBe(100);
          expect(view.sources.find((s) => s.type === "api")?.budgetPercent).toBe(budget === null ? 2 : 25);
        }
        expect(queries).toBeLessThanOrEqual(8);
      }
    }
  }
});

test("1346479d80 expired and empty readings never request or inherit other windows' hourly shares", async () => {
  const { db, orgId, owner, agent, base, machineId } = await scene();
  await db.insert(schema.machineAccounts).values({ ...base, id: id(1) });
  await db.insert(schema.usageRecords).values({ ...call, agentId: agent.id, orgId, machineId, brainAccountId: id(1) });
  for (const offset of [-1, 0, 1])
    for (const usedPercent of [0, 20]) {
      const resetsAt = new Date(+instant + offset).toISOString();
      const window = { kind: "five_hour" as const, usedPercent, resetsAt };
      const active = offset > 0 && usedPercent > 0;
      for (const sibling of [false, true]) {
        const windows = sibling ? [window, { kind: "seven_day" as const, usedPercent: 50 }] : [window];
        await db
          .update(schema.machineAccounts)
          .set({ usage: { ...metered, windows } })
          .where(eq(schema.machineAccounts.id, id(1)));
        const { result, queries } = await countQueries(() => agentPlanUsage(db, owner.id, orgId, agent.id, instant));
        const parts = result.current?.usage?.windows[0]?.agents;
        expect(parts?.map((a) => a.percent)).toEqual(active ? [usedPercent] : []);
        expect(result.current?.monthTokens).toBe(100);
        expect(queries).toBeLessThanOrEqual(active || sibling ? 9 : 8);
      }
    }
});

test("c3cd78742c 691b6dce3e the terminal belongs to the oldest matching login even inside one millisecond", async () => {
  const { db, orgId, machineId, base, owner, agent } = await scene();
  await db.insert(schema.users).values({ id: "", name: "Zero", email: "zero@example.org" });
  await db.insert(schema.organizationMembers).values({ orgId, userId: "", role: "member" });
  const email = "both@example.org",
    kind = "claude_code";
  const executors = { claude: { version: "2.1.304", loggedIn: true, account: ownSignInPrint(email) } };
  await db.insert(schema.machineAccounts).values([1, 2].map((n) => ({ ...base, kind, email, id: id(n), useOrder: n })));
  for (const userId of [owner.id, ""]) {
    await db
      .update(schema.machines)
      .set({ pairedByUserId: userId, executors, execAllowed: true, protocol: MACHINE_PROTOCOL_VERSION })
      .where(eq(schema.machines.id, machineId));
    await db.update(schema.agents).set({ brain: kind, ownerUserId: userId }).where(eq(schema.agents.id, agent.id));
    await db.update(schema.machineAccounts).set({ createdBy: userId }).where(eq(schema.machineAccounts.orgId, orgId));
    for (const delta of [-1, 0, 1]) {
      await db.execute(sql`update machine_accounts set created_at='2026-10-10 12:00:00.000100+00'::timestamptz+
       case when id=${id(2)}::uuid then ${delta}::int else 0 end * interval '1 microsecond' where org_id=${orgId}::uuid`);
      const expected = id(delta < 0 ? 2 : 1);
      expect((await agentPlanUsage(db, owner.id, orgId, agent.id, instant)).current?.accountId).toBe(expected);
      expect((await listAiAccounts({ db }, userId, orgId)).computers[0]?.own?.claude_code?.account).toBe(expected);
    }
  }
});

test("691b6dce3e a viewer's account list matches individual computers in bounded queries", async () => {
  const { db, orgId, base, owner, agent } = await scene();
  const other = await addMember(db, orgId, "member", "Other");
  const machines = Array.from({ length: 24 }, (_, n) => ({
    id: id(1000 + n),
    orgId,
    name: `Box ${n}`,
    pairedByUserId: n % 2 ? owner.id : other.id,
    deletedAt: n % 5 ? null : instant,
  }));
  await db.insert(schema.machines).values(machines);
  const rows = machines.flatMap((m, i) =>
    [owner, other].flatMap((user, j) =>
      ["active", "signed_out", "removing"].map((status, k) => ({
        ...base,
        id: id(10 * i + 3 * j + k),
        machineId: m.id,
        createdBy: user.id,
        status,
        email: user.email,
        createdAt: instant,
      })),
    ),
  );
  await db.insert(schema.machineAccounts).values(rows);
  await db
    .update(schema.agents)
    .set({ machineId: id(1001), brainAccountId: id(10) })
    .where(eq(schema.agents.id, agent.id));
  for (const user of [owner, other]) {
    const { queries, result } = await countQueries(() => listAiAccounts({ db }, user.id, orgId));
    const expected = [];
    for (const m of result.computers) {
      const views = await listMachineAccounts({ db }, orgId, m.machineId, user.id);
      for (const view of views) if (view.mine) expected.push({ ...view, machineId: m.machineId, computer: m.name });
    }
    expect(result.accounts).toEqual(expected);
    expect(result.accounts.length).toBe(38);
    expect(queries).toBeLessThanOrEqual(6);
  }
});

test("777d988b53 sharing follows the protocol available to each login across every runner version", () => {
  // Protocol 66 introduced CLI installation. Grok sharing first shipped in 67.
  const minimum = {
    claude_code: 29,
    key: 29,
    codex: 38,
    antigravity: 58,
    grok: 67,
    cursor: Infinity,
    opencode: Infinity,
    devin: Infinity,
  };
  for (let protocol = 0; protocol <= MACHINE_PROTOCOL_VERSION; protocol++) {
    for (const kind of Object.keys(minimum) as (keyof typeof minimum)[]) {
      expect(sharesSignIns({ protocol, executors: { mode: "system" } }, kind)).toBe(protocol >= minimum[kind]);
      expect(sharesSignIns({ protocol, executors: {} }, kind)).toBe(protocol >= 29);
    }
  }
});

test("477787fae0 Windows refuses both new and returning Cursor and Grok sign-ins before contacting the runner", async () => {
  const { db, orgId, machineId, owner, base } = await scene();
  let requests = 0;
  const unexpected = async () => {
    requests++;
    throw new Error("unexpected runner request");
  };
  const hub = { call: unexpected, status: unexpected };
  const kinds = ["cursor", "grok"] as const;
  await db
    .insert(schema.machineAccounts)
    .values(kinds.map((kind, i) => ({ ...base, kind, id: id(i), status: "signed_out" })));
  for (const protocol of [36, 43, 66, 67, MACHINE_PROTOCOL_VERSION]) {
    await db
      .update(schema.machines)
      .set({ os: "windows", protocol, execAllowed: true })
      .where(eq(schema.machines.id, machineId));
    for (const [i, kind] of kinds.entries()) {
      for (const existing of [undefined, id(i)]) {
        await expect(beginAccountLogin({ db, hub }, owner.id, orgId, machineId, kind, existing)).rejects.toMatchObject({
          code: "account.system",
        });
      }
    }
  }
  expect(requests).toBe(0);
  expect((await listMachineAccounts({ db }, orgId, machineId, owner.id)).map((a) => a.status)).toEqual([
    "signed_out",
    "signed_out",
  ]);
});
