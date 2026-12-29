import { afterEach, beforeEach, expect, test } from "bun:test";
import { countQueries, schema } from "@dougbot/db";
import {
  addRunStep,
  agentSpendThisMonth,
  BRAVE_SEARCH_NANO_USD,
  brainSwitchOf,
  buildTelemetryReport,
  CONSULTATION_CHAIN_MAX,
  classifyHandoffReason,
  conversationUsage,
  createIssue,
  createOrganization,
  FIRECRAWL_SCRAPE_NANO_USD,
  listMessages,
  monthStartUtc,
  openPersonAgentDm,
  orgPlanUsage,
  runsUsage,
  runUsageDetail,
  sessionHandoffInfo,
  usageReport,
  usageSummary,
  WEB_USAGE_PROVIDER,
} from "../src";
import { enableCaches } from "../src/cache";
import { forgetConversationBrain, recordConversationBrain } from "../src/history/handoff";
import { operatorUsage } from "../src/operator-jobs";
import { addMember, type Fixture, setup } from "./fixtures";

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

async function run(ms: number, brain = "model", channelId = f.general.id, issueId?: string) {
  const triggerMessageId = crypto.randomUUID();
  const row = {
    id: crypto.randomUUID(),
    orgId: f.org.id,
    agentId: f.agent.id,
    channelId,
    issueId,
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

const telemetry = () =>
  buildTelemetryReport(
    f.db,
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
  const report = await telemetry();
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

test("49ed0f2280 06cd705148: reply and report totals preserve every valid token counter across calls", async () => {
  const { db, owner, org, general, agent } = f;
  const r = await run(0);
  await db.insert(schema.messages).values({
    orgId: org.id,
    channelId: general.id,
    agentRunId: r.id,
    authorType: "agent",
    authorAgentId: agent.id,
    body: "Done",
  });
  const max = 2 ** 31 - 1;
  let input = 0,
    output = 0;
  for (const [i, value] of [0, 1, max, 2 ** 30, max].entries()) {
    const call = { ...api, inputTokens: value, outputTokens: value, cacheReadTokens: i, cacheWriteTokens: value };
    await record(r.id, 2 * i, call, web("fetch"));
    input += 2 * value + i;
    output += value;
    const tokens = { inputTokens: input, outputTokens: output };
    const messages = await listMessages(db, owner.id, org.id, general.id);
    expect(messages.find((m) => m.agentRunId === r.id)?.usage).toEqual({ model: api.model, ...tokens });
    const report = await usageReport(db, owner.id, org.id, { since: at(0) });
    expect(report.agents.find((a) => a.agentId === agent.id)).toMatchObject({ ...tokens, calls: i + 1 });
    expect(report.byKind.find((k) => k.kind === "agent")).toMatchObject(tokens);
  }
  const aggregate = await operatorUsage(db, { orgId: org.id, from: at(0), to: at(100), groupBy: "model", limit: 1 });
  expect(aggregate?.groups[0]).toMatchObject({ group: api.model, output });
  expect((await telemetry()).lastDay.models).toEqual([
    { model: api.model, provider: api.provider, calls: 5, inputTokens: input, outputTokens: output },
  ]);
});

test("b30aded893 515d7f65de 494c93f899: each report window keeps the calendar budget and separates payers", async () => {
  const { db, org, owner, agent } = f;
  const month = +monthStartUtc(new Date());
  const rows = [-1, 0, 1].flatMap((offset) =>
    ["org", "wallet", "platform", "plan", "house"].flatMap((billedTo) =>
      (["agent", "router", "summary"] as const).map((kind, i) => ({
        ...api,
        orgId: org.id,
        agentId: agent.id,
        requestedModel: api.model,
        kind,
        billedTo,
        provider: i === 0 && billedTo === "wallet" ? WEB_USAGE_PROVIDER : api.provider,
        createdAt: new Date(month + offset),
        partial: i === 1,
        costNanoUsd: 100_000_000 * (i + 1),
      })),
    ),
  );
  await db.insert(schema.usageRecords).values(rows);
  for (const offset of [-2, -1, 0, 1, 2]) {
    const since = new Date(month + offset);
    const selected = rows.filter((r) => r.createdAt >= since);
    const own = selected.filter((r) => ["org", "wallet"].includes(r.billedTo));
    const platform = selected.filter((r) => r.billedTo === "platform");
    const cost = (entries: typeof rows) => entries.reduce((n, r) => n + r.costNanoUsd, 0);
    const { queries, result } = await countQueries(() => usageReport(db, owner.id, org.id, { since }));
    expect(queries).toBeLessThanOrEqual(4);
    expect(result.totalNanoUsd).toBe(cost(own));
    expect(result.platformBilled).toEqual({ calls: platform.length, costNanoUsd: cost(platform) });
    expect(result.byKind.reduce((n, r) => n + r.partialCalls, 0)).toBe(own.filter((r) => r.partial).length);
    expect(result.agents.find((a) => a.agentId === agent.id)).toMatchObject({
      calls: selected.filter((r) => r.provider !== WEB_USAGE_PROVIDER).length,
      costNanoUsd: cost(selected),
      // Four model calls at each of two instants in the current month at $0.10 each, against the $50 default.
      budgetUsedPercent: 1.6,
    });
  }
});

test("c51f4bbc30 0ca0572d24: each page counts visible runs after following tasks beyond the window", async () => {
  const { db, org, owner, agent } = f;
  const member = await addMember(db, org.id, "member", "bia");
  const dm = await openPersonAgentDm(db, org.id, owner.id, agent.id);
  const issue = await createIssue({ db, pubsub: f.pubsub }, { type: "person", userId: owner.id }, org.id, {
    title: "Shared",
  });
  let parent = await run(-1, "model", dm.id, issue.id);
  const candidates = [];
  for (let depth = 1; depth <= CONSULTATION_CHAIN_MAX + 3; depth++) {
    const r = await run(Math.floor(depth / 2), "model", dm.id);
    await record(r.id, depth, api);
    await db.insert(schema.agentConsultations).values({
      orgId: org.id,
      askerRunId: parent.id,
      askerAgentId: agent.id,
      targetAgentId: agent.id,
      channelId: dm.id,
      messageId: r.triggerMessageId,
      targetRunId: depth % 2 ? r.id : null,
      waitId: r.id,
      question: "Help",
      chain: [agent.id],
      expiresAt: at(100),
    });
    candidates.push({ ...r, depth });
    parent = r;
  }
  candidates.sort((a, b) => +b.createdAt - +a.createdAt || b.id.localeCompare(a.id));
  for (const viewer of [member, owner]) {
    const visible = candidates.filter((r) => viewer === owner || r.depth <= CONSULTATION_CHAIN_MAX);
    for (let limit = 1; limit <= visible.length + 1; limit++) {
      const { queries, result } = await countQueries(() =>
        runsUsage(db, viewer.id, org.id, { from: at(0), to: at(100), agentId: agent.id, limit }),
      );
      expect(queries).toBeLessThanOrEqual(3);
      expect(result.truncated).toBe(limit < visible.length);
      expect(result.runs.map((r) => [r.runId, r.task?.id, r.place?.channelId])).toEqual(
        visible
          .slice(0, limit)
          .map((r) => [
            r.id,
            r.depth <= CONSULTATION_CHAIN_MAX ? issue.id : undefined,
            viewer === owner ? dm.id : undefined,
          ]),
      );
    }
  }
});

test("59730938e1: hidden runs never disclose the model route or sign-in details", async () => {
  const { db, owner, org, agent } = f;
  const member = await addMember(db, org.id, "member", "bia");
  const dm = await openPersonAgentDm(db, org.id, member.id, agent.id);
  const r = await run(0, "model", dm.id);
  await record(r.id, 0, api);
  const machineId = crypto.randomUUID();
  const accountId = crypto.randomUUID();
  await db.insert(schema.machines).values({ id: machineId, orgId: org.id, name: "Computer", pairedByUserId: owner.id });
  await db
    .insert(schema.machineAccounts)
    .values({ id: accountId, machineId, orgId: org.id, createdBy: owner.id, kind: "codex", label: "Private" });
  for (const [i, provider] of ["ChatGPT", "Claude", "Gemini"].entries()) {
    await addRunStep(db, r, "model_call", {
      provider,
      turn: i,
      accountId,
      route: "reserve",
      resumed: true,
      inputTokens: i,
      outputTokens: 0,
    });
  }
  for (const viewer of [member, owner]) {
    const { calls, run } = await runUsageDetail(db, viewer.id, org.id, r.id);
    expect(run.hidden).toBe(viewer === owner);
    expect(calls.map((c) => c.provider)).toEqual(
      run.hidden ? [undefined, undefined, undefined] : ["ChatGPT", "Claude", "Gemini"],
    );
    expect(
      calls.every(
        (c) =>
          c.resumed === (run.hidden ? undefined : true) &&
          c.route === (run.hidden ? undefined : "reserve") &&
          !c.account,
      ),
    ).toBe(true);
  }
});

test("a missing or foreign channel cannot provide a place or displace an eligible run", async () => {
  const { db, org, owner } = f;
  const local = await run(0);
  await record(local.id, 0, api);
  const other = await createOrganization(db, owner.id, { name: "Elsewhere" });
  for (const channelId of [crypto.randomUUID(), other.general.id]) {
    const invalid = await run(1, "model", channelId);
    await record(invalid.id, 1, api);
    const page = await runsUsage(db, owner.id, org.id, { from: at(0), to: at(2), limit: 1 });
    expect(page.runs.map((r) => r.runId)).toEqual([local.id]);
    expect(page.truncated).toBe(false);
    await expect(runUsageDetail(db, owner.id, org.id, invalid.id)).rejects.toThrow("Run not found");
  }
});

test("3f8ddeb9b8 fa4508f6e8: the host counts once across workspaces and private model names never leave", async () => {
  const { db, owner, org } = f;
  const r = await run(0);
  for (const [i, model] of ["my-deployment", "Acme Prod", "internal/backup", "private-123"].entries()) {
    const current = i === 0 ? org : (await createOrganization(db, owner.id, { name: `Workspace ${i}` })).organization;
    await db
      .insert(schema.machines)
      .values({ orgId: current.id, name: "Server", kind: "host", os: "linux", arch: "x64", lastSeenAt: at(0) });
    await record(r.id, i, { ...api, model });
    const report = await telemetry();
    expect(report.computers).toMatchObject([{ kind: "host", count: 1 }]);
    expect(report.lastDay.models).toEqual([
      { provider: api.provider, model: "other", calls: i + 1, inputTokens: 23 * (i + 1), outputTokens: 3 * (i + 1) },
    ]);
  }
});
