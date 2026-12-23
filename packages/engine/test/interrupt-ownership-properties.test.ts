import { afterEach, expect, test } from "bun:test";
import { eq, inArray, schema, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  type AgentRun,
  addRunStep,
  cancelRun,
  claimJobs,
  createAgent,
  createAgentRuns,
  createAskAgentToolSource,
  createInterruptAgentToolSource,
  createOrganization,
  deliverNoticeToRun,
  deliverParked,
  enqueue,
  INBOX_JOB,
  INTERRUPT_AGENT_TOOL,
  insertMessage,
  isRunOwnedSolelyBy,
  LATER_JOB,
  type NewMessage,
  onConsultedRunFinished,
  queueOnRun,
  sendNote,
  setWorkspaceBusyMessageMode,
  startNoteRun,
  takeConsultation,
  takeInbox,
  transitionRun,
} from "../src";
import { addMember, addUser } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

const { agentConsultations, agentRuns, messages, outbox } = schema;
let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
afterEach(async () => {
  const open = database;
  database = undefined;
  await open?.close();
});

async function workspace() {
  database = await createTestDatabase();
  const { db } = database;
  const owner = await addUser(db, "ana");
  const { organization: org, general } = await createOrganization(db, owner.id, { name: "Acme" });
  const agent = (handle: string) => createAgent(db, owner.id, org.id, { name: handle, handle }, { model: "auto" });
  const caller = await agent("dev");
  const target = await agent("infra");
  const other = await agent("ops");

  async function start(agentId: string, userId = owner.id) {
    const trigger = await insertMessage(db, {
      orgId: org.id,
      channelId: general.id,
      author: { type: "person", userId },
      body: "Conferir a entrega",
    });
    const [created] = await db.transaction((tx) => createAgentRuns(tx, trigger, [agentId], "mention"));
    const run = created && (await transitionRun(db, created.id, "queued", "running"));
    if (!run) throw Error("Missing requester");
    return run;
  }

  const requester = await start(caller.id);
  async function invoke(
    from: AgentRun,
    name: "ask_agent" | "tell_agent" | "interrupt_agent",
    input: Record<string, unknown>,
  ) {
    const ctx = { ...from, db, runId: from.id };
    const source = name === INTERRUPT_AGENT_TOOL ? createInterruptAgentToolSource() : createAskAgentToolSource();
    const tool = (await source.tools(ctx)).find((t) => t.name === name);
    if (!tool) throw Error(name);
    return tool.execute(input, ctx);
  }
  async function consultation(id: string) {
    const [row] = await db.select().from(agentConsultations).where(eq(agentConsultations.id, id));
    if (!row) throw Error("Missing consultation");
    return row;
  }
  async function delegate(question: string, { to = target, from = requester, note = false } = {}) {
    const output = note
      ? await invoke(from, "tell_agent", { agent: to.handle, message: question })
      : await invoke(from, "ask_agent", { agent: to.handle, question });
    const id = (output.data?.consultation as { id?: string } | undefined)?.id;
    if (!id || output.isError) throw Error(output.content);
    return consultation(id);
  }
  async function note(
    body: string,
    from = requester,
    options: { deferStart?: boolean; laneKey?: string | null } = { deferStart: true },
  ) {
    const sent = await sendNote(db, {
      orgId: org.id,
      agentId: from.agentId,
      runId: from.id,
      hop: from.hop,
      targetAgentId: target.id,
      body,
      chain: [from.agentId],
      ...options,
    });
    if (!sent) throw Error("Missing note");
    return sent;
  }
  async function running(ask: { targetRunId: string | null }) {
    const run = ask.targetRunId && (await transitionRun(db, ask.targetRunId, "queued", "running"));
    if (!run) throw Error("Missing helper");
    return run;
  }
  const interrupt = (from = requester, reason = "Duplicado") =>
    invoke(from, INTERRUPT_AGENT_TOOL, { agent: "@infra", reason });
  const targets = () => db.select().from(agentRuns).where(eq(agentRuns.agentId, target.id));
  const notices = (kind: string) =>
    db.select().from(messages).where(sql`${messages.meta}->'notice'->>'kind' = ${kind}`).orderBy(messages.id);
  return {
    db,
    org,
    owner,
    caller,
    target,
    other,
    start,
    requester,
    delegate,
    note,
    running,
    interrupt,
    targets,
    notices,
    consultation,
  };
}

test("687497144c bfc2c4b195: interruption reasons stay valid in both the message and its JSON notice", async () => {
  const { note, interrupt, notices } = await workspace();
  for (const n of [498, 499, 500]) {
    const prefix = "a".repeat(n);
    await note(`Cancelar ${n}`);
    const res = await interrupt(undefined, `\0\udc00${prefix}🟢\ud800`);
    expect(res.data?.cancelledQueued).toBe(1);
    const reason = n === 498 ? `${prefix}🟢` : prefix;
    expect((await notices("agent_interrupted")).at(-1)).toMatchObject({
      body: `Interrupted by @dev: ${reason}`,
      meta: { notice: { text: reason, refs: { reason } } },
    });
  }
});

test("1a19815d56 aad72ece22: count every queued delegation even when one run takes them all", async () => {
  const { db, delegate, targets, interrupt, notices, consultation } = await workspace();
  const first = await delegate("Qual versão?");
  const second = await delegate("Qual data?");
  const third = await delegate("Confira o pacote", { note: true });
  const asks = [first, second, third];
  expect(await targets()).toMatchObject([
    { status: "queued", triggerMessageId: first.messageId, pendingMessageIds: [second.messageId, third.messageId] },
  ]);
  const execution = () =>
    db
      .select()
      .from(outbox)
      .where(eq(outbox.dedupeKey, `agent_run.execute:${first.targetRunId}`));
  expect(await execution()).toHaveLength(1);
  const result = await interrupt();
  expect(await execution()).toHaveLength(0);
  expect(await targets()).toMatchObject([
    {
      id: first.targetRunId,
      status: "canceled",
      error: "delegator_interrupted",
      pendingMessageIds: [],
      afterMessageIds: [],
    },
  ]);
  for (const ask of asks) {
    expect(await consultation(ask.id)).toMatchObject({
      status: "failed",
      reportedAt: expect.any(Date),
      answeredAt: expect.any(Date),
    });
  }
  expect(result.data).toMatchObject({ stoppedRunIds: [], cancelledQueued: asks.length });
  expect(result.content).toContain(`${asks.length} queued`);
  expect((await interrupt()).data).toMatchObject({ stoppedRunIds: [], cancelledQueued: 0 });
  expect(await notices("consult_reply")).toHaveLength(0);
  expect(await notices("agent_interrupted")).toMatchObject([
    { meta: { notice: { refs: { cancelledQueued: asks.length } } } },
  ]);
});

test("ae0aed521f 1a19815d56: canceling the last pending sibling releases an already completed answer once", async () => {
  const { db, delegate, other, requester, interrupt, notices, consultation, running } = await workspace();
  const ready = await delegate("Quem entregou?", { to: other });
  const held = await delegate("Qual versão?");
  const run = await running(ready);
  const reply = await insertMessage(db, {
    orgId: run.orgId,
    channelId: run.channelId,
    author: { type: "agent", agentId: run.agentId, runId: run.id, hop: run.hop },
    body: "A equipe de operações entregou o pacote.",
  });
  await transitionRun(db, run.id, "running", "done", { replyMessageId: reply.id });
  await onConsultedRunFinished({ db }, run, "done");
  expect(await consultation(ready.id)).toMatchObject({ status: "answered", reportedAt: null });
  expect(await notices("consult_reply")).toHaveLength(0);
  expect((await interrupt()).data).toMatchObject({ cancelledQueued: 1 });
  expect(await consultation(held.id)).toMatchObject({ status: "failed", reportedAt: expect.any(Date) });
  expect(await consultation(ready.id)).toMatchObject({ status: "answered", reportedAt: expect.any(Date) });
  await interrupt();
  const replies = await notices("consult_reply");
  expect(replies).toMatchObject([{ meta: { notice: { refs: { consultationId: ready.id } } } }]);
  expect(await takeInbox(db, requester.id)).toEqual(replies.map((r) => r.id));
});

for (const place of ["pending", "after", "read"] as const) {
  test.each(["person", "agent", "routine", "app", "missing"] as const)(
    `1a19815d56 307cb35431 69bd0ec353: protect an item outside the caller's authority (${place}, %s)`,
    async (source) => {
      const { db, org, owner, other, requester, delegate, interrupt, targets, notices, consultation, running } =
        await workspace();
      const first = await delegate("Qual versão?");
      const run = await running(first);
      const appId = Bun.randomUUIDv7();
      const agent = (agentId: string) => ({ type: "agent", agentId, runId: null, hop: 1, stretchId: null }) as const;
      const inputs: Record<typeof source, Pick<NewMessage, "author" | "meta"> | null> = {
        person: { author: { type: "person", userId: owner.id } },
        agent: { author: agent(other.id) },
        routine: { author: agent(requester.agentId), meta: { routine: { id: Bun.randomUUIDv7() } } },
        app: { author: { type: "app", appId }, meta: { app: { id: appId } } },
        missing: null,
      };
      const extra = inputs[source];
      const msg = extra
        ? await insertMessage(db, {
            ...extra,
            orgId: org.id,
            channelId: run.channelId,
            body: "Conferir as dependências",
          })
        : { id: Bun.randomUUIDv7() };
      expect(await queueOnRun(db, run.id, msg.id, { after: place === "after" })).toBe(true);
      if (place === "read") {
        const ids = await takeInbox(db, run.id);
        expect(ids).toEqual([msg.id]);
        await addRunStep(db, run, "context", { live: true, steeredMessageIds: ids });
      }
      const [before] = await targets();
      if (!before) throw Error("Missing run");
      const ownership = await isRunOwnedSolelyBy(db, before, requester.agentId);
      const response = await interrupt();
      expect({ owned: ownership.owned, stopped: response.data?.stoppedRunIds }).toEqual({ owned: false, stopped: [] });
      expect(response.isError).toBe(true);
      expect(await targets()).toEqual([before]);
      expect(await consultation(first.id)).toEqual(first);
      expect(await notices("agent_interrupted")).toEqual([]);
    },
  );
}

for (const after of [false, true]) {
  for (const commit of [false, true]) {
    test.skipIf(!process.env.TEST_DATABASE_URL)(
      `1a19815d56: honor a person's concurrent ${after ? "after" : "pending"} message on ${commit ? "commit" : "rollback"}`,
      async () => {
        const { db, org, owner, running, delegate, interrupt, targets, notices, consultation } = await workspace();
        const first = await delegate("Conferir a versão");
        const run = await running(first);
        const msg = await insertMessage(db, {
          orgId: org.id,
          channelId: run.channelId,
          author: { type: "person", userId: owner.id },
          body: "Conferir também os anexos",
        });
        const rollback = new Error("cancel delivery");
        let stopping: ReturnType<typeof interrupt> | undefined;
        await db
          .transaction(async (tx) => {
            expect(await queueOnRun(tx, run.id, msg.id, { after })).toBe(true);
            stopping = interrupt();
            await waitForWriter(tx);
            if (!commit) throw rollback;
          })
          .catch((e) => {
            if (e !== rollback) throw e;
          });
        const response = await stopping;
        expect(response?.data?.stoppedRunIds).toEqual(commit ? [] : [run.id]);
        expect(await targets()).toMatchObject([
          {
            status: commit ? "running" : "canceled",
            pendingMessageIds: commit && !after ? [msg.id] : [],
            afterMessageIds: commit && after ? [msg.id] : [],
          },
        ]);
        expect((await consultation(first.id)).status).toBe(commit ? "open" : "failed");
        expect(await notices("agent_interrupted")).toHaveLength(commit ? 0 : 1);
      },
      30000,
    );
  }
}

test.each(["running", "waiting_input", "waiting_approval"] as const)(
  "1a19815d56 efc6f85cc7: only the delegator can interrupt its %s run, counting unread asks separately",
  async (state) => {
    const { db, org, owner, start, other, delegate, interrupt, targets, notices, consultation, running } =
      await workspace();
    const first = await delegate("Qual versão?");
    const run = await running(first);
    const read = await delegate("Qual a data?");
    expect(await takeInbox(db, run.id)).toEqual([read.messageId]);
    await addRunStep(db, run, "context", { steeredMessageIds: [read.messageId] });
    await setWorkspaceBusyMessageMode(db, owner.id, org.id, "steer");
    const now = await delegate("Quais dependências?");
    await setWorkspaceBusyMessageMode(db, owner.id, org.id, "queue");
    const later = await delegate("Conferir logs", { note: true });
    if (state !== "running") await transitionRun(db, run.id, "running", state);
    const before = await targets();
    expect(before).toMatchObject([
      { id: run.id, status: state, pendingMessageIds: [now.messageId], afterMessageIds: [later.messageId] },
    ]);
    const peer = await start(other.id);
    // Even another agent working for the same person cannot cancel these.
    expect(await interrupt(peer)).toMatchObject({ isError: true, data: { stoppedRunIds: [], cancelledQueued: 0 } });
    expect(await targets()).toEqual(before);
    expect(await notices("agent_interrupted")).toHaveLength(0);
    const result = await interrupt();
    expect(result.data).toMatchObject({ stoppedRunIds: [run.id], cancelledQueued: 2 });
    expect(result.content).toContain("2 queued");
    expect(result.content).toContain("1 active");
    expect(await targets()).toMatchObject([
      { id: run.id, status: "canceled", error: "delegator_interrupted", pendingMessageIds: [], afterMessageIds: [] },
    ]);
    for (const ask of [first, read, now, later]) {
      expect(await consultation(ask.id)).toMatchObject({
        status: "failed",
        reportedAt: expect.any(Date),
        answeredAt: expect.any(Date),
      });
    }
    await onConsultedRunFinished({ db }, run, "canceled");
    expect((await interrupt()).data).toMatchObject({ stoppedRunIds: [], cancelledQueued: 0 });
    expect(await notices("agent_interrupted")).toMatchObject([
      {
        channelId: run.channelId,
        meta: { notice: { text: "Duplicado", refs: { stoppedRunIds: [run.id], cancelledQueued: 2 } } },
      },
    ]);
    expect(await notices("consult_reply")).toEqual([]);
  },
);

test.each(["queued", "running"] as const)(
  "1a19815d56 2d4675be0d: a shared %s run keeps its trigger, other asks and replies in both queues",
  async (state) => {
    const f = await workspace();
    const { db, org, owner, other, target, requester, consultation } = f;
    const first = await f.delegate("Qual versão?");
    if (state === "running") await f.running(first);
    const [run] = await f.targets();
    if (!run) throw Error("Missing helper");
    const peer = await f.start(other.id);
    // Hand a legacy ask to this run independently of the inbox, as a transfer does.
    const share = async (text: string) => {
      const sent = await f.note(text, peer);
      await takeConsultation(db, { orgId: org.id, agentId: target.id, messageId: sent.message.id }, run.id);
      const ask = await consultation(sent.consultationId);
      expect(ask).toMatchObject({ targetRunId: run.id, status: "open" });
      return ask;
    };
    const kept = [first, await share("Conferir o horário")];
    expect(await isRunOwnedSolelyBy(db, run, requester.agentId)).toEqual({ owned: false, reason: "shared_run" });
    const queues = [];
    const dropped = [];
    for (const mode of ["steer", "queue"] as const) {
      await setWorkspaceBusyMessageMode(db, owner.id, org.id, mode);
      const reply = await db.transaction((tx) =>
        deliverNoticeToRun(tx, run, { kind: "consult_reply", text: "Aprovado", from: "@ops" }, { wake: false }),
      );
      const options = { after: mode === "queue" };
      expect(await queueOnRun(db, run.id, reply.message.id, options)).toBe(true);
      dropped.push(await f.delegate(`Qual é o prazo para ${mode}?`));
      const foreign = await share(`Revisar ${mode}`);
      kept.push(foreign);
      expect(await queueOnRun(db, run.id, foreign.messageId, options)).toBe(true);
      queues.push([reply.message.id, foreign.messageId]);
    }
    const replies = await f.notices("consult_reply");
    const response = await f.interrupt();
    expect(response.data).toMatchObject({ cancelledQueued: dropped.length, stoppedRunIds: [] });
    if (state === "running") expect(response.data).toMatchObject({ activeRefused: true, reasons: ["shared_run"] });
    expect(await f.targets()).toMatchObject([
      { id: run.id, status: state, pendingMessageIds: queues[0], afterMessageIds: queues[1] },
    ]);
    for (const ask of dropped)
      expect(await consultation(ask.id)).toMatchObject({ status: "failed", reportedAt: expect.any(Date) });
    for (const ask of kept) expect(await consultation(ask.id)).toEqual(ask);
    expect(await f.notices("consult_reply")).toEqual(replies);
    expect((await f.interrupt()).data).toMatchObject({ stoppedRunIds: [], cancelledQueued: 0 });
    expect(await f.notices("agent_interrupted")).toHaveLength(1);
  },
);

test("1a19815d56 b85d2202a3: a closed ask no longer shares a run and cannot be canceled twice", async () => {
  const f = await workspace();
  const { db, org, owner, target, other, requester, consultation } = f;
  const run = await f.running(await f.delegate("Qual versão?"));
  const peer = await f.start(other.id);
  const shared = await f.note("Conferir o horário", peer);
  await takeConsultation(db, { orgId: org.id, agentId: target.id, messageId: shared.message.id }, run.id);
  expect((await f.interrupt()).isError).toBe(true);
  await cancelRun({ db }, owner.id, org.id, peer.id, { chain: true });
  const closed = await consultation(shared.consultationId);
  expect(closed).toMatchObject({ status: "failed", reportedAt: expect.any(Date), targetRunId: run.id });
  expect(await isRunOwnedSolelyBy(db, run, requester.agentId)).toEqual({ owned: true });
  const channel = await f.start(target.id);
  expect((await f.interrupt()).data).toMatchObject({ stoppedRunIds: [run.id], cancelledQueued: 0 });
  expect(await consultation(closed.id)).toEqual(closed);
  expect((await f.targets()).find((r) => r.id === channel.id)).toEqual(channel);
  expect(await f.notices("consult_reply")).toEqual([]);
});

test.each(["parked", "taken"] as const)(
  "1a19815d56 aad72ece22 132050aa11: withdraw just the pending wakes of a %s request and reject late delivery",
  async (state) => {
    const { db, org, target, other, start, note, interrupt, consultation, targets } = await workspace();
    const sent = await note("Conferir as tarefas");
    const peer = await note("Verificar a versão", await start(other.id));
    const payload = { messageId: sent.message.id, agentId: target.id, trigger: "dm" as const, look: 1 };
    await enqueue(db, { orgId: org.id, kind: INBOX_JOB, payload });
    const claimed = await claimJobs(db, { workerId: "worker", skipKinds: ["agent_run.execute"] });
    expect(claimed.some((job) => job.kind === INBOX_JOB && job.payload.messageId === sent.message.id)).toBe(true);
    for (const kind of [INBOX_JOB, LATER_JOB]) {
      for (const job of [payload, { ...payload, agentId: other.id }, { ...payload, messageId: peer.message.id }])
        await enqueue(db, { orgId: org.id, kind, payload: job });
    }
    if (state === "taken") expect(await startNoteRun(db, sent.message, target.id)).toBeTruthy();
    const jobs = () =>
      db
        .select({ id: outbox.id, kind: outbox.kind, status: outbox.status, payload: outbox.payload })
        .from(outbox)
        .where(inArray(outbox.kind, [INBOX_JOB, LATER_JOB]))
        .orderBy(outbox.id);
    const before = await jobs();
    expect(before).toHaveLength(7);
    const keep = before.filter(
      (job) =>
        job.status !== "pending" || job.payload.messageId !== sent.message.id || job.payload.agentId !== target.id,
    );
    expect((await interrupt()).data).toMatchObject({ cancelledQueued: 1, stoppedRunIds: [] });
    expect(await consultation(sent.consultationId)).toMatchObject({ status: "failed", reportedAt: expect.any(Date) });
    expect(await consultation(peer.consultationId)).toMatchObject({ status: "open", targetRunId: null });
    await deliverParked(db, org.id, payload);
    expect(await startNoteRun(db, sent.message, target.id)).toBeNull();
    expect((await targets()).map((run) => run.status)).toEqual(state === "taken" ? ["canceled"] : []);
    expect(await jobs()).toEqual(keep);
  },
);

test.each(["exclusive", "shared"] as const)(
  "de25f08833 b85d2202a3 e4bc6274ce: only an authorized person can stop a chain (%s helper)",
  async (kind) => {
    const shared = kind === "shared";
    const { db, org, owner, caller, other, start, delegate, note, running, consultation, targets, notices } =
      await workspace();
    const person = await addMember(db, org.id, "member", "bia");
    const stranger = await addMember(db, org.id, "member", "leo");
    const asker = await start(caller.id, person.id);
    const first = await delegate("Qual versão?", { from: asker });
    const helper = await running(first);
    const child = await delegate("Confira os arquivos", { from: helper, to: other });
    const mine = [first];
    const theirs = [];
    const sibling = shared && (await start(caller.id, person.id));
    for (const mode of ["steer", "queue"] as const) {
      await setWorkspaceBusyMessageMode(db, owner.id, org.id, mode);
      mine.push(await delegate(`Verificar ${mode}`, { from: asker }));
      if (sibling) {
        const sent = await note(`Entregar ${mode}`, sibling, { laneKey: first.laneKey });
        theirs.push(await consultation(sent.consultationId));
      }
    }
    const pending = theirs.slice(0, 1).map((c) => c.messageId);
    const after = theirs.slice(1).map((c) => c.messageId);
    const before = await targets();
    expect(before).toMatchObject([
      {
        id: helper.id,
        status: "running",
        pendingMessageIds: [mine[1]?.messageId, ...pending],
        afterMessageIds: [mine[2]?.messageId, ...after],
      },
    ]);
    const stop = (id: string) => cancelRun({ db }, id, org.id, asker.id, { chain: true });
    await expect(stop(stranger.id)).rejects.toMatchObject({ code: "run.cancel_forbidden" });
    expect(await targets()).toEqual(before);
    for (const ask of [...mine, ...theirs, child]) expect(await consultation(ask.id)).toEqual(ask);
    expect((await stop(person.id)).status).toBe("canceled");
    expect(await targets()).toMatchObject([
      {
        id: helper.id,
        status: shared ? "running" : "canceled",
        pendingMessageIds: pending,
        afterMessageIds: after,
      },
    ]);
    for (const ask of mine)
      expect(await consultation(ask.id)).toMatchObject({ status: "failed", reportedAt: expect.any(Date) });
    for (const ask of theirs) expect(await consultation(ask.id)).toEqual(ask);
    expect(await consultation(child.id)).toMatchObject({ status: shared ? "open" : "failed" });
    expect(await db.select().from(agentRuns).where(eq(agentRuns.agentId, other.id))).toMatchObject([
      { id: child.targetRunId, status: shared ? "queued" : "canceled" },
    ]);
    expect(await notices("consult_reply")).toEqual([]);
  },
);

test("1a19815d56 aad72ece22: two simultaneous cancellations claim a parked ask once", async () => {
  const { note, interrupt, consultation, notices } = await workspace();
  const ask = await note("Verificar a entrega");
  const results = await Promise.all([interrupt(), interrupt()]);
  expect(results.map((r) => r.data?.cancelledQueued).sort()).toEqual([0, 1]);
  expect(await consultation(ask.consultationId)).toMatchObject({ status: "failed", reportedAt: expect.any(Date) });
  expect(await notices("agent_interrupted")).toHaveLength(1);
});
