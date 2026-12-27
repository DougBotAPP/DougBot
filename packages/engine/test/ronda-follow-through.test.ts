import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  createBoard,
  createCalendarEvent,
  createCard,
  createIssue,
  drainOutbox,
  ensureRightHand,
  RIGHT_HAND,
  rondaChanges,
  rondaGate,
  setRonda,
  updateProactivity,
} from "../src";
import { amendChecks, reviewChecks } from "../src/ronda-checks";
import { addMember, type Fixture, setup } from "./fixtures";
import { giveMail, gmailAccount, imapAccount, mailSetup } from "./mail-fixtures";
import { fire, minutesFromNow, routineRow, routineRunRow } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});
const deps = () => ({ db: f.db, pubsub: f.pubsub });
const actor = () => ({ type: "person" as const, userId: f.owner.id });
const hour = 3600000;
const input = () => ({ orgId: f.org.id, personId: f.owner.id, agentId: f.agent.id, since: minutesFromNow(-60) });
async function hourly(level: "active" | "autonomous" | "conservative" = "active") {
  const { routineId } = await setRonda(deps(), f.owner.id, f.org.id, f.agent.id, "hourly", "UTC", undefined, {
    scheduledAi: true,
    level,
  });
  if (!routineId) throw Error("missing ronda");
  return routineRow(f, routineId);
}

const check = () => ({
  key: "approval-718",
  verify: "Check the signed agreement for client Aurora in Drive before Friday",
  match: "Aurora-718",
  at: minutesFromNow(120).toISOString(),
});

test("hand_off tracks a dependency silently, new evidence wakes the agent early and a verified resolution retires it", async () => {
  const requests: string[] = [];
  f = await setup({
    handOff: true,
    reply: (req, call) => {
      requests.push(JSON.stringify(req.system));
      if (call === 1) return { chunks: [], toolUses: [{ name: "hand_off", input: { checks: [check()] } }] };
      if (call === 3)
        return {
          chunks: [],
          toolUses: [
            {
              name: "hand_off",
              input: {
                message: "O contrato assinado chegou.",
                checks: [{ key: "approval-718", resolved: "Verified signature in Aurora-718 v2" }],
              },
            },
          ],
        };
      return { chunks: ["Checked."] };
    },
  });
  await updateProactivity(f.db, f.owner.id, f.org.id, { startHour: 0, endHour: 0 });
  const routine = await hourly();
  const first = await fire(f, routine.id, minutesFromNow(-4), "manual");
  await drainOutbox(f.db, f.handlers);
  const saved = await routineRunRow(f, first.id);
  expect(saved.event?.checks).toMatchObject([{ key: "approval-718", attempts: 0 }]);
  expect(saved.messageId).toBeNull();
  const quiet = await fire(f, routine.id, minutesFromNow(-3), "schedule");
  expect(quiet.code).toBe("ronda_nothing");
  const file = {
    orgId: f.org.id,
    kind: "file" as const,
    createdByType: "person",
    createdById: f.owner.id,
    updatedByType: "person",
    updatedById: f.owner.id,
  };
  await f.db.insert(schema.artifacts).values([
    { ...file, title: "Aurora-718.pdf", share: "everyone", currentVersion: 2 },
    { ...file, title: "PRIVATE Aurora-718.pdf", share: "people" },
    { ...file, title: "TEMP Aurora-718.pdf", share: "everyone", expiresAt: minutesFromNow(10) },
  ]);
  const next = await fire(f, routine.id, minutesFromNow(-2), "schedule");
  expect(next.agentRunId).toBeTruthy();
  expect(next.event?.review).toContain("Possible new evidence");
  expect(next.event?.text).not.toContain("PRIVATE");
  expect(next.event?.text).not.toContain("TEMP");
  await drainOutbox(f.db, f.handlers);
  expect(requests[2]).toContain("Aurora-718.pdf");
  expect(requests[2]).toContain("Check the signed agreement");
  const done = await routineRunRow(f, next.id);
  expect(done.event?.checks).toEqual([]);
  expect(done.event?.closed).toMatchObject([{ key: "approval-718" }]);
  expect(done.messageId).toBeTruthy();
  expect((await fire(f, routine.id, minutesFromNow(-1), "schedule")).code).toBe("ronda_nothing");
});

test("a due check needs no incoming message or judge, survives a failed run and backs off after success", async () => {
  f = await setup({
    handOff: true,
    reply: (_req, call) =>
      call === 1
        ? { chunks: [], toolUses: [{ name: "hand_off", input: { checks: [check()] } }] }
        : { chunks: ["Waiting."] },
  });
  const routine = await hourly();
  await fire(f, routine.id, new Date(), "manual");
  await drainOutbox(f.db, f.handlers);
  const judge = { name: "noise", ask: async () => ({ worth: { noul: 0 } }) };
  async function slot(minutes: number, status: string, sources?: string[]) {
    const now = minutesFromNow(minutes);
    const [run] = await f.db
      .insert(schema.routineRuns)
      .values({ orgId: f.org.id, routineId: routine.id, at: now, trigger: "schedule", status: "starting" })
      .returning();
    if (!run) throw Error("no slot");
    const result = await rondaGate(
      { db: f.db, now, judge },
      {
        routine: sources ? { ...routine, proactivity: { sources: { sectors: sources } } } : routine,
        run,
        agent: f.agent,
        personId: f.owner.id,
      },
    );
    await f.db.update(schema.routineRuns).set({ status, finishedAt: now }).where(eq(schema.routineRuns.id, run.id));
    return result;
  }
  expect(await slot(60, "skipped")).toMatchObject({ skip: "ronda_nothing" });
  expect(await slot(130, "failed")).toMatchObject({ event: { checks: [{ key: "approval-718", attempts: 1 }] } });
  expect(await slot(140, "silent")).toMatchObject({ event: { checks: [{ attempts: 1 }] } });
  expect(await slot(150, "skipped")).toMatchObject({ skip: "ronda_nothing" });
  expect(await slot(270, "skipped", ["calendar"])).toMatchObject({ skip: "ronda_nothing" });
  expect(await slot(280, "silent")).toMatchObject({ event: { checks: [{ attempts: 2 }] } });
});

test("checks have stable keys, bounded retries, no silent deletion or blind closure", () => {
  const now = new Date();
  const item = check();
  for (const bad of [
    [],
    [item, item],
    [{ ...item, at: "yesterday" }],
    [{ ...item, at: minutesFromNow(-1).toISOString() }],
    [{ key: item.key, resolved: "done" }],
  ]) {
    expect(amendChecks([], bad, now)).toHaveProperty("error");
  }
  const created = amendChecks([], [item, { ...item, key: "second" }], now);
  const updated = amendChecks(created.checks, [{ key: "second", resolved: "Signed and filed" }], now);
  expect(updated.checks).toHaveLength(1);
  let checks = updated.checks;
  for (let n = 1; n <= 4; n++) {
    const reviewed = reviewChecks(checks, new Date(now.getTime() + n * 48 * hour), "");
    expect(reviewed.due.length).toBe(n === 4 ? 0 : 1);
    checks = reviewed.checks;
  }
});

test("Google and visible recurring meetings overlap once, private and adjacent meetings stay out of conflicts", async () => {
  f = await setup();
  const other = await addMember(f.db, f.org.id, "member", "bia");
  const now = new Date();
  const iso = (h: number) => new Date(now.getTime() + h * hour).toISOString();
  for (const [userId, title] of [
    [f.owner.id, "Launch review"],
    [other.id, "Confidential interview"],
  ] as const) {
    await createCalendarEvent(deps(), userId, f.org.id, {
      title,
      start: iso(4 - 168),
      end: iso(5 - 168),
      timezone: "UTC",
      recurrence: "weekly",
      participants: [{ type: "person", id: userId }],
    });
  }
  const query = {
    ...input(),
    now,
    sources: { sectors: ["calendar"] },
    googleCalendar: async () => ({
      connected: true,
      events: [
        { title: "Supplier call", startAt: iso(4.5), endAt: iso(5) },
        { title: "Standup", startAt: iso(5), endAt: iso(6) },
      ],
    }),
  };
  const first = await rondaChanges(f.db, query);
  expect(first.urgent).toBe(true);
  expect(first.text).toContain("30 min overlap");
  expect(first.text).toContain("Launch review");
  expect(first.text).not.toContain("Confidential interview");
  expect(first.text.match(/min overlap/g)).toHaveLength(1);
  const next = await rondaChanges(f.db, {
    ...query,
    since: now,
    lastCompletedAt: now,
    now: new Date(iso(1)),
    previousMeetings: first.meetings,
  });
  expect(next.count).toBe(0);
});

test("an empty alert list cannot consume the morning briefing", async () => {
  f = await setup({
    handOff: true,
    reply: (_req, call) => {
      if (call === 1) return { chunks: [], toolUses: [{ name: "hand_off", input: { alerts: [] } }] };
      if (call === 2)
        return {
          chunks: [],
          toolUses: [{ name: "hand_off", input: { message: "Bom dia. A revisão começa às 10h.", checks: [check()] } }],
        };
      return { chunks: ["Done."] };
    },
  });
  const doug = await ensureRightHand(f.db, f.org.id);
  if (!doug) throw Error("no right hand");
  const { routineId } = await setRonda(deps(), f.owner.id, f.org.id, doug, "hourly", "UTC", undefined, {
    scheduledAi: true,
  });
  const slot = await fire(f, routineId ?? "", minutesFromNow(-1), "schedule");
  await drainOutbox(f.db, f.handlers);
  const delivered = await routineRunRow(f, slot.id);
  expect(delivered.event?.checks).toMatchObject([{ key: "approval-718" }]);
  expect(delivered.messageId).toBeTruthy();
  const [message] = await f.db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, delivered.messageId ?? ""));
  expect(message?.body).toContain("A revisão começa às 10h.");
});

test("the morning revisits an old neglected dependency, its next criterion and relevant memory", async () => {
  f = await setup();
  await ensureRightHand(f.db, f.org.id);
  const [doug] = await f.db.select().from(schema.agents).where(eq(schema.agents.builtin, RIGHT_HAND));
  if (!doug) throw Error("no right hand");
  const task = await createIssue(deps(), actor(), f.org.id, {
    title: "Renew the contract",
    labels: ["blocked"],
    criteria: ["Get legal review"],
    dueDate: minutesFromNow(-15 * 1440)
      .toISOString()
      .slice(0, 10),
  });
  await f.db
    .update(schema.issues)
    .set({ createdAt: minutesFromNow(-20 * 1440), updatedAt: minutesFromNow(-18 * 1440) })
    .where(eq(schema.issues.id, task.id));
  const other = await addMember(f.db, f.org.id, "member", "bia");
  await f.db.insert(schema.contextItems).values(
    [f.owner.id, other.id].map((scopeId) => ({
      orgId: f.org.id,
      agentId: doug.id,
      kind: "open_question" as const,
      scopeType: "person",
      scopeId,
      content: scopeId === other.id ? "Not for this user" : "Missing legal signature",
    })),
  );
  const { routineId } = await setRonda(deps(), f.owner.id, f.org.id, doug.id, "hourly", "UTC", undefined, {
    scheduledAi: true,
  });
  const opening = await fire(f, routineId ?? "", minutesFromNow(-1), "schedule");
  expect(opening.event?.opening).toBe(true);
  expect(opening.event?.text).toContain("Get legal review");
  expect(opening.event?.text).toContain("overdue, blocked, no owner");
  expect(opening.event?.commitments).toContain("Missing legal signature");
  expect(opening.event?.commitments).not.toContain("Not for this user");
});

test("100 hourly windows after a bottleneck begins surface it once, respecting sector, audience and watched boards", async () => {
  f = await setup();
  const other = await addMember(f.db, f.org.id, "member", "bia");
  const board = await createBoard(deps(), actor(), f.org.id, {
    name: "Launch",
    lists: ["Review"],
    audience: { mode: "owner" },
  });
  const listId = board.lists[0]?.id;
  if (!listId) throw Error("no list");
  for (const title of ["Brief", "Artwork"]) await createCard(deps(), actor(), f.org.id, board.id, { title, listId });
  const start = Date.now();
  const stale = new Date(start - 47.5 * hour);
  await f.db
    .update(schema.kanbanCards)
    .set({ createdAt: stale, updatedAt: stale, stageEnteredAt: stale })
    .where(eq(schema.kanbanCards.boardId, board.id));
  const query = {
    ...input(),
    sources: { sectors: ["kanban"] },
    since: new Date(start),
    lastCompletedAt: new Date(start),
    now: new Date(start + hour),
  };
  for (const options of [
    { personId: other.id },
    { sources: { boards: [Bun.randomUUIDv7()] } },
    { sources: { sectors: ["tasks"] } },
  ]) {
    expect((await rondaChanges(f.db, { ...query, ...options })).text).not.toContain("Launch");
  }
  let worthy = 0;
  let completed = new Date(start);
  for (let i = 0; i < 100; i++) {
    const now = new Date(start + (i + 1) * hour);
    const changes = await rondaChanges(f.db, {
      ...query,
      since: new Date(start + i * hour),
      lastCompletedAt: completed,
      now,
    });
    if (changes.count) {
      expect(changes.text).toContain("Board bottleneck");
      worthy++;
      completed = now;
    }
  }
  expect(worthy).toBe(1);
});

test("an expected Gmail reply below the digest cutoff still surfaces for verification", async () => {
  const m = await mailSetup();
  f = m.f;
  const { accountId } = await gmailAccount(m);
  await giveMail(m, accountId, "read");
  m.box.add({ id: "contract", subject: "Aurora-718 assinado", date: minutesFromNow(-24).toISOString() });
  for (let i = 1; i <= 20; i++) {
    m.box.add({ id: `noise-${i}`, subject: `Newsletter ${i}`, date: minutesFromNow(-i).toISOString() });
  }
  const changes = await rondaChanges(f.db, { ...input(), mail: m.deps });
  expect(changes.count).toBe(21);
  expect(changes.text).not.toContain("Aurora-718");
  const review = reviewChecks([{ ...check(), attempts: 0 }], new Date(), changes.evidence ?? "");
  expect(review.hits).toHaveLength(1);
  expect(review.text).toContain("Aurora-718 assinado");
  expect(review.checks).toHaveLength(1);
});

test("watching another person's mailbox by id does not extend access", async () => {
  const m = await mailSetup();
  f = m.f;
  const acc = await imapAccount(m);
  await giveMail(m, acc.id, "read");
  const other = await addMember(f.db, f.org.id, "member", "bia");
  m.box.add({ id: "private", subject: "Private message", date: minutesFromNow(-1).toISOString() });
  const query = { ...input(), mail: m.deps, sources: { mailAccounts: [acc.id] } };
  expect((await rondaChanges(f.db, query)).text).toContain("Private message");
  expect((await rondaChanges(f.db, { ...query, personId: other.id })).text).not.toContain("Private message");
});

test("an autonomous specialist links new evidence to an old task, without waking on an ambiguous reference", async () => {
  f = await setup();
  const routine = await hourly("autonomous");
  for (const title of ["Fulfill PO-7401", "Estimate PO-8830", "Confirm PO-8830"]) {
    const t = await createIssue(deps(), actor(), f.org.id, { title });
    await f.db
      .update(schema.issues)
      .set({ createdAt: minutesFromNow(-4000), updatedAt: minutesFromNow(-4000) })
      .where(eq(schema.issues.id, t.id));
  }
  const mention = async (body: string) =>
    f.db.insert(schema.messages).values({
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "person",
      authorUserId: f.owner.id,
      body,
    });
  await mention("PO-8830 has arrived");
  expect((await fire(f, routine.id, minutesFromNow(-2), "schedule")).code).toBe("ronda_quiet");
  await mention("po-7401 has arrived");
  const second = await fire(f, routine.id, minutesFromNow(-1), "schedule");
  expect(second.agentRunId).toBeTruthy();
  expect(second.event?.text).toContain("Fulfill PO-7401");
  expect(second.event?.text).toContain("po-7401 has arrived");
});

test("urgent work bypasses a negative judge in autonomous mode, while conservative and off retain control", async () => {
  f = await setup();
  await createIssue(deps(), actor(), f.org.id, {
    title: "Critical shipment",
    dueDate: minutesFromNow(-1440).toISOString().slice(0, 10),
  });
  const routine = await hourly("conservative");
  expect((await fire(f, routine.id, minutesFromNow(-3), "schedule")).code).toBe("ronda_quiet");
  await f.db
    .update(schema.routines)
    .set({ proactivity: { level: "off" } })
    .where(eq(schema.routines.id, routine.id));
  expect((await fire(f, routine.id, minutesFromNow(-2), "schedule")).code).toBe("ronda_nothing");
  await hourly("autonomous");
  const slot = await fire(f, routine.id, minutesFromNow(-1), "schedule");
  expect(slot.event?.urgent).toBe(true);
  expect(slot.agentRunId).toBeTruthy();
});
