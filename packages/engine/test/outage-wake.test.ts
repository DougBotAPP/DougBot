import { afterEach, describe, expect, test } from "bun:test";
import { asc, eq, schema } from "@dougbot/db";
import { wakeParkedOnAiChange } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

const STRIPPED_KEYS = [
  "autoModel",
  "failoverTried",
  "customFallbackTried",
  "activeFallbackSlotKey",
  "failedTries",
  "standInRefused",
  "keyStandInRefused",
  "houseStandInRefused",
  "house",
  "fallback",
  "planStandIn",
  "modelSwap",
  "lackedModel",
  "modelStandIn",
] as const;

describe("wakeParkedOnAiChange", () => {
  test("strips stale outage keys in SQL, resets outage metadata, preserves unrelated keys and batches outbox", async () => {
    const fx = await setup();
    f = fx;
    const msgs = await fx.db
      .insert(schema.messages)
      .values(
        Array.from({ length: 4 }, (_, i) => ({
          orgId: fx.org.id,
          channelId: fx.general.id,
          authorType: "person" as const,
          authorUserId: fx.owner.id,
          body: `request ${i}`,
        })),
      )
      .returning({ id: schema.messages.id });

    const [m0, m1, m2, m3] = msgs;
    if (!m0 || !m1 || !m2 || !m3) throw new Error("missing messages");

    const allStripped = Object.fromEntries(STRIPPED_KEYS.map((k) => [k, `val-${k}`]));

    const inserted = await fx.db
      .insert(schema.agentRuns)
      .values([
        // Run 0: outage-parked with waitId, noteId, quota, n=0, plus all 14 stripped keys and preserved keys.
        {
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: m0.id,
          triggerMessageId: m0.id,
          trigger: "mention",
          hop: 1,
          status: "waiting_input",
          transcript: {
            messages: [{ role: "user", content: "keep me" }],
            customKeep: 42,
            ...allStripped,
            outage: { since: 100, n: 0, waitId: "wait-0", noteId: "note-0", quota: { until: "2099-01-01" } },
          },
        },
        // Run 1: outage-parked with n=3, empty noteId (dropped), valid waitId.
        {
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: m1.id,
          triggerMessageId: m1.id,
          trigger: "mention",
          hop: 1,
          status: "waiting_input",
          transcript: {
            messages: [{ role: "user", content: "run 1" }],
            outage: { since: 200, n: 3, waitId: "wait-1", noteId: "" },
          },
        },
        // Run 2: outage without waitId -> skipped.
        {
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: m2.id,
          triggerMessageId: m2.id,
          trigger: "mention",
          hop: 1,
          status: "waiting_input",
          transcript: {
            messages: [{ role: "user", content: "no wait id" }],
            autoModel: "keep-no-waitid",
            outage: { since: 300, n: 1 },
          },
        },
        // Run 3: waitingForBrain set -> not an outage park, untouched.
        {
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: m3.id,
          triggerMessageId: m3.id,
          trigger: "mention",
          hop: 1,
          status: "waiting_input",
          transcript: {
            messages: [{ role: "user", content: "machine wait" }],
            autoModel: "keep-on-untouched",
            waitingForBrain: { kind: "machine" },
            outage: { since: 400, n: 1, waitId: "wait-3" },
          },
        },
      ])
      .returning({ id: schema.agentRuns.id });

    const [r0, r1, r2, r3] = inserted;
    if (!r0 || !r1 || !r2 || !r3) throw new Error("missing runs");

    const before = Date.now();
    const woken = await wakeParkedOnAiChange(fx.db, fx.org.id, [fx.agent.id]);
    const after = Date.now();
    expect(woken.sort()).toEqual([r0.id, r1.id].sort());

    const rows = await fx.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.orgId, fx.org.id))
      .orderBy(asc(schema.agentRuns.id));
    const byId = new Map(rows.map((r) => [r.id, r]));
    const transcriptOf = (id: string) => (byId.get(id)?.transcript ?? {}) as Record<string, unknown>;

    const t0 = transcriptOf(r0.id);
    expect(byId.get(r0.id)?.waitingMachineId).toBeNull();
    expect(t0.messages).toEqual([{ role: "user", content: "keep me" }]);
    expect(t0.customKeep).toBe(42);
    for (const stripped of STRIPPED_KEYS) {
      expect(stripped in t0).toBe(false);
    }
    const out0 = t0.outage as Record<string, unknown>;
    expect(out0.n).toBe(1);
    expect(out0.waitId).toBe("wait-0");
    expect(out0.noteId).toBe("note-0");
    expect("quota" in out0).toBe(false);
    expect(Number(out0.since)).toBeGreaterThanOrEqual(before - 5);
    expect(Number(out0.since)).toBeLessThanOrEqual(after + 5);

    const out1 = transcriptOf(r1.id).outage as Record<string, unknown>;
    expect(out1.n).toBe(3);
    expect(out1.waitId).toBe("wait-1");
    expect("noteId" in out1).toBe(false);

    // Skipped runs keep their transcripts intact.
    expect(transcriptOf(r2.id).autoModel).toBe("keep-no-waitid");
    expect(transcriptOf(r3.id).autoModel).toBe("keep-on-untouched");

    // Outbox jobs enqueued once per woken run, preserving wait id.
    const jobs = await fx.db
      .select({ kind: schema.outbox.kind, payload: schema.outbox.payload })
      .from(schema.outbox)
      .where(eq(schema.outbox.kind, "agent_run.execute"));
    const byRun = new Map(jobs.map((j) => [(j.payload as { runId: string }).runId, j.payload]));
    expect(byRun.get(r0.id)).toEqual({ runId: r0.id, wait: "wait-0" });
    expect(byRun.get(r1.id)).toEqual({ runId: r1.id, wait: "wait-1" });
    expect(byRun.has(r2.id)).toBe(false);
    expect(byRun.has(r3.id)).toBe(false);
  });
});
