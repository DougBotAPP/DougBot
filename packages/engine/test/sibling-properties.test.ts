import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { alongsideHere } from "../src/parallel-work";
import { holdsMessages } from "../src/run-hold";
import { heldHere, othersHere } from "../src/run-inbox";
import { steerNote } from "../src/steer-framing";
import { explainQuery } from "./explain-query";
import { type Fixture, mentionRun, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { agentRuns, approvals } = schema;
const moment = (us: number) => sql`timestamptz '2026-03-01 01:02:03+00' + ${us} * interval '1 microsecond'`;

function card(f: Fixture, run: typeof agentRuns.$inferSelect, n: number) {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    orgId: f.org.id,
    agentId: f.agent.id,
    channelId: f.general.id,
    threadRootId: run.threadRootId,
    runId: run.id,
    toolUseId: String(n),
    tool: "notes_create_page",
    scope: "notes:write",
    params: { n, nested: { hidden: true } },
    actionHash: crypto.randomUUID(),
    title: `Card ${n}`,
    createdAt: moment(Math.floor(n / 2)),
    expiresAt: new Date(Date.now() + 60000),
  };
}

test("40c5616251 19d264d3df: one read, independent oldest-first bounds for approvals and tasks", async () => {
  const f = await setup();
  const { db } = f;
  const reader = await mentionRun(f, crypto.randomUUID());
  const read = async () => {
    const { queries, result } = await countQueries(() => othersHere(db, reader));
    expect(queries).toBe(1);
    expect(await heldHere(db, reader)).toEqual(result.held);
    return result;
  };
  expect(await read()).toEqual({ held: null, runs: [] });
  const held = await mentionRun(f, crypto.randomUUID(), { status: "waiting_approval" });
  expect((await read()).runs.map((r) => r.id)).toEqual([held.id]);
  const sibling = await mentionRun(f, crypto.randomUUID(), { status: "running" });
  await db
    .update(agentRuns)
    .set({ transcript: { request: "Prepare draft" } })
    .where(eq(agentRuns.id, sibling.id));
  await db
    .update(agentRuns)
    .set({ createdAt: moment(1) })
    .where(eq(agentRuns.id, held.id));
  await db
    .update(agentRuns)
    .set({ createdAt: moment(2) })
    .where(eq(agentRuns.id, sibling.id));
  const ids = [held.id, sibling.id];
  let prev = 0;
  for (const n of [1, 9, 10, 11, 19, 20, 21, 100]) {
    const batch = Array.from({ length: n - prev }, (_, i) => card(f, held, n - i));
    await db.insert(approvals).values(batch);
    prev = n;
    const { runs, held: block } = await read();
    expect(runs.map((r) => r.id)).toEqual(ids);
    expect(runs.every((r) => r.createdAt instanceof Date)).toBe(true);
    expect(block?.split("\n").filter((l) => l.startsWith("- "))).toEqual(
      Array.from({ length: Math.min(10, n) }, (_, i) => `- Card ${i + 1} (n=${i + 1})`),
    );
    expect(await alongsideHere(db, reader, runs)).toContain("Prepare draft");
  }
});

test("ineligible approvals cannot spend a waiting run's slots", async () => {
  const f = await setup();
  const { db } = f;
  const reader = await mentionRun(f, crypto.randomUUID());
  const held = await mentionRun(f, crypto.randomUUID(), { status: "waiting_input" });
  const busy = await mentionRun(f, crypto.randomUUID(), { status: "running" });
  const later = new Date(Date.now() + 30000);
  await db
    .insert(approvals)
    .values([
      ...Array.from({ length: 21 }, (_, i) => card(f, busy, i)),
      { ...card(f, held, 22), status: "approved", result: {} },
      { ...card(f, held, 23), status: "approved", runAt: later },
      { ...card(f, held, 24), status: "refused" },
      { ...card(f, held, 25), channelId: crypto.randomUUID() },
      { ...card(f, held, 26), runAt: later },
      { ...card(f, held, 27), status: "approved" },
    ]);
  const expected = ["- Card 26 (n=26)", "- Card 27 (n=27) [approved, runs once what was asked before it is done]"];
  for (const block of [await heldHere(db, reader), (await othersHere(db, reader)).held])
    expect(block?.split("\n").filter((l) => l.startsWith("- "))).toEqual(expected);
});

test("decision waits do not consume the three task slots, including in the shared read", async () => {
  const f = await setup();
  const { db } = f;
  const reader = await mentionRun(f, crypto.randomUUID());
  for (let i = 0; i < 8; i++) {
    const run = await mentionRun(f, crypto.randomUUID(), { status: i === 0 ? "waiting_approval" : "waiting_input" });
    const call = i === 1 ? { approvalId: "a" } : i === 2 ? { secretRequestId: "s" } : { questionId: "q" };
    await db
      .update(agentRuns)
      .set({ createdAt: moment(10 - i), transcript: { request: `Task-${i}`, pending: { calls: [call] } } })
      .where(eq(agentRuns.id, run.id));
  }
  for (const order of [1, -1]) {
    await db
      .update(agentRuns)
      .set({
        createdAt: sql`timestamptz '2026-03-01 01:02:03+00' + ${order} * right(transcript->>'request',1)::int * interval '1 microsecond'`,
      })
      .where(sql`transcript->>'request' like 'Task-%'`);
    const { runs } = await othersHere(db, reader);
    for (const rows of [runs, undefined]) {
      const { result, queries } = await countQueries(() => alongsideHere(db, reader, rows));
      expect(queries).toBe(rows ? 0 : 1);
      expect([...(result?.match(/Task-\d/g) ?? [])]).toEqual(
        (order === 1 ? [3, 4, 5] : [7, 6, 5]).map((i) => `Task-${i}`),
      );
    }
  }
});

test("a consultation's card belongs to its public conversation, never the private run's timeline", async () => {
  const f = await setup();
  const { db } = f;
  const before = await mentionRun(f, crypto.randomUUID());
  const after = await mentionRun(f, crypto.randomUUID());
  const other = await mentionRun(f, crypto.randomUUID(), {
    channelId: crypto.randomUUID(),
    status: "waiting_approval",
  });
  const thread = await mentionRun(f, crypto.randomUUID(), { threadRootId: before.threadRootId });
  const elsewhere = await mentionRun(f, crypto.randomUUID(), { threadRootId: crypto.randomUUID() });
  for (const [run, us] of [
    [before, 49],
    [after, 51],
    [thread, 49],
    [elsewhere, 49],
  ] as const)
    await db
      .update(agentRuns)
      .set({ createdAt: moment(us) })
      .where(eq(agentRuns.id, run.id));
  await db
    .insert(schema.conversationSessions)
    .values({ id: crypto.randomUUID(), orgId: f.org.id, channelId: f.general.id, startedAt: moment(50) });
  await db.insert(approvals).values({ ...card(f, other, 1), threadRootId: before.threadRootId });
  const check = async (readers: (typeof before)[]) => {
    for (const reader of [before, thread, after, elsewhere]) {
      const { held, runs } = await othersHere(db, reader);
      expect(runs.some((r) => r.id === other.id)).toBe(false);
      expect(held?.includes("Card 1") ?? false).toBe(readers.includes(reader));
      expect(await heldHere(db, reader)).toBe(held);
    }
  };
  await check([before, thread]);
  for (const us of [49, 50, 51]) {
    const messageId = crypto.randomUUID();
    await db.insert(schema.messages).values({
      id: messageId,
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "agent",
      authorAgentId: f.agent.id,
      agentRunId: other.id,
      createdAt: moment(us),
      body: "Card",
    });
    await db.update(approvals).set({ messageId }).where(eq(approvals.runId, other.id));
    await check(us < 50 ? [before, thread] : [after]);
    await db.update(schema.messages).set({ threadId: thread.threadRootId }).where(eq(schema.messages.id, messageId));
    await check([before, thread]);
  }
});

test("even twenty waiting runs cannot displace an active task from the bounded header read", async () => {
  const f = await setup();
  const { db } = f;
  const reader = await mentionRun(f, crypto.randomUUID());
  for (let i = 0; i < 24; i++)
    await mentionRun(f, crypto.randomUUID(), { status: "waiting_approval", background: i % 2 === 0 });
  const task = await mentionRun(f, crypto.randomUUID(), { status: "waiting_input" });
  for (const length of [0, 2048, 262144]) {
    const complete = { approvalId: "closed", result: { content: "x".repeat(length), isError: false } };
    for (const call of [{ questionId: "q" }, { approvalId: "open" }, { waitId: "decision" }]) {
      await db
        .update(agentRuns)
        .set({ transcript: { request: "Active draft", pending: { calls: [complete, call] } } })
        .where(eq(agentRuns.id, task.id));
      const { runs } = await othersHere(db, reader);
      expect(runs.length).toBe(20);
      expect(new Set(runs.map((r) => r.id)).size).toBe(20);
      expect(runs.at(-1)?.transcript?.pending).toEqual({ calls: [call] });
      expect(Boolean(await alongsideHere(db, reader, runs))).toBe("questionId" in call);
    }
  }
});

test("prepared sibling reads see transactional status changes and cannot reuse a previous conversation", async () => {
  const f = await setup();
  const { db } = f;
  const reader = await mentionRun(f, crypto.randomUUID());
  const sibling = await mentionRun(f, crypto.randomUUID(), { status: "waiting_approval" });
  await db.insert(approvals).values(card(f, sibling, 1));
  await db.transaction(async (tx) => {
    for (const status of ["done", "waiting_approval", "failed", "waiting_input"] as const) {
      await tx.update(agentRuns).set({ status }).where(eq(agentRuns.id, sibling.id));
      for (const key of ["orgId", "channelId", "agentId", null] as const) {
        const ref = key ? { ...reader, [key]: crypto.randomUUID() } : reader;
        const { runs, held } = await othersHere(tx, ref);
        const visible = !key && status.startsWith("waiting");
        expect(runs.map((r) => r.id)).toEqual(visible ? [sibling.id] : []);
        expect(Boolean(held)).toBe(visible);
        expect(await heldHere(tx, ref)).toBe(held);
      }
    }
  });
});

test("19d264d3df: the first three reachable tasks survive arbitrarily long runs of blocked work", async () => {
  const f = await setup();
  const { db } = f;
  const reader = await mentionRun(f, crypto.randomUUID());
  const tasks: string[] = [];
  for (let i = 0; i < 4; i++) {
    const run = await mentionRun(f, crypto.randomUUID(), { status: i === 0 ? "running" : "waiting_input" });
    tasks.push(run.id);
    await db
      .update(agentRuns)
      .set({
        createdAt: moment(500 + i),
        transcript: { request: `Task-${i}`, pending: { calls: [{ questionId: "q", waitId: "decision" }] } },
      })
      .where(eq(agentRuns.id, run.id));
  }
  let previous = 0;
  const waits = [
    { secretRequestId: "s" },
    { approvalId: "a" },
    { waitId: "decision" },
    { waitId: crypto.randomUUID() },
  ];
  for (const count of [1, 17, 18, 19, 20, 21, 64, 201]) {
    const batch = Array.from({ length: count - previous }, (_, i) => {
      const n = previous + i;
      const id = crypto.randomUUID();
      return {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        triggerMessageId: id,
        threadRootId: id,
        trigger: "mention" as const,
        hop: 0,
        status: "waiting_input" as const,
        createdAt: moment(n),
        transcript: {
          request: `Blocked-${n}`,
          ...(n % 5 === 4 ? { waitingForBrain: { code: "usage_pause" } } : { pending: { calls: [waits[n % 5]] } }),
        },
      };
    });
    await db.insert(agentRuns).values(batch.reverse());
    previous = count;
    const { result, queries } = await countQueries(async () => {
      const { runs } = await othersHere(db, reader);
      expect(runs.length).toBe(Math.min(count + 4, 20));
      expect(
        runs
          .map((r) => r.id)
          .filter((id) => tasks.includes(id))
          .slice(0, 3),
      ).toEqual(tasks.slice(0, 3));
      return alongsideHere(db, reader, runs);
    });
    expect([...(result?.match(/Task-\d/g) ?? [])]).toEqual(["Task-0", "Task-1", "Task-2"]);
    expect(result).not.toContain("Blocked-");
    expect(queries).toBe(1);
  }
  // The range of waits is visited once, even if the outer side uses a nested loop.
  const scans = async () => {
    const plan = await explainQuery(db, "approvals", () => othersHere(db, reader, "tasks"));
    return plan.reduce((n, line) => n + Number(/jsonb_to_record .*loops=(\d+)/.exec(line)?.[1] ?? 0), 0);
  };
  const lookups = await scans();
  expect(lookups).toBeGreaterThanOrEqual(previous);
  expect(lookups).toBeLessThanOrEqual(previous + 3);
  await db
    .update(agentRuns)
    .set({ createdAt: moment(999) })
    .where(sql`transcript->>'request' like 'Blocked-%'`);
  expect(await scans()).toBeLessThanOrEqual(4);
});

test("9846707758 23c5551eac: sibling wait classification matches delivery for mixed calls, handoffs and consultations", async () => {
  const f = await setup();
  const { db, org, agent, owner } = f;
  const reader = await mentionRun(f, crypto.randomUUID());
  const run = await mentionRun(f, crypto.randomUUID(), { status: "waiting_input" });
  const machineId = crypto.randomUUID(),
    handoff = crypto.randomUUID(),
    expiresAt = new Date(Date.now() + 60000);
  await db.insert(schema.machines).values({ id: machineId, orgId: org.id, name: "Machine", pairedByUserId: owner.id });
  await db
    .insert(schema.browserHandoffs)
    .values({ id: handoff, orgId: org.id, agentId: agent.id, runId: run.id, machineId, kind: "ask", expiresAt });
  for (const asker of [run, reader])
    await db.insert(schema.agentConsultations).values({
      orgId: org.id,
      askerAgentId: agent.id,
      askerRunId: asker.id,
      targetAgentId: agent.id,
      channelId: run.channelId,
      messageId: crypto.randomUUID(),
      waitId: asker.id,
      question: "Which?",
      chain: [],
      expiresAt,
    });
  const questionId = crypto.randomUUID();
  await db.insert(schema.agentQuestions).values({
    id: questionId,
    orgId: org.id,
    agentId: agent.id,
    runId: run.id,
    channelId: run.channelId,
    toolUseId: questionId,
    text: "Which?",
    expiresAt,
  });
  for (const status of ["open", "answered"] as const) {
    await db.update(schema.agentQuestions).set({ status }).where(eq(schema.agentQuestions.id, questionId));
    for (const waitId of [run.id, handoff, "signature:pending", "connection:pending", "device:pending", "decision"]) {
      const transcript = { pending: { calls: [{ questionId, waitId: "decision" }, { waitId }] } };
      for (const quoted of [false, true]) {
        const { queries, result } = await countQueries(() =>
          holdsMessages(db, { ...run, transcript }, owner.id, quoted),
        );
        expect(result).toBe(status === "open" || waitId === "decision" || (!quoted && waitId !== run.id));
        expect(queries).toBeLessThanOrEqual(1);
      }
    }
  }
  const request = "Prepare notes";
  for (const [call, blocked] of [
    [{ waitId: handoff }, false],
    [{ waitId: run.id }, false],
    [{ waitId: reader.id }, true],
    [{ waitId: "mission-decision" }, true],
    [{ waitId: "device:pending" }, false],
    [{ waitId: "connection:pending" }, false],
    [{ waitId: "signature:pending" }, false],
    [{ waitId: "decision", questionId }, false],
    [{ approvalId: "x" }, true],
    [{ secretRequestId: "s" }, true],
    [{ waitId: "" }, false],
    [{ approvalId: "", secretRequestId: "" }, false],
  ] as const) {
    for (const result of [undefined, null, {}]) {
      const pending = { calls: [{ waitId: handoff }, { ...call, result }, { waitId: run.id }] };
      for (const code of [undefined, "usage_pause", "machine_offline"]) {
        const transcript = { request, pending, ...(code ? { waitingForBrain: { code } } : {}) };
        await db.update(agentRuns).set({ transcript }).where(eq(agentRuns.id, run.id));
        const holds = await holdsMessages(db, { ...run, transcript });
        expect(holds).toBe(code ? code === "usage_pause" : blocked && !result);
        const read = await countQueries(() => alongsideHere(db, reader));
        expect(Boolean(read.result)).toBe(!holds);
        expect(read.queries).toBe(1);
      }
    }
  }
});

test("task fallback uses the original message in a single snapshot even for empty steering frames", async () => {
  const f = await setup();
  const { db } = f;
  const reader = await mentionRun(f, crypto.randomUUID());
  for (const [i, request] of [null, "  ", steerNote("user"), "A fourth task"].entries()) {
    const id = crypto.randomUUID();
    await db.insert(schema.messages).values({
      id,
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "person",
      authorUserId: f.owner.id,
      body: `  Trigger-${i}  `,
    });
    const run = await mentionRun(f, id);
    await db
      .update(agentRuns)
      .set({ createdAt: moment(i), transcript: { request } })
      .where(eq(agentRuns.id, run.id));
  }
  const read = await countQueries(() => othersHere(db, reader));
  expect(read.queries).toBe(1);
  await db
    .update(schema.messages)
    .set({ body: "Changed later" })
    .where(eq(schema.messages.channelId, reader.channelId));
  const { result, queries } = await countQueries(() => alongsideHere(db, reader, read.result.runs));
  expect([...(result?.match(/Trigger-\d/g) ?? [])]).toEqual(["Trigger-0", "Trigger-1", "Trigger-2"]);
  expect(queries).toBe(0);
});

test("a plain request never reads its large trigger, while a note alone still needs the message", async () => {
  const f = await setup();
  const { db } = f;
  const reader = await mentionRun(f, crypto.randomUUID());
  const id = crypto.randomUUID();
  await db.insert(schema.messages).values({
    id,
    orgId: f.org.id,
    channelId: f.general.id,
    authorType: "person",
    authorUserId: f.owner.id,
    body: "X".repeat(100_000),
  });
  const task = await mentionRun(f, id);
  for (const [request, needsBody] of [
    ["  Project  ", false],
    [`Project\n${steerNote("user")}`, false],
    ["\u00a0\ufeff", true],
    [steerNote("user"), true],
    [42, true],
  ] as const) {
    await db.update(agentRuns).set({ transcript: { request } }).where(eq(agentRuns.id, task.id));
    const read = () => othersHere(db, reader, "tasks");
    expect((await read()).runs[0]?.task).toBe(needsBody ? "X".repeat(100_000) : "Project");
    const plan = await explainQuery(db, "approvals", read);
    const scans = plan.filter((line) => /on messages\w* m(?:_\d+)? \(/.test(line));
    expect(scans.length).toBeGreaterThan(0);
    expect(scans.some((line) => line.includes("loops="))).toBe(needsBody);
  }
});
