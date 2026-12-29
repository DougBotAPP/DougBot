import { afterEach, expect, test } from "bun:test";
import { type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { enqueueTeamWatches, runTeamWatch } from "../src";
import { APPROVALS_DIGEST_JOB, queueApprovalsDigest } from "../src/approvals-digest";
import { type Fixture, setupEach } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

const setup = setupEach(afterEach);
const now = new Date("2026-11-11T15:00:00Z");
const hour = 3600000;
const ago = (hours: number) => new Date(+now - hours * hour);
const watch = (f: Fixture, at = now) => runTeamWatch(f.jobDeps, f.org.id, at);
const jobs = (f: Fixture, kind: string) => f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, kind));
const rows = (f: Fixture) =>
  f.db.select().from(schema.notifications).orderBy(schema.notifications.createdAt, schema.notifications.id);
const ask = (f: Fixture, userId: string, n: number) => ({
  orgId: f.org.id,
  userId,
  id: crypto.randomUUID(),
  kind: n % 2 ? "secret_request" : "agent_question",
  groupKey: `shared:${n}`,
  waiting: true,
  createdAt: ago(10 - n),
  updatedAt: ago(10 - n),
  latest: { text: `item ${n}` },
});
const devices = (f: Fixture, ids: string[]) =>
  f.db
    .insert(schema.pushDevices)
    .values(ids.map((userId) => ({ userId, token: userId, locale: "en", platform: "ios" as const })));
const listen = (f: Fixture, id: string) => {
  const events: RealtimeEvent[] = [];
  f.pubsub.subscribe(userTopic(f.org.id, id), (e) => events.push(e));
  return events;
};

// 0d1d12fcba, f99f7b0a15. One recipient's read, snooze or local clock never changes another's count.
test("unread asks use each person's own day, oldest row and count with bounded queries", async () => {
  const f = await setup({ rightHand: true });
  const ids = Array.from({ length: 96 }, (_, i) => `watch-${i}`);
  await f.db.insert(schema.users).values(ids.map((id) => ({ id, name: id, email: `${id}@example.org` })));
  await f.db.insert(schema.organizationMembers).values(
    ids.map((userId, i) => ({
      orgId: f.org.id,
      userId,
      role: "member" as const,
      timezone: ["UTC", "America/Denver", "Asia/Tokyo", "America/Chicago", "Pacific/Kiritimati", "Europe/Moscow"][
        i % 6
      ],
    })),
  );
  await devices(f, ids);
  const heard = ids.map((id) => listen(f, id));
  const data = ids.map((userId, i) =>
    Array.from({ length: 7 }, (_, n) => ({
      ...ask(f, userId, n),
      readAt: n === 0 && i % 4 === 0 ? ago(1) : null,
      doneAt: n === 1 && i % 5 === 0 ? ago(1) : null,
      snoozedUntil: n === 2 ? ago(i % 7 === 0 ? -1 : 0) : null,
      waiting: n !== 3,
      createdAt: n === 4 ? ago(168) : ago(10 - n),
    })),
  );
  await f.db.insert(schema.notifications).values(data.flat().reverse());
  const { queries } = await countQueries(() => watch(f));
  const saved = new Map((await rows(f)).map((r) => [r.id, r]));
  const expected: string[] = [];
  for (const [i, list] of data.entries()) {
    const eligible = list.filter(
      (r) =>
        [0, 3].includes(i % 6) &&
        !r.doneAt &&
        !r.readAt &&
        r.waiting &&
        (!r.snoozedUntil || r.snoozedUntil <= now) &&
        r.createdAt > ago(168) &&
        r.createdAt < ago(4),
    );
    const first = eligible[0];
    if (first) expected.push(`push.send:${first.id}:team_watch:2026-11-11`);
    for (const item of list) {
      const row = saved.get(item.id);
      expect(row?.latest).toEqual({
        ...item.latest,
        ...(eligible.includes(item) ? { reminder: true } : {}),
        ...(item === first ? { still: eligible.length } : {}),
      });
      expect(row?.updatedAt).toEqual(item === first ? now : item.updatedAt);
    }
    const updates = heard[i]?.filter((e) => e.type === "notification.upserted");
    expect(updates).toHaveLength(first ? 1 : 0);
    if (first) expect(updates?.[0]?.notification).toMatchObject({ id: first.id, latest: { still: eligible.length } });
  }
  expect((await jobs(f, "push.send")).map((r) => r.dedupeKey).sort()).toEqual(expected.sort());
  expect(await jobs(f, "right_hand.said")).toHaveLength(expected.length);
  expect(f.provider.calls).toHaveLength(0);
  expect(queries).toBeLessThan(22);
});

for (const field of ["blockedAt", "deletionDueAt"] as const)
  test(`an account with ${field} consumes neither a reminder nor its local day`, async () => {
    const f = await setup({ rightHand: true });
    const user = f.owner.id;
    await f.db.insert(schema.notifications).values(ask(f, user, 0));
    await f.db
      .update(schema.users)
      .set({ [field]: now })
      .where(eq(schema.users.id, user));
    const queued = await enqueueTeamWatches(f.db, now);
    await watch(f);
    expect(await jobs(f, "right_hand.said")).toHaveLength(0);
    expect((await rows(f))[0]?.latest.reminder).toBeUndefined();
    expect(queued).toBe(0);
    await f.db
      .update(schema.users)
      .set({ [field]: null })
      .where(eq(schema.users.id, user));
    await watch(f);
    expect((await rows(f))[0]?.latest.still).toBe(1);
  });

// 810aa91139. A database failure must not spend the day, mark siblings or publish a phantom event.
for (const table of ["notifications", "outbox"] as const)
  test(`a failed reminder write to ${table} can be retried on the same day`, async () => {
    const f = await setup({ rightHand: true });
    const user = f.owner.id;
    await devices(f, [user]);
    await f.db.insert(schema.notifications).values([0, 1, 2].map((n) => ask(f, user, n)));
    const events = listen(f, user);
    await f.db.execute(
      sql`create function reject_reminder() returns trigger language plpgsql as $$begin raise exception 'test failure';end$$`,
    );
    const trigger =
      table === "notifications"
        ? sql`before update on notifications for each row when (new.latest ? 'still')`
        : sql`before insert on outbox for each row when (new.kind='push.send')`;
    await f.db.execute(sql`create trigger reject_reminder ${trigger} execute function reject_reminder()`);
    await expect(watch(f)).rejects.toThrow();
    await f.db.execute(sql`drop trigger reject_reminder on ${schema[table]}`);
    expect(events).toHaveLength(0);
    expect(await jobs(f, "right_hand.said")).toHaveLength(0);
    expect((await rows(f)).some((r) => r.latest.reminder)).toBe(false);
    await watch(f);
    expect((await rows(f))[0]?.latest.still).toBe(3);
    expect(await jobs(f, "push.send")).toHaveLength(1);
    expect(events.filter((e) => e.type === "notification.upserted")).toHaveLength(1);
  });

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a concurrent read, snooze or dismissal leaves the next ask eligible today",
  async () => {
    const f = await setup({ rightHand: true });
    const user = f.owner.id;
    await devices(f, [user]);
    for (const [i, patch] of [{ readAt: ago(1) }, { snoozedUntil: ago(-1) }, { doneAt: now }].entries()) {
      const at = ago(-24 * i);
      const items = [0, 1, 2].map((n) => ({
        ...ask(f, user, n),
        createdAt: new Date(+at - (8 - n) * hour),
        groupKey: `${i}:${n}`,
      }));
      const [first, second] = items;
      if (!first || !second) throw Error("missing rows");
      await f.db.insert(schema.notifications).values(items);
      let running: Promise<void> | undefined;
      try {
        await f.db.transaction(async (tx) => {
          await tx
            .update(schema.notifications)
            .set(i === 1 ? { snoozedUntil: new Date(+at + 72 * hour) } : patch)
            .where(eq(schema.notifications.id, first.id));
          running = watch(f, at);
          await waitForWriter(tx);
        });
      } finally {
        await running;
      }
      const stored = new Map((await rows(f)).map((r) => [r.id, r]));
      expect(stored.get(first.id)?.latest.reminder).toBeUndefined();
      expect(stored.get(second.id)?.latest.still).toBe(2);
      expect(await jobs(f, "push.send")).toHaveLength(i + 1);
    }
  },
);

// 99db1648d2. A full digest must not silence an approval that did not fit on the card.
test("every eligible approval appears on the card or is counted in the reminder", async () => {
  const f = await setup({ rightHand: true });
  const user = f.owner.id;
  const approvals = Array.from({ length: 53 }, (_, i) => ({
    id: crypto.randomUUID(),
    orgId: f.org.id,
    agentId: f.agent.id,
    channelId: f.general.id,
    threadRootId: crypto.randomUUID(),
    toolUseId: `tool-${i}`,
    tool: "github_merge",
    scope: "github:pr.merge",
    params: { pr: i },
    actionHash: `hash-${i}`,
    title: "Review",
    ownerUserId: user,
    expiresAt: ago(-24),
    createdAt: new Date(+ago(10) + i),
  }));
  await f.db.insert(schema.approvals).values(approvals);
  await f.db.insert(schema.notifications).values(
    approvals.map(({ id, createdAt }, i) => ({
      ...ask(f, user, i),
      kind: "approval",
      groupKey: `approval:${id}`,
      source: { approvalId: id },
      createdAt,
    })),
  );
  await watch(f);
  const cards = (await f.db.select().from(schema.messages)).map((m) => m.meta.actionCard).filter(Boolean);
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({
    kind: "approvals",
    params: { approvalIds: approvals.slice(0, 50).map((a) => a.id) },
  });
  const saved = await rows(f);
  expect(saved.filter((r) => r.latest.reminder)).toHaveLength(53);
  expect(saved.filter((r) => r.latest.still).map((r) => [r.source.approvalId, r.latest.still])).toEqual([
    [approvals[50]?.id, 3],
  ]);
});

test("digest jobs deduplicate each person and ten minute slot in one statement", async () => {
  const f = await setup();
  const ids = Array.from({ length: 1001 }, (_, i) => `person-${i}`);
  const queue = (at: Date) => queueApprovalsDigest(f.db, f.org.id, [...ids, ...ids.slice().reverse()], at);
  const { queries } = await countQueries(() => queue(now));
  await queue(now);
  await queue(new Date(+now + 1));
  const all = await jobs(f, APPROVALS_DIGEST_JOB);
  expect(all).toHaveLength(2 * ids.length);
  for (const offset of [10, 20]) {
    const batch = all.filter((r) => +r.nextAttemptAt === +now + offset * 60000);
    expect(batch.map((r) => r.payload.userId).sort()).toEqual([...ids].sort());
    expect(batch.every((r) => r.maxAttempts === 4)).toBe(true);
  }
  expect(queries).toBe(1);
});

// 13ebc04805. Losing the right to decide an approval must not reserve the day's reminder.
test("invisible approvals never win a tie, enter its count or consume the next day", async () => {
  const f = await setup({ rightHand: true });
  const user = f.owner.id;
  const ts = ago(9);
  const items = [0, 1, 2, 3].map((n) => ({ ...ask(f, user, n), createdAt: ts }));
  const expected = items.map((r) => r.id).sort();
  await f.db
    .insert(schema.notifications)
    .values([
      { ...ask(f, user, 5), createdAt: ago(12), kind: "approval", source: { approvalId: crypto.randomUUID() } },
      ...items.sort((a, b) => (a.id > b.id ? -1 : 1)),
    ]);
  await watch(f);
  const saved = await rows(f);
  expect(saved.filter((r) => r.latest.still).map((r) => [r.id, r.latest.still])).toEqual([[expected[0], 4]]);
  expect(saved[0]?.updatedAt).toEqual(ago(5));
  await watch(f, ago(-24));
  expect(await jobs(f, "right_hand.said")).toHaveLength(1);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "overlapping workers spend one local day and leave later asks for tomorrow",
  async () => {
    const f = await setup({ rightHand: true });
    const user = f.owner.id;
    await devices(f, [user]);
    const events = listen(f, user);
    for (const day of [0, 1]) {
      const at = ago(-24 * day);
      const send = () => Promise.all([watch(f, at), watch(f, at), watch(f, at)]);
      if (!day) await f.db.insert(schema.notifications).values(ask(f, user, 0));
      await send();
      if (!day) {
        await f.db.insert(schema.notifications).values([1, 2].map((n) => ask(f, user, n)));
        await send();
      }
      expect(await jobs(f, "push.send")).toHaveLength(day + 1);
      expect(await jobs(f, "right_hand.said")).toHaveLength(day + 1);
      expect(events.filter((e) => e.type === "notification.upserted")).toHaveLength(day + 1);
      expect((await rows(f)).map((r) => r.latest.still)).toEqual([1, day ? 2 : undefined, undefined]);
    }
  },
);
