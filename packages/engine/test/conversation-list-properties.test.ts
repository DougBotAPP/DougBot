import { afterEach, expect, spyOn, test } from "bun:test";
import { countQueries, eq, rowsOf, schema, sql } from "@dougbot/db";
import {
  countUnreadThreads,
  countWaitingThreads,
  enableCaches,
  listChannels,
  listDms,
  openDm,
  requirePermission,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  await f?.close();
  f = undefined;
});

test("d2763a94a5 afb5fd2aa7: targeted and full DM reads agree across UUID spellings and first contact", async () => {
  f = await setup();
  const { db, owner, org, agent } = f;
  const peer = await addMember(db, org.id, "member");
  const person = await openDm(db, owner.id, org.id, { userId: peer.id });
  const base = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const tab = await openDm(db, owner.id, org.id, { agentId: agent.id }, { tabId: crypto.randomUUID() });
  expect(await listDms(db, peer.id, org.id)).toEqual([]);
  await db
    .insert(schema.messages)
    .values({ orgId: org.id, channelId: person.id, authorType: "person", authorUserId: owner.id, body: "hello" });
  for (const viewer of [owner, peer]) {
    const all = await listDms(db, viewer.id, org.id);
    expect(all.length).toBe(viewer === peer ? 1 : 2);
    for (const id of [person.id, base.id, tab.id]) {
      for (const key of [id, id.toUpperCase()]) {
        const rows = await listDms(db, viewer.id, org.id, key);
        if (id === tab.id && viewer === owner) expect(rows.map((r) => r.channelId)).toEqual([id]);
        else expect(rows).toEqual(all.filter((r) => r.channelId === id));
      }
    }
  }
});

test("a directory read uses one membership snapshot for every preview, tab and unread mark", async () => {
  f = await setup();
  const { db, owner, org, agent } = f;
  enableCaches();
  const all = () => listDms(db, owner.id, org.id);
  for (const count of [1, 3, 7]) {
    const target = { agentId: agent.id };
    const base = await openDm(db, owner.id, org.id, target);
    for (let i = 0; i < count; i++) await openDm(db, owner.id, org.id, target, { tabId: crypto.randomUUID() });
    await requirePermission(db, owner.id, org.id, "read");
    const { queries, result } = await countQueries(all);
    expect(result[0]?.channelId).toBe(base.id);
    expect(queries).toBe(1);
  }
});

test("327224e36e 26830159f6 e1cfe9ce01: previews skip routine calls, quiet notices and silent work on both lists", async () => {
  f = await setup();
  const { db, owner, org, general, agent } = f;
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const hidden = [
    { routine: { id: "job" } },
    { notice: { kind: "agent_note" } },
    { notice: { kind: "wait_result" } },
    { notice: { kind: "proposal_result" } },
    { longWork: { silent: true } },
    { mediaAfter: "reply" },
  ];
  const at = Date.now() + 1000;
  for (const [i, meta] of hidden.entries()) {
    for (const channelId of [dm.id, general.id]) {
      const seed = { orgId: org.id, channelId, authorType: "agent" as const, authorAgentId: agent.id };
      await db.insert(schema.messages).values([
        { ...seed, body: `visible ${i}`, createdAt: new Date(at + i * 2) },
        {
          ...seed,
          ...("routine" in meta ? { authorType: "person" as const, authorUserId: owner.id, authorAgentId: null } : {}),
          body: "internal",
          meta,
          createdAt: new Date(at + i * 2 + 1),
        },
      ]);
    }
    const [c] = await listChannels(db, owner.id, org.id);
    const [d] = await listDms(db, owner.id, org.id);
    expect(c?.lastMessage?.preview).toBe(`visible ${i}`);
    expect(d?.lastMessage?.body).toBe(`visible ${i}`);
    expect([c?.unreadCount, d?.unread]).toEqual([i + 1, i + 1]);
  }
});

test("DM previews never return half a Unicode character at the 200-unit boundary", async () => {
  f = await setup();
  const { db, owner, org, agent } = f;
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  for (const n of [198, 199, 200, 201]) {
    const prefix = "x".repeat(n);
    const body = `${prefix}🌙`;
    await db.insert(schema.messages).values({
      orgId: org.id,
      channelId: dm.id,
      authorType: "agent",
      authorAgentId: agent.id,
      body,
      createdAt: new Date(Date.now() + n),
    });
    const [row] = await listDms(db, owner.id, org.id);
    expect(row?.lastMessage?.body).toBe(n === 198 ? body : prefix.slice(0, 200));
  }
});

test("2a3d8cabd0 4e8ef59118: counts respect both read clocks, explicit follows and mentions, including late arrivals", async () => {
  f = await setup();
  const { db, owner, org, general, agent } = f;
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const start = Date.now() + 10000;
  const threads = [];
  for (const channelId of [general.id, dm.id]) {
    const seen = { orgId: org.id, channelId, userId: owner.id };
    await db.insert(schema.channelReads).values({ ...seen, lastReadAt: new Date(start) });
    for (const implicit of ["none", "root", "reply", "deleted"]) {
      for (const explicit of [true, false, null]) {
        const rootMessageId = Bun.randomUUIDv7("hex", start - 5000);
        const author = { authorType: "agent" as const, authorAgentId: agent.id };
        const me = { authorType: "person" as const, authorUserId: owner.id };
        const row = { orgId: org.id, channelId };
        const before = new Date(start - 5000);
        await db.insert(schema.messages).values({
          ...row,
          ...(implicit === "root" ? me : author),
          id: rootMessageId,
          body: "root",
          createdAt: before,
        });
        if (implicit === "reply" || implicit === "deleted")
          await db.insert(schema.messages).values({
            ...row,
            ...me,
            id: Bun.randomUUIDv7("hex", +before),
            body: "mine",
            threadId: rootMessageId,
            createdAt: before,
            deletedAt: implicit === "deleted" ? before : null,
          });
        if (explicit !== null)
          await db.insert(schema.threadFollows).values({ ...seen, rootMessageId, following: explicit });
        const follows = explicit ?? (implicit === "root" || implicit === "reply");
        const replies = [];
        for (const [place, posted] of [
          [-2000, -1900],
          [-1000, 1500],
          [100, 200],
          [500, 600],
          [1900, 2100],
        ] as const)
          for (const named of [false, true]) {
            const createdAt = new Date(start + place);
            const id = Bun.randomUUIDv7("hex", start + posted);
            replies.push({
              ...row,
              ...author,
              threadId: rootMessageId,
              body: "reply",
              id,
              createdAt,
              mentionedUserIds: named ? [owner.id] : [],
            });
            if (channelId === general.id) threads.push({ rootMessageId, place, posted, named, follows });
          }
        await db.insert(schema.messages).values(replies);
        await db.insert(schema.threadReads).values({ ...seen, rootMessageId, lastReadAt: before });
      }
    }
  }
  for (const since of [-1500, 300, 1200, 2000, 2400]) {
    await db
      .update(schema.threadReads)
      .set({ lastReadAt: new Date(start + since) })
      .where(eq(schema.threadReads.userId, owner.id));
    const eligible = threads.filter((t) => (t.follows || t.named) && Math.max(t.place, t.posted) > Math.max(since, 0));
    const [channel] = await listChannels(db, owner.id, org.id);
    const [direct] = await listDms(db, owner.id, org.id);
    const count = Math.min(100, eligible.length);
    expect([channel?.unreadCount, direct?.unread]).toEqual([count, count]);
    const unread = threads.filter((t) => Math.max(t.place, t.posted) > since);
    const roots = (items: typeof unread) => new Set(items.map((t) => t.rootMessageId)).size;
    expect(await countUnreadThreads(db, owner.id, org.id)).toBe(2 * roots(unread.filter((t) => t.follows)));
    expect(await countWaitingThreads(db, owner.id, org.id)).toBe(2 * roots(unread.filter((t) => t.named)));
    expect(channel?.mentionCount).toBe(Math.min(100, eligible.filter((t) => t.named).length));
  }
}, 30000);

test("long unfollowed threads do not scan the viewer's message history for every reply", async () => {
  f = await setup();
  const { db, owner, org, agent, general } = f;
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  // A prolific reader makes the author index unselective. Without a per-root lookup each of
  // the 600 replies can trigger a full scan of the same partition.
  await db.execute(sql`insert into messages(id, created_at, org_id, channel_id, author_type, author_user_id, body)
    select gen_random_uuid(), date_trunc('month',now()), ${org.id}, ${general.id}, 'person', ${owner.id}, 'mine'
    from generate_series(1,5000) as n`);
  for (const channelId of [general.id, dm.id]) {
    const id = Bun.randomUUIDv7();
    await db
      .insert(schema.messages)
      .values({ id, orgId: org.id, channelId, authorType: "agent", authorAgentId: agent.id, body: "root" });
    await db.execute(sql`insert into messages(id, created_at, org_id, channel_id, thread_id, author_type, author_agent_id, body)
      select gen_random_uuid(), now()+n*interval '1 millisecond',${org.id},${channelId},${id},'agent',${agent.id},'reply'
      from generate_series(1,600) as n`);
  }
  await db.execute(sql`analyze messages`);
  enableCaches();
  const read = async () => [
    (await listChannels(db, owner.id, org.id))[0]?.unreadCount,
    (await listDms(db, owner.id, org.id))[0]?.unread,
    await countUnreadThreads(db, owner.id, org.id),
  ];
  expect(await read()).toEqual([1, 1, 0]);
  const logged = spyOn(db, "execute");
  try {
    expect(await read()).toEqual([1, 1, 0]);
    const queries = logged.mock.calls.slice();
    expect(queries).toHaveLength(3);
    for (const [query] of queries) {
      if (typeof query === "string") throw Error("expected a bound statement");
      const plan = rowsOf<{ "QUERY PLAN": string }>(
        await db.execute(sql`explain (analyze, costs off, timing off) ${query}`),
      );
      const scans = plan.flatMap((row) => {
        const m = / on messages_\w+ fp(?:_\d+)? .*loops=(\d+)/.exec(row["QUERY PLAN"]);
        return m ? [Number(m[1])] : [];
      });
      expect(scans.length).toBeGreaterThan(0);
      expect(Math.max(...scans)).toBeLessThanOrEqual(2);
    }
  } finally {
    logged.mockRestore();
  }
}, 30000);
