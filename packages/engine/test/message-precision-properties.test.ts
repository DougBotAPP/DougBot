import { afterEach, expect, test } from "bun:test";
import { and, countQueries, eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  buildRunContext,
  createAgent,
  createContextToolSource,
  HistoryReferenceUnavailable,
  joinUsageNote,
  listPins,
  nameConversation,
  openDm,
  pinMessage,
  postPersonMessage,
  postStretchCard,
  readConversationHistory,
  readHandoffHistory,
  renderReplacementHandoff,
  repliesAfterTrigger,
  resolveConversationScope,
  runMemoryReviewJob,
  setMemoryReviewSettings,
  stretchCardOf,
  usageNoteHandOn,
} from "../src";
import { PLACE_KEPT_MS, postedBySql } from "../src/message-place";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const open = f;
  f = undefined;
  await open?.close();
});

const { messages, agentRuns } = schema;
const offsets = [0, 1, 49, 100, 333, 500, 987, 999];
const at = (date: Date, micros: number) =>
  sql`${date.toISOString()}::timestamptz + ${micros}::int * interval '1 microsecond'`;

async function request() {
  const fx = await setup();
  f = fx;
  const { db, owner, org, agent, general } = fx;
  const orgId = org.id;
  const channelId = general.id;
  const m = await postPersonMessage(fx, owner.id, orgId, channelId, { body: "@dev consulte as mensagens" });
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.triggerMessageId, m.id));
  if (!run) throw Error("No run");
  return { fx, db, orgId, channelId, owner, agent, run };
}

test("f59db593f8: every microsecond in one millisecond can be reopened and paged exactly once, including timestamp ties", async () => {
  const { db, orgId, channelId, owner, run } = await request();
  const scope = await resolveConversationScope(db, { ...run, runId: run.id });
  const base = new Date(Date.now() + 1);
  // A permutation of 0..999. Equal timestamps must still sort by id, independent of insertion order.
  const times = [...Array.from({ length: 1000 }, (_, i) => (613 * i) % 1000), ...offsets];
  const rows = times.map((n) => ({
    orgId,
    channelId,
    id: Bun.randomUUIDv7(),
    createdAt: at(base, n),
    authorType: "person" as const,
    authorUserId: owner.id,
    body: String(n),
  }));
  await db.insert(messages).values(rows);
  const expected = rows.sort((a, b) => Number(b.body) - Number(a.body) || b.id.localeCompare(a.id)).map((m) => m.id);
  const { result: history, queries } = await countQueries(() => readHandoffHistory(db, scope));
  expect(history.recent.length).toBeGreaterThan(40);
  expect(history.recent.map((m) => m.id)).toEqual(expected.slice(0, history.recent.length));
  // One page per 20 lines, plus the single check for an older assistant reply.
  expect(queries).toBe(Math.ceil(history.recent.length / 20) + 1);
  const handoff = renderReplacementHandoff(history, new Map());
  // The packet puts the recent section first. Within each section, oldest comes first.
  const sections = (handoff?.text ?? "").split("--- older excerpts ---");
  const ids = sections
    .reverse()
    .flatMap((part) => [...part.matchAll(/\[messageId: ([a-f0-9-]+)\]/g)].map((hit) => hit[1]));
  expect(ids.length).toBeGreaterThan(20);
  expect(ids).toEqual(expected.filter((id) => ids.includes(id)).reverse());
  for (const id of expected) {
    const read = await readConversationHistory(db, scope, { messageId: id, limit: 1 });
    expect(read.messages.map((m) => m.id)).toEqual([id]);
  }
  for (const limit of [7, 20, 61]) {
    const seen: string[] = [];
    while (seen.length < expected.length) {
      const page = await readConversationHistory(db, scope, { before: seen.at(-1), limit });
      if (!page.messages.length) break;
      seen.push(...page.messages.map((m) => m.id));
    }
    expect(seen.slice(0, expected.length)).toEqual(expected);
  }
  const gone = expected[3] as string;
  await db
    .update(messages)
    .set({ deletedAt: new Date() })
    .where(and(eq(messages.orgId, orgId), eq(messages.id, gone)));
  for (const selection of [{ before: gone }, { messageId: gone }])
    await expect(readConversationHistory(db, scope, { ...selection, limit: 1 })).rejects.toBeInstanceOf(
      HistoryReferenceUnavailable,
    );
}, 30000);

test("6ce703e93a: pinning is idempotent and preserves every message across sub-millisecond offsets", async () => {
  const { fx, db, orgId, channelId, owner } = await request();
  const base = new Date();
  const pinned = new Set<string>();
  for (const n of offsets) {
    const [row] = await db
      .insert(messages)
      .values({
        orgId,
        channelId,
        createdAt: at(base, n),
        authorType: "person",
        authorUserId: owner.id,
        body: String(n),
      })
      .returning();
    if (!row) throw Error("No message");
    for (let i = 0; i < 2; i++)
      expect((await pinMessage(fx, owner.id, orgId, channelId, row.id)).message.id).toBe(row.id);
    pinned.add(row.id);
    const pins = await listPins(db, owner.id, orgId, channelId);
    expect(pins.map((p) => p.message.id).sort()).toEqual([...pinned].sort());
  }
});

test("72d83a1a4a: every additional wake joins the same pause card exactly once regardless of timestamp precision", async () => {
  const { fx, db, orgId, channelId, run, agent } = await request();
  const hold = {
    stretchId: run.triggerMessageId,
    channelId,
    threadId: null,
    authorAgentId: agent.id,
    agentId: agent.id,
    runId: run.id,
    hop: 1,
    trigger: "mention" as const,
    stop: { reason: "runs" as const, limit: 50 },
    messageId: run.triggerMessageId,
  };
  const first = await postStretchCard(fx, orgId, hold);
  if (!first) throw Error("No card");
  const ids = [hold.messageId];
  for (const n of offsets) {
    const messageId = Bun.randomUUIDv7();
    ids.push(messageId);
    await db
      .update(messages)
      .set({ createdAt: at(first.createdAt, n) })
      .where(eq(messages.id, first.id));
    for (let i = 0; i < 2; i++) {
      const updated = await postStretchCard(fx, orgId, { ...hold, messageId });
      expect(updated?.id).toBe(first.id);
      expect(stretchCardOf(updated?.meta)?.held.map((h) => h.messageId)).toEqual(ids);
    }
  }
});

test("7c78f20887 bc7d6d2f3a: a wait note keeps joined turns and passes to the next live turn at every offset", async () => {
  const { db, orgId, channelId, agent, owner, run } = await request();
  const code = "usage_limit";
  const base = new Date();
  await db.update(agentRuns).set({ status: "waiting_input" }).where(eq(agentRuns.id, run.id));
  for (const n of offsets) {
    const id = Bun.randomUUIDv7();
    const [note] = await db
      .insert(messages)
      .values({
        orgId,
        channelId,
        createdAt: at(base, n),
        authorType: "agent",
        authorAgentId: agent.id,
        body: code,
        meta: { usageWait: { runId: id, code, forUserId: owner.id } },
      })
      .returning();
    if (!note) throw Error("No note");
    const joined = await db.transaction((tx) => joinUsageNote(tx, run, null, owner.id, code, undefined));
    expect(joined?.note?.id).toBe(note.id);
    expect(joined?.note?.meta.usageWait).toMatchObject({ runIds: [run.id] });
    await usageNoteHandOn({ db }, { ...run, id });
    const [now] = await db.select().from(messages).where(eq(messages.id, note.id));
    expect(now?.meta.usageWait).toMatchObject({ runId: run.id, runIds: [] });
  }
});

test("f59db593f8: a one-message window around a link always contains that message, including ties", async () => {
  const { fx, db, orgId, channelId, owner, run } = await request();
  const ctx = { ...run, db, runId: run.id };
  const tool = (await createContextToolSource(fx.context).tools(ctx)).find((t) => t.name === "read_conversation");
  if (!tool) throw new Error("Missing conversation tool");
  const base = new Date(Date.now() + 1);
  const rows = [...offsets, ...offsets].map((n, i) => ({
    orgId,
    channelId,
    id: Bun.randomUUIDv7(),
    createdAt: at(base, n),
    authorType: "person" as const,
    authorUserId: owner.id,
    body: `Mensagem [${i}]`,
  }));
  await db.insert(messages).values(rows);
  for (const row of rows) {
    const read = await tool.execute({ message: row.id, limit: 1 }, ctx);
    expect(read.isError).not.toBe(true);
    expect(read.content).toContain(row.body);
    for (const entry of rows) if (entry !== row) expect(read.content).not.toContain(entry.body);
  }
});

test("a8d0e33402: an earlier post kept in a later position is visible through the exact ten-minute limit", async () => {
  const { db } = await request();
  const m = { createdAt: sql`sample.at`, id: sql`sample.id` };
  const ids = [Bun.randomUUIDv7(), Bun.randomUUIDv7(), Bun.randomUUIDv7()].sort();
  const id = ids[1];
  if (!id) throw Error("Missing pivot");
  const bound = PLACE_KEPT_MS * 1000;
  const offsets = [-1, 0, 1, bound - 1, bound, bound + 1];
  for (const time of ["2024-02-29T23:59:59.999Z", "2026-12-31T23:55:00.001Z"]) {
    const from = new Date(time);
    const cases = ids.flatMap((candidate) => offsets.map((delta) => sql`(${candidate}::uuid,${delta}::int)`));
    const actual = rowsOf<{ id: string; delta: number; constant: boolean; dynamic: boolean }>(
      await db.execute(sql`
      with sample as (select id,delta,${time}::timestamptz+delta*interval '1 microsecond' as at
        from (values ${sql.join(cases, sql`, `)}) v(id,delta))
      select id,delta,${postedBySql(m, { createdAt: from, id })} as constant,
        ${postedBySql(m, { createdAt: sql`${time}::timestamptz`, id })} as dynamic from sample`),
    );
    expect(actual).toHaveLength(cases.length);
    for (const row of actual) {
      const included = row.delta <= 0 || (row.id < id && row.delta <= bound);
      expect([row.constant, row.dynamic]).toEqual([included, included]);
    }
  }
});

// 7f22e56fa4, c5b78a913c: every root separates earlier context from the other agents' later replies.
test("every cut in one millisecond has the same neighbours in the conversation name and meanwhile replies", async () => {
  const { fx, db, orgId, owner, channelId, run } = await request();
  const other = await createAgent(
    db,
    owner.id,
    orgId,
    { name: "Theo", handle: "theo", role: "Infra", instructions: "", credentialId: fx.credential.id },
    { model: fx.agent.model },
  );
  const base = new Date(Date.now() + 1);
  const rows = [999, 500, 0, 500, 1, 1, 456, 321].map((n, i) => ({
    orgId,
    channelId,
    body: `SourceRow-${i}`,
    id: Bun.randomUUIDv7(),
    createdAt: at(base, n),
    authorType: "agent" as const,
    authorAgentId: other.id,
    n,
  }));
  await db.insert(messages).values(rows.map(({ n: _, ...row }) => row));
  rows.sort((a, b) => a.n - b.n || a.id.localeCompare(b.id));
  for (const [i, row] of rows.entries()) {
    const next = await repliesAfterTrigger(db, run, { id: row.id, createdAt: base }, null);
    expect([...(next?.match(/SourceRow-\d+/g) ?? [])]).toEqual(rows.slice(i + 1, i + 6).map((r) => r.body));
    const atCall = fx.provider.calls.length;
    await nameConversation(fx.context, { orgId, rootId: row.id, agentId: run.agentId, runId: run.id });
    const text = String(fx.provider.calls[atCall]?.request.messages[0]?.content);
    expect([...(text.match(/SourceRow-\d+/g) ?? [])]).toEqual(rows.slice(0, i + 1).map((r) => r.body));
  }
});

// ce7d494da5: advancing the cursor to a person's message must keep it out of the next review.
test("reviewing from an exact message cursor never sends the same source to the reviewer again", async () => {
  const { fx, db, orgId, owner, agent } = await request();
  await setMemoryReviewSettings(db, owner.id, orgId, { interval: 10, skillLearning: "off" });
  const { id: channelId } = await openDm(db, owner.id, orgId, { agentId: agent.id });
  const payload = { orgId, channelId, agentId: agent.id, threadId: null };
  const base = new Date();
  const rows = [0, 1, 1, 456, 500, 999, 999].map((n, i) => ({
    orgId,
    channelId,
    body: `ReviewRow-${i}`,
    id: Bun.randomUUIDv7(),
    createdAt: at(base, n),
    authorType: "person" as const,
    authorUserId: owner.id,
    n,
  }));
  await db.insert(messages).values(rows.map(({ n: _, ...row }) => row));
  rows.sort((a, b) => a.n - b.n || a.id.localeCompare(b.id));
  await db.insert(schema.memoryReviewState).values(payload).onConflictDoNothing();
  for (const [i, row] of rows.entries()) {
    await db
      .update(schema.memoryReviewState)
      .set({ lastReviewedMessageId: row.id })
      .where(eq(schema.memoryReviewState.channelId, channelId));
    const count = fx.provider.calls.length;
    await runMemoryReviewJob(fx.context, payload);
    const calls = fx.provider.calls.slice(count);
    const seen = JSON.stringify(calls[0]?.request.messages ?? []).match(/ReviewRow-\d+/g) ?? [];
    expect([...seen]).toEqual(rows.slice(i + 1).map((r) => r.body));
    if (i === rows.length - 1) expect(calls).toHaveLength(0);
  }
});

test("a8d0e33402 481e8bb10c: every root budget prioritizes visible replies, with exact ties and shifted posts", async () => {
  const { db, orgId, channelId, owner, agent, run } = await request();
  const root = run.triggerMessageId;
  const time = new Date();
  const base = new Date(time.getTime() - 1);
  // Fixed ids before the trigger's UUIDv7. None are history anchors.
  const id = (i: number) => `00000000-0000-7000-8000-${String(i).padStart(6, "0")}000001`;
  const panel = id(20);
  const post = (i: number, us: number, threadId: string | null = null) => ({
    orgId,
    channelId,
    threadId,
    id: id(i),
    authorType: "person" as const,
    authorUserId: owner.id,
    body: `[row-${i}]`,
    createdAt: at(base, us),
  });
  await db.update(messages).set({ createdAt: time, body: "[row-0]" }).where(eq(messages.id, root));
  await db.insert(messages).values([
    post(3, 5),
    post(1, 200),
    post(2, 200),
    post(4, 800, id(3)),
    post(7, 9, root),
    post(6, 9, root),
    post(5, 930, root),
    post(8, 1001), // posted before the trigger, displayed later
    { ...post(9, 1001), id: "ffffffff-ffff-7fff-8fff-ffffffffffff" },
    { ...post(20, 970), meta: { panelSession: true } },
    post(21, 990, panel),
    { ...post(22, 995), deletedAt: time },
    { ...post(23, 996, root), deletedAt: time },
  ]);
  for (const panelSession of [false, true]) {
    await db.update(messages).set({ meta: { panelSession } }).where(eq(messages.id, root));
    for (let maxMessages = 1; maxMessages <= 11; maxMessages++) {
      const ctx = await buildRunContext(db, run, agent, { maxMessages });
      const replies = [6, 7, 5].slice(-maxMessages);
      const older = panelSession
        ? []
        : [8, 4, 2, 1, 3].slice(0, Math.max(0, maxMessages - replies.length - 1)).reverse();
      const expected = [...older, 0, ...replies];
      const actual = [...JSON.stringify(ctx.messages).matchAll(/\[row-(\d+)\]/g)].map((m) => Number(m[1]));
      expect(actual).toEqual(expected);
      expect(ctx.stats.historyMessages).toBe(expected.length);
      expect(ctx.stats.truncated).toBe(maxMessages <= 3);
    }
  }
});
