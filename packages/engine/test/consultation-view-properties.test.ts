import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createAgent, openAgentDm } from "../src";
import { answersAgentsOnly, consultationConversation, consultationNotice, consultationsIn } from "../src/consultations";
import { addMember, everyoneWithout, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});
const id = () => crypto.randomUUID();
const at = (ms: number) => new Date(Date.UTC(2026, 11, 1) + ms);

async function room() {
  f = await setup();
  const { db, general, agent, owner } = f,
    orgId = f.org.id;
  const peer = await createAgent(
    db,
    owner.id,
    orgId,
    { name: "Infra", handle: "infra", credentialId: f.credential.id },
    { model: agent.model },
  );
  const dm = await openAgentDm(db, orgId, agent.id, peer.id);
  const root = id(),
    trigger = id();
  await db
    .insert(schema.messages)
    .values({ id: trigger, orgId, channelId: general.id, authorType: "person", authorUserId: owner.id, body: "check" });
  await db.insert(schema.agentRuns).values({
    id: root,
    orgId,
    agentId: agent.id,
    channelId: general.id,
    threadRootId: trigger,
    triggerMessageId: trigger,
    trigger: "mention",
    hop: 0,
    status: "done",
  });
  const question = (targetRunId: string, ms: number) => ({
    orgId,
    askerRunId: root,
    askerAgentId: agent.id,
    targetAgentId: peer.id,
    channelId: dm.id,
    targetRunId,
    id: id(),
    messageId: id(),
    waitId: id(),
    question: "Check",
    chain: [agent.id],
    createdAt: at(ms),
    expiresAt: at(60000),
  });
  const target = (q: ReturnType<typeof question>) => ({
    id: q.targetRunId,
    orgId,
    agentId: peer.id,
    channelId: dm.id,
    threadRootId: q.messageId,
    triggerMessageId: q.messageId,
    trigger: "dm" as const,
    hop: 1,
    status: "queued" as const,
    createdAt: q.createdAt,
  });
  const ask = (q: ReturnType<typeof question>) => ({
    id: q.messageId,
    orgId,
    channelId: dm.id,
    authorType: "agent" as const,
    authorAgentId: agent.id,
    agentRunId: root,
    body: q.question,
    createdAt: q.createdAt,
    meta: { consultation: { id: q.id } },
  });
  const list = () => consultationsIn(db, orgId, general.id);
  return { db, orgId, dm, peer, question, target, ask, list };
}

test("every open question counts the run's progress once, starting at its own handoff", async () => {
  const { db, orgId, peer, dm, question, target, ask, list } = await room();
  const run = id(),
    qs = [0, 5, 10, 15].map((t) => question(run, t));
  const [first] = qs;
  if (!first) throw new Error("Missing first question");
  await db.insert(schema.messages).values(qs.map(ask));
  await db.insert(schema.agentRuns).values(target(first));
  await db.insert(schema.agentConsultations).values(qs);
  const post = (ms: number) => ({
    orgId,
    channelId: dm.id,
    authorType: "agent" as const,
    authorAgentId: peer.id,
    agentRunId: run,
    body: String(ms),
    createdAt: at(ms),
  });
  await db
    .insert(schema.messages)
    .values([
      post(-1),
      post(0),
      post(5),
      post(10),
      { ...post(16), deletedAt: at(17) },
      { ...post(18), meta: { notice: { kind: "status" } } },
    ]);
  const rows = await list();
  for (const [i, q] of qs.entries()) {
    const row = rows.find((r) => r.id === q.id);
    expect(row?.progress).toEqual(i === 3 ? null : { posts: 3 - i, latest: "10", at: at(10) });
  }
});

test("increasing the number of handoffs in a conversation does not add a read per run", async () => {
  const { db, question, target, ask, list } = await room();
  for (const n of [1, 8, 41]) {
    const qs = Array.from({ length: n }, (_, i) => question(id(), i));
    await db.insert(schema.messages).values(qs.map(ask));
    await db.insert(schema.agentRuns).values(qs.map(target));
    await db.insert(schema.agentConsultations).values(qs);
    const { result, queries } = await countQueries(list);
    expect(result.filter((r) => qs.some((q) => q.id === r.id))).toHaveLength(n);
    expect(queries).toBeLessThanOrEqual(12);
  }
});

test("c9dc3e1610 badf1c3827 a routine creator and a direct requester keep the same visibility in the panel and list", async () => {
  const { db, orgId, question, target, ask, list } = await room();
  const member = await addMember(db, orgId, "member"),
    admin = await addMember(db, orgId, "admin");
  await everyoneWithout(db, orgId, "talk_to_agents");
  const cases = [member, admin, f.owner].flatMap((user) =>
    [true, false].map((background) => ({ user, background, q: question(id(), 0) })),
  );
  for (const { user, background, q } of cases) {
    const brief = {
      routineId: id(),
      routineRunId: id(),
      creatorUserId: user.id,
      deliverTo: { channelId: f.general.id },
    };
    await db.insert(schema.messages).values({
      ...ask(q),
      authorType: "person",
      authorAgentId: null,
      agentRunId: null,
      authorUserId: user.id,
      meta: background ? { routineBrief: brief } : {},
    });
    await db.insert(schema.agentRuns).values({ ...target(q), status: "done", background });
    await db.insert(schema.agentConsultations).values({ ...q, status: "answered", answer: "done" });
  }
  for (const blocked of [false, true]) {
    if (blocked)
      await db
        .update(schema.users)
        .set({ blockedAt: at(2) })
        .where(eq(schema.users.id, admin.id));
    const rows = await list();
    for (const { user, q } of cases) {
      const hidden = user === member || (user === admin && blocked);
      expect(await answersAgentsOnly(db, orgId, q.targetRunId)).toBe(hidden);
      const one = await consultationConversation(db, orgId, f.general.id, q.id);
      expect(one?.consultation.answer).toBe(hidden ? null : "done");
      expect(rows.find((r) => r.id === q.id)?.answer).toBe(one?.consultation.answer);
      expect(one?.messages.length).toBe(hidden ? 0 : 1);
    }
  }
});

test("03396d953b e2d9910fce handed parts in cards keep only the words meant for people", () => {
  for (const kind of ["note", "question"] as const)
    for (const handle of ["infra", "a-b", "a_b2"])
      for (const hidden of [false, true])
        for (const failed of [false, true]) {
          const answer = `Main\n\n[@${handle}, to whom @dev handed part of it]: ${failed ? "couldn't: unavailable" : "ready"}`;
          const c = {
            id: id(),
            kind,
            status: "answered" as const,
            question: "Which?",
            answer,
            askerRunId: id(),
            askerAgentId: id(),
            targetAgentId: id(),
          };
          const notice = consultationNotice(c, "dev", { hidden });
          expect(notice.refs?.question).toBe(c.question);
          expect(notice.refs?.answer).toBe(hidden ? undefined : failed ? "Main" : `Main\n\n${handle}: ready`);
          expect(notice.text).toContain(answer);
        }
});

test("0b20b2f642 the list and the detail time a wait from its card and agree on completed durations", async () => {
  const { db, orgId, question, target, ask, list } = await room();
  const expected = new Map<string, { waitingSince: Date | null; durationMs: number | null }>();
  for (const wait of [null, 0, 50, 1234])
    for (const finish of [null, 4, 10, 20]) {
      const q = question(id(), 0);
      const done = finish !== null;
      await db.insert(schema.messages).values(ask(q));
      await db.insert(schema.agentRuns).values({
        ...target(q),
        status: done ? "done" : "waiting_input",
        startedAt: at(10),
        finishedAt: done ? at(finish) : null,
        updatedAt: at(4000),
      });
      await db
        .insert(schema.agentConsultations)
        .values({ ...q, status: done ? "answered" : "open", answeredAt: done ? at(100) : null });
      if (!done && wait !== null) {
        const card = {
          orgId,
          runId: q.targetRunId,
          agentId: q.targetAgentId,
          channelId: f.general.id,
          text: "Which?",
          expiresAt: at(60000),
        };
        await db.insert(schema.agentQuestions).values([
          { ...card, toolUseId: id(), createdAt: at(wait + 80) },
          { ...card, toolUseId: id(), createdAt: at(wait) },
          { ...card, toolUseId: id(), createdAt: at(wait - 10), status: "answered" },
        ]);
      }
      expected.set(q.id, {
        waitingSince: done ? null : at(wait ?? 4000),
        durationMs: finish === null ? null : finish < 10 ? 100 : finish - 10,
      });
    }
  const rows = await list();
  expect(rows).toHaveLength(expected.size);
  for (const row of rows) {
    expect(row).toMatchObject(expected.get(row.id) ?? { missing: true });
    const panel = await consultationConversation(db, orgId, f.general.id, row.id);
    expect(panel?.consultation).toEqual(row);
  }
});

test("88b5e9276d only questions from the same conversation may share the consulted run's DM progress", async () => {
  const { db, orgId, peer, dm, question, target, ask, list } = await room();
  for (const shared of [false, true]) {
    const first = question(id(), 0);
    const second = { ...question(first.targetRunId, 20), askerRunId: id() };
    const channelId = shared ? dm.id : f.general.id;
    const trigger = id();
    await db.insert(schema.messages).values({
      id: trigger,
      orgId,
      channelId,
      authorType: "person",
      authorUserId: f.owner.id,
      body: "next",
    });
    await db.insert(schema.agentRuns).values({
      id: second.askerRunId,
      orgId,
      agentId: f.agent.id,
      channelId,
      threadRootId: trigger,
      triggerMessageId: trigger,
      trigger: "mention",
      hop: 0,
      status: "done",
    });
    await db.insert(schema.messages).values([ask(first), { ...ask(second), agentRunId: second.askerRunId }]);
    await db.insert(schema.agentRuns).values(target(first));
    await db.insert(schema.agentConsultations).values([first, second]);
    await db.insert(schema.messages).values({
      orgId,
      channelId: dm.id,
      authorType: "agent",
      authorAgentId: peer.id,
      agentRunId: first.targetRunId,
      body: "working",
      createdAt: at(30),
    });
    const panel = await consultationConversation(db, orgId, f.general.id, first.id);
    expect(panel?.messages.map((m) => m.body)).toEqual(shared ? ["Check"] : ["Check", "working"]);
    const preview = (await list()).find((r) => r.id === first.id);
    expect(preview?.progress).toEqual(shared ? null : { posts: 1, latest: "working", at: at(30) });
  }
});
