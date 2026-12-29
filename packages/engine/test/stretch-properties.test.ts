import { afterEach, expect, test } from "bun:test";
import { eq, inArray, schema } from "@dougbot/db";
import {
  continueStretch,
  crowdedAgents,
  getMessage,
  insertMessage,
  postStretchCard,
  requireChannelAccess,
  stretchCardOf,
  stretchStop,
} from "../src";
import { agentInGeneral } from "./autonomy-fixtures";
import { setupEach } from "./fixtures";
import { pairMachine, RUNNER } from "./machine-fixtures";

const setup = setupEach(afterEach);
const id = () => crypto.randomUUID();

test("0efd5f429c: queue pressure never changes a stretch's run limit and redelivery never counts twice", async () => {
  const f = await setup();
  const { db, org, agent, owner, general } = f;
  const { machineId } = await pairMachine({ db, pubsub: f.pubsub }, owner.id, org.id, RUNNER);
  await db.update(schema.agents).set({ machineId }).where(eq(schema.agents.id, agent.id));
  function run(stretchId: string, hop: number) {
    const triggerMessageId = id();
    return {
      id: id(),
      triggerMessageId,
      threadRootId: triggerMessageId,
      orgId: org.id,
      channelId: general.id,
      agentId: agent.id,
      stretchId,
      hop,
      status: "done" as const,
      trigger: "mention" as const,
    };
  }
  for (const busy of [false, true]) {
    if (busy)
      await db.insert(schema.agentRuns).values({
        ...run(id(), 2),
        status: "waiting_input",
        waitingMachineId: machineId,
        transcript: { waitingForBrain: { kind: "claude_code", machineId, code: "busy", waitId: id() } },
      });
    expect((await crowdedAgents(db, org.id, [agent.id])).has(agent.id)).toBe(busy);
    for (const kind of ["agent", "routine", "person"]) {
      const stretchId = id(),
        limit = kind === "person" ? 50 : 10;
      await db.insert(schema.messages).values({
        id: stretchId,
        orgId: org.id,
        channelId: general.id,
        body: "start",
        ...(kind === "agent"
          ? { authorType: "agent" as const, authorAgentId: agent.id }
          : { authorType: "person" as const, authorUserId: owner.id }),
        meta: kind === "routine" ? { routineBrief: {} } : {},
      });
      const first = run(stretchId, 1);
      await db.insert(schema.agentRuns).values(first);
      let previous = 0;
      for (const count of [0, 4, 5, 6, 9, 10, 11, 49, 50, 51]) {
        if (count > previous)
          await db
            .insert(schema.agentRuns)
            .values(Array.from({ length: count - previous }, (_, i) => run(stretchId, 2 + (i % 4))));
        previous = count;
        expect(await stretchStop(db, org.id, stretchId, agent.id)).toEqual(
          count >= limit ? { reason: "runs", limit } : null,
        );
        expect(await stretchStop(db, org.id, stretchId, agent.id, first.triggerMessageId)).toBeNull();
      }
    }
  }
});

for (const count of [1, 2, 5])
  test(`4c0ba45982: concurrent clicks on a stale card resume all ${count} current holds once in one fresh stretch`, async () => {
    const f = await setup();
    const { db, org, general, agent, owner } = f;
    const { membership } = await requireChannelAccess(db, owner.id, org.id, general.id);
    const stretchId = id();
    const add = async (i: number) => {
      const target = await agentInGeneral(f, `Reader${i}`, `reader${i}`);
      const m = await insertMessage(db, {
        orgId: org.id,
        channelId: general.id,
        author: { type: "agent", agentId: agent.id, runId: null, hop: 6, stretchId },
        body: "go",
      });
      const card = await postStretchCard({ db }, org.id, {
        stretchId,
        channelId: general.id,
        threadId: null,
        authorAgentId: agent.id,
        runId: null,
        hop: 6,
        agentId: target.id,
        messageId: m.id,
        trigger: "mention",
        stop: { reason: "runs", limit: 50 },
      });
      if (!card) throw Error("missing card");
      return { card, agentId: target.id, messageId: m.id };
    };
    const first = await add(0);
    const stale = stretchCardOf(first.card.meta);
    if (!stale) throw Error("missing action");
    const held = [first];
    for (let i = 1; i < count; i++) held.push(await add(i));
    expect(held.every((h) => h.card.id === first.card.id)).toBe(true);
    const results = await Promise.all(
      [0, 1].map(() => continueStretch({ db }, owner.id, membership, first.card, stale)),
    );
    expect(results.map((r) => r.runs.length).sort()).toEqual([0, count]);
    const runs = await db
      .select()
      .from(schema.agentRuns)
      .where(
        inArray(
          schema.agentRuns.id,
          results.flatMap((r) => r.runs.map((s) => s.runId)),
        ),
      );
    expect(new Set(runs.map((r) => r.stretchId)).size).toBe(1);
    for (const h of held) {
      const wake = runs.find((r) => r.agentId === h.agentId);
      expect(wake).toMatchObject({ hop: 1, triggerMessageId: h.messageId });
      expect(wake?.stretchId).toBeTruthy();
      expect(wake?.stretchId).not.toBe(stretchId);
    }
    const done = stretchCardOf((await getMessage(db, org.id, first.card.id))?.meta);
    expect(done?.state).toBe("continued");
    expect(done?.held.length).toBe(count);
  });
