import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  currentSessionTitle,
  listSessions,
  renameSession,
  reopenSession,
  sessionMessages,
  sessionTabMap,
  startSession,
} from "../src/conversation-sessions";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const at = (n: number) => new Date(Date.UTC(2026, 1, 1, 0, 0, n));
const span = (n: number) => ({ from: at(n).toISOString(), until: at(n + 1).toISOString() });

// d730198b68, f67c2f7221, 11eea46698. Empty visits cannot take a visible sibling's name.
test("every mix of empty, panel-only, deleted and visible branches names the first visible continuation", async () => {
  const { db, org, owner, general } = await setup();
  const args = [db, owner.id, org.id, general.id] as const;
  const common = { orgId: org.id, channelId: general.id };
  for (const mask of [0, 1, 2, 3, 4, 5, 6, 7]) {
    const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
    const [root, , , , last] = ids;
    if (!root || !last) throw Error("missing branches");
    const primary = ids.find((_, i) => i > 0 && (i === 4 || mask & (1 << (i - 1))));
    await db.insert(schema.conversationSessions).values(
      ids.map((id, i) => ({
        ...common,
        id,
        startedAt: at(i),
        continuesId: i ? root : null,
        spans: i ? [span(0)] : [],
      })),
    );
    await db
      .insert(schema.conversationSessionNames)
      .values(ids.map((id) => ({ ...common, tab: id, title: id, namedBy: owner.id })));
    await db.insert(schema.messages).values(
      ids.map((id, i) => ({
        ...common,
        createdAt: at(i),
        authorType: "person" as const,
        authorUserId: owner.id,
        body: id,
        meta: i === 1 && !(mask & 1) ? { panelSession: true } : {},
        deletedAt: i === 2 && !(mask & 2) ? at(6) : null,
        threadId: i === 3 && !(mask & 4) ? root : null,
      })),
    );
    const list = await listSessions(...args);
    expect(list.map((s) => s.id)).toEqual(
      ids.filter((_, i) => i === 0 || i === 4 || Boolean(mask & (1 << (i - 1)))).reverse(),
    );
    for (const s of list) {
      const name = s.id === primary ? root : s.id;
      expect(s.name).toBe(name);
      expect((await listSessions(...args, { only: { id: s.id } }))[0]?.name).toBe(name);
    }
    expect(await currentSessionTitle(db, org.id, general.id)).toBe(primary === last ? root : last);
    await db.delete(schema.messages);
    await db.delete(schema.conversationSessions);
    await db.delete(schema.conversationSessionNames);
  }
});

test("only the newest fifty visible sessions need facts even across many empty continuations", async () => {
  const { db, org, owner, general } = await setup();
  const common = { orgId: org.id, channelId: general.id };
  const ids = Array.from({ length: 160 }, () => crypto.randomUUID());
  await db.insert(schema.conversationSessions).values(
    ids.map((id, i) => ({
      ...common,
      id,
      startedAt: at(i),
      continuesId: ids[i - 1],
      spans: i ? [span(0), span(0)] : [],
    })),
  );
  await db.insert(schema.messages).values(
    ids.flatMap((id, i) =>
      i % 2
        ? []
        : [
            {
              ...common,
              authorType: "person" as const,
              authorUserId: owner.id,
              body: id,
              createdAt: at(i),
            },
          ],
    ),
  );
  const { queries, result } = await countQueries(() => listSessions(db, owner.id, org.id, general.id));
  const visible = ids.filter((_, i) => i % 2 === 0 || i === ids.length - 1);
  expect(result.map((s) => [s.id, s.continuesId, s.messages, s.ownMessages, s.title])).toEqual(
    visible
      .map((id, i) => {
        const current = id === ids.at(-1);
        return [id, visible[i - 1] ?? null, current || !i ? 1 : 2, current ? 0 : 1, current ? (ids[0] ?? null) : id];
      })
      .reverse()
      .slice(0, 50),
  );
  const roots = await sessionTabMap(db, org.id, general.id);
  expect(ids.every((id) => roots.get(id) === ids[0])).toBe(true);
  expect(queries).toBeLessThanOrEqual(12);
}, 30000);

// 24e90026d1. A tied boundary is ordered by its id, including when a run crosses the cut.
test("late replies belong to the immediately preceding boundary when several starts tie", async () => {
  const { db, org, owner, general } = await setup();
  const common = { orgId: org.id, channelId: general.id };
  const runId = crypto.randomUUID();
  const ids = Array.from({ length: 3 }, () => crypto.randomUUID()).sort();
  await db
    .insert(schema.conversationSessions)
    .values(ids.map((id, i) => ({ ...common, id, startedAt: at(1), heldRunIds: i === 2 ? [runId] : [] })));
  const rows = [{ agentRunId: runId }, { meta: { sessionRun: runId } }, { meta: { sayNow: { runId } } }].map(
    (fields, i) => ({
      ...common,
      ...fields,
      createdAt: at(i + 2),
      body: String(i),
      authorType: "agent" as const,
    }),
  );
  await db.insert(schema.messages).values(rows);
  for (const s of await listSessions(db, owner.id, org.id, general.id)) {
    const expected = s.id === ids[1] ? rows.map((m) => m.body) : [];
    expect(s.messages).toBe(expected.length);
    expect((await sessionMessages(db, owner.id, org.id, general.id, s.id)).map((m) => m.body)).toEqual(expected);
  }
});

// c35255276d and 24e90026d1. Compare the page and detail reads to an independent
// enumeration of messages. Vary carried overlap, held work, own text and summaries.
test("every combination of carried, late and original messages agrees with the visible history", async () => {
  const { db, org, general, owner } = await setup();
  const common = { orgId: org.id, channelId: general.id };
  const args = [db, owner.id, org.id, general.id] as const;
  const old = crypto.randomUUID();
  const visits = Array.from({ length: 17 }, (_, i) => ({
    id: crypto.randomUUID(),
    run: crypto.randomUUID(),
    i,
    start: 10 + i * 2,
  }));
  const held = (i: number) => [old, ...visits.filter((v) => v.i < i && v.i & 2).map((v) => v.run)];
  const line = (n: number, body: string, run?: string) => ({
    ...common,
    id: crypto.randomUUID(),
    createdAt: at(n),
    body,
    authorType: run ? ("agent" as const) : ("person" as const),
    authorUserId: run ? null : owner.id,
    agentRunId: run,
  });
  const delayed = crypto.randomUUID();
  const shared = [line(0, "first"), line(1, "excluded", old), line(2, "carried"), line(3, "carried late", delayed)];
  const carried = { from: at(0).toISOString(), until: at(3).toISOString(), skip: [old], late: [delayed] };
  const own = visits.map(({ start, i, run }) => {
    const lines = [line(start, "held", old)];
    if (i & 1) lines.push(line(start, "x".repeat(90)), line(start, "y".repeat(90)));
    if (i & 2) lines.push(line(start + 2, "after cut", run));
    return lines;
  });
  await db.insert(schema.conversationSessions).values(
    visits.map(({ id, start, i }) => ({
      ...common,
      id,
      startedAt: at(start),
      heldRunIds: held(i),
      spans: i & 4 ? [carried, span(2)] : [span(2)],
    })),
  );
  await db.insert(schema.messages).values([...shared, ...own.flat()].reverse());
  await db.insert(schema.sessionSummaries).values(
    visits.slice(1).map(({ id, i, start }) => ({
      ...common,
      id: crypto.randomUUID(),
      closedBy: id,
      sessionId: visits[i - 1]?.id,
      untilAt: at(start),
      status: (i - 1) & 8 ? ("done" as const) : ("empty" as const),
    })),
  );
  const page = await listSessions(...args);
  for (const { id, i } of visits) {
    const mine = (own[i] ?? [])
      .filter((m) => m.agentRunId !== old)
      .sort((a, b) => +a.createdAt - +b.createdAt || a.id.localeCompare(b.id));
    const total = [...shared.filter((_, k) => k === 2 || (i & 4 && k !== 1)), ...mine];
    const expected = mine.find((m) => m.authorType === "person")?.body;
    const [detail] = await listSessions(...args, { only: { id } });
    expect(detail?.title).toBe(expected ? `${expected.slice(0, 79)}…` : i & 4 ? "first" : "carried");
    expect(detail?.ownMessages).toBe(mine.length);
    expect(detail?.messages).toBe(total.length);
    expect(page.find((s) => s.id === id)).toEqual(i & 11 || i === 16 ? detail : undefined);
    expect((await sessionMessages(...args, id)).map((m) => m.id)).toEqual(total.map((m) => m.id));
  }
  expect(page.at(-1)?.id).toBeNull();
  expect(page.at(-1)?.messages).toBe(4 + visits.length);
}, 30000);

test("9470486f59 every session change needs an active agent even after a history exists", async () => {
  const { db, org, owner, general, agent } = await setup();
  const args = [db, owner.id, org.id, general.id] as const;
  const initial = await startSession(...args);
  if (!initial?.id) throw Error("missing initial session");
  const id = initial.id;
  await startSession(...args);
  const before = await listSessions(...args);
  for (const mask of [1, 2, 3, 0]) {
    await db
      .update(schema.agents)
      .set({ archivedAt: mask & 1 ? at(0) : null, deletedAt: mask & 2 ? at(0) : null })
      .where(eq(schema.agents.id, agent.id));
    for (const change of [
      () => renameSession(...args, id, "visit"),
      () => reopenSession(...args, id),
      () => startSession(...args),
    ]) {
      if (mask) await expect(change()).rejects.toMatchObject({ code: "session.no_agent" });
      else expect((await change())?.id).toBeTruthy();
    }
    if (mask) expect(await listSessions(...args)).toEqual(before);
  }
}, 30000);
