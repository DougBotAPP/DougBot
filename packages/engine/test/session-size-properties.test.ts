import { afterEach, expect, test } from "bun:test";
import { countQueries, schema } from "@dougbot/db";
import { conversationResumes, routineResumes, sessionSize } from "../src/brains/select";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const id = () => crypto.randomUUID();

test("0bc156521d — only the latest run after its last rotation into the session counts toward the caps", async () => {
  const { org, agent, general, db } = await setup();
  const orgId = org.id,
    agentId = agent.id,
    channelId = general.id;
  const samples = [null, 0, 1, 59999, 60000, 79999, 80000, 130000];
  const cases = samples.flatMap((budget) =>
    samples.map((size) => ({ budget, size, session: id(), runId: id(), older: id() })),
  );
  await db.insert(schema.brainSessions).values(
    cases.map((c) => ({
      id: c.session,
      orgId,
      agentId,
      channelId,
      provider: "claude_code",
      lastUsedTokens: c.budget,
    })),
  );
  await db.insert(schema.agentRuns).values(
    cases.flatMap((c) =>
      [c.older, c.runId].map((run, i) => ({
        id: run,
        orgId,
        agentId,
        channelId,
        threadRootId: id(),
        triggerMessageId: id(),
        trigger: "mention" as const,
        hop: 0,
        brainSessionId: c.session,
        createdAt: new Date(1800000000000 + i),
      })),
    ),
  );
  await db.insert(schema.agentRunSteps).values(
    cases.flatMap(({ older, runId, session, size }) => {
      const call = (seq: number, maxContext: number | null) => ({
        orgId,
        runId,
        seq,
        kind: "model_call" as const,
        data: { maxContext },
      });
      const rotate = (seq: number, to: string) => ({
        orgId,
        runId,
        seq,
        kind: "context" as const,
        data: { stageSessionRotated: { to } },
      });
      return [
        { ...call(1, 270000), runId: older },
        rotate(2, session),
        call(3, 240000),
        rotate(4, session),
        call(5, size),
        rotate(6, "other"),
        call(7, size && Math.floor(size / 2)),
      ];
    }),
  );
  for (const c of cases) {
    const expected = Math.max(c.size ?? 0, c.budget ?? 0) || null;
    const { result, queries } = await countQueries(() => sessionSize(db, orgId, agentId, c.session));
    expect(queries).toBe(1);
    expect(result).toBe(expected);
    expect(routineResumes(result)).toBe(expected !== null && expected < 60000);
    expect(conversationResumes(result)).toBe(expected === null || expected < 80000);
  }
});

test("a budget belongs to its agent and workspace as well as its session", async () => {
  const { org, agent, general, db } = await setup();
  const session = id();
  await db.insert(schema.brainSessions).values({
    id: session,
    orgId: org.id,
    agentId: agent.id,
    channelId: general.id,
    provider: "codex",
    lastUsedTokens: 90000,
  });
  for (const orgId of [org.id, id()])
    for (const agentId of [agent.id, id()])
      expect(await sessionSize(db, orgId, agentId, session)).toBe(
        orgId === org.id && agentId === agent.id ? 90000 : null,
      );
});

test("runs with identical timestamps use the greatest UUID, independent of insertion order", async () => {
  const { org, agent, general, db } = await setup();
  const orgId = org.id,
    agentId = agent.id,
    channelId = general.id;
  for (const reverse of [false, true]) {
    const session = id();
    const ids = [id(), id()].sort();
    const rows = ids.map((runId) => ({
      id: runId,
      orgId,
      agentId,
      channelId,
      threadRootId: id(),
      triggerMessageId: id(),
      trigger: "mention" as const,
      hop: 0,
      brainSessionId: session,
      createdAt: new Date(1800000000000),
    }));
    await db.insert(schema.agentRuns).values(reverse ? rows.reverse() : rows);
    await db
      .insert(schema.agentRunSteps)
      .values(
        ids.map((runId, i) => ({ runId, orgId, seq: 1, kind: "model_call" as const, data: { maxContext: 100 + i } })),
      );
    expect(await sessionSize(db, orgId, agentId, session)).toBe(101);
  }
});
