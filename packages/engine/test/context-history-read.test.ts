import { afterEach, expect, test } from "bun:test";
import { and, desc, eq, isNull, ne, or, type SQL, schema, sql } from "@dougbot/db";
import { type Message, postedBySql, threadAndChatRead } from "../src";
import { mainTimelineSql } from "../src/run-scope";
import { type Fixture, setup } from "./fixtures";

const { messages } = schema;
let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

/** The read as it was: one statement ordered by "is it the thread" first, the panel check an EXISTS. */
function readAsBefore(db: Fixture["db"], where: SQL | undefined, rootId: string, max: number) {
  const surrounding = and(
    sql`${messages.threadId} is distinct from ${rootId}::uuid`,
    sql`(${messages.meta}->>'panelSession' is distinct from 'true' and (${messages.threadId} is null or not exists (
      select 1 from messages psr where psr.org_id = ${messages.orgId} and psr.id = ${messages.threadId}
      and psr.meta->>'panelSession' = 'true')))`,
  );
  return db
    .select()
    .from(messages)
    .where(and(where, ne(messages.id, rootId), or(eq(messages.threadId, rootId), surrounding)))
    .orderBy(
      sql`(${messages.threadId} is not distinct from ${rootId}::uuid) desc`,
      desc(messages.createdAt),
      desc(messages.id),
    )
    .limit(max);
}

const readNow = (db: Fixture["db"], where: SQL | undefined, rootId: string, max: number) =>
  threadAndChatRead(
    db,
    where,
    rootId,
    and(sql`${messages.threadId} is distinct from ${rootId}::uuid`, mainTimelineSql(true)) as SQL,
    max,
  );

/** What `buildRunContext` keeps of the rows: the thread's, then at most `max - 1` of the chat's. */
function split(rows: Message[], rootId: string, max: number) {
  const thread: string[] = [];
  const chat: string[] = [];
  for (const row of rows) {
    if (row.threadId === rootId) thread.push(row.id);
    else if (chat.length < Math.max(1, max - 1)) chat.push(row.id);
  }
  return { thread, chat };
}

/** A small deterministic generator, so a failure names the seed that made it. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test("the history read returns the rows and order of the single read it replaced", async () => {
  f = await setup();
  const fx = f;
  const [other] = await fx.db
    .insert(schema.channels)
    .values({ orgId: fx.org.id, name: "outro", kind: "channel", createdByUserId: fx.owner.id })
    .returning();
  if (!other) throw new Error("no channel");
  const base = Date.now() - 3_600_000;
  for (let seed = 1; seed <= 40; seed++) {
    const rand = random(seed);
    const pick = <T>(list: T[]) => list[Math.floor(rand() * list.length)] as T;
    await fx.db.delete(messages).where(eq(messages.orgId, fx.org.id));
    // Few distinct times, so many messages tie on created_at and the id decides.
    const times = Array.from(
      { length: 6 + Math.floor(rand() * 10) },
      () => new Date(base + Math.floor(rand() * 40) * 60_000),
    );
    const triggerAt = pick(times);
    const triggerId = crypto.randomUUID();
    const rows: (typeof messages.$inferInsert)[] = [
      {
        id: triggerId,
        orgId: fx.org.id,
        channelId: fx.general.id,
        authorType: "person",
        authorUserId: fx.owner.id,
        body: "trigger",
        createdAt: triggerAt,
      },
    ];
    const tops: string[] = [];
    const panels: string[] = [];
    // How many replies the trigger gets: none, a few, around the cap, past it.
    const replies = pick([0, 1, 3, 29, 30, 31, 45]);
    const count = 20 + Math.floor(rand() * 80);
    for (let i = 0; i < count + replies; i++) {
      const id = crypto.randomUUID();
      const reply = i < replies;
      const kind = reply ? "reply" : pick(["top", "top", "top", "child", "panel", "panelChild", "other", "deleted"]);
      const threadId =
        kind === "reply"
          ? triggerId
          : kind === "child" && tops.length > 0
            ? pick(tops)
            : kind === "panelChild" && panels.length > 0
              ? pick(panels)
              : null;
      // Most before the trigger; some just after it (inside or past the trigger's slack), which `where` decides.
      const at =
        rand() < 0.15
          ? new Date(triggerAt.getTime() + pick([0, 1, 5 * 60_000, 11 * 60_000]))
          : new Date(pick(times).getTime() - pick([0, 0, 1, 60_000]));
      rows.push({
        id,
        orgId: fx.org.id,
        channelId: kind === "other" ? other.id : fx.general.id,
        threadId,
        authorType: "person",
        authorUserId: fx.owner.id,
        body: `${kind} ${i}`,
        meta: kind === "panel" ? { panelSession: true } : {},
        createdAt: at,
        deletedAt: kind === "deleted" ? new Date() : null,
      });
      if (kind === "top" && threadId === null) tops.push(id);
      if (kind === "panel") panels.push(id);
    }
    await fx.db.insert(messages).values(rows);
    const where = and(
      eq(messages.orgId, fx.org.id),
      eq(messages.channelId, fx.general.id),
      isNull(messages.deletedAt),
      postedBySql(messages, { createdAt: triggerAt, id: triggerId }),
    );
    for (const max of [1, 2, 3, 5, 30]) {
      const before = split((await readAsBefore(fx.db, where, triggerId, max)) as Message[], triggerId, max);
      const now = split((await readNow(fx.db, where, triggerId, max)) as Message[], triggerId, max);
      expect({ seed, max, ...now }).toEqual({ seed, max, ...before });
    }
  }
});

/** Rows the plan's scans of "messages" returned, its subplans included. */
function rowsRead(plan: Record<string, unknown>): number {
  const rel = plan["Relation Name"];
  const own =
    typeof rel === "string" && rel.startsWith("messages")
      ? Number(plan["Actual Rows"] ?? 0) * Number(plan["Actual Loops"] ?? 1)
      : 0;
  return own + ((plan.Plans as Record<string, unknown>[] | undefined) ?? []).reduce((n, p) => n + rowsRead(p), 0);
}

test("the history read walks the index: it reads about the rows it keeps, not the channel", async () => {
  f = await setup();
  const fx = f;
  // 20,000 messages over two months, a third of them replies.
  await fx.db.execute(sql`insert into messages (id, created_at, org_id, channel_id, thread_id, author_type, author_user_id, body)
    select md5('m' || g)::uuid, now() - interval '1 minute' - (g * 260 || ' seconds')::interval, ${fx.org.id}::uuid,
      ${fx.general.id}::uuid, case when g % 3 = 0 then md5('m' || (g + 1))::uuid end, 'person', ${fx.owner.id}, 'm' || g
    from generate_series(1, 20000) g`);
  await fx.db.execute(sql`analyze messages`);
  const triggerId = crypto.randomUUID();
  const where = and(
    eq(messages.orgId, fx.org.id),
    eq(messages.channelId, fx.general.id),
    isNull(messages.deletedAt),
    postedBySql(messages, { createdAt: new Date(), id: triggerId }),
  );
  const explain = async (query: { toSQL: () => { sql: string; params: unknown[] } }) => {
    const { sql: text, params } = query.toSQL();
    const pglite = (fx.db as unknown as { $client: unknown }).$client as {
      query: (q: string, p: unknown[]) => Promise<{ rows: { "QUERY PLAN": { Plan: Record<string, unknown> }[] }[] }>;
    };
    const result = await pglite.query(`explain (analyze, format json) ${text}`, params);
    const plan = result.rows[0]?.["QUERY PLAN"][0]?.Plan;
    if (!plan) throw new Error("no plan");
    return rowsRead(plan);
  };
  expect(await explain(readAsBefore(fx.db, where, triggerId, 30))).toBeGreaterThanOrEqual(20_000);
  expect(await explain(readNow(fx.db, where, triggerId, 30))).toBeLessThan(200);
});
