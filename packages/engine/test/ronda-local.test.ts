import { afterEach, expect, setSystemTime, test } from "bun:test";
import { eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  drainOutbox,
  duplicateRoutine,
  ensureConnectionReviews,
  ensureRightHand,
  ensureRightHandRondas,
  executeRoutineRun,
  getRonda,
  queueRoutineRun,
  RIGHT_HAND,
  reindexOrg,
  setRonda,
  takeOverRoutine,
  updateProactivity,
  updateRoutine,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";
import { fire, minutesFromNow, routineDeps, routineRow, routineRunRow } from "./routine-fixtures";

let f: Fixture;
let calls: string[];
afterEach(async () => {
  setSystemTime();
  await f?.close();
});

async function ready() {
  calls = [];
  f = await setup({
    embeddings: { kinds: ["message"] },
    judge: (kind) => {
      calls.push(kind);
      return 1;
    },
    reply: () => {
      calls.push("model");
      return { chunks: ["Bom dia."] };
    },
  });
  await ensureRightHand(f.db, f.org.id);
  const [doug] = await f.db.select().from(schema.agents).where(eq(schema.agents.builtin, RIGHT_HAND));
  if (!doug) throw new Error("Missing Doug");
  return doug;
}

async function expectFree() {
  await drainOutbox(f.db, f.handlers);
  expect(calls).toEqual([]);
  expect(f.embeddings.calls).toEqual([]);
  expect(await f.db.select().from(schema.agentRuns)).toHaveLength(0);
  expect(await f.db.select().from(schema.usageRecords)).toHaveLength(0);
}

test("seven quiet days of automatic checks spend nothing, including openings and outbox jobs", async () => {
  const doug = await ready();
  const first = new Date();
  first.setUTCDate(first.getUTCDate() - 7);
  first.setUTCHours(8, 0, 0, 0);
  setSystemTime(first);
  await f.db
    .update(schema.organizationMembers)
    .set({ lastSeenAt: first, timezone: "UTC" })
    .where(eq(schema.organizationMembers.userId, f.owner.id));
  await ensureRightHandRondas(f.db);
  const { routineId } = await getRonda(f.db, f.owner.id, f.org.id, doug.id);
  for (let day = 0; day < 7; day++) {
    for (let hour = 8; hour <= 20; hour++) {
      const at = new Date(+first + (day * 24 + hour - 8) * 3_600_000);
      setSystemTime(at);
      const slot = await fire(f, routineId ?? "", at, "schedule");
      if (hour === 8) {
        expect(slot).toMatchObject({ status: "silent", agentRunId: null, event: { opening: true } });
      } else {
        expect(slot.code).toBe("ronda_nothing");
      }
    }
    await expectFree();
  }
}, 30_000);

test("opening cards reach the DM without search embeddings, including on a later backfill", async () => {
  const doug = await ready();
  await updateProactivity(f.db, f.owner.id, f.org.id, { startHour: 0, endHour: 0 });
  const { routineId } = await setRonda(routineDeps(f), f.owner.id, f.org.id, doug.id, "daily", "UTC");
  const run = await queueRoutineRun({ db: f.db }, await routineRow(f, routineId ?? ""), minutesFromNow(-1), "schedule");
  if (!run) throw new Error("Missing slot");
  await executeRoutineRun(
    {
      ...routineDeps(f),
      sectorCards: {
        ...f.artifactDeps,
        pubsub: f.pubsub,
        calendar: async () => [{ title: "Team meeting", start: null, end: null, place: "", link: null, tone: null }],
      },
    },
    run.id,
  );
  const slot = await routineRunRow(f, run.id);
  expect(slot).toMatchObject({ status: "reported", event: { cards: ["calendar"] } });
  expect(slot.messageId).toBeTruthy();
  await expectFree();
  expect(
    await f.db.select().from(schema.notifications).where(eq(schema.notifications.userId, f.owner.id)),
  ).toHaveLength(1);
  await reindexOrg({ db: f.db, search: f.search, gateway: f.gateway }, f.org.id, { kinds: ["message"] });
  await expectFree();
});

test("a legacy model selection and a new conversation are not consent to call a judge or a model", async () => {
  await ready();
  const { routineId } = await setRonda(
    routineDeps(f),
    f.owner.id,
    f.org.id,
    f.agent.id,
    "hourly",
    "UTC",
    "claude-haiku-5-5",
  );
  await f.db.insert(schema.messages).values({
    orgId: f.org.id,
    channelId: f.general.id,
    authorType: "person",
    authorUserId: f.owner.id,
    body: "bom dia pessoal",
    createdAt: minutesFromNow(-1),
  });
  await fire(f, routineId ?? "", minutesFromNow(0), "schedule");
  await expectFree();
  const manual = await fire(f, routineId ?? "", minutesFromNow(1), "manual");
  expect(manual.agentRunId).not.toBeNull();
});

test("a queued AI opening cannot spend after switching back to local checks", async () => {
  const doug = await ready();
  const save = (scheduledAi: boolean) =>
    setRonda(routineDeps(f), f.owner.id, f.org.id, doug.id, "hourly", "UTC", undefined, { scheduledAi });
  const ai = await save(true);
  const slot = await fire(f, ai.routineId ?? "", minutesFromNow(-1), "schedule");
  expect(slot.agentRunId).not.toBeNull();
  expect((await save(false)).scheduledAi).toBe(false);
  await drainOutbox(f.db, f.handlers);
  expect(calls).toEqual([]);
  expect(await f.db.select().from(schema.usageRecords)).toHaveLength(0);
  expect((await routineRunRow(f, slot.id)).status).toBe("canceled");
});

test("editing, copying and transferring a ronda cannot turn it into a paid routine or pass on consent", async () => {
  await ready();
  const deps = routineDeps(f);
  const admin = await addMember(f.db, f.org.id, "admin", "another");
  const { routineId } = await setRonda(deps, f.owner.id, f.org.id, f.agent.id, "daily", "UTC", undefined, {
    scheduledAi: true,
  });
  if (!routineId) throw new Error("Missing ronda");
  await updateRoutine(deps, f.owner.id, f.org.id, routineId, { target: { type: "dm" } });
  expect((await routineRow(f, routineId)).target).toMatchObject({ ronda: true });
  await expect(
    updateRoutine(deps, f.owner.id, f.org.id, routineId, { target: { type: "channel", channelId: f.general.id } }),
  ).rejects.toThrow();
  const copy = await duplicateRoutine(deps, f.owner.id, f.org.id, routineId);
  expect((await routineRow(f, copy.id)).proactivity?.scheduledAi).not.toBe(true);
  await takeOverRoutine(deps, admin.id, f.org.id, routineId);
  expect((await routineRow(f, routineId)).proactivity?.scheduledAi).not.toBe(true);
});

test("clearing all sources before a queued opening prevents every model call", async () => {
  const doug = await ready();
  const { routineId } = await setRonda(routineDeps(f), f.owner.id, f.org.id, doug.id, "daily", "UTC", undefined, {
    scheduledAi: true,
  });
  const slot = await fire(f, routineId ?? "", minutesFromNow(-1), "schedule");
  expect(slot.agentRunId).not.toBeNull();
  await updateProactivity(f.db, f.owner.id, f.org.id, { sources: [] });
  await drainOutbox(f.db, f.handlers);
  expect((await routineRunRow(f, slot.id)).status).toBe("canceled");
  expect(calls).toEqual([]);
  expect(f.embeddings.calls).toEqual([]);
  expect(await f.db.select().from(schema.usageRecords)).toHaveLength(0);
});

test("the morning card and the connection check share one WhatsApp alert and no paid work", async () => {
  const doug = await ready();
  const orgId = f.org.id,
    user = f.owner.id;
  const id = Bun.randomUUIDv7();
  await updateProactivity(f.db, user, orgId, { startHour: 0, endHour: 0 });
  await f.db.insert(schema.whatsappAccounts).values({
    orgId,
    id,
    createdBy: user,
    people: [user],
    label: "Sales",
    agentId: f.agent.id,
    status: "connected",
    instanceId: id,
    tokenCiphertext: "",
    wrappedDataKey: "",
    kekId: "",
    hookHash: id,
  });
  const [chat] = await f.db
    .insert(schema.whatsappChats)
    .values({
      orgId,
      accountId: id,
      jid: "55110@s.whatsapp.net",
      name: "Customer",
      lastAt: minutesFromNow(-15),
      lastText: "@dev PRIVATE",
      unread: 1,
      needsPerson: true,
    })
    .returning();
  if (!chat) throw new Error("Missing chat");
  await f.db.insert(schema.whatsappMessages).values({
    orgId,
    accountId: id,
    chatId: chat.id,
    waId: "one",
    senderJid: "person",
    fromMe: false,
    body: "@dev PRIVATE",
    status: "received",
    at: minutesFromNow(-15),
  });
  const { routineId } = await setRonda(routineDeps(f), user, orgId, doug.id, "daily", "UTC");
  const run = await queueRoutineRun({ db: f.db }, await routineRow(f, routineId ?? ""), minutesFromNow(-1), "schedule");
  if (!run) throw new Error("Missing slot");
  await executeRoutineRun(
    { ...routineDeps(f), sectorCards: { ...f.artifactDeps, pubsub: f.pubsub, calendar: null } },
    run.id,
  );
  expect((await routineRunRow(f, run.id)).event?.cards).toEqual(["whatsapp"]);
  expect(await ensureConnectionReviews(routineDeps(f))).toBe(1);
  await expectFree();
  const posts = await f.db.select().from(schema.messages).where(eq(schema.messages.authorType, "agent"));
  expect(posts).toHaveLength(1);
  expect(posts[0]?.body).not.toContain("PRIVATE");
  expect(JSON.stringify(await f.db.select().from(schema.routineRuns))).not.toContain("PRIVATE");
  expect(posts[0]?.mentionedAgentIds).toEqual([]);
  expect(rowsOf(await f.db.execute(sql`select id from proactive_initiatives where org_id=${orgId}`))).toHaveLength(1);
});
