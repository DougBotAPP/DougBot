import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { remindWhatsAppDeals } from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

test("remindWhatsAppDeals batches due deals in one transaction with idempotency, member filtering, and post-commit pubsub", async () => {
  f = await setup();
  const bia = await addMember(f.db, f.org.id, "member", "Bia");
  const accId = randomUUID();
  await f.db.insert(schema.whatsappAccounts).values({
    id: accId,
    orgId: f.org.id,
    label: "Comercial",
    status: "connected",
    jid: "5511999990000@s.whatsapp.net",
    instanceId: "inst-funnel",
    tokenCiphertext: "ct",
    wrappedDataKey: "wk",
    kekId: "k1",
    hookHash: "hh",
    // Includes a non-member id which must be ignored silently.
    people: [f.owner.id, bia.id, "user_not_a_member"],
  });

  const now = new Date();
  const dueAt = new Date(now.getTime() - 10_000);
  const existingVersion = randomUUID();
  const existingChatId = randomUUID();
  const noFollowUpChatId = randomUUID();
  const futureChatId = randomUUID();

  const chatRows = [
    ...Array.from({ length: 20 }, (_, i) => ({
      id: randomUUID(),
      orgId: f.org.id,
      accountId: accId,
      jid: `55118880${String(i).padStart(4, "0")}@s.whatsapp.net`,
      name: `Lead ${i}`,
      group: false,
      ignored: false,
      lastAt: dueAt,
      dealDueAt: dueAt,
      deal: {
        version: randomUUID(),
        stage: "proposal" as const,
        amountCents: 10000,
        proposal: "Proposta",
        nextStep: "Retornar",
        followUpAt: dueAt.toISOString(),
        closedAt: null,
      },
    })),
    // Already reminded for owner (even marked read/done) -> must only notify Bia, never duplicate for owner.
    {
      id: existingChatId,
      orgId: f.org.id,
      accountId: accId,
      jid: "551188810001@s.whatsapp.net",
      name: "Already Reminded",
      group: false,
      ignored: false,
      lastAt: dueAt,
      dealDueAt: dueAt,
      deal: {
        version: existingVersion,
        stage: "proposal" as const,
        amountCents: 10000,
        proposal: "P",
        nextStep: "N",
        followUpAt: dueAt.toISOString(),
        closedAt: null,
      },
    },
    // dealDueAt set but followUpAt null -> skipped and dealDueAt stays set.
    {
      id: noFollowUpChatId,
      orgId: f.org.id,
      accountId: accId,
      jid: "551188810002@s.whatsapp.net",
      name: "No Follow Up",
      group: false,
      ignored: false,
      lastAt: dueAt,
      dealDueAt: dueAt,
      deal: {
        version: randomUUID(),
        stage: "new" as const,
        amountCents: null,
        proposal: "",
        nextStep: "",
        followUpAt: null,
        closedAt: null,
      },
    },
    // Future follow-up -> untouched.
    {
      id: futureChatId,
      orgId: f.org.id,
      accountId: accId,
      jid: "551188810003@s.whatsapp.net",
      name: "Future",
      group: false,
      ignored: false,
      lastAt: dueAt,
      dealDueAt: new Date(now.getTime() + 60_000),
      deal: {
        version: randomUUID(),
        stage: "proposal" as const,
        amountCents: 5000,
        proposal: "P",
        nextStep: "N",
        followUpAt: new Date(now.getTime() + 60_000).toISOString(),
        closedAt: null,
      },
    },
  ];
  await f.db.insert(schema.whatsappChats).values(chatRows);

  // Pre-insert a read+done notification for owner on `existingChatId` to verify non-merging idempotency past the partial unique index.
  await f.db.insert(schema.notifications).values({
    orgId: f.org.id,
    userId: f.owner.id,
    kind: "whatsapp_needs_person",
    waiting: true,
    groupKey: `whatsapp_follow_up:${existingChatId}:${existingVersion}`,
    source: { accountId: accId, chatId: existingChatId },
    latest: { reason: "follow_up", dueAt: dueAt.toISOString() },
    readAt: dueAt,
    doneAt: dueAt,
  });

  const ownerEvents: RealtimeEvent[] = [];
  const biaEvents: RealtimeEvent[] = [];
  const unsubOwner = f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => ownerEvents.push(e));
  const unsubBia = f.pubsub.subscribe(userTopic(f.org.id, bia.id), (e) => biaEvents.push(e));

  let sent = 0;
  const stmts = await statementsDuring(async () => {
    sent = await remindWhatsAppDeals({ db: f.db, pubsub: f.pubsub }, now);
  });
  unsubOwner();
  unsubBia();

  // 20 deals * 2 members + 1 (Bia only on existingChatId) = 41 new notifications.
  expect(sent).toBe(41);
  // Single batched transaction: O(1) SQL statements regardless of 21 due deals.
  expect(stmts.length).toBeLessThanOrEqual(8);

  // Silent reminders emit `notification.upserted` with `alert: false`, plus final `notification.counts`.
  const ownerUpserts = ownerEvents.filter((e) => e.type === "notification.upserted");
  const biaUpserts = biaEvents.filter((e) => e.type === "notification.upserted");
  expect(ownerUpserts).toHaveLength(20);
  expect(biaUpserts).toHaveLength(21);
  expect(ownerUpserts.every((e) => e.alert === false)).toBe(true);
  expect(ownerEvents.find((e) => e.type === "notification.counts")).toEqual({
    type: "notification.counts",
    unread: 20,
    waiting: 20,
  });
  expect(biaEvents.find((e) => e.type === "notification.counts")).toEqual({
    type: "notification.counts",
    unread: 21,
    waiting: 21,
  });

  // `noFollowUpChatId` and `futureChatId` retain `dealDueAt`; reminded deals are cleared.
  const chatsAfter = await f.db.select().from(schema.whatsappChats);
  expect(chatsAfter.find((c) => c.id === noFollowUpChatId)?.dealDueAt).not.toBeNull();
  expect(chatsAfter.find((c) => c.id === futureChatId)?.dealDueAt).not.toBeNull();
  expect(chatsAfter.find((c) => c.id === existingChatId)?.dealDueAt).toBeNull();
  expect(await remindWhatsAppDeals({ db: f.db, pubsub: f.pubsub }, now)).toBe(0);
  // No push jobs queued since `silent: true`.
  const pushJobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
  expect(pushJobs).toHaveLength(0);
});
