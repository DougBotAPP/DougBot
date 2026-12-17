import { afterEach, describe, expect, test } from "bun:test";
import { and, asc, eq, schema, sql } from "@dougbot/db";
import {
  buildRunContext,
  consultationConversation,
  createAgent,
  createAgentRuns,
  createAskAgentToolSource,
  createInterruptAgentToolSource,
  INBOX_JOB,
  insertMessage,
  isHandledDuplicateWake,
  markConsultationsHandled,
  openAgentDm,
  openDm,
  postPersonMessage,
  replyThreadOf,
  sendMessageCall,
  startSession,
  type ToolContext,
} from "../src";
import { agentsDmReads, readerOfRun } from "../src/agents-dm-reads";
import { resolveBrain } from "../src/brains/select";
import { statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";
import { pairMachine, RUNNER } from "./machine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.machineHub?.stop();
  await f?.close();
});

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

async function makeAgent(handle: string, name: string, extra?: { taskLimit?: number }) {
  const created = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    {
      name,
      handle,
      role: name,
      instructions: `You are ${name}.`,
      credentialId: f.credential.id,
    },
    { model: "claude-sonnet-5-5" },
  );
  if (extra?.taskLimit !== undefined) {
    await f.db
      .update(schema.agents)
      .set({ taskLimit: extra.taskLimit })
      .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.id, created.id)));
  }
  return created;
}

function toolCtx(run: typeof schema.agentRuns.$inferSelect, triggerMessageId = run.triggerMessageId): ToolContext {
  return {
    db: f.db,
    orgId: f.org.id,
    agentId: run.agentId,
    runId: run.id,
    channelId: run.channelId,
    threadRootId: run.threadRootId,
    triggerMessageId,
    replyInThread: run.replyInThread,
    background: run.background,
    approved: true,
  };
}

async function getAskAndTellTools(ctx: ToolContext) {
  const source = createAskAgentToolSource({ pubsub: f.pubsub });
  const tools = await source.tools(ctx);
  const ask = tools.find((t) => t.name === "ask_agent");
  const tell = tools.find((t) => t.name === "tell_agent");
  if (!ask || !tell) throw new Error("Missing ask_agent/tell_agent tools");
  return { ask, tell };
}

describe("delegation threads (ADR doug-0196)", () => {
  test("two origin threads of the same pair send identical notes into isolated threads without dedupe collision or history/read bleed", async () => {
    f = await setup();
    const swe = await makeAgent("swe", "SWE");

    const root1 = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Thread 1: login",
    });
    const root2 = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Thread 2: billing",
    });
    const reply1 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: root1.id,
      author: { type: "person", userId: f.owner.id },
      body: "pede pro @swe rodar os testes",
    });
    const reply2 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: root2.id,
      author: { type: "person", userId: f.owner.id },
      body: "pede pro @swe rodar os testes",
    });
    const [devRun1] = await createAgentRuns(f.db, reply1, [f.agent.id], "mention");
    const [devRun2] = await createAgentRuns(f.db, reply2, [f.agent.id], "mention");

    const ctx1 = toolCtx(must(devRun1, "devRun1"));
    const ctx2 = toolCtx(must(devRun2, "devRun2"));
    const { tell } = await getAskAndTellTools(ctx1);

    // Exact same body ("rode os testes") from two different threads must NOT be deduplicated.
    const out1 = await tell.execute({ agent: "@swe", message: "rode os testes" }, ctx1);
    const out2 = await tell.execute({ agent: "@swe", message: "rode os testes" }, ctx2);
    expect(out1.isError).toBeFalsy();
    expect(out2.isError).toBeFalsy();

    const t1 = must((out1.data as { threadId?: string })?.threadId, "t1");
    const t2 = must((out2.data as { threadId?: string })?.threadId, "t2");
    expect(t1).not.toBe(t2);

    // Sending the exact same body a second time from Thread 1 IS deduplicated within T1.
    const dup1 = await tell.execute({ agent: "@swe", message: "rode os testes" }, ctx1);
    expect((dup1.data as { agentNote?: { duplicate?: boolean } })?.agentNote?.duplicate).toBe(true);

    const consults = await f.db
      .select()
      .from(schema.agentConsultations)
      .orderBy(asc(schema.agentConsultations.createdAt));
    expect(consults).toHaveLength(2);
    const c0 = must(consults[0], "c0");
    const c1 = must(consults[1], "c1");
    expect(c0.delegationRootId).toBe(t1);
    expect(c1.delegationRootId).toBe(t2);
    expect(c0.targetRunId).not.toBe(c1.targetRunId);

    const [sweRun1Row] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, must(c0.targetRunId, "c0.targetRunId")));
    const [sweRun2Row] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, must(c1.targetRunId, "c1.targetRunId")));
    const sweRun1 = must(sweRun1Row, "sweRun1");
    const sweRun2 = must(sweRun2Row, "sweRun2");
    expect(sweRun1.replyInThread).toBe(true);
    expect(sweRun2.replyInThread).toBe(true);
    expect(replyThreadOf(sweRun1)).toBe(t1);
    expect(replyThreadOf(sweRun2)).toBe(t2);

    // Distinct markers inside T1 and T2 stay isolated in prompt context and explicit agentsDmReads.
    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, swe.id);
    const msgInT1 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      threadId: t1,
      author: { type: "agent", agentId: swe.id, runId: sweRun1.id, hop: 1 },
      body: "SECRET_LOGIN_MARKER",
    });
    const msgInT2 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      threadId: t2,
      author: { type: "agent", agentId: swe.id, runId: sweRun2.id, hop: 1 },
      body: "SECRET_BILLING_MARKER",
    });

    const built2 = await buildRunContext(f.db, sweRun2, swe, { maxMessages: 30 });
    expect(JSON.stringify(built2.messages)).not.toContain("SECRET_LOGIN_MARKER");

    const readsT1 = must(
      await agentsDmReads(f.db, f.org.id, dm.id, () => readerOfRun(f.db, f.org.id, sweRun1.id), {
        threadRootId: sweRun1.threadRootId,
      }),
      "readsT1",
    );
    expect(await readsT1.ofMessages([msgInT1.id])).toBe(true);
    expect(await readsT1.ofMessages([msgInT2.id])).toBe(false);
    expect(await readsT1.ofRun(sweRun1.id)).toBe(true);
    expect(await readsT1.ofRun(sweRun2.id)).toBe(false);
  });

  test("interleaved T1 -> T2 -> T1 preserves separate CLI session bindings and resumes T1's original session", async () => {
    f = await setup();
    const swe = await makeAgent("swe", "SWE");
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      name: "swe-box",
      ...RUNNER,
      exec: true,
    });
    await f.db
      .update(schema.agents)
      .set({
        machineId: paired.machineId,
        brain: "claude_code",
        cliSession: true,
      })
      .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.id, swe.id)));
    const [sweAgentRow] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, swe.id));
    const sweAgent = must(sweAgentRow, "sweAgent");
    const machines = { status: async (id: string) => statusOf(id) };

    const r1 = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Thread 1",
    });
    const r2 = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Thread 2",
    });
    const m1a = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: r1.id,
      author: { type: "person", userId: f.owner.id },
      body: "start feature 1",
    });
    const m2a = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: r2.id,
      author: { type: "person", userId: f.owner.id },
      body: "start feature 2",
    });
    const [dev1aRow] = await createAgentRuns(f.db, m1a, [f.agent.id], "mention");
    const [dev2aRow] = await createAgentRuns(f.db, m2a, [f.agent.id], "mention");
    const dev1a = must(dev1aRow, "dev1a");
    const dev2a = must(dev2aRow, "dev2a");
    const { tell } = await getAskAndTellTools(toolCtx(dev1a));

    // 1) T1 starts -> binds CLI session S1
    const res1 = await tell.execute({ agent: "@swe", message: "implement feature 1" }, toolCtx(dev1a));
    const t1 = (res1.data as { threadId: string }).threadId;
    const [c1Row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.delegationRootId, t1));
    const [sweRun1Row] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, must(c1Row?.targetRunId, "c1.targetRunId")));
    const sweRun1 = must(sweRun1Row, "sweRun1");
    const plan1 = await resolveBrain(
      { db: f.db, machines },
      sweAgent,
      sweRun1,
      replyThreadOf(sweRun1) ?? sweRun1.channelId,
      {},
    );
    expect(plan1.kind).toBe("claude_code");
    const s1 = must(plan1.session?.id, "s1");
    await f.db
      .update(schema.agentCliSessions)
      .set({ delivered: { system: "hash", sections: {} }, turns: 1 })
      .where(eq(schema.agentCliSessions.sessionId, s1));
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, sweRun1.id));

    // 2) T2 starts -> binds CLI session S2 (must NOT overwrite S1)
    const res2 = await tell.execute({ agent: "@swe", message: "implement feature 2" }, toolCtx(dev2a));
    const t2 = (res2.data as { threadId: string }).threadId;
    expect(t2).not.toBe(t1);
    const [c2Row] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.delegationRootId, t2));
    const [sweRun2Row] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, must(c2Row?.targetRunId, "c2.targetRunId")));
    const sweRun2 = must(sweRun2Row, "sweRun2");
    const plan2 = await resolveBrain(
      { db: f.db, machines },
      sweAgent,
      sweRun2,
      replyThreadOf(sweRun2) ?? sweRun2.channelId,
      {},
    );
    const s2 = must(plan2.session?.id, "s2");
    expect(s2).not.toBe(s1);
    await f.db
      .update(schema.agentCliSessions)
      .set({ delivered: { system: "hash", sections: {} }, turns: 1 })
      .where(eq(schema.agentCliSessions.sessionId, s2));
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, sweRun2.id));

    // 3) Follow-up on Thread 1 -> lands in T1 and resumes S1
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, dev1a.id));
    const m1b = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: r1.id,
      author: { type: "person", userId: f.owner.id },
      body: "adjust feature 1",
    });
    const [dev1bRow] = await createAgentRuns(f.db, m1b, [f.agent.id], "mention");
    const dev1b = must(dev1bRow, "dev1b");
    const res1b = await tell.execute({ agent: "@swe", message: "adjust feature 1 button" }, toolCtx(dev1b));
    expect((res1b.data as { threadId: string }).threadId).toBe(t1);

    const consultsT1 = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.delegationRootId, t1))
      .orderBy(asc(schema.agentConsultations.createdAt));
    expect(consultsT1).toHaveLength(2);
    const [sweRun1bRow] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, must(consultsT1[1]?.targetRunId, "c1b.targetRunId")));
    const sweRun1b = must(sweRun1bRow, "sweRun1b");
    expect(replyThreadOf(sweRun1b)).toBe(t1);

    const plan1b = await resolveBrain(
      { db: f.db, machines },
      sweAgent,
      sweRun1b,
      replyThreadOf(sweRun1b) ?? sweRun1b.channelId,
      {},
    );
    expect(plan1b.session?.id).toBe(s1);
    expect(plan1b.session?.resume).toBe(true);

    const cliRows = await f.db
      .select()
      .from(schema.agentCliSessions)
      .where(and(eq(schema.agentCliSessions.orgId, f.org.id), eq(schema.agentCliSessions.agentId, swe.id)));
    expect(cliRows.map((r) => r.conversation).sort()).toEqual([t1, t2].sort());
  });

  test("flat 1:1 DM reuses the same delegation thread across follow-ups and opens a fresh one after Nova sessão", async () => {
    f = await setup();
    await makeAgent("swe", "SWE");
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });

    const msg1 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "build checkout",
    });
    const [run1Row] = await createAgentRuns(f.db, msg1, [f.agent.id], "dm");
    const run1 = must(run1Row, "run1");
    const { tell } = await getAskAndTellTools(toolCtx(run1));
    const out1 = await tell.execute({ agent: "@swe", message: "build checkout" }, toolCtx(run1));
    const t1 = (out1.data as { threadId: string }).threadId;
    expect(t1).toBeTruthy();

    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.orgId, f.org.id));

    // Second message in the SAME flat DM (different triggerMessageId) reuses t1.
    const msg2 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "now add coupon button",
    });
    const [run2Row] = await createAgentRuns(f.db, msg2, [f.agent.id], "dm");
    const run2 = must(run2Row, "run2");
    const out2 = await tell.execute({ agent: "@swe", message: "add coupon button to checkout" }, toolCtx(run2));
    expect((out2.data as { threadId: string }).threadId).toBe(t1);

    // After "Nova sessão", a follow-up in the flat DM opens a fresh delegation thread.
    await startSession(f.db, f.owner.id, f.org.id, dm.id);
    const msg3 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "start completely new onboarding flow",
    });
    const [run3Row] = await createAgentRuns(f.db, msg3, [f.agent.id], "dm");
    const run3 = must(run3Row, "run3");
    const out3 = await tell.execute({ agent: "@swe", message: "build onboarding flow" }, toolCtx(run3));
    const t2 = (out3.data as { threadId: string }).threadId;
    expect(t2).toBeTruthy();
    expect(t2).not.toBe(t1);
  });

  test("new_thread creates an independent parallel branch without replacing default, thread_id continues it, validates access, and keeps isHandledDuplicateWake isolated", async () => {
    f = await setup();
    await makeAgent("swe", "SWE");
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });

    const msg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "run two independent tasks on @swe",
    });
    const [devRunRow] = await createAgentRuns(f.db, msg, [f.agent.id], "dm");
    const devRun = must(devRunRow, "devRun");
    const ctx = toolCtx(devRun);
    const { ask, tell } = await getAskAndTellTools(ctx);

    const badBoth = await tell.execute(
      { agent: "@swe", message: "x", new_thread: true, thread_id: Bun.randomUUIDv7() },
      ctx,
    );
    expect(badBoth.isError).toBe(true);

    const badUnknown = await ask.execute({ agent: "@swe", question: "x", thread_id: Bun.randomUUIDv7() }, ctx);
    expect(badUnknown.isError).toBe(true);

    // 1) Default delegation -> T_def
    const defOut = await tell.execute({ agent: "@swe", message: "default task A" }, ctx);
    const tDef = (defOut.data as { threadId: string }).threadId;
    const cDefId = (defOut.data as { consultation: { id: string } }).consultation.id;

    // 2) Parallel branch in the SAME run -> T_branch
    const brOut = await tell.execute({ agent: "@swe", message: "parallel task B", new_thread: true }, ctx);
    expect(brOut.isError).toBeFalsy();
    const tBranch = (brOut.data as { threadId: string }).threadId;
    const cBranchId = (brOut.data as { consultation: { id: string } }).consultation.id;
    expect(tBranch).not.toBe(tDef);

    expect(sendMessageCall({ to: "@swe", text: "hi", expect_reply: false, new_thread: true })).toEqual({
      ok: true,
      name: "tell_agent",
      input: { agent: "@swe", message: "hi", new_thread: true },
    });
    expect(sendMessageCall({ to: "@swe", text: "follow up", thread_id: tBranch })).toEqual({
      ok: true,
      name: "ask_agent",
      input: { agent: "@swe", question: "follow up", thread_id: tBranch },
    });

    // 3) Next default call STILL goes to T_def
    const defFollow = await ask.execute({ agent: "@swe", question: "default follow-up" }, ctx);
    expect((defFollow.data as { threadId: string }).threadId).toBe(tDef);

    // 4) Explicit thread_id continues T_branch
    const brFollow = await ask.execute({ agent: "@swe", question: "branch follow-up", thread_id: tBranch }, ctx);
    expect(brFollow.isError).toBeFalsy();
    expect((brFollow.data as { threadId: string }).threadId).toBe(tBranch);

    // 5) Another person cannot hijack T_branch via thread_id
    const otherUserId = Bun.randomUUIDv7();
    await f.db.insert(schema.users).values({
      id: otherUserId,
      name: "Other",
      email: `other-${otherUserId}@example.com`,
    });
    await f.db.insert(schema.organizationMembers).values({
      orgId: f.org.id,
      userId: otherUserId,
      role: "member",
    });
    const otherDm = await openDm(f.db, otherUserId, f.org.id, { agentId: f.agent.id });
    const otherMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: otherDm.id,
      author: { type: "person", userId: otherUserId },
      body: "try hijack",
    });
    const [otherRunRow] = await createAgentRuns(f.db, otherMsg, [f.agent.id], "dm");
    const hijack = await tell.execute(
      { agent: "@swe", message: "hijack", thread_id: tBranch },
      toolCtx(must(otherRunRow, "otherRun")),
    );
    expect(hijack.isError).toBe(true);

    // 6) isHandledDuplicateWake isolates distinct branches of the same (askerRunId, targetAgentId)
    await f.db
      .update(schema.agentConsultations)
      .set({ status: "answered", answer: "done A", answeredAt: new Date() })
      .where(eq(schema.agentConsultations.id, cDefId));
    await f.db
      .update(schema.agentConsultations)
      .set({ status: "answered", answer: "done B", answeredAt: new Date() })
      .where(eq(schema.agentConsultations.id, cBranchId));
    await markConsultationsHandled(f.db, f.org.id, devRun.id, [cDefId]);

    const dupDef = await isHandledDuplicateWake(f.db, devRun, {
      notice: { kind: "consult_reply", refs: { consultationId: cDefId } },
    });
    const dupBranch = await isHandledDuplicateWake(f.db, devRun, {
      notice: { kind: "consult_reply", refs: { consultationId: cBranchId } },
    });
    expect(dupDef).toBe(true);
    expect(dupBranch).toBe(false);
  });

  test("scoped interrupt_agent stops only the targeted delegation thread, task_limit parks the 5th, and viewer never leaks sibling threads", async () => {
    f = await setup();
    const swe = await makeAgent("swe", "SWE", { taskLimit: 4 });
    await makeAgent("qa", "QA");
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });

    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "launch 5 parallel tasks",
    });
    const [devRunRow] = await createAgentRuns(f.db, trigger, [f.agent.id], "dm");
    const devRun = must(devRunRow, "devRun");
    const ctx = toolCtx(devRun);
    const { tell } = await getAskAndTellTools(ctx);

    const threadIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await tell.execute(
        { agent: "@swe", message: `parallel job #${i + 1}`, ...(i > 0 ? { new_thread: true } : {}) },
        ctx,
      );
      expect(res.isError).toBeFalsy();
      threadIds.push((res.data as { threadId: string }).threadId);
    }
    expect(new Set(threadIds).size).toBe(5);
    const t0 = must(threadIds[0], "t0");
    const t1 = must(threadIds[1], "t1");

    // 4 active runs created, 5th parked in outbox with parkReason = "task_limit"
    const sweRuns = await f.db
      .select()
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.orgId, f.org.id), eq(schema.agentRuns.agentId, swe.id)));
    expect(sweRuns).toHaveLength(4);
    const parked = await f.db
      .select()
      .from(schema.outbox)
      .where(
        and(
          eq(schema.outbox.orgId, f.org.id),
          eq(schema.outbox.kind, INBOX_JOB),
          sql`${schema.outbox.payload}->>'parkReason' = 'task_limit'`,
        ),
      );
    expect(parked).toHaveLength(1);

    // Interrupt ONLY t0 -> sibling threads stay active
    const run0 = must(
      sweRuns.find((r) => r.threadRootId === t0),
      "run0",
    );
    await f.db.update(schema.agentRuns).set({ status: "running" }).where(eq(schema.agentRuns.id, run0.id));
    const interruptTool = must((await createInterruptAgentToolSource({ pubsub: f.pubsub }).tools(ctx))[0], "interrupt");
    const intRes = await interruptTool.execute({ agent: "@swe", thread_id: t0, reason: "superseded" }, ctx);
    expect(intRes.isError).toBeFalsy();
    expect((intRes.data as { stoppedRunIds: string[] }).stoppedRunIds).toEqual([run0.id]);

    const afterRuns = await f.db
      .select()
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.orgId, f.org.id), eq(schema.agentRuns.agentId, swe.id)));
    const canceled = afterRuns.filter((r) => r.status === "canceled");
    const stillActive = afterRuns.filter((r) => r.status === "queued" || r.status === "running");
    expect(canceled.map((r) => r.threadRootId)).toEqual([t0]);
    expect(stillActive).toHaveLength(3);

    // Silent agent_interrupted notice landed inside t0, not flat in DM
    const sweDm = await openAgentDm(f.db, f.org.id, f.agent.id, swe.id);
    const notices = await f.db
      .select()
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.orgId, f.org.id),
          eq(schema.messages.channelId, sweDm.id),
          sql`${schema.messages.meta}->'notice'->>'kind' = 'agent_interrupted'`,
        ),
      );
    expect(notices).toHaveLength(1);
    expect(notices[0]?.threadId).toBe(t0);

    // Chain A -> SWE -> QA from t1 uses SWE's delegation thread as stable laneKey and keeps viewer scoped
    const run1 = must(
      afterRuns.find((r) => r.threadRootId === t1),
      "run1",
    );
    const sweCtx = toolCtx(run1);
    const { ask: sweAsk } = await getAskAndTellTools(sweCtx);
    const qaOut = await sweAsk.execute({ agent: "@qa", question: "CHAIN_QA verify job #2" }, sweCtx);
    expect(qaOut.isError).toBeFalsy();
    const qaConsultId = (qaOut.data as { consultation: { id: string } }).consultation.id;
    const [qaRow] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.id, qaConsultId));
    expect(qaRow?.laneKey).toBe(`${sweDm.id}:${t1}`);

    const [consult1] = await f.db
      .select()
      .from(schema.agentConsultations)
      .where(eq(schema.agentConsultations.delegationRootId, t1));
    const view = must(
      await consultationConversation(f.db, f.org.id, dm.id, must(consult1?.id, "consult1"), f.owner.id),
      "view",
    );
    const allViewText = view.messages.map((m) => m.body).join("\n");
    expect(allViewText).toContain("parallel job #2");
    expect(allViewText).not.toContain("parallel job #1");
    expect(allViewText).not.toContain("parallel job #3");
  });
});
