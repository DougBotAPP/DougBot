import { afterEach, beforeEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { type AutonomyCounts, autonomyRows, createAgent, NEW_AGENT_DEFAULTS } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
let peer: string;
beforeEach(async () => {
  f = await setup();
  peer = (await createAgent(f.db, f.owner.id, f.org.id, { name: "Ops", handle: "ops" }, NEW_AGENT_DEFAULTS)).id;
});
afterEach(() => f.close());

const day = (i: number) => new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10);
const stamp = (i: number, ms = 0) => new Date(Date.UTC(2025, 0, i + 1, 23, 59, 59, ms));
const place = () => ({ orgId: f.org.id, channelId: f.general.id });
const report = (i: number, days: number) => autonomyRows(f.db, { orgId: f.org.id, from: day(i), days, router: false });

async function checkDays(expected: Partial<AutonomyCounts>[]) {
  const rows = new Map((await report(0, expected.length)).map((r) => [r.day, r]));
  for (const [i, values] of expected.entries()) {
    for (const [metric, count] of Object.entries(values)) {
      expect(rows.get(day(i))?.[metric as keyof AutonomyCounts] ?? 0, `${day(i)} ${metric}`).toBe(count);
    }
  }
}

function message(i: number, who: "person" | "peer" | "agent", meta = {}, ms = 0, body = "Review") {
  const id = crypto.randomUUID();
  return {
    ...place(),
    id,
    body,
    meta,
    createdAt: stamp(i, ms),
    authorType: who === "person" ? ("person" as const) : ("agent" as const),
    authorUserId: who === "person" ? f.owner.id : null,
    authorAgentId: who === "person" ? null : who === "peer" ? peer : f.agent.id,
    mentionedAgentIds: who === "agent" ? [] : [f.agent.id],
  };
}

function wake(i: number, triggerMessageId: string, ms = 0) {
  return {
    ...place(),
    id: crypto.randomUUID(),
    createdAt: stamp(i, ms),
    agentId: f.agent.id,
    triggerMessageId,
    threadRootId: triggerMessageId,
    trigger: "mention" as const,
    hop: 1,
    status: "done" as const,
  };
}

function consultation(
  i: number,
  askerRunId: string,
  status: "answered" | "expired" | "failed",
  ms: number,
  targetRunId?: string,
) {
  return f.db.insert(schema.agentConsultations).values({
    ...place(),
    askerRunId,
    askerAgentId: f.agent.id,
    targetAgentId: peer,
    targetRunId,
    messageId: crypto.randomUUID(),
    waitId: crypto.randomUUID(),
    question: "Ready?",
    chain: [f.agent.id],
    status,
    answeredAt: stamp(i, ms),
    expiresAt: stamp(i, 1800000),
    createdAt: stamp(i),
  });
}

test("d391ec78f4 quiet wakes belong to noise alone even across a UTC day boundary", async () => {
  for (const ms of [999, 1000, 1001]) {
    const i = (ms - 999) * 2;
    for (const who of ["person", "peer"] as const) {
      for (const status of ["done", "failed"] as const) {
        const m = message(i, who);
        await f.db.insert(schema.messages).values(m);
        await f.db.insert(schema.agentRuns).values({ ...wake(i, m.id, ms), status });
      }
    }
    for (const background of [false, true]) {
      const note = { ...message(i, "peer", { agentNote: {} }), mentionedAgentIds: [] };
      await f.db.insert(schema.messages).values(note);
      const asker = wake(i, crypto.randomUUID());
      const target = { ...wake(i, crypto.randomUUID(), ms), agentId: peer, background };
      await f.db
        .insert(schema.agentRuns)
        .values([{ ...wake(i, note.id, ms), background }, { ...asker, status: "running" }, target]);
      await consultation(i, asker.id, "expired", 1800000, target.id);
    }
    const both = await report(i, 2);
    expect(both.find((r) => r.day === day(i))).toMatchObject({ personUnanswered: 1, handoffUnanswered: 3, stalls: 4 });
    expect(both.find((r) => r.day === day(ms < 1000 ? i : i + 1))).toMatchObject({ quietRuns: 4, noiseRuns: 4 });
    expect(await report(i, 1)).toEqual(both.filter((r) => r.day === day(i)));
  }
});

test("fd521567c6 a talker reply counts through the ten-minute boundary, ordinary notices never do", async () => {
  const expected = [];
  for (const ms of [1, 599999, 600000, 600001]) {
    for (const meta of [{}, { notice: {} }, { notice: {}, talker: {} }, { sayNow: {} }, { noAi: {} }]) {
      const i = expected.length;
      await f.db.insert(schema.messages).values([message(i, "person"), message(i, "agent", meta, ms)]);
      const answered = ms <= 600000 && ("talker" in meta || !Object.keys(meta).length);
      expected.push({ personUnanswered: Number(!answered) });
    }
  }
  await checkDays(expected);
});

test("73412b211d a closure timestamp counts only for a timely answered consultation", async () => {
  const expected = [];
  for (const status of ["answered", "expired", "failed"] as const) {
    for (const ms of [1, 1799999, 1800000, 1800001]) {
      const i = expected.length;
      const asker = wake(i, crypto.randomUUID());
      await f.db.insert(schema.agentRuns).values({ ...asker, status: "running" });
      await consultation(i, asker.id, status, ms);
      expected.push({ handoffUnanswered: Number(status !== "answered" || ms > 1800000) });
    }
  }
  await checkDays(expected);
});

test("410956a982 45ab9e0edd a stuck mission adds one stop and overlapping cap signals count once per run", async () => {
  const expected = [];
  for (let mask = 0; mask < 16; mask++) {
    const reply = message(mask, "agent", mask & 1 ? { stepLimit: {} } : {});
    await f.db.insert(schema.messages).values(reply);
    if (mask & 2) await f.db.insert(schema.messages).values(message(mask, "agent", { missionStuck: {} }));
    const r = wake(mask, crypto.randomUUID());
    await f.db
      .insert(schema.agentRuns)
      .values({ ...r, replyMessageId: reply.id, status: "failed", error: mask & 4 ? "budget_exceeded" : "other" });
    if (mask & 8)
      await f.db
        .insert(schema.agentRunSteps)
        .values({ orgId: f.org.id, runId: r.id, seq: 1, kind: "context", data: { wrapUp: true } });
    expected.push({ limitStops: Number(Boolean(mask & 2)) + Number(Boolean(mask & 13)) });
  }
  await checkDays(expected);
});

test("a16fca911e a failed judge never dismisses a missed mention as a reference", async () => {
  const expected = [];
  for (const error of [null, "failed"])
    for (const selected of [true, false]) {
      const i = expected.length;
      const m = message(i, "peer");
      await f.db.insert(schema.messages).values(m);
      await f.db.insert(schema.routingDecisions).values({
        ...place(),
        messageId: m.id,
        strategy: "test",
        candidates: [],
        selectedAgentIds: selected ? [f.agent.id] : [],
        error,
      });
      expected.push({ mentionNoRun: Number(selected || !!error) });
    }
  await checkDays(expected);
});

test("7bc82973c7 a short phrase needs a low router score and no question to count as thanks", async () => {
  const expected = [];
  for (const score of [null, 0.24, 0.25, 0.9])
    for (const body of [
      "ok",
      "ok send it",
      "one two three four five",
      "one two three four five six",
      "ok?",
      "ok？",
      "ok؟",
      "x".repeat(80),
      "x".repeat(81),
      "👍",
    ]) {
      const i = expected.length;
      const m = message(i, "person", {}, 0, body);
      const r = wake(i, m.id);
      await f.db.insert(schema.messages).values(m);
      if (score !== null)
        await f.db.insert(schema.routingDecisions).values({
          ...place(),
          messageId: m.id,
          strategy: "test",
          candidates: [],
          selectedAgentIds: [],
          needsAgentScore: score,
        });
      await f.db.insert(schema.agentRuns).values(r);
      await f.db
        .insert(schema.agentRunSteps)
        .values({ orgId: f.org.id, runId: r.id, seq: 1, kind: "message", data: {} });
      const short = ["ok", "ok send it", "one two three four five", "x".repeat(80)].includes(body);
      expected.push({ ackReplies: Number(body === "👍" || (short && score !== null && score < 0.25)) });
    }
  await checkDays(expected);
});

test("014980c4d8 e4e1230eaf 17df210d05: only work after the nudge resolves it and ignored promises count once", async () => {
  const expected = [];
  for (const [kind, data, acts] of [
    ["model_call", { executed: 0 }, false],
    ["model_call", { executed: 1 }, true],
    ["tool_call", { name: "find_tools" }, false],
    ["tool_call", { name: "github_find_tools" }, false],
    ["tool_call", { name: "findXtools" }, true],
    ["tool_call", { name: "refind_tools" }, true],
    ["tool_call", { name: "load_skill" }, false],
    ["tool_call", { name: "read_skill_file" }, false],
    ["tool_call", { name: "read_channel" }, true],
    ["approval", {}, true],
  ] as const) {
    for (const background of [false, true]) {
      for (const held of [false, true]) {
        const i = expected.length;
        const r = wake(i, crypto.randomUUID());
        await f.db.insert(schema.agentRuns).values({ ...r, background });
        const step = { orgId: r.orgId, runId: r.id };
        await f.db.insert(schema.agentRunSteps).values([
          { ...step, seq: 1, kind: "context", data: held ? { heldBack: ["ask_agent"] } : {} },
          { ...step, seq: 2, kind: "tool_call", data: { name: "read_channel" } },
          { ...step, seq: 3, kind: "context", data: { nudged: "promise" } },
          { ...step, seq: 4, kind: "context", data: { nudged: "untried" } },
          { ...step, seq: 5, kind, data },
        ]);
        const readOnly = Number(held && !background);
        expected.push({
          readOnly,
          promiseUnkept: 1,
          promiseIgnored: Number(!acts),
          untriedResolved: Number(acts),
          stalls: 1 + readOnly,
        });
      }
    }
  }
  await checkDays(expected);
});

test("noise totals preserve the sum of all four token counters across the int4 boundary", async () => {
  const expected = [];
  for (const tokens of [0, 1, 2 ** 29, 2 ** 31 - 1]) {
    const i = expected.length;
    const r = wake(i, crypto.randomUUID());
    await f.db.insert(schema.agentRuns).values(r);
    await f.db.insert(schema.usageRecords).values({
      orgId: r.orgId,
      agentId: r.agentId,
      runId: r.id,
      createdAt: r.createdAt,
      provider: "anthropic",
      model: "model",
      requestedModel: "model",
      inputTokens: tokens,
      outputTokens: tokens,
      cacheReadTokens: tokens,
      cacheWriteTokens: tokens,
      costNanoUsd: 0,
    });
    expected.push({ noiseRuns: 1, noiseTokens: 4 * tokens });
  }
  await checkDays(expected);
});
