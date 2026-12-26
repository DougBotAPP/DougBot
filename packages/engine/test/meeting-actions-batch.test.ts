import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { orgTopic, type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { and, asc, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { followMeetingActions, updateMeetingHubRules } from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

test("followMeetingActions batches task creation, queue positions, outbox/pubsub/notifications, blocks, and reminders in O(1) SQL", async () => {
  f = await setup();
  const bia = await addMember(f.db, f.org.id, "member", "Bia");
  const carla = await addMember(f.db, f.org.id, "member", "Carla");
  await f.db.insert(schema.channelMembers).values([
    { orgId: f.org.id, channelId: f.general.id, userId: bia.id },
    { orgId: f.org.id, channelId: f.general.id, userId: carla.id },
  ]);
  // Carla blocks the owner: owner-acted notifications must never reach Carla.
  await f.db.insert(schema.userBlocks).values({
    orgId: f.org.id,
    blockerUserId: carla.id,
    blockedUserId: f.owner.id,
  });
  // Bia has a push device and tasks notifications turned on -> push.send enqueued for both issue_assigned and task_reminder.
  await f.db.insert(schema.pushDevices).values({
    userId: bia.id,
    token: "fcm-bia-token",
    platform: "android",
    locale: "pt-BR",
  });
  await f.db
    .update(schema.organizationMembers)
    .set({ noticePrefs: { tasks: true, waiting: true } })
    .where(and(eq(schema.organizationMembers.orgId, f.org.id), eq(schema.organizationMembers.userId, bia.id)));

  const d = { db: f.db, pubsub: f.pubsub };
  await updateMeetingHubRules(d, f.owner.id, f.org.id, { followUpDays: 1 });
  const now = new Date();
  const sessionId = randomUUID();
  const lines = [
    { who: "Bia", text: "Vou enviar a proposta 1", ms: 1000 },
    { who: "Bia", text: "Vou enviar a proposta 2", ms: 1000 },
    { who: "Carla", text: "Vou revisar o contrato", ms: 1000 },
    { who: f.owner.name, text: "Vou aprovar o orçamento", ms: 1000 },
    { who: "Outro", text: "Precisamos alinhar o cronograma", ms: 1000 },
    { who: "Bia", text: "Vou preparar a apresentação", ms: 1000 },
  ];
  await f.db.insert(schema.meetingSessions).values({
    id: sessionId,
    orgId: f.org.id,
    agentId: f.agent.id,
    channelId: f.general.id,
    platform: "google_meet",
    urlHash: randomUUID(),
    urlCiphertext: "sealed",
    urlWrappedDataKey: "sealed",
    urlKekId: "kek",
    urlLabel: "meet.google.com/abc-defg-hij",
    title: "Semanal",
    status: "ended",
    sessionCode: "abc123",
    requestedByUserId: f.owner.id,
    startedAt: new Date(now.getTime() - 1_800_000),
    endedAt: now,
    finalizedAt: now,
    actionCheckAt: new Date(0),
    actionTasksCreated: false,
  });
  await f.db.insert(schema.meetingSegments).values(
    lines.map((l, i) => ({
      id: randomUUID(),
      orgId: f.org.id,
      sessionId,
      seq: i + 1,
      kind: "speech" as const,
      speakerName: l.who,
      text: l.text,
      startMs: i * 1000,
      endMs: i * 1000 + 500,
    })),
  );

  const orgEvents: RealtimeEvent[] = [];
  const biaEvents: RealtimeEvent[] = [];
  const unsubOrg = f.pubsub.subscribe(orgTopic(f.org.id), (e) => orgEvents.push(e));
  const unsubBia = f.pubsub.subscribe(userTopic(f.org.id, bia.id), (e) => biaEvents.push(e));

  const makeStmts = await statementsDuring(() => followMeetingActions(d, f.org.id, sessionId));
  unsubOrg();
  unsubBia();

  expect(makeStmts.length).toBeLessThanOrEqual(40);
  const created = await f.db.select().from(schema.issues).orderBy(asc(schema.issues.number));
  expect(created.length).toBeGreaterThanOrEqual(5);
  expect(created.map((i) => i.number)).toEqual(created.map((_, idx) => idx + 1));

  // Sequential queue positions for Bia's multiple assigned tasks.
  const biaAssignments = await f.db
    .select()
    .from(schema.issueAssignees)
    .where(eq(schema.issueAssignees.assigneeId, bia.id))
    .orderBy(asc(schema.issueAssignees.queuePosition));
  expect(biaAssignments.length).toBeGreaterThanOrEqual(2);
  expect(biaAssignments.map((a) => a.queuePosition)).toEqual(biaAssignments.map((_, idx) => idx + 1));

  // Activity rows + search.index outbox rows created for every issue.
  const activities = await f.db.select().from(schema.issueActivity);
  expect(activities).toHaveLength(created.length);
  const indexJobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "search.index"));
  expect(indexJobs).toHaveLength(created.length);

  // Realtime `issue.created` events emitted for every issue.
  const issueCreatedEvents = orgEvents.filter((e) => e.type === "org.broadcast");
  expect(issueCreatedEvents).toHaveLength(created.length);

  // `issue_assigned` reached Bia (with push.send), NEVER Carla (blocked owner), NEVER owner (self).
  const assignedNotices = await f.db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.kind, "issue_assigned"));
  expect(assignedNotices.every((n) => n.userId === bia.id)).toBe(true);
  expect(assignedNotices).toHaveLength(biaAssignments.length);
  expect(biaEvents.filter((e) => e.type === "notification.upserted")).toHaveLength(biaAssignments.length);
  const assignedPushes = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
  expect(assignedPushes).toHaveLength(biaAssignments.length);

  // Reminder phase (2 days later).
  const later = new Date(now.getTime() + 2 * 86_400_000);
  const remindStmts = await statementsDuring(() =>
    followMeetingActions({ ...d, now: () => later }, f.org.id, sessionId),
  );
  expect(remindStmts.length).toBeLessThanOrEqual(22);

  const reminders = await f.db
    .select()
    .from(schema.notifications)
    .where(eq(schema.notifications.kind, "task_reminder"));
  // Bia + owner get reminders; Carla blocked owner so she gets none.
  expect(reminders.some((r) => r.userId === carla.id)).toBe(false);
  expect(reminders.filter((r) => r.userId === bia.id)).toHaveLength(biaAssignments.length);
  // Push jobs now include Bia's task_reminders too.
  const allPushes = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
  expect(allPushes).toHaveLength(biaAssignments.length * 2);
});
