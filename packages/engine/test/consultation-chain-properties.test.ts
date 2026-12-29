import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createAgent, openAgentDm } from "../src";
import { consultationBrief, handoffPage } from "../src/consultation-brief";
import {
  askerSpeaksIn,
  cardPlace,
  consultationNotice,
  consultationOrigin,
  consultedInBackground,
  flushReadyHandOffsForPersonTurn,
  handOffsFrom,
} from "../src/consultations";
import { retryDelayMs } from "../src/outbox";
import { routineBriefOf } from "../src/routine-brief";
import { holdOf, MAX_HANDOFF_LINKS, pauseStretch, postStretchCard, STRETCH_JOB } from "../src/stretch";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const id = () => crypto.randomUUID();
const { agentConsultations, agentRuns, messages } = schema;
async function room() {
  const { db, org, owner, agent, credential, general } = await setup();
  const orgId = org.id;
  const peer = await createAgent(
    db,
    owner.id,
    orgId,
    { name: "Peer", handle: "peer", credentialId: credential.id },
    { model: agent.model },
  );
  const dm = await openAgentDm(db, orgId, agent.id, peer.id);
  const run = (channelId = general.id, agentId = agent.id) => {
    const triggerMessageId = id();
    return {
      id: id(),
      channelId,
      orgId,
      agentId,
      triggerMessageId,
      threadRootId: triggerMessageId,
      replyInThread: false,
      hop: 1,
      trigger: "mention" as const,
      status: "done" as const,
      createdAt: new Date(),
      background: false,
    };
  };
  const helper = () => run(dm.id, peer.id);
  const edge = (from: ReturnType<typeof run>, to: ReturnType<typeof run> | null) => ({
    orgId,
    id: Bun.randomUUIDv7(),
    askerRunId: from.id,
    askerAgentId: from.agentId,
    targetAgentId: to?.agentId ?? peer.id,
    targetRunId: to?.id ?? null,
    messageId: id(),
    waitId: id(),
    question: "Check",
    channelId: dm.id,
    chain: [from.agentId],
    expiresAt: new Date(Date.now() + 3600000),
  });
  return { db, orgId, run, helper, edge, owner, dm };
}

test("61100c42f7 87b0aa81e8: every card follows the original reply thread across nested DMs", async () => {
  const { db, orgId, run, helper, edge } = await room();
  for (const length of [1, 2, 4, MAX_HANDOFF_LINKS]) {
    const root = run();
    const leaf = helper();
    const chain = [root, ...Array.from({ length: length - 1 }, helper), leaf];
    await db.insert(agentRuns).values(chain);
    await db.insert(agentConsultations).values(chain.slice(1).map((child, i) => edge(chain[i] ?? root, child)));
    for (const threadRootId of [root.triggerMessageId, id()])
      for (const replyInThread of [false, true]) {
        await db.update(agentRuns).set({ threadRootId, replyInThread }).where(eq(agentRuns.id, root.id));
        const threadId = replyInThread || threadRootId !== root.triggerMessageId ? threadRootId : null;
        const expected = { channelId: root.channelId, threadId };
        const { result, queries } = await countQueries(() => consultationOrigin(db, orgId, leaf.id));
        expect(result).toEqual({ ...expected, threadRootId });
        expect(await cardPlace({ ...leaf, db, runId: leaf.id })).toEqual(expected);
        expect(queries).toBeLessThanOrEqual(8);
      }
    expect(await consultationOrigin(db, id(), leaf.id)).toBeNull();
  }
});

test("0a5e48e926: every sender counts except heads-up notes, whether recorded in the row or only in the message", async () => {
  const { db, orgId, run, helper, edge, dm } = await room();
  const child = helper();
  const parents = Array.from({ length: 12 }, () => run(id()));
  const requests = parents.map((p, i) => ({ ...edge(p, child), kind: "note" as const, expectsReply: i % 3 !== 1 }));
  await db.insert(agentRuns).values([...parents, child]);
  await db.insert(messages).values(
    requests.map((r, i) => ({
      orgId,
      channelId: dm.id,
      id: r.messageId,
      authorType: "agent" as const,
      authorAgentId: r.askerAgentId,
      body: "check",
      meta: i % 3 === 2 ? { agentNote: { headsUp: true } } : {},
    })),
  );
  await db.insert(agentConsultations).values(requests);
  for (const [i, p] of parents.entries())
    expect(await askerSpeaksIn(db, orgId, child.id, p.channelId)).toBe(i % 3 === 0);
  expect(await askerSpeaksIn(db, id(), child.id, dm.id)).toBe(false);
});

test("200d978b4b: a routine anywhere in the ancestry keeps standard speed, even when a later request joins", async () => {
  const { db, orgId, run, helper, edge, owner } = await room();
  for (const n of [1, 4, 32]) {
    const child = helper(),
      other = run(id());
    const parents = Array.from({ length: n }, () => ({ ...run(), background: true }));
    const reports = parents.map(() => ({ channelId: id(), threadId: id() }));
    await db.insert(agentRuns).values([...parents, child, other]);
    await db.insert(messages).values(
      parents.map((r, i) => ({
        orgId,
        channelId: r.channelId,
        id: r.triggerMessageId,
        authorType: "person" as const,
        authorUserId: owner.id,
        body: "check",
        meta: { routineBrief: { routineId: id(), routineRunId: id(), deliverTo: reports[i] } },
      })),
    );
    await db
      .insert(agentConsultations)
      .values(parents.map((p, i) => ({ ...edge(p, child), createdAt: new Date(1000 + i) })));
    const last = reports.at(-1);
    if (!last) throw Error("missing report");
    expect(await consultationOrigin(db, orgId, child.id)).toEqual({ ...last, threadRootId: last.threadId });
    const probe = await countQueries(() => askerSpeaksIn(db, orgId, child.id, id()));
    expect(probe.result).toBe(false);
    for (const report of reports) expect(await askerSpeaksIn(db, orgId, child.id, report.channelId)).toBe(true);
    await db.insert(agentConsultations).values(edge(other, child));
    expect(await consultedInBackground(db, orgId, child.id)).toBe(true);
    expect(await consultedInBackground(db, id(), child.id)).toBe(false);
    expect((await consultationOrigin(db, orgId, child.id))?.channelId).toBe(other.channelId);
    expect(probe.queries).toBeLessThanOrEqual(2);
  }
});

test("30a704e6eb ae0aed521f: concurrent drains consume each eligible reply once in stable order, regardless of sender count", async () => {
  const { db, run, edge } = await room();
  for (const n of [1, 9, 65]) {
    const turn = run(),
      next = run(),
      parents = Array.from({ length: n }, () => run());
    await db.insert(agentRuns).values([...parents, turn, next]);
    const rows = parents.map((p, i) => ({
      ...edge(p, null),
      status: "answered" as const,
      question: `${"a".repeat(199)}🍋`,
      answer: `ok ${i}`,
      syntheticFailure: i % 5 === 3,
      createdAt: new Date(Date.now() - n + i),
    }));
    const first = parents[0];
    if (!first) throw Error("missing parent");
    const skip = { ...edge(first, null), status: "answered" as const, answer: "heads up", expectsReply: false };
    await db.insert(agentConsultations).values([...rows].reverse());
    await db.insert(agentConsultations).values(skip);
    const { result, queries } = await countQueries(() =>
      Promise.all([turn, next].map((r) => flushReadyHandOffsForPersonTurn(db, r))),
    );
    expect(result.filter(Boolean)).toHaveLength(1);
    const delivered = result.find(Boolean);
    expect(delivered?.consultationIds).toEqual(rows.map((r) => r.id));
    expect(delivered?.realConsultationIds).toEqual(rows.filter((r) => !r.syntheticFailure).map((r) => r.id));
    expect(delivered?.text).not.toContain("heads up");
    expect(delivered?.text).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(await flushReadyHandOffsForPersonTurn(db, next)).toBeNull();
    expect(queries).toBeLessThanOrEqual(14);
  }
});

test("handoff text, objective, and restored pages never cut a surrogate pair", () => {
  for (const size of [199, 299, 599, 3990]) {
    const question = `${"x".repeat(size)}🌍tail`;
    const brief = consultationBrief(question, { evidence: "path" });
    const parsed = JSON.parse(brief.slice(brief.lastIndexOf("\n") + 1));
    expect(parsed.objective).not.toMatch(/[\uD800-\uDFFF]/u);
    const c = {
      id: id(),
      kind: "question" as const,
      askerRunId: id(),
      askerAgentId: id(),
      targetAgentId: id(),
      status: "answered" as const,
      answer: "ok",
      question,
    };
    expect(consultationNotice(c, "peer").text).not.toMatch(/[\uD800-\uDFFF]/u);
    const first = handoffPage(c.id, question, "ok", 0);
    expect(first.content).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(handoffPage(c.id, question, "ok", "Request:\n".length + size + 1).isError).toBe(true);
  }
});

test("a cycle has no destination, and equally recent requests pick the latest id deterministically", async () => {
  const { db, orgId, run, helper, edge } = await room();
  const child = helper(),
    first = run(),
    last = run(id());
  await db.insert(agentRuns).values([first, last, child]);
  const createdAt = new Date(5000);
  const edges = [first, last]
    .map((parent) => ({ ...edge(parent, child), createdAt }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const latest = edges.at(-1);
  if (!latest) throw Error("missing requester");
  for (const order of [edges, [...edges].reverse()]) {
    await db.delete(agentConsultations).where(eq(agentConsultations.orgId, orgId));
    await db.insert(agentConsultations).values(order);
    const expected = latest.askerRunId === last.id ? last : first;
    expect((await consultationOrigin(db, orgId, child.id))?.channelId).toBe(expected.channelId);
    await db.insert(agentConsultations).values(edge(child, expected));
    expect(await consultationOrigin(db, orgId, child.id.toUpperCase())).toBeNull();
    expect(await askerSpeaksIn(db, orgId, child.id, id())).toBe(false);
    expect(await consultedInBackground(db, orgId, child.id)).toBe(false);
  }
});

test("list and drain share the persisted session boundary, including runs held across a change of tab", async () => {
  const { db, orgId, run, edge } = await room();
  const before = run(),
    after = run(),
    held = run(),
    boundary = Date.now() - 4000;
  const early = { ...before, createdAt: new Date(boundary - 1) };
  const late = { ...after, createdAt: new Date(boundary) };
  const kept = { ...held, createdAt: new Date(boundary + 1) };
  const senders = Array.from({ length: 45 }, (_, i) => ({ ...run(), createdAt: new Date(boundary - 1 + (i % 3)) }));
  await db.insert(agentRuns).values([early, late, kept, ...senders]);
  await db.insert(schema.conversationSessions).values({
    id: id(),
    channelId: before.channelId,
    orgId,
    startedAt: new Date(boundary),
    heldRunIds: [kept.id, ...senders.filter((_, i) => i % 3 === 2).map((r) => r.id)],
  });
  const replies = senders.map((p, i) => ({
    ...edge(p, null),
    createdAt: new Date(boundary + i),
    status: "answered" as const,
    answer: String(i),
  }));
  await db.insert(agentConsultations).values(replies);
  for (const reader of [early, late, kept]) {
    const expected = replies.filter((_, i) => (i % 3 === 1) === (reader === late));
    const caller = { ...reader, createdAt: new Date(0) };
    const listed = await handOffsFrom(db, caller, { forPersonTurn: true });
    expect(listed.map((r) => r.id)).toEqual(
      expected
        .slice(-8)
        .reverse()
        .map((r) => r.id),
    );
    expect(listed.every((r) => !r.question && r.answer === null)).toBe(true);
  }
  for (const reader of [late, kept]) {
    const claimed = await flushReadyHandOffsForPersonTurn(db, { ...reader, createdAt: new Date(0) });
    expect(claimed?.consultationIds).toEqual(
      replies.filter((_, i) => (i % 3 === 1) === (reader === late)).map((r) => r.id),
    );
  }
  expect(await flushReadyHandOffsForPersonTurn(db, early)).toBeNull();
});

test("61100c42f7: an incomplete chain ending inside an agents' DM cannot receive a person's card", async () => {
  const { db, orgId, run, helper, edge, dm } = await room();
  for (const length of [1, 3, MAX_HANDOFF_LINKS, MAX_HANDOFF_LINKS + 1]) {
    const root = length > MAX_HANDOFF_LINKS ? run() : run(dm.id);
    const leaf = helper();
    const chain = [root, ...Array.from({ length: length - 1 }, helper), leaf];
    await db.insert(agentRuns).values(chain);
    await db.insert(agentConsultations).values(chain.slice(1).map((child, i) => edge(chain[i] ?? root, child)));
    expect(await consultationOrigin(db, orgId, leaf.id)).toBeNull();
    expect(await cardPlace({ ...leaf, db, runId: leaf.id })).toBeNull();
  }
});

test("0a5e48e926: every reachable sender speaks until its first valid report or the last allowed link", async () => {
  const { db, orgId, run, edge, owner } = await room();
  const chain = Array.from({ length: MAX_HANDOFF_LINKS + 2 }, (_, i) => ({
    ...run(i === 3 ? undefined : id()),
    background: i === 3,
  }));
  const leaf = chain[0],
    middle = chain[3],
    last = chain[5],
    destination = id();
  if (!leaf || !middle || !last) throw Error("chain too short");
  await db.insert(agentRuns).values(chain);
  await db
    .insert(agentConsultations)
    .values([...chain.slice(1).map((r, i) => edge(r, chain[i] ?? leaf)), edge(leaf, last)]);
  await db.insert(messages).values({
    orgId,
    channelId: middle.channelId,
    id: middle.triggerMessageId,
    authorType: "person",
    authorUserId: owner.id,
    body: "start",
  });
  const valid = { routineId: id(), routineRunId: id(), deliverTo: { channelId: destination } };
  for (const routineBrief of [
    valid,
    null,
    { ...valid, routineId: false },
    { ...valid, routineRunId: 0 },
    { ...valid, deliverTo: { channelId: [destination] } },
    { ...valid, deliverTo: null },
  ]) {
    const meta = { routineBrief };
    await db.update(messages).set({ meta }).where(eq(messages.id, middle.triggerMessageId));
    const report = routineBriefOf(meta)?.deliverTo;
    const visible = new Set(chain.slice(1, report ? 3 : MAX_HANDOFF_LINKS + 1).map((r) => r.channelId));
    if (report) visible.add(report.channelId);
    for (const channel of [destination, ...chain.map((r) => r.channelId)]) {
      expect(await askerSpeaksIn(db, orgId, leaf.id.toUpperCase(), channel)).toBe(visible.has(channel));
    }
  }
  expect((await countQueries(() => askerSpeaksIn(db, orgId, leaf.id, id()))).queries).toBe(1);
});

test("0a5e48e926: a silent edge removes only its own path through a diamond", async () => {
  const { db, orgId, run, edge } = await room();
  const a = run(id()),
    b = run(id()),
    c = run(id()),
    d = run(id());
  await db.insert(agentRuns).values([a, b, c, d]);
  const paths = [edge(a, b), edge(a, c), edge(b, d), edge(c, d), edge(d, a)];
  for (let mask = 0; mask < 16; mask++) {
    await db.delete(agentConsultations).where(eq(agentConsultations.orgId, orgId));
    await db.insert(agentConsultations).values(paths.map((p, i) => ({ ...p, expectsReply: !(mask & (1 << i)) })));
    expect(await askerSpeaksIn(db, orgId, d.id, a.channelId)).toBe(!(mask & 5) || !(mask & 10));
    expect(await askerSpeaksIn(db, orgId, d.id, d.channelId)).toBe(false);
  }
});

for (const background of [false, true])
  test(`c3f2baa7a8: nested holds keep the original wake while the card follows ${background ? "the routine report" : "the person"}`, async () => {
    const { db, orgId, run, helper, edge, owner, dm } = await room();
    for (const n of [0, 1, 2, 5, MAX_HANDOFF_LINKS]) {
      const target = run(),
        root = { ...run(background ? dm.id : target.channelId), background, replyInThread: true };
      const chain = [root, ...Array.from({ length: n }, helper)],
        writer = chain[n] ?? root;
      const report = { channelId: target.channelId, threadId: n % 2 ? id() : null };
      await db.insert(agentRuns).values(chain);
      await db.insert(messages).values(
        chain.map((r, i) => ({
          orgId,
          channelId: r.channelId,
          id: r.triggerMessageId,
          authorType: "person" as const,
          authorUserId: owner.id,
          body: "start",
          meta:
            i === 0
              ? { routineBrief: { routineId: id(), routineRunId: id(), deliverTo: report } }
              : i % 2
                ? { agentNote: { runId: (chain[i - 1] ?? root).id } }
                : {},
        })),
      );
      if (n >= 2)
        await db
          .insert(agentConsultations)
          .values(
            chain.flatMap((r, i) =>
              i > 0 && i % 2 === 0 ? [{ ...edge(chain[i - 1] ?? root, r), messageId: r.triggerMessageId }] : [],
            ),
          );
      const message = {
        orgId,
        id: id(),
        channelId: dm.id,
        threadId: null,
        hop: 5,
        stretchId: id(),
        agentRunId: writer.id,
        authorAgentId: writer.agentId,
      };
      const after = { threadRootId: id(), replyInThread: true };
      const { result, queries } = await countQueries(() =>
        holdOf(db, message, target.agentId, "dm", { reason: "runs", limit: 50 }, after),
      );
      expect(result).toMatchObject({
        channelId: target.channelId,
        threadId: background ? report.threadId : root.threadRootId,
        authorAgentId: root.agentId,
        runId: root.id,
        hop: root.hop,
        messageId: message.id,
        agentId: target.agentId,
        trigger: "dm",
        after,
      });
      expect(queries).toBeLessThanOrEqual(2);
    }
  });

test("4d64191508: redelivering each kind of pause schedules one card with hours of retries", async () => {
  const { db, orgId, run } = await room();
  const r = run(),
    stretchId = id();
  const keys = new Set<string>();
  for (const stop of [
    { reason: "runs" as const, limit: 50 },
    { reason: "spend" as const, limit: 20 },
  ]) {
    for (const messageId of [null, id()])
      for (const agentId of [r.agentId, id()]) {
        const hold = {
          stretchId,
          channelId: r.channelId,
          threadId: null,
          authorAgentId: r.agentId,
          runId: r.id,
          hop: 2,
          agentId,
          messageId,
          trigger: "mention" as const,
          stop,
        };
        for (let repeat = 0; repeat < 3; repeat++) await pauseStretch(db, orgId, hold);
        keys.add([STRETCH_JOB, stretchId, messageId ?? r.id, agentId].join(":"));
      }
  }
  const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, STRETCH_JOB));
  expect(jobs.map((j) => j.dedupeKey).sort()).toEqual([...keys].sort());
  for (const { maxAttempts } of jobs) {
    const delays = Array.from({ length: maxAttempts - 1 }, (_, i) => retryDelayMs(i + 1));
    expect(delays.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(3 * 3600_000);
  }
});

test("c3f2baa7a8: the actual pause follows the held trigger even after a join or a damaged note reference", async () => {
  const { db, orgId, run, helper, edge, dm, owner } = await room();
  const root = { ...run(dm.id), background: true },
    joined = helper(),
    other = run(),
    target = run();
  await db.insert(agentRuns).values([root, joined, other]);
  await db.insert(messages).values([
    {
      orgId,
      id: root.triggerMessageId,
      channelId: dm.id,
      authorType: "person",
      authorUserId: owner.id,
      body: "begin",
      meta: { routineBrief: { routineId: id(), routineRunId: id(), deliverTo: { channelId: target.channelId } } },
    },
    {
      orgId,
      id: joined.triggerMessageId,
      channelId: dm.id,
      authorType: "agent",
      authorAgentId: root.agentId,
      body: "ask",
    },
  ]);
  await db
    .insert(agentConsultations)
    .values([
      { ...edge(root, joined), messageId: joined.triggerMessageId, createdAt: new Date(1) },
      edge(other, joined),
    ]);
  for (const runId of [root.id.toUpperCase(), "missing", null]) {
    await db
      .update(messages)
      .set({ meta: { agentNote: { runId } } })
      .where(eq(messages.id, joined.triggerMessageId));
    const message = {
      orgId,
      id: id(),
      channelId: dm.id,
      threadId: null,
      hop: 4,
      stretchId: id(),
      agentRunId: joined.id,
      authorAgentId: joined.agentId,
    };
    await db.insert(messages).values({ ...message, body: "wait", authorType: "agent" });
    const hold = await holdOf(db, message, target.agentId, "dm", { reason: "runs", limit: 10 });
    const card = await postStretchCard({ db }, orgId, hold);
    expect(card).toMatchObject({
      agentRunId: root.id,
      channelId: target.channelId,
      threadId: null,
      meta: { actionCard: { held: [{ messageId: message.id, agentId: target.agentId }] } },
    });
    const local = await holdOf(db, { ...message, channelId: other.channelId }, target.agentId, "mention", {
      reason: "runs",
      limit: 50,
    });
    expect(local).toMatchObject({ channelId: other.channelId, runId: joined.id });
  }
});
