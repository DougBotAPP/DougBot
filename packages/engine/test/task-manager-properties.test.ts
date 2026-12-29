import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, rowsOf, schema } from "@dougbot/db";
import {
  computerQueue,
  createAgent,
  estimateQueue,
  frontOfLine,
  messageRoot,
  openPersonAgentDm,
  roomHead,
  runChain,
  taskManager,
} from "../src";
import { addMember, type Fixture, setupEach } from "./fixtures";
import { forAll } from "./generate";

const setup = setupEach(afterEach);

async function seed(f: Fixture, count: number) {
  const {
    db,
    org: { id: orgId },
    agent,
    owner,
    general,
  } = f;
  const other = await createAgent(
    db,
    owner.id,
    orgId,
    { name: "Help", handle: "help", role: "Support", instructions: "Assist.", credentialId: f.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  const [dm] = await db
    .insert(schema.channels)
    .values({
      orgId,
      name: "agents",
      kind: "dm",
      dmKey: [agent.id, other.id]
        .sort()
        .map((id) => `a:${id}`)
        .join("|"),
    })
    .returning();
  if (!dm) throw Error("missing DM");
  const [request] = await db
    .insert(schema.messages)
    .values({
      orgId,
      channelId: general.id,
      authorType: "person",
      authorUserId: owner.id,
      origin: "app",
      body: "Parent",
    })
    .returning();
  if (!request) throw Error("missing parent");
  const [parent] = await db
    .insert(schema.agentRuns)
    .values({
      orgId,
      agentId: agent.id,
      channelId: general.id,
      threadRootId: request.id,
      triggerMessageId: request.id,
      hop: 1,
      trigger: "mention",
      status: "done",
      finishedAt: new Date(),
    })
    .returning();
  if (!parent) throw Error("missing parent run");
  const questions = await db
    .insert(schema.messages)
    .values(
      Array.from({ length: count }, (_, i) => ({
        orgId,
        channelId: dm.id,
        authorType: "agent" as const,
        authorAgentId: agent.id,
        agentRunId: parent.id,
        body: `Question ${i}`,
      })),
    )
    .returning();
  const helpers = await db
    .insert(schema.agentRuns)
    .values(
      questions.map((m, i) => ({
        orgId,
        agentId: other.id,
        channelId: dm.id,
        threadRootId: m.id,
        triggerMessageId: m.id,
        hop: 2,
        trigger: "dm" as const,
        status: "running" as const,
        pendingMessageIds: Array.from({ length: i % 3 }, () => crypto.randomUUID()),
        afterMessageIds: Array.from({ length: (i >> 1) % 3 }, () => crypto.randomUUID()),
      })),
    )
    .returning();
  const now = Date.now();
  const asks = await db
    .insert(schema.agentConsultations)
    .values(
      helpers.map((h, i) => ({
        orgId,
        askerAgentId: agent.id,
        askerRunId: parent.id,
        targetAgentId: other.id,
        targetRunId: h.id,
        channelId: dm.id,
        waitId: `w${i}`,
        messageId: h.triggerMessageId,
        question: `Question ${i}`,
        chain: [agent.id],
        createdAt: new Date(now + i * 100),
        expiresAt: new Date(now + 600000),
      })),
    )
    .returning();
  return { parent, other, helpers, asks };
}

// 77b7fd983a, 5852b17e56, f867586e4c. Every task retains both inboxes and the latest hand-off's clock.
test("a page of hand-offs resolves origins in batches and preserves each run's own facts", async () => {
  const f = await setup();
  const { helpers, asks } = await seed(f, 24);
  const { result, queries } = await countQueries(() => taskManager(f.db, f.owner.id, f.org.id));
  expect(result.tasks).toHaveLength(helpers.length);
  for (const h of helpers) {
    const ask = asks.find((a) => a.targetRunId === h.id);
    const t = result.tasks.find((t) => t.runId === h.id);
    expect(t?.pendingMessageIds).toEqual([...h.pendingMessageIds, ...h.afterMessageIds]);
    expect(t?.work?.since).toBe(ask?.createdAt.toISOString());
    expect(t?.subject).toBe(ask?.question);
    expect(t?.delegation?.origin).toMatchObject({ kind: "person", userId: f.owner.id });
  }
  expect(queries).toBeLessThanOrEqual(24);
});

// f867586e4c. Another message can join the same helper while the manager is reading the page.
test("a later readable hand-off cannot expose an earlier question from another person's DM", async () => {
  const f = await setup();
  const { parent, asks } = await seed(f, 1);
  const privateAsk = asks[0];
  if (!privateAsk) throw Error("missing question");
  const other = await addMember(f.db, f.org.id, "member", "friend");
  const dm = await openPersonAgentDm(f.db, f.org.id, other.id, f.agent.id);
  await f.db.update(schema.agentRuns).set({ channelId: dm.id }).where(eq(schema.agentRuns.id, parent.id));
  const [visible] = await f.db
    .insert(schema.agentRuns)
    .values({ ...parent, id: crypto.randomUUID(), triggerMessageId: crypto.randomUUID() })
    .returning();
  if (!visible) throw Error("missing visible run");
  const read = () => taskManager(f.db, f.owner.id, f.org.id);
  expect((await read()).tasks[0]?.subject).toBeNull();
  let joined = false;
  const db = new Proxy(f.db, {
    get(target, key) {
      if (key === "execute")
        return async (...args: Parameters<typeof target.execute>) => {
          const result = await target.execute(...args);
          const rows = rowsOf<{ id?: string; asker_agent_id?: string }>(result);
          if (!joined && rows.some((r) => r.id === privateAsk.targetRunId && r.asker_agent_id === f.agent.id)) {
            joined = true;
            await f.db.insert(schema.agentConsultations).values({
              ...privateAsk,
              id: crypto.randomUUID(),
              messageId: crypto.randomUUID(),
              askerRunId: visible.id,
              question: "Public",
              createdAt: new Date(privateAsk.createdAt.getTime() + 1000),
            });
          }
          return result;
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const view = await taskManager(db, f.owner.id, f.org.id);
  expect(joined).toBe(true);
  expect(JSON.stringify(view)).not.toContain(privateAsk.question);
  expect((await read()).tasks[0]?.subject).toBe("Public");
});

test("broken delegation cycles end on the first repeated link with no person at the root", async () => {
  const f = await setup();
  const { helpers } = await seed(f, 5);
  for (let size = 1; size <= 5; size++) {
    const cycle = helpers.slice(0, size);
    for (const [i, h] of cycle.entries()) {
      await f.db
        .update(schema.messages)
        .set({ agentRunId: cycle[(i + 1) % size]?.id })
        .where(eq(schema.messages.id, h.triggerMessageId));
    }
    const start = cycle[0];
    if (!start) throw Error("missing start");
    const { result, queries } = await countQueries(() =>
      Promise.all([messageRoot(f.db, f.org.id, start.triggerMessageId), runChain(f.db, f.org.id, start.id)]),
    );
    expect(result).toEqual([{ kind: "agent" }, null]);
    expect(queries).toBeLessThanOrEqual(4 * size);
  }
});

// df6bf28bc2, f649b083b5. A pending request for a computer counts as waiting everywhere.
test("every division between work and a computer queue agrees across private counts, tasks and computers", async () => {
  const f = await setup();
  const { other, helpers } = await seed(f, 3);
  const person = await addMember(f.db, f.org.id, "member", "guest");
  const [machine] = await f.db.insert(schema.machines).values({ orgId: f.org.id, name: "Computer" }).returning();
  if (!machine) throw Error("missing computer");
  for (let mask = 0; mask < 8; mask++) {
    const queued = new Set(helpers.filter((_, i) => mask & (1 << i)).map((h) => h.id));
    for (const h of helpers) {
      await f.db
        .update(schema.agentRuns)
        .set({
          waitingMachineId: queued.has(h.id) ? machine.id : null,
          transcript: { roomAsk: { machineId: machine.id } },
        })
        .where(eq(schema.agentRuns.id, h.id));
    }
    const visible = await taskManager(f.db, f.owner.id, f.org.id);
    const hidden = await taskManager(f.db, person.id, f.org.id);
    expect(hidden.hidden.byAgent[other.id]).toBe(helpers.length);
    expect(hidden.hidden.working).toBe(helpers.length - queued.size);
    expect(hidden.computers).toEqual(visible.computers);
    expect(visible.computers).toEqual([
      { id: machine.id, name: machine.name, working: helpers.length - queued.size, inLine: queued.size },
    ]);
    for (const task of visible.tasks) {
      expect(task.status).toBe(queued.has(task.runId) ? "waiting_input" : "running");
      expect(task.held).toBe(queued.has(task.runId) ? "computer_busy" : null);
    }
    expect(JSON.stringify(hidden)).not.toContain("Question ");
  }
});

test("shared descendants count once through ended helpers and cycles, including wakes without a target", async () => {
  const f = await setup();
  const { helpers, asks } = await seed(f, 4);
  const [a, b, c, d] = helpers;
  const source = asks[0];
  if (!a || !b || !c || !d || !source) throw Error("missing helper");
  const edges = [
    [a, b],
    [a, c],
    [b, d],
    [c, d],
    [d, a],
    [a, b],
    [d, null],
  ] as const;
  await f.db.insert(schema.agentConsultations).values(
    edges.map(([from, to], i) => ({
      ...source,
      id: to ? crypto.randomUUID() : a.id, // Ask and run ids are unique only within their own tables.
      messageId: crypto.randomUUID(),
      waitId: `extra-${i}`,
      askerRunId: from.id,
      targetRunId: to?.id ?? null,
    })),
  );
  for (let mask = 1; mask < 16; mask++) {
    const live = helpers.filter((_, i) => mask & (1 << i));
    for (const h of helpers)
      await f.db
        .update(schema.agentRuns)
        .set({ status: live.includes(h) ? "running" : "done" })
        .where(eq(schema.agentRuns.id, h.id));
    const view = await taskManager(f.db, f.owner.id, f.org.id);
    expect(view.tasks).toHaveLength(live.length);
    // Every node reaches all other nodes and one pending wake.
    for (const t of view.tasks) expect(t.helpers).toBe(live.length);
  }
});

// 90a93093ff, df6bf28bc2, f649b083b5, fc306d3f18. A turn claiming a slot still occupies one place.
test("polling a workspace reads all computer lines in a fixed number of queries", async () => {
  const f = await setup();
  const {
    db,
    org: { id: orgId },
    owner,
  } = f;
  const { helpers } = await seed(f, 24);
  const machines = await db
    .insert(schema.machines)
    .values(helpers.map((_, i) => ({ orgId, name: `Machine ${i}` })))
    .returning();
  const now = new Date();
  const poll = () => taskManager(db, owner.id, orgId, { now });
  let baseline = 0;
  for (const n of [1, 3, 8, 24]) {
    for (const [i, h] of helpers.entries()) {
      const machineId = machines[i % n]?.id;
      await db
        .update(schema.agentRuns)
        .set({
          status: i % 2 ? "running" : "waiting_input",
          waitingMachineId: machineId,
          transcript: {
            waitingForBrain: { code: "busy" },
            roomPeople: i % 4 === 0,
            roomAsked: i % 3 === 0,
            roomWaitSince: now.getTime() - (i % 5) * 1000,
            roomRefused: i % 7 === 0,
            roomAsk: { machineId, at: now.getTime() },
          },
        })
        .where(eq(schema.agentRuns.id, h.id));
    }
    await poll();
    const { result, queries } = await countQueries(poll);
    if (n === 1) baseline = queries;
    const lines = new Map(result.tasks.map((t) => [t.runId, t.line]));
    expect(lines.size).toBe(helpers.length);
    expect(result.computers).toHaveLength(n);
    for (const m of machines.slice(0, n)) {
      const q = await computerQueue(db, owner.id, orgId, m.id, now.getTime());
      expect(result.computers.find((c) => c.id === m.id)).toMatchObject({ working: 0, inLine: q.waiting.length });
      for (const w of q.waiting)
        expect(lines.get(w.runId)).toEqual({
          machineId: m.id,
          position: w.position,
          of: q.waiting.length,
          people: w.people,
          estimatedStartAt: w.estimatedStartAt,
        });
    }
    expect(queries).toBeLessThanOrEqual(baseline);
  }
  const removed = machines[0];
  const first = helpers[0];
  if (!removed || !first) throw new Error("Missing machine or helper");
  await db.update(schema.machines).set({ deletedAt: now }).where(eq(schema.machines.id, removed.id));
  const { tasks } = await poll();
  expect(tasks.filter((t) => t.line === null).map((t) => t.runId)).toEqual([first.id]);
});

// 9ded0ff13f, de25f08833. Compare the heap with a timetable that searches every slot on each turn.
test("queue estimates use the earliest free slot, three-second spacing and distinct predecessors", () => {
  forAll(1500, (g) => {
    const now = 100000;
    const who = () => g.pick(["a", "b", "c", "d", "other"]);
    const byAgent: Record<string, number> = { a: 1, b: 3000, c: 60000, d: 120000 };
    const org = g.pick([null, 1000, 90000]);
    const duration = (id: string) => byAgent[id] ?? org;
    const working = g.list(32, () => ({ agentId: who(), startedAt: now - g.int(0, 8) * 15000 }));
    const waiting = g.list(64, () => ({ agentId: who(), people: g.bool() }));
    const { ends, overdue, starts, after } = estimateQueue(now, working, waiting, { byAgent, org });
    const finish = working.map((r) => {
      const ms = duration(r.agentId);
      return ms === null ? null : r.startedAt + ms;
    });
    expect(overdue).toEqual(finish.map((t) => t !== null && t <= now));
    const slots = finish.map((t) => (t === null || t <= now ? Infinity : Math.max(t, now + 30000)));
    expect(ends).toEqual(slots.map((t) => (t === Infinity ? null : t)));
    const first = working
      .map((r, i) => ({ ...r, end: slots[i] ?? Infinity }))
      .sort((a, b) => a.end - b.end || a.startedAt - b.startedAt)[0];
    let last = Math.max(...working.map((r) => r.startedAt));
    for (const [i, row] of waiting.entries()) {
      expect(after[i]).toEqual(
        i === 0 && first ? [first.agentId] : [...new Set(waiting.slice(0, i).map((r) => r.agentId))],
      );
      const next = Math.min(...slots);
      if (next === Infinity) {
        expect(starts[i]).toBeNull();
        continue;
      }
      last = row.people ? next : Math.max(next, last + 3000);
      expect(starts[i]).toBe(last);
      const ms = duration(row.agentId);
      slots[slots.indexOf(next)] = ms === null ? Infinity : last + ms;
    }
  });
});

// 1af5a6efd1, 67b285737b, e4fa077ff5. People, recent requests and aged wakes precede ordinary background work.
test("the queue and the admission gate agree across the age boundary and after a person joins", async () => {
  const f = await setup();
  const {
    db,
    org: { id: orgId },
    owner,
  } = f;
  const { helpers } = await seed(f, 12);
  const [machine] = await db.insert(schema.machines).values({ orgId, name: "line" }).returning();
  if (!machine) throw new Error("Missing machine");
  const now = Date.now();
  const entries = helpers.map(({ id }, i) => ({
    id,
    people: i % 6 === 0,
    asked: i % 4 === 0,
    since: now - ([3000, 599999, 600000, 600001][i % 4] ?? 0),
  }));
  for (const [i, e] of entries.entries()) {
    await db
      .update(schema.agentRuns)
      .set({
        waitingMachineId: machine.id,
        status: "waiting_input",
        transcript: {
          waitingForBrain: { code: "busy", waitId: crypto.randomUUID() },
          roomPeople: e.people,
          roomAsked: e.asked,
          roomWaitSince: i % 2 ? now : e.since,
          ...(i % 2 ? { roomOrderSince: e.since } : {}),
        },
      })
      .where(eq(schema.agentRuns.id, e.id));
  }
  const check = async (at: number) => {
    const rank = (e: (typeof entries)[number]) => (e.people ? 0 : e.asked || at - e.since > 600000 ? 1 : 2);
    const expected = [...entries].sort((a, b) => rank(a) - rank(b) || a.since - b.since || a.id.localeCompare(b.id));
    const q = await computerQueue(db, owner.id, orgId, machine.id, at);
    expect(q.waiting.map((w) => w.runId)).toEqual(expected.map((e) => e.id));
    expect(q.waiting.every((w) => w.estimatedStartAt === null && w.after.length === 0)).toBe(true);
    return expected;
  };
  for (const delta of [-2, -1, 0, 1, 2]) await check(now + delta);
  for (const e of entries.filter((r) => !r.people)) {
    await frontOfLine(db, { orgId, id: e.id }, crypto.randomUUID());
    e.people = true;
    const expected = await check(now);
    expect((await roomHead(db, machine.id))?.id).toBe(expected[0]?.id);
  }
});
