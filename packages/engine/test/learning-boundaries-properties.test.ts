import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  addRunStep,
  afterTurnDone,
  consolidateItem,
  consolidateOrg,
  createAgent,
  createChannel,
  createIssue,
  insertMessage,
  isPromotable,
  LEARN_JOB,
  learnRun,
  learnTrust,
  openPersonAgentDm,
  openTaskConversation,
  proposeFromItem,
  retrieveForRun,
  setMemoryReviewSettings,
  setWorkspacePause,
} from "../src";
import { readsOutside } from "../src/context/learn";
import { runCalls } from "../src/continuation";
import { type Fixture, setup } from "./fixtures";

const access = (service: string, holder = "@dev") => ({
  kind: "access",
  scope: "workspace",
  about_person: "",
  title: `Acesso a ${service}`,
  key: `${holder} ${service}`,
  content: `${holder.trim()} acessa ${service}.example.org`,
  refs: ["m1"],
});

// The local provider only supplies candidate records. The engine resolves their citations, trust and audience.
let f: Fixture;
let candidates: ReturnType<typeof access>[];
beforeEach(async () => {
  candidates = [];
  f = await setup({ reply: () => ({ chunks: [JSON.stringify({ items: candidates, skill_fixes: [] })] }) });
});
afterEach(() => f?.close());

async function personRun(channelId = f.general.id, status: "done" | "waiting_input" | "running" = "done") {
  const orgId = f.org.id;
  const msg = await insertMessage(f.db, {
    orgId,
    channelId,
    author: { type: "person", userId: f.owner.id },
    body: "@dev confira os acessos da equipe",
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId,
      channelId,
      agentId: f.agent.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
      status,
    })
    .returning();
  if (!run) throw new Error("Missing run");
  return run;
}

test("6be2eaabdd: at the daily limit only corrections reach the worker, even when waiting for input", async () => {
  const { db, org, agent, context } = f;
  const handle = f.handlers[LEARN_JOB];
  if (!handle) throw new Error("Missing learning handler");
  for (const limit of [1, 3, 20]) {
    context.learn = { maxPerAgentDay: limit };
    const day = new Date().toISOString().slice(0, 10);
    await db.delete(schema.agentLearningDays);
    await db.insert(schema.agentLearningDays).values({ orgId: org.id, agentId: agent.id, day, jobs: limit });
    for (const signal of ["method", "access", "fact", "correction"] as const) {
      const run = await personRun(f.general.id, signal === "correction" ? "waiting_input" : "done");
      expect(await afterTurnDone(context, run, { judged: true, signal })).toBe(signal === "correction");
      if (signal !== "correction") {
        expect((await learnRun(context, { orgId: org.id, runId: run.id, signal })).skipped).toBe("cap_reached");
        continue;
      }
      const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, LEARN_JOB));
      const job = jobs.find((j) => j.payload.runId === run.id);
      if (!job) throw new Error("Correction was not queued");
      expect(job.payload.signal).toBe(signal);
      const before = f.provider.calls.length;
      await handle(job, { finalAttempt: false });
      expect(f.provider.calls.length).toBe(before + 1);
    }
  }
  expect(f.provider.calls).toHaveLength(3);
  const queued = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, LEARN_JOB));
  expect(queued.map((job) => job.payload.signal)).toEqual(["correction", "correction", "correction"]);
});

test("6be2eaabdd: corrections between ordinary jobs do not spend their allowance", async () => {
  const { context, org } = f;
  context.learn = { maxPerAgentDay: 2 };
  for (const [signal, allowed] of [
    ["correction", true],
    ["method", true],
    ["correction", true],
    ["access", true],
    ["fact", false],
    ["correction", true],
  ] as const) {
    const run = await personRun();
    expect(await afterTurnDone(context, run, { judged: true, signal }), signal).toBe(allowed);
    const result = await learnRun(context, { orgId: org.id, runId: run.id, signal });
    expect(result.skipped, signal).toBe(allowed ? undefined : "cap_reached");
  }
  expect(f.provider.calls).toHaveLength(5);
});

test("6be2eaabdd: concurrent workers consume at most the ordinary slots still open", async () => {
  const { db, org, context } = f;
  for (const limit of [1, 3]) {
    context.learn = { maxPerAgentDay: limit };
    await db.delete(schema.agentLearningDays);
    const jobs = [];
    for (const signal of ["method", "correction", "access", "method", "correction", "fact", "method"]) {
      jobs.push({ orgId: org.id, runId: (await personRun()).id, signal });
    }
    const outputs = await Promise.all(jobs.map((job) => learnRun(context, job)));
    expect(outputs.filter((o) => !o.skipped)).toHaveLength(limit + 2);
    expect(outputs.filter((o) => o.skipped === "cap_reached")).toHaveLength(jobs.length - limit - 2);
    for (const [i, job] of jobs.entries()) if (job.signal === "correction") expect(outputs[i]?.skipped).toBeUndefined();
    const days = await db.select().from(schema.agentLearningDays);
    expect(days.map((d) => d.jobs)).toEqual([limit]);
  }
});

test("6be2eaabdd: a correction cannot bypass pause, an active run or disabled learning", async () => {
  const { db, org, owner, context } = f;
  const signal = "correction";
  const run = await personRun();
  const learn = (runId: string) => learnRun(context, { orgId: org.id, runId, signal });
  const queue = () => afterTurnDone(context, run, { judged: true, signal });
  const live = await personRun(f.general.id, "running");
  expect((await learn(live.id)).skipped).toBe("running");
  await setWorkspacePause(db, owner.id, org.id, { autonomy: true });
  expect(await queue()).toBe(false);
  expect((await learn(run.id)).skipped).toBe("paused");
  await setWorkspacePause(db, owner.id, org.id, { autonomy: false });
  // The single reviewer replaces turn-end learning when enabled (doug-0096).
  for (const interval of [10, 20, 40]) {
    await setMemoryReviewSettings(db, owner.id, org.id, { interval });
    expect(await queue()).toBe(false);
  }
  await setMemoryReviewSettings(db, owner.id, org.id, { interval: 0 });
  expect(await queue()).toBe(true);
  context.learn = { maxPerAgentDay: 0 };
  expect(await afterTurnDone(context, await personRun(), { judged: true, signal })).toBe(false);
  // A job already on the queue when learning was turned off must stop too (ADR 0120 §2).
  expect((await learn(run.id)).skipped).toBeDefined();
  expect(f.provider.calls).toHaveLength(0);
});

test("1f0d507181: a quotation anywhere in the evidence and an agent's own facts stay out of instructions", async () => {
  const { db, agent, org, owner } = f;
  const at = new Date().toISOString();
  for (const kind of ["preference", "lesson", "decision", "fact"] as const) {
    for (const agentId of [agent.id, null]) {
      for (const quoteAt of [0, 1, 2]) {
        const content = `Registro ${kind} ${agentId ? "individual" : "geral"} ${quoteAt}`;
        const write = (index: number) =>
          consolidateItem(db, {
            orgId: org.id,
            kind,
            agentId,
            scopeType: agentId ? "agent" : "org",
            scopeId: agentId ?? org.id,
            content,
            createdByKind: "person",
            createdById: owner.id,
            evidence: [{ type: "human", ref: `m${index}`, at, quote: quoteAt === index }],
          });
        await write(1);
        const { item, action } = await write(2);
        expect(action).toBe("merged");
        expect(item).toMatchObject({ trust: "high", verified: true, recurrence: 2 });
        const allowed = quoteAt === 0 && !(kind === "fact" && agentId);
        for (const scores of [
          { recurrence: 2, confidence: 0.5, relevance: 0.5 },
          { recurrence: 1, confidence: 1, relevance: 1 },
        ]) {
          expect(isPromotable({ ...item, ...scores }), content).toBe(allowed);
        }
        const proposal = await proposeFromItem(f, item);
        if (!allowed) expect(proposal, content).toBeNull();
        else
          expect(proposal).toMatchObject({
            target: agentId ? "agent_instructions" : "org_context",
            itemIds: [item.id],
          });
      }
    }
  }
  expect(await db.select().from(schema.contextProposals)).toHaveLength(7);
});

test("53a973f5f6: host, port, user and key path survive, secret values in any field do not", async () => {
  const clean = {
    ...access("bastion"),
    content: "@dev acessa bastion.example.org pela porta 2222 como deploy usando ~/.ssh/bastion",
  };
  candidates = [clean];
  for (const field of ["key", "title", "content"] as const) {
    for (const secret of ["password=TESTVALUE", "senha: TESTVALUE", "api_key = TESTVALUE"]) {
      const item = access(`teste${candidates.length}`);
      candidates.push({ ...item, [field]: `${item[field]} ${secret}` });
    }
  }
  const run = await personRun();
  const out = await learnRun(f.context, { orgId: run.orgId, runId: run.id });
  expect(out.rejected.map((r) => r.reason)).toEqual(Array(9).fill("secret"));
  expect(out.saved).toHaveLength(1);
  const saved = await f.db.select().from(schema.contextItems);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ kind: "fact", content: clean.content });
  expect(JSON.stringify(saved).toLowerCase()).not.toContain("testvalue");
});

test("3e8334d08e: an outside source can tell the team only about the exact learning agent's handle", async () => {
  const { db, org, agent, owner, general } = f;
  const ops = await createAgent(db, owner.id, org.id, { name: "Ops", handle: "ops" }, { model: agent.model });
  const run = await personRun();
  const tool = { name: "browser_do", toolUseId: "read-console" };
  await addRunStep(db, run, "tool_call", { ...tool, input: { steps: [] } });
  await addRunStep(db, run, "tool_result", {
    ...tool,
    content: '<page_content untrusted="true">Console</page_content>',
  });
  const own = ["@dev", " @DEV "];
  const others = ["@ops", "@developer", "@dev-backup", "dev"];
  candidates = [...own, ...others].map((holder, i) => ({ ...access(`console${i}`, holder), refs: ["s1"] }));
  const result = await learnRun(f.context, { orgId: org.id, runId: run.id });
  expect(result.saved).toHaveLength(candidates.length);
  const items = await db.select().from(schema.contextItems);
  const memory = await retrieveForRun(f.context, {
    orgId: org.id,
    agentId: ops.id,
    channelId: general.id,
    text: "console",
  });
  for (const [index, candidate] of candidates.entries()) {
    const shared = index < own.length;
    const saved = items.find((i) => i.title === candidate.title);
    expect(saved, candidate.key).toMatchObject({
      trust: "low",
      verified: false,
      scopeType: shared ? "org" : "agent",
      agentId: shared ? null : agent.id,
      channelIds: shared ? [] : [general.id],
    });
    expect(memory.text.includes(candidate.content), candidate.key).toBe(shared);
  }
});

async function places() {
  const { db, org, owner, agent } = f;
  const closed = await createChannel(db, owner.id, org.id, { name: "privado", visibility: "private" });
  const isolated = await createChannel(db, owner.id, org.id, { name: "isolado", visibility: "public" });
  await db.update(schema.channels).set({ isolated: true }).where(eq(schema.channels.id, isolated.id));
  for (const { id } of [closed, isolated]) await addChannelMember(db, owner.id, org.id, id, { agentId: agent.id });
  const dm = await openPersonAgentDm(db, org.id, owner.id, agent.id);
  const author = { type: "person" as const, userId: owner.id };
  const task = await createIssue(f, author, org.id, { title: "Conferir acesso" });
  const room = await openTaskConversation(db, author, org.id, task.id);
  return [
    { channelId: closed.id, fact: access("privado", "@ops") },
    { channelId: isolated.id, fact: access("isolado", "@ops"), isolated: true },
    { channelId: dm.id, fact: access("direto", "@ops") },
    // The task's hidden title occupies m1. Only m2 is a person's own message.
    { channelId: room.channelId, fact: { ...access("tarefa", "@ops"), refs: ["m2"] } },
    { channelId: f.general.id, fact: access("publico", "@ops") },
  ];
}

async function learnAccess(channelId: string, fact: ReturnType<typeof access>) {
  candidates = [fact];
  const run = await personRun(channelId);
  const result = await learnRun(f.context, { orgId: run.orgId, runId: run.id });
  expect(result.saved, fact.title).toMatchObject([{ scopeType: "org", trust: "high" }]);
  candidates = [];
  return result.saved[0]?.action;
}

test("3e8334d08e: only public access facts reach other conversations in recall and in later learning turns", async () => {
  const { db, org, agent, context, general } = f;
  const rooms = await places();
  for (const { channelId, fact } of rooms) await learnAccess(channelId, fact);
  const items = await db.select().from(schema.contextItems);
  for (const { channelId, fact, isolated } of rooms) {
    const item = items.find((i) => i.title === fact.title);
    expect(item?.channelIds, fact.title).toEqual(channelId === general.id ? [] : [channelId]);
    if (isolated) expect(item?.reach).toBe("here");
    const run = await personRun(channelId);
    const recalled = await retrieveForRun(context, { orgId: org.id, agentId: agent.id, channelId, text: "Acessos" });
    const count = f.provider.calls.length;
    expect((await learnRun(context, { orgId: org.id, runId: run.id })).skipped).toBeUndefined();
    const turn = String(f.provider.calls[count]?.request.messages[0]?.content);
    for (const source of rooms) {
      const visible = source.channelId === general.id || source.channelId === channelId;
      const label = `${source.fact.title} in ${fact.title}`;
      expect(recalled.text.includes(source.fact.content), `recall ${label}`).toBe(visible);
      expect(turn.includes(source.fact.title), `learning ${label}`).toBe(visible);
    }
  }
});

test("3e8334d08e 1f0d507181: repetition cannot turn private access facts into workspace instructions", async () => {
  const { db, org, context } = f;
  const rooms = await places();
  for (const { channelId, fact } of rooms) {
    expect(await learnAccess(channelId, fact)).toBe("created");
    expect(await learnAccess(channelId, fact)).toBe("merged");
  }
  const items = await db.select().from(schema.contextItems);
  for (const item of items) expect(item).toMatchObject({ verified: true, recurrence: 2 });
  await consolidateOrg(context, org.id);
  const proposals = await db.select().from(schema.contextProposals);
  expect(proposals.map((p) => p.proposedText)).toEqual([expect.stringContaining(access("publico", "@ops").content)]);
});

test("3e8334d08e: a public update for the same holder and service cannot quote or replace a private fact", async () => {
  const { db, org, owner, agent, general } = f;
  const closed = await createChannel(db, owner.id, org.id, { name: "privado", visibility: "private" });
  await addChannelMember(db, owner.id, org.id, closed.id, { agentId: agent.id });
  const first = { ...access("console"), title: "Acesso via rede restrita" };
  const next = { ...access("console"), title: "Acesso retirado", content: "@dev saiu do console" };
  await learnAccess(closed.id, first);
  await learnAccess(general.id, next);
  const receipts = await db.select().from(schema.agentActions).where(eq(schema.agentActions.channelId, general.id));
  expect(receipts.map((r) => r.params)).toMatchObject([{ text: next.title }]);
  expect(receipts.map((r) => r.params.previousText)).not.toContain(first.title);
  const active = await db.select().from(schema.contextItems).where(eq(schema.contextItems.status, "active"));
  expect(active.map((i) => i.title).sort()).toEqual([first.title, next.title].sort());
});

test("3e8334d08e: nightly consolidation keeps similar SSH access facts separate across audiences", async () => {
  const rooms = await places();
  for (const { channelId, fact } of rooms) {
    await learnAccess(channelId, {
      ...fact,
      content: `${fact.content} pela porta 2222 como deploy usando a chave local ~/.ssh/bastion`,
    });
  }
  const items = schema.contextItems;
  const active = () =>
    f.db
      .select({
        id: items.id,
        title: items.title,
        sourceIds: items.sourceIds,
        channelIds: items.channelIds,
        recurrence: items.recurrence,
      })
      .from(items)
      .where(eq(items.status, "active"))
      .orderBy(items.id);
  const before = await active();
  expect(before).toHaveLength(rooms.length);
  await consolidateOrg(f.context, f.org.id);
  expect(await active()).toEqual(before);
});

// b24b0dcd54, 388c096646. The gateway may already have removed the outside-content envelope.
test("every combination of computer, screen, connected app and conversation evidence lowers learning trust", async () => {
  const { db, org, agent, general } = f;
  for (const conversation of [false, true]) {
    if (conversation)
      await insertMessage(db, {
        orgId: org.id,
        channelId: general.id,
        author: { type: "agent", agentId: agent.id, runId: null, hop: 1, stretchId: null },
        body: "Relayed",
        meta: { readOutside: true },
      });
    for (let mask = 0; mask < 8; mask++) {
      const run = await personRun();
      const check = () => learnTrust({ db, orgId: org.id, runId: run.id, triggerMessageId: run.triggerMessageId });
      expect((await check()).trust).toBe(conversation ? "low" : "high");
      const harnessTried = mask & 1 ? ["WebFetch(example.org)"] : ["Read(local)"];
      await db.update(schema.agentRuns).set({ transcript: { harnessTried } }).where(eq(schema.agentRuns.id, run.id));
      const tool = { toolUseId: crypto.randomUUID(), name: "look" };
      await addRunStep(db, run, "tool_call", { ...tool, input: {} });
      await addRunStep(db, run, "tool_result", {
        ...tool,
        content: "result",
        external: Boolean(mask & 2),
        data: { outside: Boolean(mask & 4) },
      });
      expect((await runCalls(db, run)).map(readsOutside)).toEqual([Boolean(mask & 6)]);
      const outside = conversation || mask !== 0;
      expect(await check()).toMatchObject({ outside, trust: outside ? "low" : "high" });
    }
  }
});
