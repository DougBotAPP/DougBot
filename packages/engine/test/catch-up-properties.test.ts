import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import {
  type AgentRun,
  catchUpText,
  insertMessage,
  type NewMessage,
  openDm,
  startSession,
  triageSnapshot,
  usageQueue,
  writtenSince,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

async function workspace() {
  f = await setup();
  const { db, agent, owner, org } = f;
  const { id: channelId } = await openDm(db, owner.id, org.id, { agentId: agent.id }, { surface: "chrome" });
  const orgId = org.id;
  const say = (body: string, options: Partial<NewMessage> = {}) =>
    insertMessage(db, { orgId, channelId, author: { type: "person", userId: owner.id }, body, ...options });
  async function wait(trigger: Awaited<ReturnType<typeof say>>, replyInThread = false) {
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId,
        channelId,
        agentId: agent.id,
        triggerMessageId: trigger.id,
        threadRootId: trigger.threadId ?? trigger.id,
        replyInThread,
        trigger: "dm",
        hop: 1,
        status: "waiting_input",
        transcript: { waitingForBrain: { code: "budget" } },
      })
      .returning();
    if (!run) throw new Error("Missing wait");
    return run;
  }
  const queue = () => usageQueue(db, owner.id, orgId, agent.id);
  async function read(run: AgentRun, trigger: { createdAt: Date }) {
    const since = trigger.createdAt.getTime();
    const text = await catchUpText(db, run, trigger, { since, why: "budget", mayPass: true });
    const snapshot = await triageSnapshot(db, run, trigger, agent.name, since);
    const after = (await queue()).rows.find((r) => r.runId === run.id)?.after;
    return { text, posts: snapshot.posts.map((m) => m.text), after };
  }
  return { ...f, orgId, channelId, say, wait, queue, read };
}

test("bd66598461 6af0722f5a: a reply under an ask reached through two paths is one post, even when two posts have identical words", async () => {
  const { say, wait, read } = await workspace();
  for (const panelSession of [true, false]) {
    const trigger = await say("Pedido", { meta: { panelSession } });
    const run = await wait(trigger, true);
    for (let count = 1; count <= 3; count++) {
      await say("Já foi entregue", { threadId: trigger.id });
      const { text, posts, after } = await read(run, trigger);
      expect([text.split("Já foi entregue").length - 1, posts.length, after?.count]).toEqual([count, count, count]);
    }
  }
});

test("481e8bb10c 90cdf06f19: a waiting main conversation sees neither another panel nor a later session", async () => {
  const { db, orgId, channelId, agent, owner, say, wait, read } = await workspace();
  const trigger = await say("Qual o prazo?");
  const run = await wait(trigger);
  await say("Entrega confirmada");
  const snapshots = [await read(run, trigger)];
  for (let i = 0; i < 2; i++) {
    const panel = await say("Outra aba", { meta: { panelSession: true } });
    await say("Outra tarefa", { threadId: panel.id });
    snapshots.push(await read(run, trigger));
  }
  await startSession(db, owner.id, orgId, channelId);
  await say("Nova sessão");
  snapshots.push(await read(run, trigger));
  await say("Resposta tardia", {
    author: { type: "agent", agentId: agent.id, runId: run.id, hop: 1 },
  });
  const late = await read(run, trigger);
  expect(snapshots.map(({ posts, after }) => [posts, after?.count])).toEqual(
    snapshots.map(() => [["Entrega confirmada"], 1]),
  );
  for (const { text, posts, after } of [...snapshots, late]) {
    expect(text).toContain("Entrega confirmada");
    expect(text).not.toMatch(/Outra aba|Outra tarefa|Nova sessão/);
    expect(posts).toEqual(["Entrega confirmada"]);
    expect(after).toEqual({ count: 1, names: [owner.name] });
  }
  expect(late.text).toContain("Resposta tardia");
});

test("81a9607f75 4e8ef59118: count only eligible posts even when the trigger has an earlier place and the first 200 posts are its own", async () => {
  const { db, agent, owner, orgId, channelId, say, wait, queue } = await workspace();
  const at = Date.now();
  for (const offset of [1, 1000, 59_999]) {
    const trigger = await say("Alguma novidade?", { createdAt: new Date(at - offset) });
    const run = await wait(trigger, true);
    const after = () =>
      writtenSince(db, orgId, {
        channelId,
        threadId: trigger.id,
        after: trigger.createdAt,
        triggerId: trigger.id,
        exceptAgentId: agent.id,
      });
    const main = await writtenSince(db, orgId, {
      channelId,
      threadId: null,
      after: trigger.createdAt,
      triggerId: trigger.id,
      exceptAgentId: agent.id,
    });
    expect(main.count).toBe([1, 1000, 59_999].indexOf(offset));
    await db.insert(schema.messages).values(
      Array.from({ length: 200 }, (_, i) => ({
        orgId,
        channelId,
        threadId: trigger.id,
        authorType: "agent" as const,
        authorAgentId: agent.id,
        body: String(i),
      })),
    );
    expect(await after()).toEqual({ count: 0, names: [] });
    for (const meta of [{ usageWait: { runId: run.id } }, { notice: { kind: "status" } }])
      await say("Aviso", { threadId: trigger.id, meta });
    await say("Ainda falta a última linha", { threadId: trigger.id });
    const expected = { count: 1, names: [owner.name] };
    expect(await after()).toEqual(expected);
    expect((await queue()).rows.find((r) => r.runId === run.id)?.after).toEqual(expected);
  }
});

test("bc7d6d2f3a 81a9607f75: the queue reads many waiting threads together and scopes each count to its trigger", async () => {
  const { db, agent, orgId, owner, say, wait, queue } = await workspace();
  const other = await addMember(db, orgId, "member");
  const counts = new Map<string, number>();
  const costs: number[] = [];
  for (let i = 0; i < 16; i++) {
    const root = await say(`Conversa ${i}`);
    const trigger = i % 2 ? root : await say(`Pergunta ${i}`, { threadId: root.id });
    const run = await wait(trigger, i % 2 === 1);
    counts.set(run.id, i % 4);
    for (let n = 0; n < i % 4; n++) await say(`Notícia ${n}`, { threadId: root.id });
    if ([0, 3, 7, 15].includes(i)) {
      const { result, queries } = await countQueries(queue);
      costs.push(queries);
      expect(result.rows).toHaveLength(counts.size);
      for (const row of result.rows) {
        const count = counts.get(row.runId) ?? -1;
        expect(row.after).toEqual({ count, names: count ? [owner.name] : [] });
        expect(row.mayStop).toBe(true);
      }
    }
  }
  expect(await usageQueue(db, other.id, orgId, agent.id)).toMatchObject({ hidden: 16, rows: [] });
  expect(Math.max(...costs) - Math.min(...costs)).toBeLessThanOrEqual(1);
});

test("f7be64e177 bd66598461: the two independent windows merge at database precision with neither pending nor released asks in the news", async () => {
  const { db, say, wait, read } = await workspace();
  const trigger = await say("Pedido inicial");
  const run = await wait(trigger);
  const joined = await say("Aproveita e vê outra coisa");
  const released = await say("Esse já está resolvido");
  run.pendingMessageIds = [joined.id];
  run.transcript = { releasedAsks: [{ messageIds: [released.id], askers: ["Bia"], who: "Ana" }] };
  const ids = [];
  for (const threadId of [trigger.id, null, joined.id, null]) {
    const body = `Passo ${ids.length}`;
    const message = await say(body, { threadId });
    ids.push(message.id);
  }
  const instant = new Date(trigger.createdAt.getTime() + 2000).toISOString();
  for (const [i, id] of ids.entries())
    await db
      .update(schema.messages)
      .set({ createdAt: sql`${instant}::timestamptz + ${i + 1} * interval '1 microsecond'` })
      .where(eq(schema.messages.id, id));
  const { text, posts } = await read(run, trigger);
  expect(posts).toEqual(["Passo 0", "Passo 1", "Passo 2", "Passo 3"]);
  expect([...(text.match(/Passo \d/g) ?? [])]).toEqual(posts);
  for (const m of [trigger, joined, released]) expect(text).not.toContain(m.body);
});

test("5105f7be53 4a300fa06e: closed rows retain their notes, permissions and override links in one batch", async () => {
  const { db, say, wait, queue, agent, orgId, owner } = await workspace();
  const other = await addMember(db, orgId, "member");
  const expected = new Map<string, { messageId: string; mayAnswer: boolean; continuedRunId: string | null }>();
  const costs: number[] = [];
  for (let i = 0; i < 9; i++) {
    const trigger = await say(`Verificar ${i}`);
    const run = await wait(trigger, true);
    const continuedRunId = i % 2 ? crypto.randomUUID() : null;
    const closed = { reason: "solved", askers: [owner.id], at: new Date().toISOString() };
    const note = await say("Resolvido", {
      threadId: trigger.id,
      meta: { usageWait: { runId: run.id, closed, continuedRunId } },
    });
    await db
      .update(schema.agentRuns)
      .set({ status: "done", finishedAt: new Date(), transcript: { catchUpTriage: { outcome: "closed" } } })
      .where(eq(schema.agentRuns.id, run.id));
    expected.set(run.id, { messageId: note.id, mayAnswer: !continuedRunId, continuedRunId });
    if (i % 4 === 0) {
      const { queries, result } = await countQueries(queue);
      costs.push(queries);
      expect(result.closed).toHaveLength(expected.size);
      for (const row of result.closed) expect(row).toMatchObject(expected.get(row.runId) ?? { messageId: "missing" });
    }
  }
  expect((await usageQueue(db, other.id, orgId, agent.id)).closed).toEqual([]);
  expect(Math.max(...costs) - Math.min(...costs)).toBeLessThanOrEqual(1);
});
