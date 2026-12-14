import { afterEach, describe, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import {
  consultationConversation,
  consultationsForIssue,
  consultationsIn,
  createAgent,
  createChannel,
  createIssue,
  insertMessage,
  openAgentDm,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.machineHub?.stop();
  await f?.close();
});

describe("handoff execution tree: nested delegations, timing, tokens and issue timeline (#640)", () => {
  test("consultationsIn and consultationConversation expose nested hops, duration and per-run token usage", async () => {
    f = await setup();
    const atlas = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      {
        name: "Atlas",
        handle: "atlas",
        role: "Ops",
        instructions: "Ops helper.",
        credentialId: f.credential.id,
      },
      { model: "claude-sonnet-5-5" },
    );
    const iris = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      {
        name: "Iris",
        handle: "iris",
        role: "Metrics",
        instructions: "Metrics helper.",
        credentialId: f.credential.id,
      },
      { model: "claude-sonnet-5-5" },
    );
    const otherChannel = await createChannel(f.db, f.owner.id, f.org.id, { name: "other" });
    const issue = await createIssue({ db: f.db }, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Investigate checkout latency",
      channelId: f.general.id,
    });

    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Check latency",
    });

    const t0 = new Date("2026-12-14T10:00:00.000Z");
    const t1 = new Date("2026-12-14T10:00:15.000Z");
    const t2 = new Date("2026-12-14T10:00:05.000Z");
    const t3 = new Date("2026-12-14T10:00:11.000Z");

    const [rootRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 0,
        issueId: issue.id,
        status: "done",
        startedAt: t0,
        finishedAt: t1,
      })
      .returning();
    if (!rootRun) throw new Error("rootRun missing");

    const dmAB = await openAgentDm(f.db, f.org.id, f.agent.id, atlas.id);
    const dmBC = await openAgentDm(f.db, f.org.id, atlas.id, iris.id);
    const msgAB = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dmAB.id,
      author: { type: "agent", agentId: f.agent.id, runId: rootRun.id, hop: 0 },
      body: "Check DB latency for checkout",
    });
    const [atlasRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: atlas.id,
        channelId: dmAB.id,
        threadRootId: msgAB.id,
        triggerMessageId: msgAB.id,
        trigger: "dm",
        hop: 1,
        status: "done",
        startedAt: t0,
        finishedAt: t1,
      })
      .returning();
    if (!atlasRun) throw new Error("atlasRun missing");

    const msgBC = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dmBC.id,
      author: { type: "agent", agentId: atlas.id, runId: atlasRun.id, hop: 1 },
      body: "Fetch p99 query duration",
    });
    const [irisRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: iris.id,
        channelId: dmBC.id,
        threadRootId: msgBC.id,
        triggerMessageId: msgBC.id,
        trigger: "dm",
        hop: 1,
        status: "done",
        startedAt: t2,
        finishedAt: t3,
      })
      .returning();
    if (!irisRun) throw new Error("irisRun missing");

    const [cAB] = await f.db
      .insert(schema.agentConsultations)
      .values({
        orgId: f.org.id,
        kind: "question",
        askerRunId: rootRun.id,
        askerAgentId: f.agent.id,
        targetAgentId: atlas.id,
        channelId: dmAB.id,
        messageId: msgAB.id,
        targetRunId: atlasRun.id,
        waitId: crypto.randomUUID(),
        chain: [f.agent.id],
        question: "Check DB latency for checkout",
        answer: "p99 is 410ms",
        status: "answered",
        createdAt: t0,
        answeredAt: t1,
        expiresAt: new Date(t0.getTime() + 600_000),
      })
      .returning();
    if (!cAB) throw new Error("cAB missing");

    const [cBC] = await f.db
      .insert(schema.agentConsultations)
      .values({
        orgId: f.org.id,
        kind: "question",
        askerRunId: atlasRun.id,
        askerAgentId: atlas.id,
        targetAgentId: iris.id,
        channelId: dmBC.id,
        messageId: msgBC.id,
        targetRunId: irisRun.id,
        waitId: crypto.randomUUID(),
        chain: [f.agent.id, atlas.id],
        question: "Fetch p99 query duration",
        answer: "410ms on orders table",
        status: "answered",
        createdAt: t2,
        answeredAt: t3,
        expiresAt: new Date(t2.getTime() + 600_000),
      })
      .returning();
    if (!cBC) throw new Error("cBC missing");

    await f.db.insert(schema.usageRecords).values([
      {
        orgId: f.org.id,
        agentId: atlas.id,
        runId: atlasRun.id,
        kind: "agent",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        requestedModel: "claude-sonnet-5-5",
        inputTokens: 900,
        outputTokens: 300,
        costNanoUsd: 15_000_000,
      },
      {
        orgId: f.org.id,
        agentId: iris.id,
        runId: irisRun.id,
        kind: "agent",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        requestedModel: "claude-sonnet-5-5",
        inputTokens: 400,
        outputTokens: 150,
        costNanoUsd: 6_000_000,
      },
    ]);

    const list = await consultationsIn(f.db, f.org.id, f.general.id, { canViewCost: true });
    expect(list).toHaveLength(2);
    const rootNode = list.find((c) => c.id === cAB.id);
    const childNode = list.find((c) => c.id === cBC.id);
    expect(rootNode).toMatchObject({
      parentConsultationId: null,
      depth: 0,
      durationMs: 15_000,
      usage: { tokens: 1200, inputTokens: 900, outputTokens: 300, calls: 1 },
    });
    expect(rootNode?.usage?.costUsd).toBeGreaterThan(0);
    expect(childNode).toMatchObject({
      parentConsultationId: cAB.id,
      depth: 1,
      durationMs: 6_000,
      usage: { tokens: 550, inputTokens: 400, outputTokens: 150, calls: 1 },
    });

    // Cost is hidden when viewer lacks cost permission, while token count stays available.
    const noCostList = await consultationsIn(f.db, f.org.id, f.general.id, { canViewCost: false });
    expect(noCostList.find((c) => c.id === cAB.id)?.usage?.costUsd).toBeNull();
    expect(noCostList.find((c) => c.id === cAB.id)?.usage?.tokens).toBe(1200);

    // Nested hop B → C can be inspected from the root channel, and is rejected from an unrelated channel.
    const nestedTalk = await consultationConversation(f.db, f.org.id, f.general.id, cBC.id, f.owner.id, {
      canViewCost: true,
    });
    expect(nestedTalk?.consultation.id).toBe(cBC.id);
    expect(nestedTalk?.consultation.parentConsultationId).toBe(cAB.id);
    expect(nestedTalk?.consultation.depth).toBe(1);
    expect(nestedTalk?.consultation.durationMs).toBe(6_000);
    expect(nestedTalk?.consultation.usage?.tokens).toBe(550);
    expect(await consultationConversation(f.db, f.org.id, otherChannel.id, cBC.id, f.owner.id)).toBeNull();

    // Issue timeline returns the full delegation tree.
    const issueHandoffs = await consultationsForIssue(f.db, f.org.id, issue.id, { canViewCost: true });
    expect(issueHandoffs.map((c) => c.id).sort()).toEqual([cAB.id, cBC.id].sort());
  });
});
