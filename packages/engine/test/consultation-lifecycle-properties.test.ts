import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import {
  type AgentRun,
  addRunStep,
  answersOpen,
  BUSY_MESSAGE_MODES,
  buildRunContext,
  CONSULTATION_HUNG_MS,
  CONSULTATION_TTL_MS,
  claimJobs,
  createAgent,
  createAgentRuns,
  drainOutbox,
  executeRun,
  expireConsultations,
  holdRunsForRestart,
  INBOX_JOB,
  insertMessage,
  isAsyncConsultation,
  isHandledDuplicateWake,
  isQuietWake,
  LATER_JOB,
  onConsultedRunFinished,
  openAgentDm,
  queueOnRun,
  releaseInbox,
  sendNote,
  sentOpen,
  setAgentScopes,
  setWorkspaceBusyMessageMode,
  steeredMessageIds,
  takeInbox,
  transitionRun,
} from "../src";
import { openRoutineRoom } from "../src/routine-room";
import { addMember, everyoneWithout, type Fixture, setup } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

const { agentConsultations, agentRuns, messages } = schema;
let fixture: Fixture | undefined;
afterEach(async () => {
  const open = fixture;
  fixture = undefined;
  await open?.close();
});

async function workspace(options: Parameters<typeof setup>[0] = {}) {
  fixture = await setup({ askAgent: true, ...options });
  const f = fixture;
  const infra = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Infra", handle: "infra", credentialId: f.credential.id, autonomyBrakes: { maxUnrequested: 1 } },
    { model: f.agent.model },
  );
  return { f, infra };
}

async function start(f: Fixture, { background = false, userId = f.owner.id } = {}) {
  const brief = {
    routineId: Bun.randomUUIDv7(),
    routineRunId: Bun.randomUUIDv7(),
    creatorUserId: userId,
    deliverTo: { channelId: f.general.id, threadId: null },
  };
  const room = background ? await openRoutineRoom(f.db, f.org.id, f.agent.id, brief.routineId) : f.general;
  const trigger = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: room.id,
    meta: background ? { routineBrief: brief, background } : {},
    author: { type: "person", userId },
    body: "Conferir a entrega",
  });
  const [created] = await f.db.transaction((tx) =>
    createAgentRuns(tx, trigger, [f.agent.id], "mention", { background }),
  );
  const run = created && (await transitionRun(f.db, created.id, "queued", "running"));
  if (!run) throw new Error("Missing requester");
  return run;
}

type Operation = "ask_agent" | "tell_agent";
async function invoke(f: Fixture, asker: AgentRun, name: Operation, input: Record<string, unknown>) {
  if (!f.tools) throw new Error("Missing tools");
  const result = await f.tools.invoke(
    { ...asker, db: f.db, runId: asker.id },
    {
      toolUseId: Bun.randomUUIDv7(),
      name,
      input,
    },
  );
  if (result.type !== "result") throw new Error("Expected immediate tool output");
  expect(result.output.data?.pause).toBeUndefined();
  return result.output;
}

async function send(f: Fixture, asker: AgentRun, name: Operation, input: Record<string, unknown>) {
  const output = await invoke(f, asker, name, input);
  const id = (output.data?.consultation as { id?: string } | undefined)?.id;
  if (!id || output.isError) throw new Error(output.content);
  const [row] = await f.db.select().from(agentConsultations).where(eq(agentConsultations.id, id));
  if (!row) throw new Error("Missing consultation");
  expect(isAsyncConsultation(row)).toBe(true);
  return row;
}

async function finish(f: Fixture, id: string | null, status: "done" | "failed" | "canceled" = "done") {
  const target = id && (await transitionRun(f.db, id, "queued", "running"));
  if (!target) throw new Error("Expected a queued helper");
  const reply =
    status === "done"
      ? await insertMessage(f.db, {
          orgId: target.orgId,
          channelId: target.channelId,
          author: { type: "agent", agentId: target.agentId, runId: target.id, hop: target.hop },
          body: "A versão 42 foi entregue na sexta-feira.",
        })
      : null;
  await transitionRun(f.db, target.id, "running", status, { replyMessageId: reply?.id });
  return onConsultedRunFinished(f, target, status);
}

const replies = (f: Fixture) =>
  f.db
    .select({
      channelId: messages.channelId,
      id: messages.id,
      refs: sql<Record<string, string>>`${messages.meta} -> 'notice' -> 'refs'`,
    })
    .from(messages)
    .where(sql`${messages.meta} -> 'notice' ->> 'kind' = 'consult_reply'`);

const dmStates = ["new", "active", "archived"] as const;

async function noteCase(state: (typeof dmStates)[number]) {
  const { f, infra } = await workspace();
  const { orgId, agentId, id: runId, hop } = await start(f);
  const dm = state === "new" ? null : await openAgentDm(f.db, orgId, agentId, infra.id);
  if (dm && state === "archived")
    await f.db.update(schema.channels).set({ archivedAt: new Date() }).where(eq(schema.channels.id, dm.id));
  const input = {
    orgId,
    runId,
    agentId,
    hop,
    targetAgentId: infra.id,
    chain: [agentId],
    body: "Entrega concluída",
    deferStart: true,
  };
  return { f, dm, input };
}

test.each([...dmStates])(
  "1c4cdde8b1 89d5351474: opening the %s DM preserves one note and a two-query retry",
  async (state) => {
    const { f, dm, input } = await noteCase(state);
    const tell = (body: string) => sendNote(f.db, { ...input, body });
    const sent = await Promise.all(["Entrega concluída!", "entrega concluida", "ENTREGA  CONCLUÍDA"].map(tell));
    expect(sent.filter(Boolean)).toHaveLength(1);
    const [note] = await f.db.select().from(agentConsultations);
    if (!note) throw Error("Missing note");
    const [channel] = await f.db.select().from(schema.channels).where(eq(schema.channels.id, note.channelId));
    expect(channel?.archivedAt).toBeNull();
    if (dm) expect(channel?.id).toBe(dm.id);
    const retry = await countQueries(() => tell("entrega concluída."));
    expect(retry.result).toBeNull();
    expect(retry.queries).toBeLessThanOrEqual(2);
    await f.db.update(agentConsultations).set({ status: "expired" }).where(eq(agentConsultations.id, note.id));
    expect((await tell("entrega concluída."))?.consultationId).toBeTruthy();
  },
);

for (const state of dmStates) {
  for (const commit of [true, false]) {
    test.skipIf(!process.env.TEST_DATABASE_URL)(
      `1c4cdde8b1: a retry sees the previous writer's ${commit ? "commit" : "rollback"} after waiting on a ${state} DM`,
      async () => {
        const { f, dm, input } = await noteCase(state);
        const rollback = new Error("roll back first delivery");
        let next: ReturnType<typeof sendNote> | undefined;
        await f.db
          .transaction(async (tx) => {
            // An older server locks this sender and DM before looking for duplicates.
            if (dm && state === "active")
              await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`note:${dm.id}:${input.agentId}`}))`);
            else expect(await sendNote(tx, input)).not.toBeNull();
            next = sendNote(f.db, input);
            await waitForWriter(tx);
            if (state === "active") expect(await sendNote(tx, input)).not.toBeNull();
            if (!commit) throw rollback;
          })
          .catch((e) => {
            if (e !== rollback) throw e;
          });
        expect(next).toBeDefined();
        expect((await next) === null).toBe(commit);
        expect(await f.db.select().from(agentConsultations)).toHaveLength(1);
      },
    );
  }
}

test.each(["tell", "mention", "legacy"])(
  "a97a3ea2db ae0aed521f: a heads-up cannot swallow later work or its return path (%s)",
  async (path) => {
    const { f, infra } = await workspace();
    const asker = await start(f);
    const first = await send(f, asker, "tell_agent", { agent: "infra", message: "Versão publicada", heads_up: true });
    if (path === "legacy")
      await f.db.update(agentConsultations).set({ expectsReply: true }).where(eq(agentConsultations.id, first.id));
    if (!first.targetRunId) throw Error("Missing helper");
    const target = { orgId: f.org.id, id: first.targetRunId };
    expect(await answersOpen(f.db, target)).toBe(false);
    const work =
      path === "tell"
        ? await Promise.all(
            ["versao  publicada?", "Versão publicada!"].map((message) =>
              invoke(f, asker, "tell_agent", { agent: "infra", message }),
            ),
          )
        : await sendNote(f.db, {
            orgId: f.org.id,
            runId: asker.id,
            agentId: f.agent.id,
            targetAgentId: infra.id,
            hop: asker.hop,
            body: "Confirme a versão",
            chain: [f.agent.id],
            fromMention: true,
            laneKey: first.laneKey,
          });
    const rows = await f.db.select().from(agentConsultations);
    expect(rows).toHaveLength(2);
    const task = rows.find((r) => r.id !== first.id);
    if (!task) throw Error("Missing task");
    expect(task).toMatchObject({ expectsReply: true, targetRunId: first.targetRunId });
    if (Array.isArray(work)) expect(work.filter((r) => r.data?.consultation)).toHaveLength(1);
    else expect(work?.consultationId).toBe(task.id);
    expect(await sentOpen(f.db, asker)).toBe(true);
    expect(await answersOpen(f.db, target)).toBe(true);
    expect(await takeInbox(f.db, target.id)).toEqual([task.messageId]);
    await finish(f, first.targetRunId);
    expect((await replies(f)).map((r) => r.refs.consultationId)).toEqual([task.id]);
  },
);

test.each(["task", "news", "legacy"])(
  "a97a3ea2db: a nested %s response enters the active sender's inbox only if requested",
  async (kind) => {
    const { f } = await workspace();
    const ops = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ops", handle: "ops", credentialId: f.credential.id },
      { model: f.agent.model },
    );
    const root = await send(f, await start(f), "tell_agent", { agent: "infra", message: "Revise a entrega" });
    const helper = root.targetRunId && (await transitionRun(f.db, root.targetRunId, "queued", "running"));
    if (!helper) throw Error("Missing helper");
    const sub = await send(f, helper, "tell_agent", {
      agent: ops.handle,
      message: "Versão publicada",
      heads_up: kind !== "task",
    });
    if (kind === "legacy")
      await f.db.update(agentConsultations).set({ expectsReply: true }).where(eq(agentConsultations.id, sub.id));
    await finish(f, sub.targetRunId);
    const back = await replies(f);
    expect(back.map((n) => n.refs.consultationId)).toEqual([sub.id]);
    const [parent] = await f.db.select().from(agentConsultations).where(eq(agentConsultations.id, root.id));
    expect(!!parent?.answer).toBe(kind === "task");
    expect(await takeInbox(f.db, helper.id)).toEqual(kind === "task" ? back.map((r) => r.id) : []);
  },
);

test.each([0, 1, 2])(
  "2f92b3e1f6: only a completed requester consumes the inbox answer across %i restarts",
  async (restarts) => {
    const { f } = await workspace({
      toolSources: [
        {
          name: "checkpoint",
          tools: async () => [
            {
              name: "checkpoint",
              description: "Checkpoint",
              scope: "",
              inputSchema: { type: "object", properties: {} },
              async execute() {
                holdRunsForRestart(true);
                return { content: "ok" };
              },
            },
          ],
        },
      ],
      reply: (_, call) =>
        call <= restarts
          ? { chunks: [], toolUses: [{ name: "checkpoint", input: {} }] }
          : { chunks: ["A versão entregue foi a 42."] },
    });
    await setWorkspaceBusyMessageMode(f.db, f.owner.id, f.org.id, "steer");
    const asker = await start(f);
    const q = await send(f, asker, "ask_agent", { agent: "infra", question: "Qual versão foi instalada?" });
    await finish(f, q.targetRunId);
    const [notice] = await replies(f);
    if (!notice) throw Error("Missing answer");
    const [message] = await f.db.select().from(messages).where(eq(messages.id, notice.id));
    const current = async () =>
      (await f.db.select().from(agentConsultations).where(eq(agentConsultations.id, q.id)))[0];
    for (let i = 0; i <= restarts; i++) {
      expect((await current())?.handledAt).toBeNull();
      try {
        await drainOutbox(f.db, f.handlers, { maxBatches: 1 });
      } finally {
        holdRunsForRestart(false);
      }
      expect(f.provider.calls).toHaveLength(i + 1);
    }
    expect(await steeredMessageIds(f.db, f.org.id, [asker.id])).toEqual([notice.id]);
    expect(JSON.stringify(f.provider.calls.at(-1)?.request.messages)).toContain("versão 42");
    expect((await current())?.handledByRunId).toBe(asker.id);
    expect(await isHandledDuplicateWake(f.db, asker, message?.meta)).toBe(true);
  },
);

test.each(["question", "work", "news"])(
  "2f92b3e1f6 ae0aed521f: a heads-up followed by %s can end silently only when nobody expects a reply",
  async (kind) => {
    const { f } = await workspace({ reply: () => ({ chunks: [] }) });
    await setWorkspaceBusyMessageMode(f.db, f.owner.id, f.org.id, "steer");
    const asker = await start(f);
    const first = await send(f, asker, "tell_agent", { agent: "infra", message: "Versão publicada", heads_up: true });
    const next =
      kind === "question"
        ? await send(f, asker, "ask_agent", { agent: "infra", question: "Qual versão foi instalada?" })
        : await send(f, asker, "tell_agent", {
            agent: "infra",
            message: "Confira a versão",
            heads_up: kind === "news",
          });
    if (!first.targetRunId) throw Error("Missing helper");
    expect(next.targetRunId).toBe(first.targetRunId);
    expect(next.expectsReply).toBe(kind !== "news");
    await executeRun(f.jobDeps, first.targetRunId, { finalAttempt: true });
    const [target] = await f.db.select().from(agentRuns).where(eq(agentRuns.id, first.targetRunId));
    expect(JSON.stringify(f.provider.calls[0]?.request.messages)).toContain(next.question);
    const system = f.provider.calls[0]?.request.system;
    const where = Array.isArray(system) ? system.find((b) => b.text.startsWith("# Where you are"))?.text : system;
    expect(JSON.stringify(f.provider.calls[0]?.request.messages).includes("No reply is expected for this note")).toBe(
      kind === "news",
    );
    expect(where).toContain("The opening note is a heads-up");
    expect(where).not.toContain("Always reply explicitly");
    expect(where).not.toContain("send_dm");
    expect(where).not.toContain("search_context");
    expect(where).not.toContain("ask_user");
    expect(f.provider.calls.length).toBe(kind === "news" ? 1 : 2);
    expect(target?.status).toBe(kind === "news" ? "done" : "failed");
    expect(target?.error).toBe(kind === "news" ? null : "empty_reply");
    if (!target) throw Error("Missing helper");
    const [trigger] = await f.db.select().from(messages).where(eq(messages.id, first.messageId));
    expect(await steeredMessageIds(f.db, f.org.id, [target.id])).toEqual([next.messageId]);
    expect(await isQuietWake(f.db, { ...target, transcript: target.transcript ?? {} }, trigger?.meta, [])).toBe(
      kind === "news",
    );
    expect((await replies(f)).map((r) => r.refs.consultationId)).toEqual(kind === "news" ? [] : [next.id]);
  },
);

test.each([true, false])(
  "c4ce8e1cb4 20464fb990: guidance for agent DMs follows the built-ins available to this run (chat tools %s)",
  async (chatTools) => {
    const { f, infra } = await workspace({ askUser: !chatTools, chatTools, contextTools: true });
    const asker = await start(f);
    const question = await send(f, asker, "ask_agent", { agent: "infra", question: "Quando foi a entrega?" });
    const [target] = await f.db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, question.targetRunId ?? ""));
    if (!target || !f.tools) throw Error("Missing helper");
    for (const search of [true, false, true]) {
      await setAgentScopes(
        f.db,
        f.owner.id,
        f.org.id,
        infra.id,
        search ? [{ connectionId: null, scope: "context:read" }] : [],
      );
      const grants = await f.tools.granted({ ...target, db: f.db, runId: target.id });
      const names = new Set(grants.map((g) => g.name));
      expect(names.has("ask_user")).toBe(!chatTools);
      expect(names.has("send_dm")).toBe(chatTools);
      expect(names.has("search_context")).toBe(search);
      for (const grantedTools of [grants, [], grants.map((g) => ({ ...g, connectionId: Bun.randomUUIDv7() }))]) {
        const ctx = await buildRunContext(f.db, target, infra, {
          maxMessages: 30,
          toolsAvailable: grantedTools.length > 0,
          grantedTools,
        });
        const where = ctx.system.find((b) => b.text.startsWith("# Where you are"))?.text;
        expect(where).toContain("Status: done | partial | blocked");
        expect(where).toContain("Unblock:");
        expect(where?.includes("and goes on to")).toBe(grantedTools === grants);
        for (const [name, phrase] of [
          ["send_dm", "send_dm"],
          ["search_context", "search_context"],
          ["ask_user", "ask_user"],
          ["tell_agent", "heads_up: true"],
        ] as const) {
          expect(where?.includes(phrase), name).toBe(grantedTools.some((g) => g.name === name && !g.connectionId));
        }
      }
    }
  },
);

test("1a19815d56 66074ef0f9: live steering and restarts see only context steps of the requested runs and organization", async () => {
  const { f } = await workspace();
  const a = await start(f);
  const b = await start(f);
  const org = f.org.id;
  for (const [run, other] of [
    [a, b],
    [b, a],
  ] as const) {
    const id = run.triggerMessageId;
    for (const live of [true, false]) {
      await addRunStep(f.db, run, "context", { live, steeredMessageIds: [id, id, null, 3] });
      await addRunStep(f.db, run, "context", { live, steeredMessageIds: other.triggerMessageId });
      await addRunStep(f.db, run, "tool_result", { steeredMessageIds: [other.triggerMessageId] });
    }
    expect(await steeredMessageIds(f.db, org, [run.id])).toEqual([id]);
    expect(await steeredMessageIds(f.db, Bun.randomUUIDv7(), [run.id])).toEqual([]);
  }
  for (const ids of [[], [a.id, b.id], [b.id, a.id, a.id]]) {
    const results = await steeredMessageIds(f.db, org, ids);
    expect(results.sort()).toEqual(ids.length ? [a.triggerMessageId, b.triggerMessageId].sort() : []);
  }
});

test.each([true, false])(
  "93dee08972 d18f19e0e9: a routine's tell_agent receipt matches actual delivery with heads_up=%s",
  async (heads_up) => {
    const { f } = await workspace();
    const routine = await start(f, { background: true });
    const output = await invoke(f, routine, "tell_agent", { agent: "infra", message: "Versão publicada", heads_up });
    const [row] = await f.db.select().from(agentConsultations).where(eq(agentConsultations.askerRunId, routine.id));
    if (!row) throw Error(output.content);
    expect(row.expectsReply).toBe(!heads_up);
    expect(await sentOpen(f.db, routine)).toBe(!heads_up);
    expect(output.content.includes("no reply expected")).toBe(heads_up);
    expect(output.content.includes("where this routine reports")).toBe(!heads_up);
    await finish(f, row.targetRunId);
    expect((await replies(f)).length).toBe(heads_up ? 0 : 1);
  },
);

test.each([...BUSY_MESSAGE_MODES])(
  "fbdb629809 a hung helper stops without restarting on an unread %s request",
  async (mode) => {
    const { f, infra } = await workspace();
    await setWorkspaceBusyMessageMode(f.db, f.owner.id, f.org.id, mode);
    const asker = await start(f);
    const first = await send(f, asker, "ask_agent", { agent: "infra", question: "Qual versão?" });
    if (!first.targetRunId) throw new Error("Missing helper");
    await transitionRun(f.db, first.targetRunId, "queued", "running");
    const second = await send(f, asker, "ask_agent", { agent: "infra", question: "Qual data?" });
    const targets = () => f.db.select().from(agentRuns).where(eq(agentRuns.agentId, infra.id));
    const [target] = await targets();
    if (!target) throw new Error("Missing target");
    expect([first.targetRunId, second.targetRunId]).toEqual([target.id, target.id]);
    expect(mode === "steer" ? target.pendingMessageIds : target.afterMessageIds).toEqual([second.messageId]);
    const since = second.createdAt.getTime();
    await transitionRun(f.db, target.id, "running", "waiting_input", {
      transcript: { roomWaitSince: since, waitingForBrain: { code: "busy" } },
    });
    expect(await expireConsultations(f, new Date(since + CONSULTATION_TTL_MS))).toBe(0);
    expect(await expireConsultations(f, new Date(since + CONSULTATION_HUNG_MS))).toBe(2);
    expect(await expireConsultations(f, new Date(since + CONSULTATION_HUNG_MS * 2))).toBe(0);
    const notices = await replies(f);
    expect(notices.map((n) => n.refs.consultationId).sort()).toEqual([first.id, second.id].sort());
    expect(notices.map((n) => n.refs.status)).toEqual(["failed", "failed"]);
    expect((await targets()).map((r) => [r.id, r.status, r.error])).toEqual([
      [target.id, "canceled", "consultation_expired"],
    ]);
  },
);

test.each([...BUSY_MESSAGE_MODES])(
  "fbdb629809: a single expired %s request leaves a shared run and its other unread work intact",
  async (mode) => {
    const { f, infra } = await workspace();
    await setWorkspaceBusyMessageMode(f.db, f.owner.id, f.org.id, mode);
    const asker = await start(f);
    const first = await send(f, asker, "ask_agent", { agent: "infra", question: "Qual versão?" });
    if (!first.targetRunId) throw new Error("Missing helper");
    await transitionRun(f.db, first.targetRunId, "queued", "running");
    const more = await send(f, asker, "ask_agent", { agent: "infra", question: "Qual data?" });
    const kept = await send(f, asker, "ask_agent", { agent: "infra", question: "Qual equipe?" });
    const since = kept.createdAt.getTime();
    const until = since + CONSULTATION_HUNG_MS;
    for (const id of [first.id, kept.id]) {
      await f.db
        .update(agentConsultations)
        .set({ expiresAt: new Date(until + CONSULTATION_TTL_MS * 2) })
        .where(eq(agentConsultations.id, id));
    }
    await transitionRun(f.db, first.targetRunId, "running", "waiting_input", {
      transcript: { roomWaitSince: since, waitingForBrain: { code: "busy" } },
    });
    expect(await expireConsultations(f, new Date(until))).toBe(1);
    const helpers = await f.db.select().from(agentRuns).where(eq(agentRuns.agentId, infra.id));
    expect(helpers).toHaveLength(1);
    expect(helpers[0]).toMatchObject({
      id: first.targetRunId,
      status: "waiting_input",
      pendingMessageIds: mode === "steer" ? [kept.messageId] : [],
      afterMessageIds: mode === "queue" ? [kept.messageId] : [],
    });
    const status = await f.db
      .select({ id: agentConsultations.id, status: agentConsultations.status })
      .from(agentConsultations)
      .where(eq(agentConsultations.targetRunId, first.targetRunId));
    expect(Object.fromEntries(status.map((r) => [r.id, r.status]))).toEqual({
      [first.id]: "open",
      [more.id]: "failed",
      [kept.id]: "open",
    });
  },
);

test.each([...BUSY_MESSAGE_MODES])(
  "de25f08833: handing on a %s inbox skips redelivered closed asks but passes on a fresh one",
  async (mode) => {
    const { f } = await workspace();
    const asker = await start(f);
    const closed = await send(f, asker, "ask_agent", { agent: "infra", question: "Qual versão?" });
    await finish(f, closed.targetRunId);
    const next = await send(f, asker, "ask_agent", { agent: "infra", question: "Qual data?" });
    const working = next.targetRunId && (await transitionRun(f.db, next.targetRunId, "queued", "running"));
    if (!working) throw Error("Missing helper");
    const fresh = await send(f, asker, "ask_agent", { agent: "infra", question: "Qual equipe?" });
    expect(fresh.targetRunId).toBe(working.id);
    // A stale delivery can reach the run even after the sweep withdrew the original.
    expect(await queueOnRun(f.db, working.id, closed.messageId, { after: mode === "queue" })).toBe(true);
    await transitionRun(f.db, working.id, "running", "failed");
    const moved = await releaseInbox(f.db, f.pubsub, working, { reason: "failed" });
    expect(moved?.messageIds).toEqual([fresh.messageId]);
    const rows = await f.db.select().from(agentConsultations);
    expect(rows.find((r) => r.id === closed.id)).toMatchObject({ status: "answered", targetRunId: closed.targetRunId });
    expect(rows.find((r) => r.id === fresh.id)).toMatchObject({ status: "open", targetRunId: moved?.runId });
    expect(await releaseInbox(f.db, f.pubsub, working, { reason: "failed" })).toBeNull();
  },
);

test.each(["done", "failed", "canceled"] as const)(
  "fbdb629809 7b1bfeb2d4 ae0aed521f a shared run ending in %s closes every request once and sends one wake",
  async (status) => {
    const { f } = await workspace();
    const asker = await start(f);
    const question = { agent: "infra", question: "Qual versão?" };
    // Legacy wait requests cannot silently park a new run.
    expect(await invoke(f, asker, "ask_agent", { ...question, wait: true })).toMatchObject({
      isError: true,
      data: { code: "tool.invalid_input" },
    });
    const first = await send(f, asker, "ask_agent", question);
    const second = await send(f, asker, "ask_agent", { agent: "infra", question: "Qual data?" });
    const note = await send(f, asker, "tell_agent", { agent: "infra", message: "Confira a entrega" });
    const silent = await send(f, asker, "tell_agent", { agent: "infra", message: "Saiu a versão", heads_up: true });
    if (!first.targetRunId) throw new Error("Missing helper");
    const target = { id: first.targetRunId, orgId: f.org.id };
    const joined = [second, note, silent];
    expect(joined.map((r) => r.targetRunId)).toEqual(joined.map(() => target.id));
    expect(await takeInbox(f.db, target.id)).toEqual(joined.map((r) => r.messageId));
    expect(await takeInbox(f.db, asker.id)).toEqual([]);
    const closed = await finish(f, target.id, status);
    expect(closed.map((r) => r.id).sort()).toEqual([first, ...joined].map((r) => r.id).sort());
    expect(await onConsultedRunFinished(f, target, status)).toEqual([]);
    expect(await sentOpen(f.db, asker)).toBe(false);
    const notices = await replies(f);
    const expected = [first.id, second.id, note.id].sort();
    expect(notices.map((n) => n.refs.consultationId).sort()).toEqual(expected);
    const wakes = notices.filter((n) => n.refs.wake === "1");
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.refs.consultationIds?.split(",").sort()).toEqual(expected);
    expect((await takeInbox(f.db, asker.id)).sort()).toEqual(notices.map((n) => n.id).sort());
    for (const n of notices) expect(n.refs.status).toBe(status === "done" ? "answered" : "failed");
  },
);

for (const kind of [INBOX_JOB, LATER_JOB]) {
  test.each(["before", "after"])(
    `132050aa11 d18f19e0e9 de25f08833 ${kind} starts only a still-open hand-off (%s expiry)`,
    async (when) => {
      const { f, infra } = await workspace();
      const routine = await start(f, { background: true });
      const silent = await send(f, routine, "tell_agent", {
        agent: "infra",
        message: "Versão 42 saiu",
        heads_up: true,
      });
      expect(silent.expectsReply).toBe(false);
      expect(await sentOpen(f.db, routine)).toBe(false);
      // Routine work fills the autonomous work quota. A personal request bypasses it but still respects the task limit.
      if (kind === INBOX_JOB)
        await f.db.update(schema.agents).set({ taskLimit: 1 }).where(eq(schema.agents.id, infra.id));
      const asker = kind === LATER_JOB ? routine : await start(f);
      const held = await send(f, asker, "tell_agent", { agent: "infra", message: "Confira a versão instalada" });
      expect(held.targetRunId).toBeNull();
      expect(await sentOpen(f.db, asker)).toBe(true);
      await finish(f, silent.targetRunId);
      expect(await replies(f)).toEqual([]);
      // Claim just before the deadline, then vary whether the sweep or the worker runs first.
      const deadline = held.createdAt.getTime() + CONSULTATION_HUNG_MS;
      const claimed = await claimJobs(f.db, {
        workerId: "worker",
        skipKinds: ["agent_run.execute"],
        now: new Date(deadline - 1),
      });
      const job = claimed.find((j) => j.kind === kind);
      if (!job) throw new Error("Missing deferred wake");
      expect(job.payload).toMatchObject({ messageId: held.messageId, agentId: infra.id });
      if (kind === LATER_JOB) expect(job.payload.reportIn).toMatchObject({ channelId: f.general.id });
      const handle = f.handlers[kind];
      if (!handle) throw new Error("Missing job handler");
      if (when === "after") expect(await expireConsultations(f, new Date(deadline))).toBe(1);
      // Delivery is at least once. Redelivery cannot reopen an expired note or duplicate a current run.
      await handle(job, { finalAttempt: false });
      await handle(job, { finalAttempt: false });
      const runs = await f.db.select().from(agentRuns).where(eq(agentRuns.triggerMessageId, held.messageId));
      const [row] = await f.db.select().from(agentConsultations).where(eq(agentConsultations.id, held.id));
      if (when === "after") {
        expect(runs.map((r) => r.status)).toEqual([]);
        expect(row).toMatchObject({ status: "failed", targetRunId: null });
      } else {
        expect(runs).toHaveLength(1);
        expect(row).toMatchObject({ status: "open", targetRunId: runs[0]?.id });
        await finish(f, row?.targetRunId ?? null);
      }
      expect(await sentOpen(f.db, asker)).toBe(false);
      expect((await replies(f)).map((n) => [n.channelId, n.refs.consultationId, n.refs.status])).toEqual([
        [f.general.id, held.id, when === "after" ? "failed" : "answered"],
      ]);
    },
  );
}

test("8eb4cb1a1f consultation suggestions follow the speaker's role and agent ownership", async () => {
  const { f } = await workspace();
  const member = await addMember(f.db, f.org.id, "member");
  await f.db.update(schema.agents).set({ ownerUserId: member.id }).where(eq(schema.agents.id, f.agent.id));
  await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Info", handle: "info", ownerUserId: member.id, credentialId: f.credential.id },
    { model: f.agent.model },
  );
  const asker = await start(f, { userId: member.id });
  for (const allowed of [true, false]) {
    if (!allowed) await everyoneWithout(f.db, f.org.id, "talk_to_agents");
    for (const name of ["ask_agent", "tell_agent"] as const) {
      const what = name === "ask_agent" ? { question: "Qual versão?" } : { message: "Confira a entrega" };
      const unknown = await invoke(f, asker, name, { ...what, agent: "infx" });
      expect(unknown.isError).toBe(true);
      expect(unknown.content).toContain("@info");
      expect(unknown.content.includes("@infra")).toBe(allowed);
      expect(unknown.content).not.toContain("@dev");
      if (!allowed) expect((await invoke(f, asker, name, { ...what, agent: "infra" })).isError).toBe(true);
    }
  }
  expect(await f.db.select().from(agentConsultations)).toEqual([]);
});

// A real second connection waits on a row while the first changes it. Only the server driver has a pool.
for (const change of ["handoff", "renewal", "extension"] as const) {
  test.skipIf(!process.env.TEST_DATABASE_URL)(
    `de25f08833 fbdb629809: a stale sweep cannot override a concurrent ${change}`,
    async () => {
      const { f } = await workspace();
      const asker = await start(f, { background: true });
      const first = await send(f, asker, "tell_agent", {
        agent: "infra",
        message: "Versão instalada?",
        heads_up: true,
      });
      const held = await send(f, asker, "tell_agent", { agent: "infra", message: "Confira a entrega" });
      expect(held.targetRunId).toBeNull();
      if (!first.targetRunId) throw Error("Missing helper");
      await finish(f, first.targetRunId);
      const now = new Date(
        held.createdAt.getTime() + (change === "extension" ? CONSULTATION_TTL_MS : CONSULTATION_HUNG_MS),
      );
      const renewed = change === "handoff" ? held.expiresAt : new Date(now.getTime() + 2 * CONSULTATION_TTL_MS);
      const match = eq(agentConsultations.id, held.id);
      const { sweep } = await f.db.transaction(async (tx) => {
        // A transfer can end up with the same empty destination, or a worker can extend the deadline.
        if (change === "handoff")
          await tx.update(agentConsultations).set({ targetRunId: first.targetRunId }).where(match);
        await tx.update(agentConsultations).set({ targetRunId: null, expiresAt: renewed }).where(match);
        const sweep = expireConsultations(f, now);
        await waitForWriter(tx);
        return { sweep };
      });
      expect(await sweep).toBe(0);
      const [after] = await f.db.select().from(agentConsultations).where(match);
      expect(after).toMatchObject({ status: "open", targetRunId: null });
      expect(after?.expiresAt.getTime()).toBe(renewed.getTime());
      expect(await replies(f)).toEqual([]);
      // A fresh pass can still expire a wake that never found a helper.
      expect(await expireConsultations(f, new Date(renewed.getTime() + CONSULTATION_HUNG_MS))).toBe(1);
    },
    30000,
  );
}
