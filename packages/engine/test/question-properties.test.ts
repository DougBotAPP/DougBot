import { afterEach, beforeEach, expect, test } from "bun:test";
import { type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { announceChannelLeavers, cancelRun, createChannel, createOrganization, setMemberRoles } from "../src";
import { ConflictError, ForbiddenError } from "../src/errors";
import {
  answerQuestion,
  createAskUserToolSource,
  dismissQuestion,
  expireQuestions,
  NOT_A_QUESTION,
  QUESTION_MAX_CHARS,
  questionTooLong,
  questionView,
  releaseQuestionsOf,
  resolveStaleQuestionNotifications,
  syncQuestionMessage,
  withdrawQuestion,
} from "../src/questions";
import { explainQuery } from "./explain-query";
import { addMember, type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";
import { waitForWriter } from "./wait-for-writer";

let f: Fixture;
beforeEach(async () => {
  f = await setup();
});
afterEach(() => f.close());

test("26b0cf65d8 781dd5d5bd: a card has a question or distinct choices, and never silently truncates", async () => {
  const ctx = await runContext(f);
  const [tool] = await createAskUserToolSource({ conductJudges: false }).tools(ctx);
  if (!tool) throw new Error("Missing ask_user");
  for (const mark of ["", ".", ";", "?", "？", "؟", "¿"]) {
    for (const choices of [[], ["A", " A "], [" A", "B ", "A"], ["A", " B", "C", "D"]]) {
      const question = `Qual endereço de entrega${mark}`;
      const out = await tool.execute({ question, choices }, ctx);
      const distinct = [...new Set(choices.map((c) => c.trim()))];
      if (["", ".", ";"].includes(mark) && distinct.length < 2) {
        expect(out).toEqual({ content: NOT_A_QUESTION, isError: true });
      } else {
        expect(out.waitForAnswer).toEqual({
          text: question,
          choices: distinct.length > 1 ? distinct : null,
          requestedForUserId: null,
        });
      }
    }
  }
  for (const punctuation of ["?", "？", "؟"]) {
    for (const n of [QUESTION_MAX_CHARS - 1, QUESTION_MAX_CHARS, QUESTION_MAX_CHARS + 1]) {
      const question = "🚀".padEnd(n - 1, "x") + punctuation;
      const out = await tool.execute({ question }, ctx);
      if (n > QUESTION_MAX_CHARS) expect(out).toEqual({ content: questionTooLong(n), isError: true });
      else expect(out.waitForAnswer?.text).toBe(question);
    }
  }
});

test("af19b06870 6539c11541 e2d0396854 068a9a1103: only the addressee closes a card, with one timestamp and one wakeup", async () => {
  const ctx = await runContext(f);
  const { db, orgId, runId, agentId, channelId } = ctx;
  const other = await addMember(f.db, orgId, "member");
  await db.insert(schema.channelMembers).values({ orgId, channelId, userId: other.id });
  for (const target of [null, f.owner.id]) {
    for (const skip of [true, false]) {
      const [row] = await db
        .insert(schema.agentQuestions)
        .values({
          orgId,
          runId,
          agentId,
          channelId,
          requestedForUserId: target,
          toolUseId: crypto.randomUUID(),
          text: "Qual endereço?",
          choices: ["A", "B"],
          expiresAt: new Date(Date.now() + 60_000),
        })
        .returning();
      if (!row) throw new Error("Missing question");
      const deps = { db: f.db };
      const answer = (id: string) => answerQuestion(deps, id, orgId, row.id, { choice: "A", text: "  amanhã  " });
      const dismiss = (id: string) => dismissQuestion(deps, id, orgId, row.id);
      if (target) {
        await expect(answer(other.id)).rejects.toBeInstanceOf(ForbiddenError);
        await expect(dismiss(other.id)).rejects.toBeInstanceOf(ForbiddenError);
      }
      const actor = target ?? other.id;
      const race = await Promise.allSettled(Array.from({ length: 4 }, () => (skip ? dismiss : answer)(actor)));
      const winners = race.filter((x) => x.status === "fulfilled");
      expect(winners).toHaveLength(1);
      for (const x of race) if (x.status === "rejected") expect(x.reason).toBeInstanceOf(ConflictError);
      expect(await withdrawQuestion(deps, agentId, row.id)).toBeNull();
      const [closed] = await db.select().from(schema.agentQuestions).where(eq(schema.agentQuestions.id, row.id));
      if (!closed) throw new Error("Lost question");
      expect(closed.answeredAt).toBeInstanceOf(Date);
      expect(closed.status).toBe(skip ? "dismissed" : "answered");
      expect(closed.answer).toBe(skip ? null : "A (amanhã)");
      expect(closed.answeredByUserId).toBe(actor);
      expect(winners[0]?.value).toEqual(questionView(closed));
      expect(questionView(closed).answeredAt).toBe(closed.answeredAt?.toISOString() ?? null);
      const jobs = await db
        .select()
        .from(schema.outbox)
        .where(eq(schema.outbox.dedupeKey, `agent_run.execute:${runId}:question:${row.id}`));
      expect(jobs).toHaveLength(1);
    }
  }
});

const { agentQuestions, messages, notifications, outbox } = schema;
const cutoff = new Date("2026-04-04T12:00:00Z");
async function cards(size: number, rooms?: string[]) {
  const { db, agentId, channelId, runId, orgId } = await runContext(f);
  const rows = Array.from({ length: size }, (_, i) => ({
    id: crypto.randomUUID(),
    orgId,
    agentId,
    channelId: rooms?.[i % rooms.length] ?? channelId,
    runId,
    toolUseId: String(i),
    text: `Escolha ${i}?`,
    choices: i % 2 ? ["um", "dois"] : null,
    messageId: i % 4 ? crypto.randomUUID() : null,
    expiresAt: new Date(cutoff.getTime() - 1),
  }));
  await db.insert(messages).values(
    rows.flatMap((r) =>
      r.messageId
        ? [
            {
              id: r.messageId,
              orgId,
              channelId: r.channelId,
              authorType: "agent" as const,
              authorAgentId: agentId,
              body: r.text,
              meta: { why: r.id, questionId: r.id, question: { id: r.id, status: "open", extra: "keep" } },
            },
          ]
        : [],
    ),
  );
  return rows;
}
const notice = (q: { orgId: string; id: string }, userId = f.owner.id) => ({
  id: crypto.randomUUID(),
  orgId: q.orgId,
  userId,
  kind: "agent_question",
  waiting: true,
  groupKey: `agent_question:${q.id}`,
  source: { questionId: q.id },
});
function watch(userId = f.owner.id) {
  const events: RealtimeEvent[] = [];
  f.pubsub.subscribe(userTopic(f.org.id, userId), (e) => events.push(e));
  return events;
}
const removed = (events: RealtimeEvent[]) =>
  events.flatMap((e) => (e.type === "notification.removed" ? [e.id] : [])).sort();

test("b0d79963b5 a sweep closes only notifications of closed questions in the same workspace, once per person", async () => {
  const { db, org, owner } = f;
  const peer = await addMember(db, org.id, "member");
  const { organization: other } = await createOrganization(db, owner.id, { name: "Other" });
  const people = [owner.id, peer.id];
  const heard = people.map(watch);
  const statuses = ["open", "answered", "expired", "canceled", "dismissed"] as const;
  const rows = (await cards(40)).map((r, i) => ({ ...r, status: statuses[i % statuses.length] ?? "open" }));
  await db.insert(agentQuestions).values(rows);
  const live = rows.flatMap((r) => people.map((user) => ({ ...notice(r, user), close: r.status !== "open" })));
  const controls = rows.flatMap((r) => [
    { ...notice(r), kind: "mention", readAt: cutoff },
    { ...notice(r), groupKey: `agent_question:${r.id}x` },
    { ...notice(r), orgId: other.id },
    { ...notice(r), doneAt: cutoff },
  ]);
  await db.insert(notifications).values([...live.map(({ close, ...n }) => n), ...controls]);
  const { result, queries } = await countQueries(() => resolveStaleQuestionNotifications(f));
  expect(result).toBe(rows.filter((r) => r.status !== "open").length);
  expect(await resolveStaleQuestionNotifications(f)).toBe(0);
  const saved = new Map((await db.select().from(notifications)).map((n) => [n.id, n]));
  for (const n of controls) expect(saved.get(n.id)?.doneAt).toEqual("doneAt" in n ? n.doneAt : null);
  for (const n of live) expect(Boolean(saved.get(n.id)?.doneAt)).toBe(n.close);
  for (const [i, events] of heard.entries()) {
    expect(removed(events)).toEqual(
      live
        .filter((n) => n.userId === people[i] && n.close)
        .map((n) => n.id)
        .sort(),
    );
    expect(events.filter((e) => e.type === "notification.counts")).toHaveLength(1);
  }
  expect(queries).toBeLessThanOrEqual(2);
});

test("questions close at the exact deadline, including cards without a message", async () => {
  const rows = (await cards(6)).map((r, i) => ({ ...r, expiresAt: new Date(cutoff.getTime() + (i % 3) - 1) }));
  await f.db.insert(agentQuestions).values(rows);
  expect(await expireQuestions(f, cutoff)).toBe(4);
  expect(await expireQuestions(f, cutoff)).toBe(0);
  expect(await expireQuestions(f, new Date(cutoff.getTime() + 1))).toBe(2);
});

test("b0d79963b5 af19b06870 expiration synchronizes each card, wakeup, channel and inbox exactly once", async () => {
  const rows = await cards(65);
  const { db } = f;
  await db.insert(agentQuestions).values(rows);
  const notices = rows.map((r) => notice(r));
  await db.insert(notifications).values(notices);
  const heard = watch(),
    channel = f.listen(f.general.id);
  const { queries, result } = await countQueries(() => expireQuestions(f, cutoff));
  expect(result).toBe(rows.length);
  expect(await expireQuestions(f, cutoff)).toBe(0);
  const jobs = (await db.select().from(outbox)).filter((j) => j.dedupeKey?.includes(":question:"));
  expect(jobs.map((j) => j.dedupeKey).sort()).toEqual(
    rows.map((r) => `agent_run.execute:${r.runId}:question:${r.id}`).sort(),
  );
  expect(
    jobs.every((j) => j.kind === "agent_run.execute" && j.maxAttempts === 4 && j.payload.runId === rows[0]?.runId),
  ).toBe(true);
  const saved = new Map((await db.select().from(messages)).map((m) => [m.id, m.meta]));
  const events = channel.flatMap((e) => (e.type === "question.answered" ? [e.question] : []));
  expect(events).toHaveLength(rows.length);
  for (const q of await db.select().from(agentQuestions)) {
    expect(q.status).toBe("expired");
    const view = questionView(q);
    expect(events).toContainEqual(view);
    if (q.messageId)
      expect(saved.get(q.messageId)).toEqual({ why: q.id, questionId: q.id, question: { ...view, extra: "keep" } });
  }
  expect(removed(heard)).toEqual(notices.map((n) => n.id).sort());
  expect(heard.filter((e) => e.type === "notification.counts")).toHaveLength(1);
  expect(queries).toBeLessThanOrEqual(7);
});

test("b0d79963b5 stopping a run closes all its questions without waking the run", async () => {
  const rows = await cards(8);
  const { db } = f;
  await db.insert(agentQuestions).values(rows);
  const notices = rows.map((r) => notice(r));
  await db.insert(notifications).values(notices);
  const events = watch();
  await cancelRun(f, f.owner.id, f.org.id, rows[0]?.runId ?? "");
  expect((await db.select().from(agentQuestions)).every((r) => r.status === "canceled")).toBe(true);
  expect((await db.select().from(outbox)).some((j) => j.dedupeKey?.includes(":question:"))).toBe(false);
  expect(removed(events)).toEqual(notices.map((n) => n.id).sort());
  expect(events.filter((e) => e.type === "notification.counts")).toHaveLength(1);
});

test("018b630f37 b359640bd6 after demotion only unreadable rooms lose an addressee, then leaving releases the rest", async () => {
  const { db, org, owner, general } = f;
  const member = await addMember(db, org.id, "admin");
  await db.insert(schema.channelMembers).values({ orgId: org.id, channelId: general.id, userId: member.id });
  const rooms = [general.id];
  for (let i = 0; i < 3; i++) rooms.push((await createChannel(db, owner.id, org.id, { name: `room-${i}` })).id);
  const rows = (await cards(16, rooms)).map((r, i) => ({
    ...r,
    status: i < 12 ? ("open" as const) : ("answered" as const),
    requestedForUserId: i < 8 || i >= 12 ? member.id : owner.id,
  }));
  await db.insert(agentQuestions).values(rows);
  const check = async (left: boolean) => {
    const byId = new Map((await db.select().from(agentQuestions)).map((q) => [q.id, q]));
    for (const row of rows) {
      const release =
        row.status === "open" && row.requestedForUserId === member.id && (left || row.channelId !== general.id);
      expect(byId.get(row.id)?.requestedForUserId).toBe(release ? null : row.requestedForUserId);
    }
  };
  await setMemberRoles(db, owner.id, org.id, member.id, [], { pubsub: f.pubsub });
  await check(false);
  await releaseQuestionsOf(f, org.id, member.id, general.id);
  await check(true);
});

test("an idle sweep skips unrelated inbox and closed question history", async () => {
  const { db, org, owner } = f;
  const { runId, agentId, channelId } = await runContext(f);
  await db.execute(sql`insert into notifications (id,org_id,user_id,kind,group_key)
    select gen_random_uuid(), ${org.id}, ${owner.id}, 'dm', i::text from generate_series(1,8192) i`);
  await db.execute(sql`insert into agent_questions(id,org_id,agent_id,channel_id,run_id,tool_use_id,text,expires_at,status)
    select gen_random_uuid(),${org.id},${agentId},${channelId},${runId},i::text,'?',now(),'expired' from generate_series(1,8192) i`);
  await db.insert(notifications).values(notice({ orgId: org.id, id: crypto.randomUUID() }));
  await db.execute(sql`analyze notifications`);
  await db.execute(sql`analyze agent_questions`);
  const plan = await explainQuery(db, '"notifications"', () => resolveStaleQuestionNotifications(f));
  expect(plan.join("\n")).not.toMatch(/Rows Removed by Filter: \d{3,}|Seq Scan on agent_questions.*actual rows=\d{3,}/);
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "a concurrent close wins without a second removal or a phantom sweep count",
  async () => {
    const { db } = f;
    for (const commit of [true, false]) {
      const [q] = await db
        .insert(agentQuestions)
        .values((await cards(2)).map((r) => ({ ...r, status: "canceled" as const })))
        .returning();
      if (!q) throw new Error("Missing question");
      const n = notice(q);
      await db.insert(notifications).values(n);
      const heard = watch();
      let sweep: Promise<number> | undefined;
      const abort = new Error("rollback");
      await db
        .transaction(async (tx) => {
          await tx.update(notifications).set({ doneAt: cutoff }).where(eq(notifications.id, n.id));
          sweep = resolveStaleQuestionNotifications(f);
          await waitForWriter(tx);
          if (!commit) throw abort;
        })
        .catch((e) => {
          if (e !== abort) throw e;
        });
      expect(await sweep).toBe(commit ? 0 : 1);
      expect(removed(heard)).toEqual(commit ? [] : [n.id]);
    }
  },
  30000,
);

test("068a9a1103 a withdrawn card keeps its marker across resyncs and later attempts wake nobody", async () => {
  const { db } = f;
  const rows = await db
    .insert(agentQuestions)
    .values(await cards(5))
    .returning();
  const events = f.listen(f.general.id);
  for (const q of rows) {
    const row = await withdrawQuestion(f, q.agentId, q.id);
    if (!row) throw new Error("Missing withdrawal");
    await syncQuestionMessage(db, row);
    expect(await withdrawQuestion(f, q.agentId, q.id)).toBeNull();
    if (q.messageId) {
      const [m] = await db.select().from(messages).where(eq(messages.id, q.messageId));
      expect(m?.meta.question).toMatchObject({ withdrawn: true, status: "answered", id: q.id, extra: "keep" });
    }
  }
  expect(events.flatMap((e) => (e.type === "question.answered" ? [e.question] : []))).toEqual(
    rows.map((q) => ({ ...questionView(q), status: "answered", withdrawn: true })),
  );
  expect((await db.select().from(outbox)).filter((j) => j.dedupeKey?.includes(":question:"))).toHaveLength(rows.length);
});

test("a failed resume insert rolls back every expiration and card, even across a job batch boundary", async () => {
  const { db } = f;
  const rows = await cards(1001);
  await db.insert(agentQuestions).values(rows);
  const channel = f.listen(f.general.id);
  // Sequences advance even if the statement rolls back. Force failure on the first job of the second insert.
  await db.execute(sql`create sequence resume_number`);
  await db.execute(
    sql`alter table outbox add constraint no_resume check (dedupe_key not like '%:question:%' or nextval('resume_number') <= 1000)`,
  );
  await expect(expireQuestions(f, cutoff)).rejects.toThrow();
  expect((await db.select().from(outbox)).some((j) => j.dedupeKey?.includes(":question:"))).toBe(false);
  expect((await db.select().from(agentQuestions)).every((r) => r.status === "open")).toBe(true);
  expect(
    (await db.select().from(messages))
      .filter((m) => m.meta.questionId)
      .every((m) => (m.meta.question as { status: string }).status === "open"),
  ).toBe(true);
  expect(channel).toEqual([]);
  await db.execute(sql`alter table outbox drop constraint no_resume`);
  const result = await countQueries(() => expireQuestions(f, cutoff));
  expect(result.result).toBe(rows.length);
  expect((await db.select().from(outbox)).filter((j) => j.dedupeKey?.includes(":question:"))).toHaveLength(rows.length);
  expect(result.queries).toBeLessThanOrEqual(7);
}, 30000);

test("b359640bd6 a released card only reaches a requester who still reads the room, in either departure order", async () => {
  const { db, org, owner, agent } = f;
  const orgId = org.id,
    agentId = agent.id;
  const a = await addMember(db, orgId, "member", "bia"),
    b = await addMember(db, orgId, "member", "rui");
  const deliveries = [];
  for (const [i, requester] of [owner, a, b, b].entries()) {
    const { id: channelId } = await createChannel(db, owner.id, orgId, { name: `handoff-${i}`, visibility: "private" });
    const triggerMessageId = crypto.randomUUID(),
      runId = crypto.randomUUID(),
      id = crypto.randomUUID();
    await db.insert(messages).values({
      id: triggerMessageId,
      orgId,
      channelId,
      authorType: "person",
      authorUserId: requester.id,
      body: "check",
    });
    await db.insert(schema.agentRuns).values({
      id: runId,
      orgId,
      agentId,
      channelId,
      threadRootId: triggerMessageId,
      triggerMessageId,
      trigger: "mention",
      hop: 1,
    });
    await db.insert(agentQuestions).values({
      id,
      orgId,
      agentId,
      channelId,
      runId,
      requestedForUserId: a.id,
      toolUseId: "ask",
      text: "Ready?",
      expiresAt: new Date(Date.now() + 60_000),
    });
    const events = watch(requester.id);
    await announceChannelLeavers(
      f,
      orgId,
      (i === 3 ? [b, a] : [a, b]).map((p) => ({ channelId, userId: p.id })),
    );
    const [q] = await db.select().from(agentQuestions).where(eq(agentQuestions.id, id));
    expect(q?.requestedForUserId).toBeNull();
    expect(q?.status).toBe("open");
    const notices = await db
      .select()
      .from(notifications)
      .where(eq(notifications.groupKey, `agent_question:${id}`));
    deliveries.push([notices.map((n) => n.userId), events.filter((e) => e.type === "notification.upserted").length]);
  }
  expect(deliveries).toEqual([
    [[owner.id], 1],
    [[], 0],
    [[], 0],
    [[], 0],
  ]);
  expect((await db.select().from(outbox)).some((j) => j.dedupeKey?.includes(":question:"))).toBe(false);
});

test("releasing a sparse set of pairs updates only their open cards, including messages with unrelated metadata", async () => {
  const { org, db, owner } = f;
  const users = [(await addMember(db, org.id, "member", "bia")).id, (await addMember(db, org.id, "member", "rui")).id];
  const rooms = [f.general.id, (await createChannel(db, owner.id, org.id, { name: "other" })).id];
  const rows = (await cards(16, rooms)).map((r, i) => ({
    ...r,
    requestedForUserId: users[(i >> 1) & 1] ?? "",
    status: i & 4 ? ("answered" as const) : ("open" as const),
  }));
  await db.insert(agentQuestions).values(rows);
  const pairs = users.map((userId, i) => ({ userId, channelId: rooms[i] ?? "" }));
  await announceChannelLeavers(f, org.id, pairs);
  const saved = new Map((await db.select().from(agentQuestions)).map((q) => [q.id, q]));
  const meta = new Map((await db.select().from(messages)).map((m) => [m.id, m.meta]));
  for (const r of rows) {
    const release =
      r.status === "open" && pairs.some((p) => p.userId === r.requestedForUserId && p.channelId === r.channelId);
    const q = saved.get(r.id);
    if (!q) throw new Error("Missing card");
    expect(q.requestedForUserId).toBe(release ? null : r.requestedForUserId);
    expect(q.status).toBe(r.status);
    if (r.messageId)
      expect(meta.get(r.messageId)).toEqual({
        why: r.id,
        questionId: r.id,
        question: release ? { ...questionView(q), extra: "keep" } : { id: r.id, status: "open", extra: "keep" },
      });
  }
  expect((await db.select().from(outbox)).some((j) => j.dedupeKey?.includes(":question:"))).toBe(false);
});
