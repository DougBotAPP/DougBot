import { expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  botsUsage,
  conversationUsage,
  postPersonMessage,
  reopenSession,
  sectionsUsage,
  sidebarUsage,
  startSession,
  usageForRuns,
} from "../src";
import { startOfToday } from "../src/usage-summary";
import { addMember, type Fixture, setup } from "./fixtures";

const transitions = [
  ["America/New_York", "2026-03-08T05:00:00Z", 23],
  ["America/New_York", "2026-11-01T04:00:00Z", 25],
  ["America/Sao_Paulo", "2018-11-04T03:00:00Z", 23],
  ["America/Havana", "2024-11-03T04:00:00Z", 25],
  ["Australia/Lord_Howe", "2026-04-04T13:00:00Z", 24.5],
  ["Australia/Lord_Howe", "2026-10-03T13:30:00Z", 23.5],
  ["Asia/Kathmandu", "2026-06-30T18:15:00Z", 24],
  ["Pacific/Apia", "2011-12-30T10:00:00Z", 24],
  ["UTC", "2026-07-01T00:00:00Z", 24],
] as const;

test("8636532208: the usage day starts at its first instant, independently of the current milliseconds", () => {
  for (const [zone, iso] of transitions) {
    const start = Date.parse(iso);
    for (const ms of [0, 1, 7, 500, 999, 1000, 59_999]) {
      expect(startOfToday(zone, new Date(start + ms)).getTime(), zone).toBe(start);
    }
  }
});

test("8636532208 1e82f9557e: both sides of a clock change charge the same local day", () => {
  for (const [zone, iso, hours] of transitions) {
    const start = Date.parse(iso);
    const end = start + hours * 3_600_000;
    const local = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const day = local.format(start);
    expect(local.format(start - 1)).not.toBe(day);
    expect(local.format(end)).not.toBe(day);
    for (let now = start; now < end; now += 900_000) {
      expect(local.format(now), zone).toBe(day);
      expect(startOfToday(zone, new Date(now)).getTime(), zone).toBe(start);
    }
    expect(startOfToday(zone, new Date(end)).getTime(), zone).toBe(end);
  }
});

async function record(f: Fixture, inputTokens: number, createdAt?: Date) {
  const { db, org, agent, general } = f;
  const triggerMessageId = crypto.randomUUID();
  const id = crypto.randomUUID();
  await db.insert(schema.agentRuns).values({
    id,
    orgId: org.id,
    agentId: agent.id,
    channelId: general.id,
    threadRootId: triggerMessageId,
    triggerMessageId,
    trigger: "mention",
    hop: 1,
    status: "done",
  });
  await db.insert(schema.usageRecords).values({
    orgId: org.id,
    agentId: agent.id,
    kind: "agent",
    runId: id,
    provider: "gemini",
    model: "gemini-3.5-flash-lite",
    requestedModel: "gemini-3.5-flash-lite",
    inputTokens,
    outputTokens: 1,
    cacheReadTokens: 2,
    cacheWriteTokens: 3,
    costNanoUsd: 100_000_000,
    billedTo: "org",
    createdAt,
  });
  return id;
}

test("8636532208: the sidebar and sections agree on the first millisecond of the workspace day", async () => {
  const f = await setup();
  try {
    const { db, org, owner, general } = f;
    for (const [zone, iso, hours] of [...transitions].sort((a, b) => a[1].localeCompare(b[1]))) {
      await db
        .insert(schema.organizationSettings)
        .values({ orgId: org.id, timezone: zone })
        .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { timezone: zone } });
      const start = Date.parse(iso);
      await record(f, 1000, new Date(start - 1));
      await record(f, 10, new Date(start));
      await record(f, 20, new Date(start + 1));
      const now = new Date(start + hours * 3_600_000 - 1);
      const item = { key: "chat", channelIds: [general.id, general.id] };
      const bar = await sidebarUsage(db, owner.id, org.id, [item], now);
      const sections = await sectionsUsage(db, owner.id, org.id, now);
      expect(bar.from, zone).toBe(new Date(start).toISOString());
      expect(sections.from).toBe(bar.from);
      const usage = bar.sections[0]?.usage;
      if (!usage) throw new Error("Missing sidebar usage");
      expect(usage).toMatchObject({
        inputTokens: 30,
        outputTokens: 2,
        cacheReadTokens: 4,
        cacheWriteTokens: 6,
        tokens: 42,
        calls: 2,
      });
      expect(sections.sections.map((s) => s.usage)).toEqual([usage]);
    }
  } finally {
    await f.close();
  }
});

test("9e7936db5e 3113b94c6f: each reopened branch carries only its own usage and one batch reads all its runs", async () => {
  const f = await setup();
  try {
    const { db, org, owner, general } = f;
    const tabs: (string | null)[] = [null];
    const runs: string[][] = [[], [], []];
    const usage = () => conversationUsage(db, owner.id, org.id, { channelId: general.id });
    for (const [i, target] of [0, 1, 2, 0, 2, 1, 0, 1, 2].entries()) {
      if (i > 0) {
        if (i < 3) {
          const boundary = await startSession(db, owner.id, org.id, general.id);
          if (!boundary) throw new Error("Missing session boundary");
          tabs.push(boundary.id);
        } else {
          const reopened = await reopenSession(db, owner.id, org.id, general.id, tabs[target] ?? null);
          if (!reopened?.id) throw new Error("Missing reopened session");
          tabs[target] = reopened.id;
        }
      }
      const list = runs[target];
      if (!list) throw new Error("No run list");
      expect((await usage()).calls).toBe(list.length);
      await postPersonMessage({ db, pubsub: f.pubsub }, owner.id, org.id, general.id, {
        body: `Usage on tab ${target}, step ${i}`,
      });
      list.push(await record(f, 10 + i));
      const { result, queries } = await countQueries(() => usageForRuns(db, org.id, [...list, ...list], true));
      expect(queries).toBe(1);
      expect(result.size).toBe(list.length);
      const actual = await usage();
      expect(actual.calls).toBe(list.length);
      for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "tokens"] as const) {
        expect(actual[k]).toBe([...result.values()].reduce((s, v) => s + v[k], 0));
      }
      expect(actual.costUsd).toBeCloseTo(list.length / 10, 9);
    }
    // Branching from the original stretch omits all its later continuations.
    await reopenSession(db, owner.id, org.id, general.id, null);
    expect(await usage()).toMatchObject({ calls: 1, inputTokens: 10, tokens: 16 });
  } finally {
    await f.close();
  }
});

test("06cd705148 5cab63dceb 515d7f65de: five views agree on the same calls, with cost only for allowed viewers", async () => {
  const f = await setup();
  try {
    const { db, org, owner, agent, general } = f;
    const member = await addMember(db, org.id, "member", "bia");
    await expect(conversationUsage(db, member.id, org.id, { channelId: general.id })).rejects.toMatchObject({
      code: "forbidden",
    });
    await db.insert(schema.channelMembers).values({ orgId: org.id, channelId: general.id, userId: member.id });
    const now = new Date("2026-03-01T12:00:00Z");
    const runId = await record(f, 0, now);
    await db
      .update(schema.usageRecords)
      .set({
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costNanoUsd: 0,
      })
      .where(eq(schema.usageRecords.runId, runId));
    const model = "claude-sonnet-5-5";
    const row = {
      runId,
      orgId: org.id,
      agentId: agent.id,
      provider: "anthropic",
      model,
      requestedModel: model,
      inputTokens: 4,
      outputTokens: 3,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      costNanoUsd: 100_000_000,
      createdAt: now,
    };
    await db.insert(schema.usageRecords).values([
      { ...row, kind: "router" },
      { ...row, provider: "web", model: "fetch" },
    ]);
    for (const [i, extra] of [
      null,
      { billedTo: "org" },
      { billedTo: "plan", costNanoUsd: 0 },
      { billedTo: "plan", model: "unlisted-usage-model", costNanoUsd: 0 },
    ].entries()) {
      if (extra) await db.insert(schema.usageRecords).values({ ...row, ...extra });
      for (const actor of [owner, member]) {
        const money = actor.id === owner.id;
        const usage = (await usageForRuns(db, org.id, [runId], money)).get(runId);
        if (!usage) throw new Error("Missing run usage");
        expect(usage).toMatchObject({ calls: i + 1, tokens: 10 * i, estimated: i >= 2 });
        expect(usage.models).toHaveLength(i + 1);
        if (!money) expect(usage.models.every((m) => m.price === null && m.costUsd === null)).toBe(true);
        if (money && (i === 1 || i === 2)) expect(usage.costUsd).toBeGreaterThanOrEqual(0.1);
        else expect(usage.costUsd).toBeNull();
        const section = { key: "all", channelIds: [general.id, general.id] };
        const views = [
          await conversationUsage(db, actor.id, org.id, { channelId: general.id }),
          (await sectionsUsage(db, actor.id, org.id, now)).sections[0]?.usage,
          (await sidebarUsage(db, actor.id, org.id, [section], now)).sections[0]?.usage,
          (await botsUsage(db, actor.id, org.id, general.id, now)).bots[0]?.usage,
        ];
        for (const view of views) {
          if (i === 0) expect(view).toMatchObject({ calls: 0, tokens: 0, costUsd: null, models: [] });
          else expect(view).toEqual(usage);
        }
      }
    }
  } finally {
    await f.close();
  }
});
