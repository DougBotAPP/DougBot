import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, rowsOf, schema, sql } from "@dougbot/db";
import { DEFAULT_PROACTIVITY } from "@dougbot/ui/proactivity";
import {
  actOnInitiative,
  createIssue,
  drainOutbox,
  ensureRightHand,
  getProactivity,
  openDm,
  remindInitiatives,
  rondaGate,
  runBlockAct,
  setRonda,
  updateIssue,
  updateProactivity,
} from "../src";
import { createAgendaTask, planTasks } from "../src/agenda";
import { createCalendarEvent } from "../src/calendar";
import { claimInitiative, inProactiveWindow, planInitiatives, relevance } from "../src/proactive-delivery";
import { sourceStamp } from "../src/proactive-source";
import { proactiveSettings } from "../src/proactivity";
import type { RondaSignal } from "../src/ronda-changes";
import { amendChecks, checkStates, linkChecks, reviewChecks } from "../src/ronda-checks";
import type { RoutineBrief } from "../src/routine-brief";
import { type Fixture, setup } from "./fixtures";
import { fire, minutesFromNow, routineRow, routineRunRow } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => await f?.close());
const deps = () => ({ db: f.db, pubsub: f.pubsub });
const actor = () => ({ type: "person" as const, userId: f.owner.id });
const prefs = () => getProactivity(f.db, f.owner.id, f.org.id);
const on = async (agentId = f.agent.id) => {
  const { routineId } = await setRonda(deps(), f.owner.id, f.org.id, agentId, "hourly", "UTC", undefined, {
    scheduledAi: true,
  });
  if (!routineId) throw Error("Missing ronda");
  const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId });
  return {
    routineId,
    routineRunId: crypto.randomUUID(),
    creatorUserId: f.owner.id,
    deliverTo: { channelId: dm.id, threadId: null },
    trigger: "schedule",
    access: "act",
    report: "when_new",
    name: "Ronda",
    dueAt: new Date().toISOString(),
  } satisfies RoutineBrief;
};
const signal = (key: string): RondaSignal => ({
  key,
  source: "mail",
  topic: "replies",
  urgent: false,
  text: "Reply to the client",
});
const claim = (brief: RoutineBrief, s: RondaSignal, agentId = f.agent.id, now = new Date()) =>
  f.db.transaction((tx) =>
    claimInitiative(tx, {
      orgId: f.org.id,
      agentId,
      runId: crypto.randomUUID(),
      brief,
      event: { type: "ronda.changes", proactive: { picks: [s], digest: [] } },
      text: "Retorno preparado",
      now,
    }),
  );
const anytime = { startHour: 0, endHour: 0 };

test("a scheduled hand-off lands as one DM with its draft, a single push job and live feedback", async () => {
  f = await setup({
    handOff: true,
    judge: (kind) => (kind === "ronda_worth" ? 1 : undefined),
    reply: (_req, call) =>
      call === 1
        ? {
            chunks: [],
            toolUses: [
              {
                name: "hand_off",
                input: {
                  signal: 1,
                  message: "A proposta vence hoje. Preparei o e-mail.",
                  proposals: [
                    {
                      kind: "draft_message",
                      title: "Revisar proposta",
                      channel: "email",
                      to: "ana@example.com",
                      body: "Segue a proposta.",
                    },
                  ],
                },
              },
            ],
          }
        : { chunks: ["Conferido."] },
  });
  await updateProactivity(f.db, f.owner.id, f.org.id, anytime);
  const brief = await on();
  await createIssue(deps(), actor(), f.org.id, {
    title: "Enviar proposta",
    dueDate: new Date().toISOString().slice(0, 10),
  });
  const slot = await fire(f, brief.routineId, minutesFromNow(-2), "schedule");
  await drainOutbox(f.db, f.handlers);
  const row = await routineRunRow(f, slot.id);
  const [dm] = await f.db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, row.messageId ?? crypto.randomUUID()));
  const view = await prefs();
  expect(view.items).toHaveLength(1);
  expect(view.items[0]).toMatchObject({
    id: dm?.meta.proactiveId,
    topic: "deadlines",
    agentId: f.agent.id,
    status: "open",
    messageId: row.messageId,
    channelId: brief.deliverTo.channelId,
  });
  expect(view.stats.sent).toBe(1);
  expect(
    rowsOf(
      await f.db.execute(
        sql`select id from outbox where kind='notifications.message' and payload->>'messageId'=${row.messageId}`,
      ),
    ),
  ).toHaveLength(1);
  const [artifact] = (dm?.meta.artifacts ?? []) as { id: string }[];
  if (!artifact) throw Error("Missing approval card");
  await runBlockAct({ ...f.artifactDeps, pubsub: f.pubsub }, f.owner.id, f.org.id, artifact.id, "dismiss");
  expect((await prefs()).stats.dismissed).toBe(1);
  expect((await prefs()).items).toHaveLength(0);
});

test("agents racing for a lead share one claim and daily allowance, snoozing wakes only once", async () => {
  f = await setup();
  const hand = await ensureRightHand(f.db, f.org.id);
  if (!hand) throw Error("Missing Doug");
  await updateProactivity(f.db, f.owner.id, f.org.id, { ...anytime, dailyLimit: 1 });
  const a = await on(),
    b = await on(hand);
  const results = await Promise.all([claim(a, signal("same")), claim(b, signal("same"), hand)]);
  expect(results.map((x) => x.kind).sort()).toEqual(["post", "quiet"]);
  expect((await claim(a, signal("another"))).kind).toBe("quiet");
  const list = await prefs();
  expect(list.items.map((x) => x.status).sort()).toEqual(["digest", "open"]);
  expect(list.stats.sent).toBe(1);
  const item = list.items.find((x) => x.status === "open");
  if (!item) throw Error("Missing initiative");
  await actOnInitiative(f.db, f.owner.id, f.org.id, {
    id: item.id,
    action: "snooze",
    until: minutesFromNow(10).toISOString(),
  });
  expect(await remindInitiatives(deps(), minutesFromNow(9))).toBe(0);
  expect(await remindInitiatives(deps(), minutesFromNow(11))).toBe(1);
  expect(await remindInitiatives(deps(), minutesFromNow(12))).toBe(0);
  expect((await prefs()).stats.snoozed).toBe(1);
  const digest = await planInitiatives(f.db, {
    orgId: f.org.id,
    userId: f.owner.id,
    agentId: hand,
    role: "",
    settings: await proactiveSettings(f.db, f.org.id, f.owner.id),
    signals: [signal("same")],
    opening: true,
    now: new Date(),
  });
  expect(digest.picks).toHaveLength(0);
  expect(digest.digest).toHaveLength(1);
  const opening = (privateWake: boolean) =>
    f.db.transaction((tx) =>
      claimInitiative(tx, {
        orgId: f.org.id,
        agentId: hand,
        runId: crypto.randomUUID(),
        brief: b,
        privateWake,
        event: { type: "ronda.changes", opening: true, proactive: digest },
        text: privateWake ? "PRIVATE" : "Resumo",
        now: new Date(),
      }),
    );
  expect(await opening(true)).toEqual({ kind: "post" });
  expect(JSON.stringify(await prefs())).not.toContain("PRIVATE");
  expect(await opening(false)).toEqual({ kind: "post" });
  expect(await opening(false)).toEqual({ kind: "quiet" });
  expect((await prefs()).stats.sent).toBe(1);
});

test("closed work and a scope revoked mid-run cannot produce a notification", async () => {
  f = await setup();
  const brief = await on();
  const task = await createIssue(deps(), actor(), f.org.id, { title: "Confirmar envio" });
  const first = { ...signal("task"), taskId: task.id, source: "tasks" as const };
  await updateProactivity(f.db, f.owner.id, f.org.id, { ...anytime, sources: ["tasks"] });
  expect((await claim(brief, first)).kind).toBe("post");
  expect((await claim(brief, signal("new-mail"))).kind).toBe("quiet");
  expect((await prefs()).items).toHaveLength(1);
  await updateIssue(deps(), actor(), f.org.id, task.id, { status: "done" });
  expect((await prefs()).items).toHaveLength(0);
  expect((await claim(brief, { ...first, key: "after" })).kind).toBe("quiet");
  await updateProactivity(f.db, f.owner.id, f.org.id, { enabled: false });
  const slot = await fire(f, brief.routineId, minutesFromNow(-1), "schedule");
  expect(slot.status).toBe("skipped");
  expect(slot.agentRunId).toBeNull();
});

test("feedback is local to the person, specialist and subject, with reset and an explicit digest override", async () => {
  f = await setup();
  const brief = await on();
  const orgId = f.org.id,
    userId = f.owner.id;
  await updateProactivity(f.db, userId, orgId, anytime);
  const plan = async () =>
    planInitiatives(f.db, {
      orgId,
      userId,
      agentId: f.agent.id,
      role: "Sales",
      now: new Date(),
      settings: await proactiveSettings(f.db, orgId, userId),
      signals: [signal("new")],
      opening: false,
    });
  for (const key of ["a", "b", "c"]) {
    const result = await claim(brief, signal(key));
    if (result.kind !== "post" || !result.id) throw Error("Missing initiative");
    await actOnInitiative(f.db, userId, orgId, { id: result.id, action: "dismiss" });
  }
  expect((await plan()).picks[0]?.digestOnly).toBe(true);
  await updateProactivity(f.db, userId, orgId, { resetLearning: true });
  expect((await plan()).picks[0]?.digestOnly).toBe(false);
  await updateProactivity(f.db, userId, orgId, {
    topics: { ...DEFAULT_PROACTIVITY.topics, replies: "digest" },
    learning: false,
  });
  expect((await plan()).picks[0]?.digestOnly).toBe(true);
});

test("quiet hours wrap midnight, and repeated snoozes change only that time window", () => {
  const p = { ...DEFAULT_PROACTIVITY, startHour: 21, endHour: 6 };
  expect([20, 21, 0, 5, 6].map((h) => inProactiveWindow(p, h))).toEqual([false, true, true, true, false]);
  const history = Array.from({ length: 3 }, () => ({
    topic: "next" as const,
    hour: 11,
    status: "open",
    snoozed: true,
    ignored: false,
  }));
  expect(relevance(history, "next", 10).digest).toBe(true);
  expect(relevance(history, "next", 15).digest).toBe(false);
  expect(relevance(history, "ideas", 11).score).toBe(0);
});

test("linked checks keep private instructions, pause without consuming retries and close after evidence", async () => {
  f = await setup();
  const brief = await on();
  const orgId = f.org.id,
    userId = f.owner.id;
  await updateProactivity(f.db, userId, orgId, anytime);
  const result = await claim(brief, signal("dependency"));
  if (result.kind !== "post" || !result.id) throw Error("Missing initiative");
  const id = result.id;
  const edits = [{ key: "signed", at: minutesFromNow(5).toISOString(), verify: "PRIVATE verify signature" }];
  const patch = amendChecks([], edits, new Date());
  await linkChecks(f.db, orgId, brief.routineId, [], patch, edits, id);
  expect(patch.checks?.[0]?.initiativeId).toBe(id);
  expect(JSON.stringify(await prefs())).not.toContain("PRIVATE");
  const review = async () =>
    reviewChecks(
      patch.checks,
      minutesFromNow(10),
      "",
      await checkStates(f.db, orgId, brief.routineId, userId, patch.checks, minutesFromNow(10)),
    );
  await actOnInitiative(f.db, userId, orgId, { id, action: "pause" });
  const paused = await review();
  expect(paused.checks[0]?.attempts).toBe(0);
  expect(paused.text).toBe("");
  await actOnInitiative(f.db, userId, orgId, { id, action: "resume" });
  expect((await review()).due).toEqual(["signed"]);
  const done = [{ key: "signed", resolved: "Signed at noon" }];
  await linkChecks(f.db, orgId, brief.routineId, patch.checks, amendChecks(patch.checks, done, new Date()), done);
  expect((await prefs()).items).toHaveLength(0);
  expect((await review()).checks).toEqual([]);
});

test("meeting quiet time, explicit urgency and stale plans are checked again at delivery", async () => {
  f = await setup();
  const brief = await on();
  const orgId = f.org.id,
    userId = f.owner.id;
  await updateProactivity(f.db, userId, orgId, anytime);
  const now = new Date();
  await createCalendarEvent(deps(), userId, orgId, {
    title: "Review",
    start: minutesFromNow(-15).toISOString(),
    end: minutesFromNow(30).toISOString(),
    participants: [],
  });
  expect((await claim(brief, { ...signal("soft"), urgent: true })).kind).toBe("quiet");
  await updateProactivity(f.db, userId, orgId, { allowUrgent: true });
  expect((await claim(brief, { ...signal("hard"), urgent: true })).kind).toBe("post");
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 13));
  const day = at.toISOString().slice(0, 10);
  const task = await createAgendaTask(deps(), userId, orgId, { title: "Ship", day, at: at.toISOString() });
  const conflict = {
    ...signal("conflict"),
    topic: "conflicts" as const,
    source: "calendar" as const,
    taskId: task.id,
    planAt: at.toISOString(),
    urgent: true,
  };
  expect((await claim(brief, conflict)).kind).toBe("post");
  await planTasks(deps(), userId, orgId, [{ issueId: task.id, day, at: new Date(+at + 3600000).toISOString() }]);
  expect((await prefs()).items.some((x) => x.topic === "conflicts")).toBe(false);
  expect((await claim(brief, { ...conflict, key: "old-plan" })).kind).toBe("quiet");
});

test("a revoked Drive file disappears from the digest, snooze and delivery, without exposing internal references", async () => {
  f = await setup();
  const brief = await on(),
    orgId = f.org.id,
    userId = f.owner.id;
  await updateProactivity(f.db, userId, orgId, anytime);
  const [file] = await f.db
    .insert(schema.artifacts)
    .values({
      orgId,
      kind: "file",
      title: "Draft",
      share: "everyone",
      createdByType: "person",
      createdById: userId,
      updatedByType: "person",
      updatedById: userId,
    })
    .returning();
  if (!file) throw Error("Missing file");
  const s = {
    ...signal("drive"),
    source: "drive" as const,
    sourceRef: { kind: "drive" as const, id: file.id, stamp: sourceStamp(file.currentVersion, file.title) },
  };
  const sent = await claim(brief, s);
  if (sent.kind !== "post" || !sent.id) throw Error("Missing initiative");
  expect(JSON.stringify(await prefs())).not.toContain("sourceRef");
  await actOnInitiative(f.db, userId, orgId, { id: sent.id, action: "snooze", until: minutesFromNow(1).toISOString() });
  await f.db.update(schema.artifacts).set({ share: "people" }).where(eq(schema.artifacts.id, file.id));
  expect((await prefs()).items).toHaveLength(0);
  expect(await remindInitiatives(deps(), minutesFromNow(2))).toBe(0);
  expect((await claim(brief, { ...s, key: "revoked" })).kind).toBe("quiet");
});

test("a live specialist with the same first choice gets priority over a generalist", async () => {
  f = await setup();
  const hand = await ensureRightHand(f.db, f.org.id);
  if (!hand) throw Error("Missing Doug");
  const specialist = await on(),
    generalist = await on(hand);
  const userId = f.owner.id,
    orgId = f.org.id;
  await updateProactivity(f.db, userId, orgId, anytime);
  const plan = async (agentId: string, role: string) =>
    planInitiatives(f.db, {
      orgId,
      userId,
      agentId,
      role,
      signals: [signal("shared-lead")],
      settings: await proactiveSettings(f.db, orgId, userId),
      now: new Date(),
      opening: false,
    });
  const proactive = await plan(f.agent.id, "Sales");
  await f.db.insert(schema.routineRuns).values({
    orgId,
    routineId: specialist.routineId,
    trigger: "schedule",
    status: "started",
    at: new Date(),
    event: { type: "ronda.changes", proactive },
  });
  const pick = (await plan(hand, "Assistant")).picks[0];
  if (!pick) throw Error("Missing lead");
  expect((await claim(generalist, pick, hand)).kind).toBe("quiet");
  expect((await claim(specialist, signal("shared-lead"))).kind).toBe("post");
  expect((await prefs()).items[0]?.agentId).toBe(f.agent.id);
});

test("the two calendar detectors share a single read and silence a live meeting before the cache syncs", async () => {
  f = await setup();
  const brief = await on();
  const orgId = f.org.id,
    userId = f.owner.id;
  await updateProactivity(f.db, userId, orgId, anytime);
  const routine = await routineRow(f, brief.routineId);
  const [run] = await f.db
    .insert(schema.routineRuns)
    .values({ orgId, routineId: routine.id, trigger: "schedule", status: "starting", at: new Date() })
    .returning();
  if (!run) throw Error("No run");
  let reads = 0;
  const result = await rondaGate(
    {
      db: f.db,
      googleCalendar: async () => {
        reads++;
        return {
          connected: true,
          events: [
            { title: "Live", startAt: minutesFromNow(-15).toISOString(), endAt: minutesFromNow(10).toISOString() },
            { title: "Next", startAt: minutesFromNow(30).toISOString(), endAt: minutesFromNow(45).toISOString() },
          ],
        };
      },
    },
    { routine, run, agent: f.agent, personId: userId },
  );
  expect(reads).toBe(1);
  if ("skip" in result) throw Error("No upcoming meeting");
  expect(result.event.text).toContain("Pre-meeting briefing");
  const decision = await f.db.transaction((tx) =>
    claimInitiative(tx, {
      orgId,
      agentId: f.agent.id,
      runId: crypto.randomUUID(),
      brief,
      event: result.event,
      text: "Next meeting",
      now: new Date(),
    }),
  );
  expect(decision.kind).toBe("quiet");
  expect((await prefs()).stats.sent).toBe(0);
});

test("remindInitiatives claims and notifies a batch in constant SQL and skips locked rows under concurrency", async () => {
  f = await setup();
  await updateProactivity(f.db, f.owner.id, f.org.id, anytime);
  const brief = await on();
  const dueAt = minutesFromNow(-5);
  const future = minutesFromNow(60);
  for (let i = 0; i < 20; i++) {
    await f.db.execute(sql`
      insert into proactive_initiatives
        (id, org_id, user_id, agent_id, routine_id, run_id, event_key, topic, channel_id, body, status, until_at, sent_at)
      values
        (${Bun.randomUUIDv7()}, ${f.org.id}, ${f.owner.id}, ${f.agent.id}, ${brief.routineId}, gen_random_uuid(),
         ${`batch-${i}`}, 'deadlines', ${brief.deliverTo.channelId}, ${`Reminder ${i}`}, 'snoozed', ${dueAt}, now())`);
  }
  // One expired snoozed row should be reopened silently without producing a notification.
  await f.db.execute(sql`
    insert into proactive_initiatives
      (id, org_id, user_id, agent_id, routine_id, run_id, event_key, topic, channel_id, body, status, until_at, expires_at, sent_at)
    values
      (${Bun.randomUUIDv7()}, ${f.org.id}, ${f.owner.id}, ${f.agent.id}, ${brief.routineId}, gen_random_uuid(),
       'batch-expired', 'deadlines', ${brief.deliverTo.channelId}, 'Expired', 'snoozed', ${dueAt}, ${dueAt}, now())`);
  // One future snoozed row must remain untouched.
  await f.db.execute(sql`
    insert into proactive_initiatives
      (id, org_id, user_id, agent_id, routine_id, run_id, event_key, topic, channel_id, body, status, until_at, sent_at)
    values
      (${Bun.randomUUIDv7()}, ${f.org.id}, ${f.owner.id}, ${f.agent.id}, ${brief.routineId}, gen_random_uuid(),
       'batch-future', 'deadlines', ${brief.deliverTo.channelId}, 'Future', 'snoozed', ${future}, now())`);

  const now = new Date();
  const { result, queries } = await countQueries(() => remindInitiatives({ db: f.db }, now));
  expect(result).toBe(20);
  expect(queries).toBeLessThanOrEqual(4);
  const notifs = await f.db.select().from(schema.notifications);
  expect(notifs).toHaveLength(20);
  // A second tick sees nothing left due (expired was reopened too).
  expect(await remindInitiatives({ db: f.db }, now)).toBe(0);

  // Concurrent ticks on another batch never deliver duplicates.
  for (let i = 0; i < 6; i++) {
    await f.db.execute(sql`
      insert into proactive_initiatives
        (id, org_id, user_id, agent_id, routine_id, run_id, event_key, topic, channel_id, body, status, until_at, sent_at)
      values
        (${Bun.randomUUIDv7()}, ${f.org.id}, ${f.owner.id}, ${f.agent.id}, ${brief.routineId}, gen_random_uuid(),
         ${`race-${i}`}, 'deadlines', ${brief.deliverTo.channelId}, ${`Race ${i}`}, 'snoozed', ${dueAt}, now())`);
  }
  const [a, b] = await Promise.all([remindInitiatives({ db: f.db }, now), remindInitiatives({ db: f.db }, now)]);
  expect(a + b).toBe(6);
  expect(await f.db.select().from(schema.notifications)).toHaveLength(26);
});
