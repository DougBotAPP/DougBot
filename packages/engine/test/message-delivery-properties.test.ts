import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, schema, sql } from "@dougbot/db";
import {
  addChannelMember,
  cancelRun,
  clearCaches,
  consumeRunsStarted,
  createAgent,
  createChannel,
  createFakeJudge,
  createIssue,
  createOrganization,
  enableCaches,
  INBOX_JOB,
  insertMessage,
  insertMessageWithRuns,
  listMessages,
  type OutboxJob,
  openDm,
  openTaskConversation,
  postPersonMessage,
  setWorkspaceBusyMessageMode,
  takeInbox,
  transitionRun,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

const { agentRuns, outbox } = schema;
const caches = ["off", "local", "cleared"] as const;
let f: Fixture;
beforeEach(async () => {
  f = await setup();
});
afterEach(async () => {
  enableCaches(false);
  await f.close();
});

const dm = () => openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
const post = (channelId: string, body: string, threadId?: string) =>
  postPersonMessage(f, f.owner.id, f.org.id, channelId, { body, threadId });
const deferredPost = (channelId: string, body: string) =>
  insertMessage(f.db, { orgId: f.org.id, channelId, author: { type: "person", userId: f.owner.id }, body });
const cancel = (runId: string) => cancelRun(f, f.owner.id, f.org.id, runId, { tell: false });
const runsFor = (id: string) => f.db.select().from(agentRuns).where(eq(agentRuns.triggerMessageId, id));

async function onlyRun(id: string) {
  const runs = await runsFor(id);
  expect(runs).toHaveLength(1);
  const [run] = runs;
  if (!run) throw new Error("Missing run");
  return run;
}

const jobsFor = (kind: string, messageId: string) =>
  f.db
    .select()
    .from(outbox)
    .where(and(eq(outbox.kind, kind), sql`${outbox.payload}->>'messageId' = ${messageId}`));

// Replay the persisted job itself. Running the whole outbox would also execute the agent.
async function posted(messageId: string) {
  const jobs = await jobsFor("message.posted", messageId);
  expect(jobs.map((j) => j.payload)).toEqual([{ messageId }]);
  const [job] = jobs;
  if (!job) throw new Error("Missing message.posted job");
  expect(job).toMatchObject({ orgId: f.org.id, dedupeKey: `message.posted:${messageId}` });
  return job;
}

async function deliver(job: OutboxJob) {
  const handler = f.handlers["message.posted"];
  if (!handler) throw new Error("Missing message.posted handler");
  await handler(job, { finalAttempt: false });
}

test("fd99f45dce atomic and deferred sends converge on one run with the same message.posted payload", async () => {
  const channel = { channelId: f.general.id, body: "@dev faça a revisão", trigger: "mention" };
  const direct = { channelId: (await dm()).id, body: "Faça a revisão", trigger: "dm" };
  for (const cache of caches) {
    for (const [now, later] of [
      [direct, channel],
      [channel, direct],
    ] as const) {
      enableCaches(cache !== "off");
      const a = await post(now.channelId, now.body);
      const b = await deferredPost(later.channelId, later.body);
      const started = await onlyRun(a.id);
      expect(await runsFor(b.id)).toEqual([]);
      const first = await posted(a.id);
      const second = await posted(b.id);
      if (cache === "cleared") clearCaches();
      await deliver(second);
      const deferred = await onlyRun(b.id);
      await deliver(first);
      expect(consumeRunsStarted(a.id)).toBe(false);
      await deliver(first);
      await deliver(second);
      for (const [run, target] of [
        [started, now],
        [deferred, later],
      ] as const) {
        expect(await onlyRun(run.triggerMessageId)).toMatchObject({
          id: run.id,
          agentId: f.agent.id,
          channelId: target.channelId,
          trigger: target.trigger,
          status: "queued",
          pendingMessageIds: [],
          afterMessageIds: [],
        });
        const jobs = await f.db
          .select()
          .from(outbox)
          .where(eq(outbox.dedupeKey, `agent_run.execute:${run.id}`));
        expect(jobs.map((j) => j.payload)).toEqual([{ runId: run.id }]);
        await cancel(run.id);
      }
    }
  }
}, 30000);

test("24b2c81a59 4de5c465c8 49f52ca3cf a resend republishes only the original and never wakes the referenced agent", async () => {
  const { db, owner, org, general, agent } = f;
  const qa = await createAgent(db, owner.id, org.id, { name: "QA", handle: "qa" }, { model: agent.model });
  await addChannelMember(db, owner.id, org.id, general.id, { agentId: qa.id });
  const events = f.listen(general.id);
  for (const cache of caches) {
    for (const [asked, mentioned] of [
      [agent, qa],
      [qa, agent],
    ] as const) {
      enableCaches(cache !== "off");
      const judge = createFakeJudge((_kind, _id, _state, q) =>
        (q.instructions as { agent?: { handle?: string } }).agent?.handle === `@${asked.handle}` ? 1 : 0,
      );
      const clientId = `${cache}-${asked.handle}`;
      const send = (body: string) =>
        postPersonMessage({ db, pubsub: f.pubsub, judge }, owner.id, org.id, general.id, { clientId, body });
      const message = await send(`@${asked.handle} confira o relatório de @${mentioned.handle}`);
      const run = await onlyRun(message.id);
      expect(run.agentId).toBe(asked.id);
      const job = await posted(message.id);
      if (cache === "cleared") clearCaches();
      for (const stage of ["before", "after"]) {
        const start = events.length;
        const retry = await send(`@${mentioned.handle} e @${asked.handle} revisem outra coisa`);
        expect(retry).toMatchObject({ id: message.id, body: message.body, clientId });
        expect(events.slice(start).map((e) => e.type)).toEqual(["message.created"]);
        expect(events[start]).toMatchObject({ messageId: message.id });
        // Consume the marker here to force the fallback even locally. A resend must never renew it.
        expect(consumeRunsStarted(message.id)).toBe(cache === "local" && stage === "before");
        expect(consumeRunsStarted(message.id)).toBe(false);
        await deliver(job);
        expect((await onlyRun(message.id)).id).toBe(run.id);
      }
      expect(judge.calls).toHaveLength(1);
      expect((await posted(message.id)).id).toBe(job.id);
      const list = await listMessages(db, owner.id, org.id, general.id);
      expect(list.filter((m) => m.clientId === clientId).map((m) => m.receipts)).toEqual([
        expect.objectContaining({ pickedBy: [asked.id], referenced: [mentioned.id], blocked: [] }),
      ]);
      await cancel(run.id);
    }
  }
}, 30000);

test("82d935a3b4 2fdfa2e805 thread replies keep one queue and the same live and reloaded receipt", async () => {
  const { db, owner, org, general, agent } = f;
  const root = await post(general.id, "@dev faça a revisão");
  const run = await onlyRun(root.id);
  await transitionRun(db, run.id, "queued", "running");
  const pending: string[] = [];
  const after: string[] = [];
  const events = f.listen(general.id);
  for (const cache of caches) {
    enableCaches(cache !== "off");
    for (const mode of ["steer", "queue"] as const) {
      await setWorkspaceBusyMessageMode(db, owner.id, org.id, mode);
      const replies = [];
      for (const prefix of ["", "@dev "]) {
        const message = await post(general.id, `${prefix}inclua também os anexos`, root.id);
        (mode === "queue" ? after : pending).push(message.id);
        replies.push(await posted(message.id));
      }
      if (cache === "cleared") clearCaches();
      await setWorkspaceBusyMessageMode(db, owner.id, org.id, mode === "queue" ? "steer" : "queue");
      for (const job of replies) await deliver(job);
      for (const job of replies.reverse()) await deliver(job);
      expect(await onlyRun(root.id)).toMatchObject({ id: run.id, pendingMessageIds: pending, afterMessageIds: after });
    }
  }
  const list = await listMessages(db, owner.id, org.id, general.id, { threadId: root.id });
  for (const messageId of [...pending, ...after]) {
    const target = { agentId: agent.id, runId: run.id };
    const routed = events.filter((e) => e.type === "message.routed" && e.messageId === messageId);
    expect(routed).toEqual([expect.objectContaining({ pickedBy: [agent.id], runs: [target] })]);
    expect(list.find((m) => m.id === messageId)?.receipts).toMatchObject({
      pickedBy: [agent.id],
      handled: [{ ...target, status: "running" }],
      blocked: [],
    });
  }
  expect(await db.select().from(agentRuns)).toHaveLength(1);
}, 30000);

test("efc6f85cc7 redelivery of a deferred DM after a mode change keeps the first queue placement", async () => {
  const { db, owner, org } = f;
  const direct = await dm();
  const first = await post(direct.id, "Faça a revisão");
  const run = await onlyRun(first.id);
  await transitionRun(db, run.id, "queued", "running");
  const pending: string[] = [];
  const after: string[] = [];
  for (const cache of caches) {
    enableCaches(cache !== "off");
    for (const mode of ["steer", "queue"] as const) {
      await setWorkspaceBusyMessageMode(db, owner.id, org.id, mode);
      const message = await deferredPost(direct.id, "Inclua o anexo");
      const job = await posted(message.id);
      await deliver(job);
      (mode === "queue" ? after : pending).push(message.id);
      if (cache === "cleared") clearCaches();
      await setWorkspaceBusyMessageMode(db, owner.id, org.id, mode === "queue" ? "steer" : "queue");
      await deliver(job);
      expect(await onlyRun(first.id)).toMatchObject({ pendingMessageIds: pending, afterMessageIds: after });
      expect(await runsFor(message.id)).toEqual([]);
    }
  }
}, 30000);

test("8293a7b4c1 a second person's mention read by the first run stays answered after it ends", async () => {
  const { db, owner, org, general } = f;
  const other = await addMember(db, org.id, "member", "Bia");
  await addChannelMember(db, owner.id, org.id, general.id, { userId: other.id });
  for (const cache of caches) {
    for (const [a, b] of [
      [owner, other],
      [other, owner],
    ] as const) {
      enableCaches(cache !== "off");
      const root = await postPersonMessage(f, a.id, org.id, general.id, { body: "@dev confira os valores" });
      const run = await onlyRun(root.id);
      await transitionRun(db, run.id, "queued", "running");
      const next = await postPersonMessage(f, b.id, org.id, general.id, { body: "@dev confira também as datas" });
      const job = await posted(next.id);
      expect(await takeInbox(db, run.id)).toEqual([next.id]);
      await transitionRun(db, run.id, "running", "done");
      if (cache === "cleared") clearCaches();
      await deliver(job);
      await deliver(job);
      expect(await runsFor(next.id)).toEqual([]);
      const list = await listMessages(db, b.id, org.id, general.id);
      expect(list.find((m) => m.id === next.id)?.receipts?.handled).toMatchObject([{ runId: run.id, status: "done" }]);
    }
  }
}, 30000);

test("fd99f45dce late delivery of a canceled request never puts it in a subsequent run's inbox", async () => {
  const direct = await dm();
  const unexpected = [];
  for (const cache of caches) {
    for (const place of ["dm", "thread"]) {
      for (const replay of [false, true]) {
        enableCaches(cache !== "off");
        const thread = place === "thread" ? await post(f.general.id, "Revisão") : null;
        const send = (body: string) => (thread ? post(f.general.id, `@dev ${body}`, thread.id) : post(direct.id, body));
        const old = await send("Primeiro pedido");
        const original = await onlyRun(old.id);
        const job = await posted(old.id);
        if (replay) await deliver(job);
        expect((await cancel(original.id)).status).toBe("canceled");
        const next = await send("Segundo pedido");
        const active = await onlyRun(next.id);
        expect(active).toMatchObject({ status: "queued", pendingMessageIds: [], afterMessageIds: [] });
        if (cache === "cleared") clearCaches();
        await deliver(job);
        const current = await onlyRun(next.id);
        expect(current.id).toBe(active.id);
        expect((await onlyRun(old.id)).status).toBe("canceled");
        const inbox = [...current.pendingMessageIds, ...current.afterMessageIds];
        if (inbox.includes(old.id)) unexpected.push(`${cache} / ${place} / ${replay ? "replay" : "first delivery"}`);
        await cancel(active.id);
      }
    }
  }
  expect(unexpected).toEqual([]);
}, 30000);

test("fd99f45dce a7da073588 an already queued mention never waits for its own task slot on delivery", async () => {
  const unexpected = [];
  for (const taskLimit of [1, 2]) {
    await f.db.update(schema.agents).set({ taskLimit }).where(eq(schema.agents.id, f.agent.id));
    for (const cache of caches) {
      enableCaches(cache !== "off");
      const message = await post(f.general.id, "@dev faça a revisão");
      const run = await onlyRun(message.id);
      const job = await posted(message.id);
      expect(await jobsFor(INBOX_JOB, message.id)).toEqual([]);
      if (cache === "cleared") clearCaches();
      for (const attempt of [1, 2]) {
        await deliver(job);
        expect(await onlyRun(message.id)).toMatchObject({ id: run.id, status: "queued" });
        const parked = await jobsFor(INBOX_JOB, message.id);
        if (parked.length)
          unexpected.push(`${cache} / limit ${taskLimit} / attempt ${attempt} / ${parked[0]?.payload.parkReason}`);
      }
      await cancel(run.id);
    }
  }
  expect(unexpected).toEqual([]);
}, 30000);

test("a7da073588 fd99f45dce concurrent deliveries cannot queue an agent behind its own run", async () => {
  const agentId = f.agent.id;
  await f.db.update(schema.agents).set({ taskLimit: 1 }).where(eq(schema.agents.id, agentId));
  for (const busy of [false, true]) {
    const blocker = busy ? await post(f.general.id, "@dev confira o orçamento") : null;
    const message = await deferredPost(f.general.id, "@dev revise a data");
    const job = await posted(message.id);
    await Promise.all(Array.from({ length: 4 }, () => deliver(job)));
    const parked = await jobsFor(INBOX_JOB, message.id);
    expect(parked).toHaveLength(busy ? 1 : 0);
    if (blocker) {
      expect(await runsFor(message.id)).toHaveLength(0);
      await cancel((await onlyRun(blocker.id)).id);
      const wake = parked[0];
      if (!wake) throw new Error("Missing parked request");
      const handler = f.handlers[INBOX_JOB];
      if (!handler) throw new Error("Missing inbox handler");
      await Promise.all(Array.from({ length: 4 }, () => handler(wake, { finalAttempt: false })));
      expect((await jobsFor(INBOX_JOB, message.id)).map((j) => j.id)).toEqual([wake.id]);
    }
    const run = await onlyRun(message.id);
    expect(run).toMatchObject({ status: "queued", pendingMessageIds: [], afterMessageIds: [] });
    await cancel(run.id);
  }
}, 30000);

test("7ad9798edc 489e57e7a8 57f2440723 a mention wins over a quote and an ambiguous follow-up reaches neither inbox", async () => {
  const { db, owner, org, general, agent } = f;
  const qa = await createAgent(db, owner.id, org.id, { name: "QA", handle: "qa" }, { model: agent.model });
  await addChannelMember(db, owner.id, org.id, general.id, { agentId: qa.id });
  const channelId = general.id;
  const orgId = org.id;
  const root = await post(channelId, "@dev @qa revisem o texto");
  const runs = await runsFor(root.id);
  expect(runs).toHaveLength(2);
  const speakers = await Promise.all(
    runs.map(async (run) => {
      const reply = await insertMessage(db, {
        orgId,
        channelId,
        threadId: root.id,
        body: "Vou revisar",
        author: { type: "agent", agentId: run.agentId, runId: run.id, hop: 1 },
      });
      return {
        run,
        handle: run.agentId === agent.id ? agent.handle : qa.handle,
        quote: { messageId: reply.id, author: { type: "agent", id: run.agentId } },
      };
    }),
  );
  for (const kind of [undefined, "channel"] as const)
    for (const threadId of [undefined, root.id])
      for (const named of [undefined, ...speakers])
        for (const quoted of [undefined, ...speakers]) {
          const selected = named ?? quoted;
          const targets = selected ? [selected] : threadId ? speakers : [];
          const sent = await insertMessageWithRuns(
            db,
            {
              orgId,
              channelId,
              threadId,
              author: { type: "person", userId: owner.id },
              body: named ? `@${named.handle} veja também` : "veja também",
              meta: quoted ? { replyTo: quoted.quote } : {},
            },
            { startRuns: true, kind },
          );
          expect(sent.runs).toEqual([]);
          expect(sent.steered.map((r) => r.id).sort()).toEqual(targets.map((s) => s.run.id).sort());
          for (const speaker of speakers) {
            expect(await takeInbox(db, speaker.run.id)).toEqual(targets.includes(speaker) ? [sent.message.id] : []);
          }
        }
}, 30000);

test("c167c590c5 4cbe5d449c only an admitted task agent gets a plain status or a quote of its own reply", async () => {
  const { db, owner, org, general, agent } = f;
  const orgId = org.id;
  const author = { type: "person", userId: owner.id } as const;
  const other = await createAgent(db, owner.id, orgId, { name: "QA", handle: "qa" }, { model: agent.model });
  const issue = await createIssue(f, { type: "agent", agentId: other.id, channelId: general.id }, orgId, {
    title: "Revisar",
    assignees: [{ type: "agent", id: agent.id }],
  });
  const { channelId, rootId: threadId } = await openTaskConversation(db, author, orgId, issue.id);
  const quotes = await Promise.all(
    [agent, other].map(async (who) => {
      const reply = await insertMessage(db, {
        orgId,
        channelId,
        threadId,
        body: "Como ficou?",
        author: { type: "agent", agentId: who.id, runId: null, hop: 1, stretchId: null },
      });
      return { messageId: reply.id, author: { type: "agent", id: who.id } };
    }),
  );
  await db.delete(schema.channelMembers).where(eq(schema.channelMembers.channelId, channelId));
  for (const admitted of [false, true]) {
    if (admitted) await db.insert(schema.channelMembers).values({ orgId, channelId, agentId: agent.id });
    for (const kind of [undefined, "task"] as const)
      for (const quote of [undefined, ...quotes])
        for (const body of ["ok", "feito", "pago"]) {
          const sent = await insertMessageWithRuns(
            db,
            {
              orgId,
              channelId,
              threadId,
              author,
              body,
              meta: quote ? { replyTo: quote } : {},
            },
            { startRuns: true, kind, deliver: false },
          );
          const forTask = admitted && (!quote || quote.author.id === agent.id);
          expect(sent.message.meta.forTask).toBe(forTask ? true : undefined);
          expect(sent.runs.map((r) => r.agentId)).toEqual(forTask ? [agent.id] : []);
        }
  }
}, 30000);

test("81262423f1 channel links never disclose private or other workspace IDs even when names coincide", async () => {
  const { db, owner, org } = f;
  const { organization: other } = await createOrganization(db, owner.id, { name: "Other" });
  for (const workspace of [org, other]) {
    const orgId = workspace.id;
    const shared = await createChannel(db, owner.id, orgId, { name: "shared" });
    const secret = await createChannel(db, owner.id, orgId, { name: "secret", visibility: "private" });
    const hidden = await createChannel(db, owner.id, orgId, { name: "hidden", visibility: "private" });
    const agent = await createAgent(db, owner.id, orgId, { name: "Alex", handle: "alex" }, { model: f.agent.model });
    for (const { id: channelId } of [shared, secret, hidden]) {
      await addChannelMember(db, owner.id, orgId, channelId, { agentId: agent.id });
      for (const author of [
        { type: "person", userId: owner.id },
        { type: "agent", agentId: agent.id, runId: null, hop: 1, stretchId: null },
      ] as const)
        for (const kind of [undefined, "channel"] as const)
          for (const body of ["#shared #SECRET #hidden #secret", "#hidden, #secret e #Shared"]) {
            const { message } = await insertMessageWithRuns(
              db,
              { orgId, channelId, author, body },
              { kind, startRuns: true },
            );
            const visible = [shared, secret, hidden].filter((c) => c.id === channelId || c.id === shared.id);
            expect(message.meta.channelRefs).toEqual(Object.fromEntries(visible.map((c) => [c.name, c.id])));
          }
    }
  }
}, 30000);
