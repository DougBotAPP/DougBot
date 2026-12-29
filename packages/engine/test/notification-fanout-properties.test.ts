import { afterEach, expect, test } from "bun:test";
import { ANSWER_THREAD_MASK, and, eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  notifyAgentUnreached,
  notifyWhatsAppNeedsPerson,
  resolveWhatsAppNeedsPerson,
} from "../src/notification-producers";
import { markNotificationDone, markNotificationRead, readConversationNotifications } from "../src/notifications";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const n = schema.notifications;

test("9a5761223c a WhatsApp chat rings once per unresolved request, including after a previous handoff", async () => {
  const { db, agent, owner, org } = await setup();
  const other = await addMember(db, org.id, "member");
  const orgId = org.id;
  const people = [owner.id, other.id].sort();
  await db
    .insert(schema.pushDevices)
    .values(people.map((userId) => ({ userId, token: userId, locale: "en", platform: "ios" as const })));
  const chatId = crypto.randomUUID();
  const common = { orgId, accountId: crypto.randomUUID(), chatId, chatName: "Bia", agentId: agent.id };
  const notices = () => db.select().from(n).where(eq(n.kind, "whatsapp_needs_person"));
  const ids = new Set<string>();
  for (const reason of ["failed", "handoff", "handoff", "failed"] as const) {
    const send = () =>
      notifyWhatsAppNeedsPerson({ db }, { ...common, people: [...people, ...people, "absent"], reason });
    await Promise.all([send(), send()]);
    const open = (await notices()).filter((r) => !r.doneAt);
    expect(open.map((r) => r.userId).sort()).toEqual(people);
    for (const row of open) {
      expect(row).toMatchObject({ waiting: true, count: 1, source: { chatId }, latest: { reason } });
      expect(ids.has(row.id)).toBe(false);
      ids.add(row.id);
      await markNotificationRead({ db }, row.userId, orgId, row.id, true);
    }
    await send();
    expect((await notices()).every((r) => r.readAt)).toBe(true);
    await resolveWhatsAppNeedsPerson({ db }, orgId, chatId);
    expect((await notices()).every((r) => r.doneAt)).toBe(true);
    expect(await notices()).toHaveLength(ids.size);
    const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
    expect(jobs.map((job) => job.dedupeKey).sort()).toEqual([...ids].map((id) => `push.send:${id}`).sort());
  }
});

test("92b47f6bde a routine's reach notice stays settled across retries, even for the next message", async () => {
  const { db, org, agent, owner, general } = await setup();
  const creator = await addMember(db, org.id, "member");
  for (const threadId of [null, crypto.randomUUID()]) {
    const routineId = crypto.randomUUID();
    const send = () =>
      notifyAgentUnreached(
        { db },
        {
          orgId: org.id,
          agentId: agent.id,
          creatorUserId: creator.id,
          routineId,
          routineName: "Check",
          channelId: general.id,
          threadId,
          messageId: crypto.randomUUID(),
        },
      );
    const rows = () =>
      db
        .select()
        .from(n)
        .where(eq(n.groupKey, `agent_unreached:${routineId}:${agent.id}`));
    await send();
    const [first] = await rows();
    if (!first) throw new Error("Missing reach notice");
    expect(first).toMatchObject({
      userId: owner.id,
      source: { userId: creator.id, routineId },
      latest: { reason: "routine_creator_reach" },
    });
    await markNotificationDone({ db }, owner.id, org.id, first.id, true);
    await Promise.all([send(), send()]);
    expect((await rows()).map((r) => [r.id, !!r.doneAt])).toEqual([[first.id, true]]);
  }
});

test("shared thread buckets never close another answer in the same channel or inbox", async () => {
  const { db, owner, org, general } = await setup();
  const other = await addMember(db, org.id, "member");
  // One more distinct ID than buckets guarantees a shared slot, independent of the database version.
  const [pair] = rowsOf<{ a: string; b: string }>(
    await db.execute(sql`
    select min(id) a,max(id) b from (
      select lpad(to_hex(i),32,'0')::uuid::text id from generate_series(1,${ANSWER_THREAD_MASK + 2}::int) i
    ) ids group by hashtext(id) & ${ANSWER_THREAD_MASK} having count(*)>1 limit 1`),
  );
  if (!pair) throw new Error("Missing shared slot");
  const channelId = general.id;
  const at = new Date();
  for (const first of [pair.a, pair.b]) {
    for (const readAt of [null, at]) {
      await db.delete(n);
      const cases = [owner.id, other.id].flatMap((userId) =>
        [pair.a, pair.b].map((threadId) => ({
          userId,
          orgId: org.id,
          kind: "agent_reply",
          groupKey: `work_end:${threadId}`,
          readAt,
          updatedAt: at,
          source: { channelId, threadId },
        })),
      );
      await db.insert(n).values(cases);
      for (const scope of [{ threadId: first }, { threadIds: [first] }]) {
        await db.update(n).set({ doneAt: null });
        expect(
          await readConversationNotifications(
            { db },
            org.id,
            owner.id,
            { channelId, closeAnswers: true, ...scope },
            at,
          ),
        ).toBe(1);
        const closed = await db
          .select()
          .from(n)
          .where(and(eq(n.orgId, org.id), sql`${n.doneAt} is not null`));
        expect(closed.map((r) => [r.userId, r.source.threadId])).toEqual([[owner.id, first]]);
      }
    }
  }
});
