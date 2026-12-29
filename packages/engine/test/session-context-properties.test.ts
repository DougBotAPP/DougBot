import { afterEach, expect, test } from "bun:test";
import { and, countQueries, eq, schema, sql } from "@dougbot/db";
import {
  addRunStep,
  buildReplacementHandoff,
  buildRunContext,
  createContextToolSource,
  createHistoryToolSource,
  currentSessionTitle,
  deliverNoticeToRun,
  earlierSessionOf,
  enqueueIdleMemoryReviews,
  grantScopes,
  HistoryReferenceUnavailable,
  insertMessage,
  keptToolGroups,
  learnRun,
  listSessions,
  MEMORY_REVIEW_JOB,
  openPersonAgentDm,
  postPersonMessage,
  readConversationHistory,
  recentForJudge,
  recordReviewTurn,
  reopenSession,
  resolveConversationScope,
  runMemoryReviewJob,
  sessionMessages,
  setMemoryReviewSettings,
  startSession,
  whileHeld,
} from "../src";
import { runInSessionSql, sessionWindowOfRun } from "../src/conversation-sessions";
import { alongsideHere } from "../src/parallel-work";
import { othersHere } from "../src/run-inbox";
import { inSessionOf } from "../src/run-scope";
import { previousThreadRun } from "../src/thread-previous-run";
import { explainQuery } from "./explain-query";
import { addMember, type Fixture, mentionRun, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const open = f;
  f = undefined;
  await open?.close();
});

type Run = typeof schema.agentRuns.$inferSelect;
const runs = schema.agentRuns;

async function conversation() {
  const fx = await setup({ issueTools: true });
  f = fx;
  const { db, org, owner, agent } = fx;
  const dm = await openPersonAgentDm(db, org.id, owner.id, agent.id);
  const status = (run: Run, status: Run["status"]) => db.update(runs).set({ status }).where(eq(runs.id, run.id));
  const say = async (body: string, extra: { panelSession?: boolean; threadId?: string } = {}) => {
    const message = await postPersonMessage(fx, owner.id, org.id, dm.id, { body, fromBrowser: true, ...extra });
    const [run] = await db.select().from(runs).where(eq(runs.triggerMessageId, message.id));
    if (!run) throw new Error("Missing DM run");
    await status(run, "done");
    const recent = () => recentForJudge(db, run, { ...message, createdAt: new Date(message.createdAt) }, dm);
    return { run, message, recent };
  };
  const next = () => startSession(db, owner.id, org.id, dm.id);
  return { fx, db, org, dm, agent, owner, status, say, next };
}

test("481e8bb10c: resuming the main conversation never reports a browser panel as another answer here", async () => {
  const { db, say } = await conversation();
  const { run } = await say("Aguarde a confirmação");
  await addRunStep(db, run, "approval", { approvalId: "hold" });
  for (let i = 0; i < 3; i++) {
    const panel = await say(`PAINEL-${i}`, { panelSession: true });
    await say(`CONTINUAÇÃO-${i}`, { threadId: panel.message.id });
    await say(`PRINCIPAL-${i}`);
    const note = await whileHeld(db, run);
    expect(note).toContain(`PRINCIPAL-${i}`);
    expect(note).not.toContain("PAINEL-");
    expect(note).not.toContain("CONTINUAÇÃO-");
  }
});

test("0f1fad2b3d: only messages and sibling runs strictly after the pause enter the catch-up", async () => {
  const { db, say } = await conversation();
  const { run } = await say("Espere a aprovação");
  await addRunStep(db, run, "approval", { approvalId: "hold" });
  const { run: sibling } = await say("PEDIDO");
  const answer = await insertMessage(db, {
    orgId: sibling.orgId,
    channelId: sibling.channelId,
    author: { type: "agent", agentId: sibling.agentId, runId: sibling.id, hop: sibling.hop },
    body: "RESPOSTA",
  });
  // Redispatches happen later but do not move the time the agent actually paused.
  await addRunStep(db, run, "context", { redispatchedMessageIds: [sibling.triggerMessageId] });
  const steps = schema.agentRunSteps;
  const moment = (n: number) => sql`timestamptz '2026-03-01 01:02:03+00' + ${n} * interval '1 microsecond'`;
  for (const cut of [1, 501, 999, 1000]) {
    await db
      .update(steps)
      .set({ createdAt: moment(cut) })
      .where(and(eq(steps.runId, run.id), eq(steps.kind, "approval")));
    for (const start of [-1, 0, 1]) {
      await db
        .update(runs)
        .set({ createdAt: moment(cut + start) })
        .where(eq(runs.id, sibling.id));
      for (const end of [-1, 0, 1].filter((n) => n >= start)) {
        await db
          .update(schema.messages)
          .set({ createdAt: moment(cut + end) })
          .where(eq(schema.messages.id, answer.id));
        const note = (await whileHeld(db, run)) ?? "";
        expect([note.includes("PEDIDO"), note.includes("RESPOSTA")], `${cut}:${start},${end}`).toEqual([
          start > 0,
          end > 0,
        ]);
      }
    }
  }
});

test("99fc393f32: every new session starts without the preceding model, prefix or tool groups", async () => {
  const { fx, db, org, agent, say, next } = await conversation();
  await grantScopes(db, org.id, agent.id, [{ connectionId: null, scope: "issues:read" }]);
  if (!fx.tools) throw new Error("Missing tool gateway");
  for (let i = 0; i < 3; i++) {
    const { run } = await say(`Leia as tarefas abertas ${i}`);
    const ctx = { ...run, db, runId: run.id };
    const tools = await fx.tools.granted(ctx);
    expect(await previousThreadRun(db, run)).toBeNull();
    expect(await keptToolGroups(db, run, tools)).toEqual([]);
    const result = await fx.tools.invoke(ctx, { toolUseId: Bun.randomUUIDv7(), name: "list_issues", input: {} });
    expect(result.type === "result" && !result.output.isError).toBe(true);
    const follow = await say(`E as fechadas? ${i}`);
    expect((await previousThreadRun(db, follow.run))?.id).toBe(run.id);
    expect(await keptToolGroups(db, follow.run, tools)).toEqual(["issues"]);
    const again = await fx.tools.invoke(
      { ...follow.run, db, runId: follow.run.id },
      {
        toolUseId: Bun.randomUUIDv7(),
        name: "list_issues",
        input: {},
      },
    );
    expect(again.type === "result" && !again.output.isError).toBe(true);
    await next();
  }
});

test("a delayed judge sees only preceding messages in its session, even after later runs", async () => {
  const { say, next } = await conversation();
  const checks = [];
  for (const count of [2, 4, 8]) {
    const history: string[] = [];
    for (let i = 0; i < count; i++) {
      const body = `Mensagem ${count}.${i}`;
      const { recent } = await say(body);
      checks.push({ recent, expected: history.slice(-6) });
      history.push(`person: ${body}`);
    }
    await next();
  }
  for (const { recent, expected } of checks) expect(await recent()).toEqual(expected);
});

test("6af0722f5a: a browser panel starts empty and its replies see only that panel", async () => {
  const { say } = await conversation();
  await say("Conversa principal");
  for (const body of ["Painel A", "Painel B", "Painel C"]) {
    const root = await say(body, { panelSession: true });
    expect(await root.recent()).toEqual([]);
    const reply = await say("Continuar", { threadId: root.message.id });
    expect(await reply.recent()).toEqual([`person: ${body}`]);
  }
});

test("24e90026d1 c35255276d: reopening carries its own earlier and late replies into judge context", async () => {
  const { db, org, owner, agent, dm, say, next, status } = await conversation();
  const { run } = await say("Pedido original");
  const reply = (body: string) =>
    db.transaction((tx) =>
      insertMessage(tx, {
        orgId: org.id,
        channelId: dm.id,
        author: { type: "agent", agentId: agent.id, runId: run.id, hop: 1 },
        body,
      }),
    );
  await status(run, "running");
  await reply("Em andamento");
  await next();
  await reply("Entrega");
  await status(run, "done");
  const fresh = await say("Outra conversa");
  expect(await fresh.recent()).toEqual([]);
  for (let i = 0; i < 3; i++) {
    await reopenSession(db, owner.id, org.id, dm.id, null);
    const again = await say(`Retomar ${i}`);
    const history = await again.recent();
    expect(history.slice(0, 3)).toEqual(["person: Pedido original", "agent: Em andamento", "agent: Entrega"]);
    expect(history).not.toContain("person: Outra conversa");
    await next();
  }
});

async function lateRuns() {
  const { db, org, owner, dm, say, next } = await conversation();
  const originals: Run[] = [];
  for (let i = 0; i < 3; i++) {
    originals.push((await say(`Pedido ${i}`)).run);
    await next();
  }
  const front = await say("Em primeiro plano");
  const all = [...originals, front.run];
  for (const run of originals) {
    const delivered = await db.transaction((tx) =>
      deliverNoticeToRun(tx, run, {
        kind: "consult_reply",
        from: "@editor",
        text: run.id,
        refs: { runId: run.id },
      }),
    );
    const [woken] = delivered.runs;
    if (!woken) throw new Error("No run woke up");
    all.push(woken);
  }
  return { db, org, owner, dm, say, all, originals };
}

test("c8aeee16fb af93fca761: late work is a sibling exactly in the session it reads", async () => {
  const { db, all } = await lateRuns();
  const windows = new Map<string, number>();
  for (const r of all) windows.set(r.id, (await sessionWindowOfRun(db, r))?.from.getTime() ?? 0);
  expect(new Set(windows.values()).size).toBe(4);
  for (const r of all)
    await db
      .update(runs)
      .set({ status: "running", transcript: { request: r.id } })
      .where(eq(runs.id, r.id));
  for (const ref of all) {
    const expected = all.filter((r) => windows.get(r.id) === windows.get(ref.id)).map((r) => r.id);
    const siblings = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.channelId, ref.channelId), inSessionOf(sql`${runs}`, ref.createdAt, ref.id)));
    expect(siblings.map((r) => r.id).sort()).toEqual(expected.sort());
    const read = await othersHere(db, ref);
    expect(read.runs.map((r) => r.id).sort()).toEqual(expected.filter((id) => id !== ref.id));
    expect(await alongsideHere(db, ref)).toBe(await alongsideHere(db, ref, read.runs));
  }
});

test("24e90026d1: usage and handoff see late runs only in the tab that owns them, including after reopening", async () => {
  const { db, org, owner, dm, say, all, originals } = await lateRuns();
  const inWindow = async (ref: Run) => {
    const window = await sessionWindowOfRun(db, ref);
    const rows = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.channelId, ref.channelId), window ? runInSessionSql(window) : undefined));
    return rows.map((r) => r.id).sort();
  };
  const closed = [];
  for (const [i, run] of originals.entries()) {
    const session = await sessionWindowOfRun(db, run);
    const late = all[originals.length + 1 + i];
    if (!late) throw new Error("Missing continuation");
    const expected = [run.id, late.id].sort();
    expect(await inWindow(run)).toEqual(expected);
    expect(await inWindow(late)).toEqual(expected);
    closed.push({ id: i === 0 ? null : (session?.sessionId ?? null), expected });
  }
  for (const { id, expected } of closed) {
    await reopenSession(db, owner.id, org.id, dm.id, id);
    const reopened = await say("Retomar");
    expect(await inWindow(reopened.run)).toEqual([...expected, reopened.run.id].sort());
  }
});

async function sideBySide() {
  const c = await conversation();
  const main = await c.say("principal início");
  const a = await c.say("primeiro painel", { panelSession: true });
  const b = await c.say("segundo painel", { panelSession: true });
  const groups: [typeof main, typeof main][] = [
    [a, await c.say("retorno alfa", { threadId: a.message.id })],
    [b, await c.say("retorno beta", { threadId: b.message.id })],
    [main, await c.say("principal volta")],
  ];
  return { ...c, groups };
}

/** Inspect the numbered sources sent by the learning worker, before any interpretation by a model. */
async function learningSources(fx: Fixture, run: Run) {
  const count = fx.provider.calls.length;
  const result = await learnRun(fx.context, { orgId: run.orgId, runId: run.id });
  expect(result.skipped).toBeUndefined();
  const turn = String(fx.provider.calls[count]?.request.messages[0]?.content);
  return turn
    .split("\n")
    .filter((line) => /^m\d+ /.test(line))
    .map((line) => line.slice(line.lastIndexOf("]: ") + 3));
}

test("481e8bb10c b5200e6d0b: learning from either panel or the main DM cites only that conversation", async () => {
  const { fx, groups } = await sideBySide();
  const actual = [];
  const expected = [];
  for (const group of groups) {
    for (const [i, turn] of group.entries()) {
      actual.push(await learningSources(fx, turn.run));
      expected.push(group.slice(0, i + 1).map((entry) => entry.message.body));
    }
  }
  expect(actual).toEqual(expected);
});

test("24e90026d1 c35255276d: delayed learning stays in the original tab, including its late reply", async () => {
  const { fx, db, org, owner, agent, dm, say, next, status } = await conversation();
  const { run } = await say("Planejamento inicial");
  await status(run, "running");
  await next();
  const other = await say("Conversa independente");
  await insertMessage(db, {
    orgId: org.id,
    channelId: dm.id,
    author: { type: "agent", agentId: agent.id, runId: run.id, hop: 1 },
    body: "Resultado tardio",
  });
  await status(run, "done");
  const more = await say("Continuar a conversa independente");
  await reopenSession(db, owner.id, org.id, dm.id, null);
  const resumed = await say("Retomar o planejamento");
  const original = ["Planejamento inicial", "Resultado tardio"];
  const second = ["Conversa independente"];
  const sources = [];
  for (const turn of [run, other.run, more.run, resumed.run]) sources.push(await learningSources(fx, turn));
  expect(sources).toEqual([
    original,
    second,
    [...second, "Continuar a conversa independente"],
    [...original, "Retomar o planejamento"],
  ]);
});

test("a removed message cannot be a numbered source in a later learning job", async () => {
  const { fx, db, say } = await conversation();
  const rows = [];
  for (let i = 0; i < 6; i++) {
    const { message } = await say(`Decisão ${i}`);
    if (i % 2)
      await db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, message.id));
    else rows.push(message.body);
  }
  const last = await say("Conferir decisões");
  expect(await learningSources(fx, last.run)).toEqual([...rows, last.message.body]);
});

test("6af0722f5a: scheduled review reads each panel root with its replies and never as main chat", async () => {
  const { fx, db, org, owner, dm, agent, groups } = await sideBySide();
  await setMemoryReviewSettings(db, owner.id, org.id, { interval: 10 });
  const seen = [];
  for (const pair of groups) {
    const before = fx.provider.calls.length;
    const threadId = pair[1].message.threadId;
    const payload = { orgId: org.id, agentId: agent.id, channelId: dm.id, threadId };
    expect((await runMemoryReviewJob(fx.context, payload)).status).toBe("done");
    const prompt = String(fx.provider.calls[before]?.request.messages[0]?.content);
    seen.push(
      groups
        .flat()
        .filter(({ message }) => prompt.includes(message.body))
        .map(({ message }) => message.id),
    );
    expect((await runMemoryReviewJob(fx.context, payload)).status).toBe("skipped");
  }
  expect(seen).toEqual(groups.map((pair) => pair.map(({ message }) => message.id)));
});

test("6af0722f5a: an in-turn memory commit only advances the cursor in its own conversation", async () => {
  const { db, org, owner, say } = await conversation();
  await setMemoryReviewSettings(db, owner.id, org.id, { interval: 10, skillLearning: "off" });
  const main = await say("Planejamento");
  const a = await say("Contrato", { panelSession: true });
  const b = await say("Orçamento", { panelSession: true });
  for (const { run } of [a, main, b])
    await recordReviewTurn({ db }, { ...run, status: "done" }, { memoryCommitted: true });
  const states = await db.select().from(schema.memoryReviewState);
  const cursor = new Map(states.map((row) => [row.threadId, row.lastReviewedMessageId]));
  expect([null, a.message.id, b.message.id].map((id) => cursor.get(id))).toEqual([
    main.message.id,
    a.message.id,
    b.message.id,
  ]);
});

test("6af0722f5a: a busy panel blocks only its own idle review", async () => {
  const { fx, db, org, owner, say, status } = await conversation();
  await setMemoryReviewSettings(db, owner.id, org.id, { interval: 10 });
  const panel = await say("Em segundo plano", { panelSession: true });
  for (let i = 0; i < 3; i++) {
    for (const threadId of [undefined, panel.message.id]) {
      const { run } = await say(`Decisão ${i}`, { threadId });
      await recordReviewTurn({ db }, { ...run, status: "done" }, { memoryCommitted: false });
    }
  }
  await status(panel.run, "running");
  expect(await enqueueIdleMemoryReviews(fx.context, new Date(Date.now() + 3600000))).toBe(1);
  const jobs = await db.select().from(schema.outbox).where(eq(schema.outbox.kind, MEMORY_REVIEW_JOB));
  expect(jobs.map((job) => job.payload.threadId)).toEqual([null]);
});

test("6af0722f5a: a panel, a second panel and the main DM each list and reopen their own messages", async () => {
  const { db, groups } = await sideBySide();
  for (const group of groups) {
    for (const { run } of group) {
      const scope = await resolveConversationScope(db, { ...run, runId: run.id });
      const ids = group.map(({ message }) => message.id).reverse();
      const page = await readConversationHistory(db, scope, { limit: 20 });
      expect(page.messages.map((m) => m.id)).toEqual(ids);
      for (const [i, id] of ids.entries()) {
        const direct = await readConversationHistory(db, scope, { messageId: id, limit: 1 });
        expect(direct.messages.map((m) => m.id)).toEqual([id]);
        const older = await readConversationHistory(db, scope, { before: id, limit: 20 });
        expect(older.messages.map((m) => m.id)).toEqual(ids.slice(i + 1));
      }
    }
  }
});

test("6af0722f5a: no other panel or timeline supplies a message id, a cursor or a search hit", async () => {
  const { db, groups } = await sideBySide();
  for (const group of groups) {
    for (const { run } of group) {
      const ctx = { db, ...run, runId: run.id };
      const scope = await resolveConversationScope(db, ctx);
      const search = (await createHistoryToolSource().tools(ctx)).find((t) => t.name === "history_search");
      if (!search) throw new Error("Missing search");
      for (const { message } of groups.flat()) {
        const result = await search.execute({ query: message.body }, ctx);
        expect(result.isError).not.toBe(true);
        const here = group.some((m) => m.message.id === message.id);
        expect(JSON.stringify(result.content).includes(message.id)).toBe(here);
        if (here) continue;
        for (const selection of [{ messageId: message.id }, { before: message.id }]) {
          await expect(readConversationHistory(db, scope, { ...selection, limit: 1 })).rejects.toBeInstanceOf(
            HistoryReferenceUnavailable,
          );
        }
      }
    }
  }
});

test("6af0722f5a: context and default conversation recall stay in the asking panel or the main DM", async () => {
  const { fx, db, agent, groups } = await sideBySide();
  for (const group of groups) {
    const { run } = group[1];
    const ctx = { db, ...run, runId: run.id };
    const tool = (await createContextToolSource(fx.context).tools(ctx)).find((t) => t.name === "read_conversation");
    if (!tool) throw new Error("Missing conversation tool");
    const prompt = JSON.stringify(await buildRunContext(db, run, agent, { maxMessages: 30 }));
    const read = await tool.execute({}, ctx);
    expect(read.isError).not.toBe(true);
    for (const entry of groups.flat()) {
      const here = group.includes(entry);
      expect(prompt.includes(entry.message.body)).toBe(here);
      expect(JSON.stringify(read.content).includes(entry.message.body)).toBe(here);
    }
  }
});

test("c8aeee16fb 6af0722f5a: a capped handoff carries messages and goals from its conversation alone", async () => {
  const { db, groups } = await sideBySide();
  for (const [first] of groups) {
    const goal = { goal: `Meta ${first.message.body}`, doneWhen: ["entregue"] };
    await db.update(runs).set({ transcript: { goal } }).where(eq(runs.id, first.run.id));
  }
  for (const group of groups) {
    const { run: current } = group[1];
    const packet = await buildReplacementHandoff(db, current, {
      capped: true,
      excludeMessageId: current.triggerMessageId,
    });
    if (!packet) throw new Error("Missing handoff");
    for (const other of groups) {
      const root = other[0].message.body;
      expect(packet.text.includes(root)).toBe(other === group);
      expect(packet.text.includes(`Meta ${root}`)).toBe(other === group);
    }
  }
});

test("6af0722f5a: panel roots never title the main DM or enter its counts or earlier messages", async () => {
  const { db, org, dm, owner, say, next } = await conversation();
  for (let i = 0; i < 3; i++) {
    const panel = await say(`Aba ${i}`, { panelSession: true });
    await say("Continuação", { threadId: panel.message.id });
    expect(await currentSessionTitle(db, org.id, dm.id)).toBeNull();
    const { message } = await say(`Principal ${i}`);
    expect(await currentSessionTitle(db, org.id, dm.id)).toBe(message.body);
    await next();
    const [, closed] = await listSessions(db, owner.id, org.id, dm.id);
    if (!closed) throw new Error("Missing earlier chat");
    expect([closed.title, closed.messages, closed.ownMessages]).toEqual([message.body, 1, 1]);
    expect((await sessionMessages(db, owner.id, org.id, dm.id, closed.id)).map((m) => m.id)).toEqual([message.id]);
  }
});

test("24e90026d1: a session boundary inside one millisecond starts exactly at its database instant", async () => {
  const { db, org, dm, owner, say, next } = await conversation();
  const first = await say("Antes do corte");
  await next();
  const second = await say("No corte");
  const third = await say("Após o corte");
  const chats = [first, second, third];
  const base = new Date(Date.now() - 10000);
  const moment = (n: number) => sql`${base.toISOString()}::timestamptz + ${n}::int * interval '1 microsecond'`;
  const sessions = schema.conversationSessions;
  for (const split of [1, 100, 499, 998]) {
    await db
      .update(sessions)
      .set({ startedAt: moment(split) })
      .where(eq(sessions.channelId, dm.id));
    for (const [i, { run, message }] of chats.entries()) {
      await db
        .update(runs)
        .set({ createdAt: moment(split + i - 1) })
        .where(eq(runs.id, run.id));
      await db
        .update(schema.messages)
        .set({ createdAt: moment(split + i - 1) })
        .where(eq(schema.messages.id, message.id));
    }
    for (const { run, message } of chats) {
      const ctx = await resolveConversationScope(db, { ...run, runId: run.id });
      const { messages } = await readConversationHistory(db, ctx, { limit: 8 });
      const own = run === first.run ? [first] : [third, second];
      expect(messages.map((m) => m.id)).toEqual(own.map((m) => m.message.id));
      const siblings = await db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.channelId, dm.id), inSessionOf(sql`${runs}`, base, run.id)));
      expect(siblings.map((r) => r.id).sort()).toEqual(own.map((m) => m.run.id).sort());
      expect(await earlierSessionOf(db, org.id, dm.id, message.id)).toBe(run === first.run ? "first" : null);
    }
    const visible = await listSessions(db, owner.id, org.id, dm.id);
    expect(visible.map((m) => [m.messages, m.title])).toEqual([
      [2, second.message.body],
      [1, first.message.body],
    ]);
    expect((await sessionMessages(db, owner.id, org.id, dm.id, null)).map((m) => m.id)).toEqual([first.message.id]);
  }
  await reopenSession(db, owner.id, org.id, dm.id, null);
  const follow = await say("Retomar");
  expect(await follow.recent()).toEqual(["person: Antes do corte"]);
});

test("b754f486e5 7e0c2d8cbc: a resumed work reads only its person's answers, even across a redispatch", async () => {
  const { db, say, agent, org, dm, owner } = await conversation();
  const { run } = await say("Aguarde a decisão");
  const other = await addMember(db, org.id, "member");
  const workId = crypto.randomUUID();
  const common = { orgId: org.id, channelId: dm.id };
  await db.insert(schema.agentWorks).values({
    ...common,
    id: workId,
    agentId: agent.id,
    requestedByUserId: owner.id,
    anchorMessageId: crypto.randomUUID(),
    title: "test",
    how: "agent",
    status: "live",
    ownThread: true,
    lastUpdateAt: new Date(),
  });
  await db.update(runs).set({ workId }).where(eq(runs.id, run.id));
  await addRunStep(db, run, "approval", { approvalId: "paused" });
  const now = Date.now() + 1000;
  const authors = [owner, other, owner, owner, other, other, owner, other, owner, owner];
  for (const [i, user] of authors.entries()) {
    const triggerMessageId = crypto.randomUUID(),
      runId = crypto.randomUUID();
    await db.insert(schema.messages).values({
      ...common,
      id: triggerMessageId,
      authorType: "person",
      authorUserId: user.id,
      body: `earlier-${i}`,
      createdAt: new Date(now - 3000),
    });
    await db.insert(runs).values({
      ...common,
      id: runId,
      agentId: agent.id,
      threadRootId: triggerMessageId,
      triggerMessageId,
      trigger: "mention",
      hop: 1,
      status: "done",
      createdAt: new Date(now - 3000),
    });
    await db.insert(schema.messages).values({
      ...common,
      agentRunId: runId,
      authorType: "agent",
      authorAgentId: agent.id,
      body: `answer-${i}`,
      createdAt: new Date(now + i),
    });
  }
  await addRunStep(db, run, "context", { redispatchedMessageIds: [run.triggerMessageId] });
  for (const user of [other, owner]) {
    await db.update(schema.agentWorks).set({ requestedByUserId: user.id }).where(eq(schema.agentWorks.id, workId));
    const { result, queries } = await countQueries(() => whileHeld(db, { ...run, workId }));
    expect([...(result?.match(/answer-\d/g) ?? [])]).toEqual(
      authors.flatMap((author, i) => (user === author ? [`answer-${i}`] : [])),
    );
    expect(result).not.toContain("earlier-");
    expect(queries).toBeLessThanOrEqual(7);
  }
});

test("b754f486e5 7e0c2d8cbc: the first ten replies for the asker survive other people's replies and ties", async () => {
  const { fx, db, agent, owner, org } = await conversation();
  const other = await addMember(db, org.id, "member");
  const common = { orgId: org.id, channelId: fx.general.id };
  await db.insert(schema.channelMembers).values({ ...common, userId: other.id });
  const run = await mentionRun(fx, crypto.randomUUID(), { status: "waiting_approval" });
  await addRunStep(db, run, "approval", { approvalId: "paused" });
  const workId = crypto.randomUUID();
  await db.insert(schema.agentWorks).values({
    ...common,
    id: workId,
    agentId: agent.id,
    requestedByUserId: owner.id,
    anchorMessageId: crypto.randomUUID(),
    title: "test",
    how: "agent",
    status: "live",
    ownThread: true,
    lastUpdateAt: new Date(),
  });
  const before = new Date(Date.now() - 10000);
  const time = new Date(Date.now() + 10000);
  const sources: string[] = [];
  for (const user of [owner, other]) {
    const id = crypto.randomUUID();
    await db
      .insert(schema.messages)
      .values({ ...common, id, authorType: "person", authorUserId: user.id, body: "Earlier", createdAt: before });
    const reply = await mentionRun(fx, id, { status: "done" });
    await db.update(runs).set({ createdAt: before }).where(eq(runs.id, reply.id));
    sources.push(reply.id);
  }
  const key = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const post = (i: number, who: number, body: string) => ({
    ...common,
    id: key(i),
    authorType: "agent" as const,
    authorAgentId: agent.id,
    agentRunId: sources[who],
    body,
    createdAt: sql`${time.toISOString()}::timestamptz + ${Math.floor(i / 2)} * interval '1 microsecond'`,
  });
  // Reverse insertion order. Every pair shares a microsecond and all posts share a millisecond.
  const posts = Array.from({ length: 12 }, (_, i) => post(500 + i, 0, `Mine-${i}`));
  await db.insert(schema.messages).values([...posts, post(499, 0, "NO_REPLY")].reverse());
  // One reply is a later run's trigger as well. It must not be repeated.
  await mentionRun(fx, key(503), { status: "done" });
  await addRunStep(db, run, "context", { redispatchedMessageIds: [key(503)] });
  const read = () => whileHeld(db, { ...run, workId });
  let start = 0;
  for (const n of [9, 10, 11, 31, 32, 33, 201, 224, 225]) {
    await db
      .insert(schema.messages)
      .values(Array.from({ length: n - start }, (_, i) => post(start + i, 1, `Other-${start + i}`)).reverse());
    start = n;
    const { result, queries } = await countQueries(read);
    expect([...(result?.match(/Mine-\d+/g) ?? [])]).toEqual(posts.slice(0, 10).map((p) => p.body));
    expect(result).not.toContain("Other-");
    expect(result).not.toContain("Earlier");
    expect(queries).toBeLessThanOrEqual(n < 20 ? 7 : 12);
  }
  await db.update(schema.agentWorks).set({ requestedByUserId: other.id }).where(eq(schema.agentWorks.id, workId));
  expect([...((await read())?.match(/Other-\d+/g) ?? [])]).toEqual(Array.from({ length: 10 }, (_, i) => `Other-${i}`));
  await db.update(schema.agentWorks).set({ requestedByUserId: null }).where(eq(schema.agentWorks.id, workId));
  expect(await read()).toBeNull();
});

test("92921da19e: a resume skips silent messages, keeps the exact pause and avoids scanning old results", async () => {
  const { db, say, agent, org, dm } = await conversation();
  const { run } = await say("Wait");
  const steps = schema.agentRunSteps;
  await addRunStep(db, run, "approval", { approvalId: "paused" });
  const instant = (i: number) => sql`timestamptz '2026-03-01 01:02:03+00' + ${i} * interval '1 microsecond'`;
  await db
    .update(steps)
    .set({ createdAt: instant(401) })
    .where(eq(steps.runId, run.id));
  await db.execute(sql`insert into agent_run_steps (id,org_id,run_id,seq,kind,data,created_at)
    select gen_random_uuid(),${org.id},${run.id},1000+g,'tool_result',jsonb_build_object('text',repeat('x',262144)),
      ${instant(250)} from generate_series(1,100) g`);
  const { run: sibling } = await say("Earlier request, newer run");
  await db
    .update(schema.messages)
    .set({ createdAt: instant(0) })
    .where(eq(schema.messages.id, sibling.triggerMessageId));
  await db
    .update(runs)
    .set({ createdAt: instant(402) })
    .where(eq(runs.id, sibling.id));
  for (let i = 0; i < 24; i++) {
    await db.insert(schema.messages).values({
      orgId: org.id,
      channelId: dm.id,
      authorType: "agent",
      authorAgentId: agent.id,
      agentRunId: sibling.id,
      createdAt: instant(400 + i),
      body: i < 2 ? "Too early" : i < 23 ? "NO_REPLY" : "Visible response",
    });
  }
  await addRunStep(db, run, "context", { redispatchedMessageIds: [sibling.triggerMessageId] });
  const read = () => whileHeld(db, run);
  const note = await read();
  expect(note).toContain("Earlier request, newer run");
  expect(note).toContain("Visible response");
  expect(note).not.toContain("Too early");
  const plan = await explainQuery(db, "agent_run_steps", read);
  // Only the redispatch and the actual pause need their JSON tested.
  expect(plan.some((l) => /Sort \(actual rows=2(?:\.00)? loops=1\)/.test(l))).toBe(true);
});
