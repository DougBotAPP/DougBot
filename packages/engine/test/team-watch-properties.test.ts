import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { OLD_NEWS_MS, runTeamWatch, TELL_GRACE_MS } from "../src/team-watch";
import { addMember, type Fixture, setupEach } from "./fixtures";
import { notificationsOf } from "./routine-fixtures";

const setup = setupEach(afterEach);
const now = new Date("2026-11-11T15:00:00Z");
const ago = (ms: number) => new Date(+now - ms);
const hour = 3600000;
const watch = (f: Fixture, at = now) => runTeamWatch(f.jobDeps, f.org.id, at);
const receipts = async (f: Fixture) =>
  (await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "right_hand.said")))
    .map((r) => r.dedupeKey)
    .sort();

async function plans(f: Fixture, ages: number[], name?: string) {
  const orgId = f.org.id;
  const machineId = crypto.randomUUID();
  await f.db
    .insert(schema.machines)
    .values({ id: machineId, orgId, name: "Mac", pairedByUserId: f.owner.id, lastSeenAt: now });
  const rows = ages.map((age, i) => ({
    id: crypto.randomUUID(),
    orgId,
    machineId,
    kind: "claude_code",
    label: name ?? `Plan ${i}`,
    status: "signed_out" as const,
    shared: true,
    createdBy: f.owner.id,
    createdAt: ago(2 * OLD_NEWS_MS),
    lastUsedAt: ago(age),
  }));
  await f.db.insert(schema.machineAccounts).values(rows);
  return rows;
}

// 09cc800f09. A sentence may stay identical while the object it opens changes.
test("replacing a sign-in by a namesake changes the target immediately and unread only after grace", async () => {
  const f = await setup({ rightHand: true });
  await plans(f, [hour], "Work");
  await watch(f);
  const [first] = await notificationsOf(f, "team_watch");
  if (!first) throw Error("missing notice");
  await f.db.update(schema.notifications).set({ readAt: now }).where(eq(schema.notifications.id, first.id));
  for (const age of [1, 60000, TELL_GRACE_MS]) {
    await f.db.update(schema.machineAccounts).set({ status: "active" });
    const [next] = await plans(f, [age], "Work");
    await watch(f);
    expect(await notificationsOf(f, "team_watch")).toMatchObject([
      { id: first.id, readAt: now, source: { accountId: next?.id } },
    ]);
  }
  await watch(f, ago(-1));
  expect(await notificationsOf(f, "team_watch")).toMatchObject([{ id: first.id, readAt: null }]);
  expect(await receipts(f)).toHaveLength(2);
});

// 0d1d12fcba. A workspace fallback must be able to receive the notice. Private problems have no fallback.
for (const field of ["blockedAt", "deletionDueAt"] as const)
  test(`shared problems skip an owner with ${field} and private ones stay private`, async () => {
    const f = await setup({ rightHand: true, budgetNanoUsd: 1000 });
    const orgId = f.org.id,
      createdByUserId = f.owner.id;
    const admin = await addMember(f.db, orgId, "admin", "bia");
    await f.db
      .update(schema.users)
      .set({ [field]: now })
      .where(eq(schema.users.id, createdByUserId));
    await plans(f, [hour]);
    const problem = { orgId, createdByUserId, updatedAt: ago(hour), status: "needs_reconnect" as const };
    await f.db.insert(schema.connectorConnections).values(
      ["shared", "personal"].map((label) => ({
        ...problem,
        label,
        connector: label,
        toolPrefix: label,
        serverUrl: "https://example.com",
        authType: "none" as const,
        ownerUserId: label === "shared" ? null : createdByUserId,
      })),
    );
    await f.db
      .insert(schema.mailAccounts)
      .values({ ...problem, address: "ana@example.com", via: "imap", provider: "imap" });
    await f.db.insert(schema.dbConnections).values({
      ...problem,
      label: "Sales",
      host: "db.example.com",
      database: "app",
      username: "reader",
      secretCiphertext: "v1.x.y.z",
      wrappedDataKey: "k",
      kekId: "local:v1",
    });
    await f.db
      .insert(schema.agentBudgetPeriods)
      .values({ orgId, agentId: f.agent.id, periodStart: "2026-11-01", spentNanoUsd: 1000 });
    for (let i = 0; i < 2; i++) {
      await watch(f);
      const rows = await notificationsOf(f, "team_watch");
      expect(rows.map((r) => r.latest.reason).sort()).toEqual(["budget_out", "connector", "database"]);
      expect(rows.every((r) => r.userId === admin.id && r.count === 1)).toBe(true);
      expect(rows.find((r) => r.latest.reason === "connector")?.latest.names).toEqual(["shared"]);
      expect(await receipts(f)).toHaveLength(3);
    }
  });

// ec8f108dce, 09cc800f09, 58e557c02f. The other notice must match recipient, agent, reason and episode.
for (const locale of ["pt-BR", "en"] as const)
  test(`sign-in batches respect episode, recipient and grouped failures in ${locale}`, async () => {
    const f = await setup({ rightHand: true });
    const orgId = f.org.id;
    const other = await addMember(f.db, orgId, "member", "bia");
    await f.db.update(schema.users).set({ locale }).where(eq(schema.users.id, f.owner.id));
    const ages = [
      TELL_GRACE_MS - 1,
      TELL_GRACE_MS,
      OLD_NEWS_MS,
      OLD_NEWS_MS + 1,
      ...Array.from({ length: 96 }, (_, i) => hour + i),
    ];
    const accounts = await plans(f, ages);
    const agents = accounts.map((p, i) => ({
      orgId,
      id: crypto.randomUUID(),
      handle: `bot${i}`,
      name: p.label,
      brainAccountId: p.id,
      model: f.agent.model,
    }));
    await f.db.insert(schema.agents).values(agents);
    const expected: string[] = [],
      shown: typeof accounts = [];
    await f.db.insert(schema.notifications).values(
      agents.map(({ id }, i) => {
        const p = accounts[i];
        if (!p) throw Error("missing account");
        const delta = (i % 3) - 1,
          age = +now - +p.lastUsedAt;
        const userId = i % 5 ? f.owner.id : other.id;
        const reason = i % 7 ? "not_logged_in" : "budget_exceeded";
        const kind = ["run_failed", "routine_failed", "widget_failed"][Math.floor(i / 3) % 3] ?? "run_failed";
        const suppressed = userId === f.owner.id && reason === "not_logged_in" && delta > 0;
        if (suppressed || (age > TELL_GRACE_MS && age < OLD_NEWS_MS))
          expected.push(`right_hand.said:${orgId}:team_watch.told:${f.owner.id}:sign_in:${p.id}:${+p.lastUsedAt}`);
        if (!suppressed) shown.push(p);
        return {
          orgId,
          userId,
          kind,
          groupKey: `failure:${i}`,
          createdAt: ago(age - delta),
          actors: i % 2 ? [{ type: "agent" as const, id }] : [],
          latest: { reason, failures: i % 2 ? [] : [{ agentId: id }] },
        };
      }),
    );
    for (let pass = 0; pass < 2; pass++) {
      const { queries } = await countQueries(() => watch(f));
      const rows = await notificationsOf(f, "team_watch");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.latest.names).toEqual(
        shown
          .sort((a, b) => +a.lastUsedAt - +b.lastUsedAt)
          .slice(0, 3)
          .map((p) => p.label),
      );
      expect(rows[0]?.count).toBe(shown.length);
      expect(String(rows[0]?.latest.text)).toContain(
        locale === "en" ? `${shown.length - 3} more` : `mais ${shown.length - 3}`,
      );
      expect(await receipts(f)).toEqual(expected.sort());
      expect(queries).toBeLessThan(30);
    }
  });

// ec8f108dce. The comparison is strict even though JS dates cannot represent a microsecond.
test("only later failures consume the corresponding sign-in even after the failures disappear", async () => {
  const f = await setup({ rightHand: true });
  const orgId = f.org.id;
  const offsets = [-1, 0, 1, 999, 1000];
  const accounts = await plans(
    f,
    offsets.map(() => hour),
  );
  const bots = accounts.map((p, i) => ({
    orgId,
    id: crypto.randomUUID(),
    handle: `watch${i}`,
    name: p.label,
    brainAccountId: p.id,
    model: f.agent.model,
  }));
  await f.db.insert(schema.agents).values(bots);
  for (const [i, offset] of offsets.entries()) {
    const agentId = bots[i]?.id;
    if (!agentId) throw Error("missing agent");
    await f.db.insert(schema.notifications).values({
      orgId,
      userId: f.owner.id,
      kind: "routine_failed",
      groupKey: `fail:${i}`,
      latest: { reason: "not_logged_in" },
      actors: [{ type: "agent", id: agentId }],
      doneAt: now,
      createdAt: sql`${ago(hour).toISOString()}::timestamptz + ${offset}::int * interval '1 microsecond'`,
    });
  }
  await watch(f);
  const [row] = await notificationsOf(f, "team_watch");
  expect(row?.count).toBe(offsets.filter((x) => x <= 0).length);
  expect(await receipts(f)).toHaveLength(offsets.length);
  await f.db.delete(schema.notifications);
  await watch(f, ago(-hour));
  expect(await notificationsOf(f, "team_watch")).toEqual([]);
});

// 0d1d12fcba. Both open and dismissed rows count until exactly 24 hours after creation.
test("a full day delays new episodes without consuming them or hiding them on the next day", async () => {
  const f = await setup({ rightHand: true, budgetNanoUsd: 1000 });
  const orgId = f.org.id;
  await plans(f, [hour]);
  await f.db
    .insert(schema.agentBudgetPeriods)
    .values({ orgId, agentId: f.agent.id, periodStart: "2026-11-01", spentNanoUsd: 1000 });
  await f.db.insert(schema.notifications).values(
    [0, 1, 2].map((i) => ({
      orgId,
      userId: f.owner.id,
      kind: "team_watch",
      groupKey: `old:${i}`,
      latest: { reason: "connector" },
      createdAt: ago(24 * hour - 1 - i),
      doneAt: i ? now : null,
    })),
  );
  for (const [elapsed, expected] of [[], ["sign_in"], ["sign_in", "budget_out"], ["sign_in", "budget_out"]].entries()) {
    await watch(f, ago(-elapsed));
    const open = (await notificationsOf(f, "team_watch")).filter((r) => !r.doneAt);
    expect(open.map((r) => r.latest.reason).sort()).toEqual(expected.sort());
    expect(await receipts(f)).toHaveLength(expected.length);
  }
});

// A worker can stop between publishing a notice and recording its receipt.
test("a dismissed delivery with a missing receipt cannot swallow subsequent episodes", async () => {
  const f = await setup({ rightHand: true });
  await plans(f, [2 * hour], "First");
  await watch(f);
  await f.db.update(schema.notifications).set({ doneAt: now }).where(eq(schema.notifications.kind, "team_watch"));
  await f.db.delete(schema.outbox).where(eq(schema.outbox.kind, "right_hand.said"));
  await plans(f, [hour], "Second");
  for (const minutes of [10, 20, 30]) await watch(f, ago(-minutes * 60000));
  const rows = await notificationsOf(f, "team_watch");
  expect(rows).toHaveLength(2);
  expect(rows.find((r) => !r.doneAt)?.latest.names).toEqual(["First", "Second"]);
  expect(await receipts(f)).toHaveLength(2);
});
