import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { addChannelMember, createChannel } from "../src/channels";
import { listWaiting, MAX_WAITING, waitingOnPerson, waitingOnPersonBlock } from "../src/waiting";
import { explainQuery } from "./explain-query";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { notifications } = schema;

test("f01c0ad134 bade6b3f04 only quotable local questions take the eight leading places", async () => {
  const { db, org, owner, general, agent } = await setup();
  const here = general.id;
  const base = { orgId: org.id, userId: owner.id, actors: [{ type: "agent" as const, id: agent.id }], waiting: true };
  for (const local of [1, 0, 7, 8, 9, 10]) {
    const values = Array.from({ length: 13 + local }, (_, i) => {
      const own = i >= 13;
      const text = own ? `Q_${i - 13}?` : `HIDDEN_${i}?`;
      return {
        ...base,
        kind: i < 11 ? "routine_alert" : "agent_question",
        source: i === 11 ? {} : { channelId: i === 12 ? crypto.randomUUID() : here },
        groupKey: text,
        latest: { text },
        createdAt: new Date(1762000000000 + i),
      };
    });
    await db.insert(notifications).values(values.reverse());
    for (const channelId of [here, here.toUpperCase()]) {
      const rows = await waitingOnPerson(db, org.id, owner.id, "other", channelId);
      expect(rows).toHaveLength(9);
      const block = waitingOnPersonBlock(rows, channelId);
      const quoted: string[] = block?.match(/Q_\d+\?/g) ?? [];
      expect(quoted).toEqual(Array.from({ length: Math.min(8, local) }, (_, i) => `Q_${i}?`));
      expect(block).not.toContain("HIDDEN");
      if (local >= 9) expect(block).not.toMatch(/- \d+ /);
      else expect(block).toContain(`- ${9 - local} or more in other conversations`);
      expect(await waitingOnPerson(db, org.id, owner.id, agent.id.toUpperCase(), channelId)).toEqual([]);
    }
    await db.delete(notifications).where(eq(notifications.orgId, org.id));
  }
});

test("a9be2672f1 invisible rows consume no waiting places, alerts retain their words without inaccessible links", async () => {
  const { db, org, owner, general } = await setup();
  const peer = await addMember(db, org.id, "member");
  await addChannelMember(db, owner.id, org.id, general.id, { userId: peer.id });
  const closed = await createChannel(db, owner.id, org.id, { name: "other", visibility: "private" });
  const base = { orgId: org.id, userId: peer.id, waiting: true };
  for (const n of [1, 99, 100, 101, 201]) {
    const values = Array.from({ length: n + MAX_WAITING + 2 }, (_, i) => {
      const text = String(i - n);
      return {
        ...base,
        kind: i === n ? "routine_alert" : "agent_question",
        source: { channelId: i <= n ? closed.id : general.id, messageId: crypto.randomUUID() },
        groupKey: text,
        latest: { text },
        createdAt: new Date(1762000000000 + i),
      };
    });
    await db.insert(notifications).values(values.reverse());
    for (const channelId of [undefined, general.id.toUpperCase()]) {
      const { queries, result } = await countQueries(() => listWaiting({ db }, peer.id, org.id, { channelId }));
      expect(result.count).toBe(MAX_WAITING);
      expect(result.items.map((r) => r.question)).toEqual(
        Array.from({ length: MAX_WAITING }, (_, i) => String(channelId ? i + 1 : i)),
      );
      if (!channelId) expect(result.items[0]?.source).toEqual({});
      expect(queries).toBeLessThanOrEqual(2);
    }
    await db.delete(notifications).where(eq(notifications.orgId, org.id));
  }
});

test("a9be2672f1 alerts keep a reachable message and lose the whole link when the channel goes away", async () => {
  const { db, org, owner, general } = await setup();
  const link = {
    channelId: general.id,
    messageId: crypto.randomUUID(),
    threadId: crypto.randomUUID(),
    dmId: crypto.randomUUID(),
  };
  const label = { label: "Daily" };
  const base = {
    orgId: org.id,
    userId: owner.id,
    kind: "routine_alert",
    waiting: true,
    createdAt: new Date(1762000000000),
  };
  const rows = Array.from({ length: MAX_WAITING + 1 }, (_, i) => ({
    ...base,
    id: crypto.randomUUID(),
    groupKey: String(i),
    latest: { title: String(i) },
    source: { ...label, ...link },
  })).sort((a, b) => (a.id < b.id ? 1 : -1));
  await db.insert(notifications).values(rows);
  const first = rows.reverse().slice(0, MAX_WAITING);
  for (const removed of [false, true]) {
    if (removed)
      await db.update(schema.channels).set({ deletedAt: new Date() }).where(eq(schema.channels.id, general.id));
    const { items } = await listWaiting({ db }, owner.id, org.id);
    expect(items.map(({ id, source, question }) => ({ id, source, question }))).toEqual(
      first.map(({ id, source, latest }) => ({ id, source: removed ? label : source, question: latest.title })),
    );
  }
});

test("a waiting lookup skips unrelated inbox history with a reusable plan", async () => {
  const { db, org, owner, agent, general } = await setup();
  await db.execute(sql`insert into notifications(id,org_id,user_id,group_key,kind,waiting)
  select gen_random_uuid(),${org.id},${owner.id},i::text,'mention',i<=4 from generate_series(1,8192)i`);
  await db.execute(sql`analyze notifications`);
  await db.execute(sql`set plan_cache_mode=force_generic_plan`);
  for (const run of [
    () => listWaiting({ db }, owner.id, org.id),
    () => waitingOnPerson(db, org.id, owner.id, agent.id, general.id),
  ]) {
    const plan = (await explainQuery(db, 'from "notifications"', run)).join("\n");
    expect(plan).toContain("notifications_waiting_reader");
    expect(plan).not.toContain("Seq Scan on notifications");
  }
});
