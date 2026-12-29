import { afterEach, expect, test } from "bun:test";
import { countQueries, schema, sql } from "@dougbot/db";
import { addRunStep } from "../src";
import { enableCaches } from "../src/cache";
import { ownTyped, ownTypedSql } from "../src/message-origin";
import {
  hasContact,
  runItselfReadOutside,
  runReadOutside,
  runReadOutsideById,
  runsReadingOutside,
  unaskedDestination,
} from "../src/outside";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
afterEach(() => enableCaches(false));
const at = (n: number) => new Date(Date.UTC(2026, 1, 1, 0, 0, n));

async function room() {
  const { db, org, agent, owner, general } = await setup();
  const common = { orgId: org.id, channelId: general.id };
  const line = (n: number) => ({
    ...common,
    id: Bun.randomUUIDv7(),
    createdAt: at(n),
    body: String(n),
    authorType: "person" as const,
    authorUserId: owner.id,
    origin: "app" as const,
  });
  const run = (trigger: string) => ({
    ...common,
    id: crypto.randomUUID(),
    agentId: agent.id,
    trigger: "mention" as const,
    hop: 1,
    triggerMessageId: trigger,
    threadRootId: trigger,
    status: "done" as const,
  });
  return { db, org, owner, agent, common, line, run };
}

// d89ed3b9ee. Only live rows take places in the thirty newest messages.
test("deleting an unrelated line cannot push visible outside evidence past the history cutoff", async () => {
  const { db, org, line, run } = await room();
  const marked = { ...line(0), meta: { readOutside: true } };
  const trigger = line(36);
  const r = run(trigger.id);
  await db.insert(schema.messages).values([marked, trigger]);
  await db.insert(schema.agentRuns).values(r);
  for (let i = 1; i <= 32; i++) {
    await db.insert(schema.messages).values({ ...line(i), deletedAt: i % 11 === 0 ? at(40) : null });
    const expected = i - Math.floor(i / 11) + 2 <= 30;
    expect(await runReadOutsideById(db, org.id, r.id)).toBe(expected);
    expect((await runsReadingOutside(db, org.id, [r.id])).has(r.id)).toBe(expected);
  }
});

test("ties at the history cutoff are ordered by UUID across insertion orders", async () => {
  const { db, org, line, run } = await room();
  const lines = Array.from({ length: 32 }, () => line(0)).sort((a, b) => a.id.localeCompare(b.id));
  const trigger = line(1);
  const r = run(trigger.id);
  await db.insert(schema.agentRuns).values(r);
  for (const rows of [lines, [...lines].reverse()])
    for (const index of [0, 2, 3, 31]) {
      await db.delete(schema.messages);
      await db
        .insert(schema.messages)
        .values([...rows.map((m) => ({ ...m, meta: { readOutside: m === lines[index] } })), trigger]);
      expect(await runReadOutsideById(db, org.id, r.id)).toBe(index >= 3);
    }
});

test("0250 personal authorship and its SQL predicate agree for every origin and stored mark", async () => {
  const { db, owner, line } = await room();
  const origins = ["app", "unknown", "system", "mcp", "surface", "portal", "whatsapp", "integration", "agent"] as const;
  const marks = [false, true, "true", "false", null, undefined];
  const rows = origins.flatMap((origin) => marks.map((readOutside) => ({ ...line(0), origin, meta: { readOutside } })));
  await db.insert(schema.messages).values(rows);
  const matches = await db.select({ id: schema.messages.id }).from(schema.messages).where(ownTypedSql());
  const ids = new Set(matches.map((m) => m.id));
  for (const row of rows) {
    expect(row.authorUserId).toBe(owner.id);
    expect(ownTyped(row)).toBe(ids.has(row.id));
    expect(ownTyped(row)).toBe(row.origin === "app" && String(row.meta.readOutside) !== "true");
  }
});

test("98bf293294 handoffs preserve each run's own evidence and its inherited source separately", async () => {
  const { db, org, owner, common, line, run } = await room();
  const expected: string[] = [];
  const ids: string[] = [];
  const direct = new Set<string>();
  for (const kind of ["agent", "person", "routine", "app", "meeting", "report", "background"]) {
    const first = line(0);
    const meta =
      kind === "meeting"
        ? { notice: { kind: "meeting_request", refs: { meetingSessionId: "call" } } }
        : kind === "report"
          ? { notice: { kind: "routine_handoff" } }
          : kind === "app"
            ? { app: { id: "calendar" } }
            : {};
    await db.insert(schema.messages).values({
      ...first,
      authorUserId: kind === "person" ? owner.id : null,
      authorType: kind === "person" ? "person" : kind === "app" ? "app" : "agent",
      meta,
    });
    const parent = { ...run(first.id), background: kind === "routine" };
    await db.insert(schema.agentRuns).values(parent);
    for (let mask = 0; mask < 8; mask++) {
      const trigger = { ...line(mask + 1), authorUserId: null, authorType: "agent" as const, agentRunId: parent.id };
      await db.insert(schema.messages).values(trigger);
      const item = {
        ...run(trigger.id),
        background: kind === "background",
        transcript: {
          steeredBy: mask & 1 ? owner.id : null,
          harnessTried: mask & 2 ? ["WebFetch(example.org)"] : ["Read(local)"],
        },
      };
      const [stored] = await db.insert(schema.agentRuns).values(item).returning();
      if (!stored) throw Error("missing run");
      if (mask & 4)
        await addRunStep(db, stored, "tool_result", {
          toolUseId: crypto.randomUUID(),
          name: "look",
          content: "result",
          data: { outside: true },
        });
      ids.push(item.id);
      if (mask & 6) direct.add(item.id);
      if (
        direct.has(item.id) ||
        ["app", "meeting", "background"].includes(kind) ||
        (["routine", "report"].includes(kind) && !(mask & 1))
      )
        expected.push(item.id);
    }
  }
  for (const id of ids) {
    expect(await runItselfReadOutside(db, org.id, id)).toBe(direct.has(id));
    expect(await runReadOutsideById(db, org.id, id)).toBe(expected.includes(id));
  }
  for (const cache of [false, true]) {
    enableCaches(cache);
    await db.transaction(async (tx) => {
      const { result, queries } = await countQueries(() =>
        runsReadingOutside(tx, common.orgId, [
          ...ids,
          ...[...ids].reverse().map((id) => id.toUpperCase()),
          crypto.randomUUID(),
        ]),
      );
      expect([...result].sort()).toEqual([...expected].sort());
      expect((await runsReadingOutside(tx, crypto.randomUUID(), ids)).size).toBe(0);
      expect(queries).toBeLessThanOrEqual(6);
    });
  }
}, 30000);

test("721294295d each handed-off reply keeps the outside marks of its own conversation session", async () => {
  const { db, org, common, line, run } = await room();
  const ids: string[] = [];
  const expected: string[] = [];
  for (let i = 0; i < 16; i++) {
    const trigger = line(3 * i + 2);
    const item = run(trigger.id);
    const before = Boolean(i & 1);
    const inside = Boolean(i & 2);
    await db
      .insert(schema.messages)
      .values([
        { ...line(3 * i), meta: { readOutside: before } },
        { ...line(3 * i + 1), meta: { readOutside: inside } },
        trigger,
      ]);
    await db.insert(schema.conversationSessions).values({
      id: crypto.randomUUID(),
      ...common,
      startedAt: at(3 * i + 1),
      spans: i & 4 ? [{ from: at(3 * i).toISOString(), until: at(3 * i + 1).toISOString() }] : [],
    });
    await db.insert(schema.agentRuns).values(item);
    ids.push(item.id);
    if (inside || (before && i & 4)) expected.push(item.id);
  }
  for (const id of ids) expect(await runReadOutsideById(db, org.id, id)).toBe(expected.includes(id));
  const { result, queries } = await db.transaction((tx) => countQueries(() => runsReadingOutside(tx, org.id, ids)));
  expect([...result].sort()).toEqual([...expected].sort());
  expect(queries).toBeLessThanOrEqual(6);
});

test("6c736ffa32 address matches end at whole host labels across schemes, case and written domains", () => {
  for (const host of ["alpha.example", "x.io", "d.ep.dev", "são.com"])
    for (const suffix of ["", "[.]", "(dot)"]) {
      const words = host.replaceAll(".", suffix || ".");
      for (const prefix of ["", "api.", "a.b."]) {
        const domain = prefix + host;
        for (const rule of [`https://${domain}/a`, `client@${domain}`]) {
          expect(unaskedDestination(rule, words.toUpperCase())).toBeNull();
          expect(unaskedDestination(rule, `q${host}`)).not.toBeNull();
          expect(unaskedDestination(rule, `${host}.other`)).not.toBeNull();
        }
      }
    }
  for (const name of ["report.md", "setup.sh", "2026-03-19", "1234567890"])
    expect(unaskedDestination(name, "")).toBeNull();
});

test("d89ed3b9ee each thread keeps only its own marks when origins and results return together", async () => {
  const { db, org, line, run } = await room();
  const ids: string[] = [];
  const expected: string[] = [];
  for (let i = 0; i < 16; i++) {
    const root = line(0);
    const trigger = { ...line(2), threadId: root.id, meta: { readOutside: i & 1 ? "true" : false } };
    const reply = {
      ...line(1),
      threadId: root.id,
      meta: { readOutside: Boolean(i & 2) },
      deletedAt: i & 4 ? at(3) : null,
    };
    const r = { ...run(trigger.id), threadRootId: root.id };
    await db.insert(schema.messages).values([root, reply, trigger]);
    await db.insert(schema.agentRuns).values(r);
    ids.push(r.id);
    if (i & 1 || (i & 2 && !(i & 4))) expected.push(r.id);
  }
  for (const id of ids) expect(await runReadOutsideById(db, org.id, id)).toBe(expected.includes(id));
  enableCaches();
  for (const input of [ids, [...ids].reverse()]) {
    expect([...(await runsReadingOutside(db, org.id, input))].sort()).toEqual([...expected].sort());
  }
});

test("a repeated trigger UUID never lets storage order decide that the input was clean", async () => {
  const { db, org, line, run } = await room();
  for (const reversed of [true, false]) {
    const original = line(0);
    const duplicate = { ...original, createdAt: at(1) };
    const r = run(original.id);
    await db.insert(schema.messages).values(reversed ? [duplicate, original] : [original, duplicate]);
    await db.insert(schema.agentRuns).values(r);
    expect(await runReadOutsideById(db, org.id, r.id)).toBe(true);
    expect(await runReadOutside(db, { ...r, background: false })).toBe(true);
    expect(await runItselfReadOutside(db, org.id, r.id)).toBe(false);
  }
});

test("6c736ffa32 domains and phone formatting agree with a linear reference over a long conversation", () => {
  const words = Array.from({ length: 200 }, (_, i) => `team${i}.example.org`);
  for (const step of [1, 3, 7, 23]) {
    const said = words.filter((_, i) => !(i % step));
    for (const host of words.filter((_, i) => !(i % 9))) {
      const address = `a.b.${host}`;
      const expected = said.some((name) => address.endsWith(`.${name}`));
      expect(unaskedDestination(`https://${address}/`, said.join(" "))).toBe(expected ? null : address);
    }
  }
  for (const text of ["+1 ------ 2", "2026-03-19", "1234567890", "README.md"]) expect(hasContact(text)).toBe(false);
  for (const text of ["(11) 91234-5678", "+1 555 010 9999", "help@acme.com"]) expect(hasContact(text)).toBe(true);
});

test("routine posts without a direct run share a lookup while reminders and steering stay separate", async () => {
  const { db, org, owner, agent, line, run } = await room();
  const routineId = crypto.randomUUID();
  await db.insert(schema.routines).values({
    id: routineId,
    orgId: org.id,
    agentId: agent.id,
    name: "Daily",
    prompt: "News",
    target: { type: "dm" },
    triggerType: "schedule",
    createdByUserId: owner.id,
  });
  const ids: string[] = [];
  const expected: string[] = [];
  for (let i = 0; i < 16; i++) {
    const first = line(i);
    const parent = { ...run(first.id), background: !(i & 1) };
    const id = crypto.randomUUID();
    await db.insert(schema.messages).values(first);
    await db.insert(schema.agentRuns).values(parent);
    await db
      .insert(schema.routineRuns)
      .values({ id, orgId: org.id, routineId, agentRunId: parent.id, at: at(i), trigger: "schedule" });
    const trigger = {
      ...line(i),
      authorType: "agent" as const,
      authorUserId: null,
      meta: { routine: { runId: i & 8 ? id.toUpperCase() : id }, reminder: Boolean(i & 2) },
    };
    const item = { ...run(trigger.id), background: false, transcript: { steeredBy: i & 4 ? owner.id : null } };
    await db.insert(schema.messages).values(trigger);
    await db.insert(schema.agentRuns).values(item);
    ids.push(item.id);
    if (!(i & 7)) expected.push(item.id);
    expect(await runReadOutside(db, item)).toBe(!(i & 7));
  }
  const { result, queries } = await db.transaction((tx) => countQueries(() => runsReadingOutside(tx, org.id, ids)));
  expect([...result].sort()).toEqual(expected.sort());
  expect(queries).toBeLessThanOrEqual(6);
}, 30000);

test("24e90026d1 carried outside marks follow late and skipped runs for every posting form", async () => {
  const { db, org, common, line, run } = await room();
  const ids: string[] = [];
  const expected: string[] = [];
  for (let i = 0; i < 24; i++) {
    const base = 5 * i;
    const post = crypto.randomUUID();
    const before = !!(i & 1);
    const skip = !!(i & 2);
    const late = !!(i & 4);
    const trigger = line(base + 4);
    const r = run(trigger.id);
    const message = {
      ...line(base + (before ? 1 : 2)),
      agentRunId: i < 8 ? post : null,
      meta: { readOutside: true, ...(i < 8 ? {} : i < 16 ? { sayNow: { runId: post } } : { sessionRun: post }) },
    };
    await db.insert(schema.messages).values([message, trigger]);
    await db.insert(schema.agentRuns).values(r);
    await db.insert(schema.conversationSessions).values({
      ...common,
      id: crypto.randomUUID(),
      startedAt: at(base + 3),
      spans: [
        {
          from: at(base).toISOString(),
          until: at(base + 2).toISOString(),
          skip: skip ? [post] : [],
          late: late ? [post] : [],
        },
      ],
    });
    ids.push(r.id);
    if (before ? !skip : late) expected.push(r.id);
    expect(await runReadOutside(db, { ...r, background: false })).toBe(before ? !skip : late);
  }
  expect([...(await runsReadingOutside(db, org.id, ids))].sort()).toEqual(expected.sort());
}, 30000);

test("481e8bb10c each child's creation instant breaks a millisecond tie unless held across the cut", async () => {
  const { db, org, common, line, run } = await room();
  const ids: string[] = [];
  const expected: string[] = [];
  for (let i = 0; i < 8; i++) {
    const trigger = line(2 * i + 1);
    const item = run(trigger.id);
    const time = trigger.createdAt.toISOString();
    const offset = i & 1 ? 800 : 200;
    const held = !!(i & 2);
    const marked = !!(i & 4);
    await db.insert(schema.messages).values([{ ...line(2 * i), meta: { readOutside: marked } }, trigger]);
    await db
      .insert(schema.agentRuns)
      .values({ ...item, createdAt: sql`${time}::timestamptz + ${offset}::int * interval '1 microsecond'` });
    await db.insert(schema.conversationSessions).values({
      ...common,
      id: crypto.randomUUID(),
      startedAt: sql`${time}::timestamptz + interval '500 microseconds'`,
      heldRunIds: held ? [item.id] : [],
    });
    const visible = marked && (held || offset < 500);
    ids.push(item.id);
    if (visible) expected.push(item.id);
    expect(await runReadOutside(db, { ...item, background: false })).toBe(visible);
  }
  const { result, queries } = await db.transaction((tx) => countQueries(() => runsReadingOutside(tx, org.id, ids)));
  expect([...result].sort()).toEqual(expected.sort());
  expect(queries).toBeLessThanOrEqual(4);
});
