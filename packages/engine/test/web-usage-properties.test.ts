import { afterEach, beforeEach, expect, test } from "bun:test";
import { countQueries, schema } from "@dougbot/db";
import {
  addRunStep,
  agentSpendThisMonth,
  BRAVE_SEARCH_NANO_USD,
  brainSwitchOf,
  buildTelemetryReport,
  classifyHandoffReason,
  conversationUsage,
  FIRECRAWL_SCRAPE_NANO_USD,
  listMessages,
  orgPlanUsage,
  runsUsage,
  sessionHandoffInfo,
  usageReport,
  usageSummary,
  WEB_USAGE_PROVIDER,
} from "../src";
import { enableCaches } from "../src/cache";
import { forgetConversationBrain, recordConversationBrain } from "../src/history/handoff";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await setup();
});
afterEach(() => f.close());

const at = (ms: number) => new Date(Date.UTC(2024, 2, 1) + ms);
const api = {
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  inputTokens: 7,
  outputTokens: 3,
  cacheReadTokens: 11,
  cacheWriteTokens: 5,
  costNanoUsd: 100_000,
};
const web = (model: string, costNanoUsd = 0, billedTo: "platform" | "wallet" = "platform") => ({
  provider: WEB_USAGE_PROVIDER,
  model,
  inputTokens: 0,
  outputTokens: 0,
  costNanoUsd,
  billedTo,
});
const reads = [
  web("fetch"),
  web("brave", BRAVE_SEARCH_NANO_USD, "wallet"),
  web("firecrawl", FIRECRAWL_SCRAPE_NANO_USD),
];

async function run(ms: number, brain = "model") {
  const triggerMessageId = crypto.randomUUID();
  const row = {
    id: crypto.randomUUID(),
    orgId: f.org.id,
    agentId: f.agent.id,
    channelId: f.general.id,
    threadRootId: triggerMessageId,
    triggerMessageId,
    brain,
    brainSessionId: brain === "model" ? null : crypto.randomUUID(),
    createdAt: at(ms),
  };
  await f.db.insert(schema.agentRuns).values({ ...row, trigger: "mention", hop: 1, status: "done" });
  return row;
}

type Usage = Omit<
  typeof schema.usageRecords.$inferInsert,
  "orgId" | "agentId" | "runId" | "requestedModel" | "createdAt"
>;
async function record(runId: string, ms: number, ...entries: Usage[]) {
  await f.db.insert(schema.usageRecords).values(
    entries.map((entry, i) => ({
      orgId: f.org.id,
      agentId: f.agent.id,
      runId,
      requestedModel: entry.model,
      createdAt: at(ms + i),
      ...entry,
    })),
  );
}

test("06cd705148 c8aeee16fb: trailing web reads never change the previous AI named under a reply", async () => {
  const prev = await run(0);
  const next = await run(100);
  const opus = "claude-opus-5-5";
  await record(prev.id, 1, { ...api, model: opus }, api);
  // The first read shares the last model's timestamp. A later routing decision also has the run's ID.
  const router = { ...api, model: opus, kind: "router" as const };
  for (const [i, entry] of [...reads, router].entries()) {
    await record(prev.id, 2 + i, entry);
    const same = await countQueries(() => brainSwitchOf(f.db, next, { kind: "model", model: api.model }));
    expect(same.result).toBeNull();
    expect(same.queries).toBe(1);
    expect(await brainSwitchOf(f.db, next, { kind: "model", model: opus })).toEqual({
      from: expect.stringContaining("Sonnet"),
      to: expect.stringContaining("Opus"),
    });
  }
});

test("06cd705148 8dec5d35b6: web reads cannot hide a machine change or invent an account change", async () => {
  const prev = await run(0, "claude_code");
  const next = await run(100, "claude_code");
  const machine = crypto.randomUUID();
  const account = crypto.randomUUID();
  await record(prev.id, 1, {
    ...api,
    provider: prev.brain,
    billedTo: "plan",
    costNanoUsd: 0,
    machineId: machine,
    brainAccountId: account,
  });
  const reason = (machineId: string, id: string) =>
    classifyHandoffReason(f.db, next, { kind: next.brain, session: { id: "new", machineId }, account: { id } });
  for (const [i, read] of reads.entries()) {
    await record(prev.id, 2 + i, read);
    const rotation = await countQueries(() => reason(machine, account));
    expect(rotation.result).toBe("rotation");
    expect(rotation.queries).toBe(1);
    expect(await reason(machine, crypto.randomUUID())).toBe("account_switch");
    expect(await reason(crypto.randomUUID(), account)).toBe("machine_switch");
  }
});

test("06cd705148 515d7f65de 494c93f899: only the payer's statement grows with each paid web read", async () => {
  const { db, owner, org, agent } = f;
  const previous = await run(-10);
  const current = await run(0);
  await record(previous.id, -2, api, web("brave", BRAVE_SEARCH_NANO_USD, "wallet"));
  await record(current.id, 0, web("fetch"));
  const reportSinceMidnight = async () => {
    const report = await usageReport(db, owner.id, org.id, { since: at(0) });
    return { ...report, calls: report.agents.find((row) => row.agentId === agent.id)?.calls };
  };
  expect((await reportSinceMidnight()).calls).toBe(0);
  await record(current.id, 0, api);
  let wallet = 0;
  let platform = 0;
  for (const [i, read] of reads.entries()) {
    await record(current.id, 1 + i, read);
    if (read.billedTo === "wallet") wallet += read.costNanoUsd;
    else platform += read.costNanoUsd;
    const report = await reportSinceMidnight();
    expect(report.totalNanoUsd).toBe(api.costNanoUsd + wallet);
    expect(report.platformBilled.costNanoUsd).toBe(platform);
    expect(await agentSpendThisMonth(db, org.id, agent.id, at(100))).toBe(api.costNanoUsd);
    const summary = await usageSummary(db, owner.id, org.id, { since: at(0) });
    expect(summary).toMatchObject([{ agentId: agent.id, calls: 1, costNanoUsd: api.costNanoUsd }]);
    expect(report.calls).toBe(1);
  }
  await record(current.id, 10, { ...api, kind: "router" }, web("fetch"));
  expect((await reportSinceMidnight()).calls).toBe(2);
  expect(await usageSummary(db, owner.id, org.id, { since: at(0) })).toMatchObject([{ calls: 2 }]);
});

test("0ca0572d24 8636532208: web-only runs never take a page slot, but web steps still count as tools", async () => {
  const { db, owner, org, general } = f;
  const expected = [];
  for (const [i, calls] of [1, 0, 2, 0].entries()) {
    const r = await run(i * 10);
    const events = reads.flatMap((read, j) => (j < calls ? [read, api] : [read]));
    await record(r.id, i * 10, ...events);
    for (const read of reads) {
      await addRunStep(db, r, "tool_call", {
        toolUseId: read.model,
        name: read.model === "brave" ? "web_search" : "web_fetch",
      });
    }
    if (calls) {
      expected.unshift({ runId: r.id, calls, toolCalls: reads.length, costUsd: (calls * api.costNanoUsd) / 1e9 });
    }
  }
  for (const limit of [1, 2, 3]) {
    const page = await runsUsage(db, owner.id, org.id, { from: at(0), to: at(40), limit });
    expect(page.truncated).toBe(limit < expected.length);
    expect(
      page.runs.map(({ runId, toolCalls, usage }) => ({
        runId,
        toolCalls,
        calls: usage.calls,
        costUsd: usage.costUsd,
      })),
    ).toEqual(expected.slice(0, limit));
  }
  const conversation = await conversationUsage(db, owner.id, org.id, { channelId: general.id });
  expect(conversation).toMatchObject({ calls: 3, costUsd: 0.0003, tokens: 78 });
  expect(conversation.models.map((m) => m.model)).toEqual([api.model]);
});

test("06cd705148 49ed0f2280: a free model call still counts even when it and the web reads have zero tokens", async () => {
  const { db, owner, org, general, agent } = f;
  const onlyWeb = await run(0);
  const mixed = await run(10);
  const free = { provider: api.provider, model: api.model, costNanoUsd: 0, inputTokens: 0, outputTokens: 0 };
  await record(onlyWeb.id, 0, ...reads);
  await record(mixed.id, 10, free, ...reads, api, ...reads);
  await db.insert(schema.messages).values(
    [onlyWeb, mixed].map((r) => ({
      orgId: org.id,
      channelId: general.id,
      agentRunId: r.id,
      authorType: "agent" as const,
      authorAgentId: agent.id,
      body: "Done",
    })),
  );
  const messages = await listMessages(db, owner.id, org.id, general.id);
  const webReply = messages.find((m) => m.agentRunId === onlyWeb.id);
  expect(webReply).toBeDefined();
  expect(webReply?.usage).toBeUndefined();
  expect(messages.find((m) => m.agentRunId === mixed.id)?.usage).toEqual({
    model: api.model,
    inputTokens: 23,
    outputTokens: 3,
  });
  const plan = await orgPlanUsage(db, owner.id, org.id, at(100));
  expect(plan.costBreakdown).toMatchObject({ freeModelsCalls: 1, paidCalls: 1, paidActualUsd: 0.0001 });
  const report = await buildTelemetryReport(
    db,
    {
      version: "test",
      edition: "selfhost",
      install: "native",
      os: "linux",
      arch: "x64",
      host: { size: { cpus: 2, memoryGb: 4, diskGb: 80 }, container: false },
    },
    at(100),
  );
  expect(report.lastDay.models).toEqual([
    { provider: api.provider, model: api.model, calls: 2, inputTokens: 23, outputTokens: 3 },
  ]);
});

test("a session can follow an API answer and rotate from an older computer in a single read", async () => {
  const computer = await run(0, "claude_code");
  const model = await run(50);
  await record(computer.id, 1, {
    ...api,
    provider: computer.brain,
    billedTo: "plan",
    costNanoUsd: 0,
    machineId: crypto.randomUUID(),
  });
  await record(model.id, 51, api, web("brave"));
  const current = await run(100, "claude_code");
  const plan = { kind: current.brain, session: { id: "next", machineId: crypto.randomUUID() } };
  const both = await countQueries(() => sessionHandoffInfo(f.db, current, plan, { reason: {}, label: plan }));
  expect(both.queries).toBe(1);
  expect(both.result.reason).toBe("machine_switch");
  expect(both.result.moved?.from).toContain("Sonnet");
  expect(both.result.moved).toEqual(await brainSwitchOf(f.db, current, plan));
  const known = await countQueries(() => sessionHandoffInfo(f.db, current, plan, { reason: { sessionCap: true } }));
  expect(known.queries).toBe(0);
  expect(known.result).toEqual({ reason: "session_cap", moved: null });
});

test("rechecking the current turn's handoff cannot replace the last brain seen by the next turn", async () => {
  const first = await run(0);
  await record(first.id, 1, api, web("fetch"));
  const current = await run(50, "claude_code");
  const plan = { kind: current.brain };
  enableCaches();
  try {
    const cold = await countQueries(() => brainSwitchOf(f.db, current, plan));
    expect(cold.queries).toBe(1);
    expect(cold.result?.from).toContain("Sonnet");
    const warm = await countQueries(() =>
      sessionHandoffInfo(f.db, current, plan, { reason: { sessionCap: true }, label: plan }),
    );
    expect(warm.queries).toBe(0);
    expect(warm.result).toEqual({ reason: "session_cap", moved: cold.result });
    recordConversationBrain(current, plan);
    expect(await brainSwitchOf(f.db, current, plan)).toEqual(cold.result);
    const next = await run(100, current.brain);
    const cached = await countQueries(() => brainSwitchOf(f.db, next, plan));
    expect(cached.queries).toBe(0);
    expect(cached.result).toBeNull();
    forgetConversationBrain(current);
    const fresh = await countQueries(() => brainSwitchOf(f.db, next, plan));
    expect(fresh.queries).toBe(1);
    expect(fresh.result).toBeNull();
  } finally {
    enableCaches(false);
  }
});
