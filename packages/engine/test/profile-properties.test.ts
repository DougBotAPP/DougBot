import { expect, test } from "bun:test";
import { countQueries, schema, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { ProviderError } from "@dougbot/providers";
import {
  clearProviderFailures,
  drainOutbox,
  forgetSpentModels,
  openPersonAgentDm,
  postPersonMessage,
  type StageTiming,
} from "../src";
import { wakeParkedOnAiChange } from "../src/outage-wake";
import { createProfiler } from "../src/profile";
import { setup } from "./fixtures";

// d73e620902, 4f349aa22b: the SQL belongs to its part even when the last statement rejects.
test("parallel and nested parts keep each statement exactly once per ancestor through rejection", async () => {
  const { db, close } = await createTestDatabase();
  try {
    for (const fanout of [1, 2, 5])
      for (const mask of [0, 1, 2, 3]) {
        const {
          queries,
          result: { prof, errors },
        } = await countQueries(async () => {
          const prof = createProfiler();
          const errors: unknown[] = [];
          await prof.time("parent", async () => {
            const result = await Promise.allSettled(
              Array.from({ length: fanout }, (_, i) =>
                prof.time(`child${i}`, async () => {
                  for (let n = 0; n < i; n++) await db.execute(sql`select 1`);
                  if (mask & (1 << (i % 2))) {
                    try {
                      await db.execute(sql`select 1/0`);
                    } catch (error) {
                      errors[i] = error;
                      throw error;
                    }
                    throw new Error("expected division to fail");
                  }
                  await db.execute(sql`select 1`);
                  return i;
                }),
              ),
            );
            for (const [i, outcome] of result.entries()) {
              if (mask & (1 << (i % 2))) {
                expect(outcome.status).toBe("rejected");
                if (outcome.status === "rejected") expect(outcome.reason).toBe(errors[i]);
              } else expect(outcome).toEqual({ status: "fulfilled", value: i });
            }
          });
          prof.mark("end");
          return { prof, errors };
        });
        const expected = (fanout * (fanout + 1)) / 2;
        expect(queries).toBe(expected);
        expect(prof.total().queries).toBe(expected);
        expect(prof.parts).toHaveLength(fanout + 1);
        expect(prof.parts.at(-1)?.queries).toBe(expected);
        for (let i = 0; i < fanout; i++) {
          if (mask & (1 << (i % 2))) expect(errors[i]).toBeInstanceOf(Error);
          expect(prof.parts.find((p) => p.stage === `child${i}`)?.queries).toBe(i + 1);
        }
      }
  } finally {
    await close();
  }
}, 30000);

// dc13ff69eb, f35b149a62: a failed turn and the answer after a wake both belong to the run.
test("the profile includes each failed attempt once across quota and outage wakes", async () => {
  for (const daily of [true, false]) {
    let down = true;
    const f = await setup({
      reply: () => {
        if (!down) return { chunks: ["ok"] };
        const error = new ProviderError("temporarily unavailable", true, daily ? 429 : 503);
        if (daily) error.quota = { retryAt: Date.now() + 3600_000 };
        return error;
      },
    });
    try {
      const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
      await postPersonMessage(f, f.owner.id, f.org.id, dm.id, { body: "Pode responder?" });
      const run = async () => (await f.db.select().from(schema.agentRuns))[0];
      const stages = async () => {
        const current = await run();
        return ((current?.profiles ?? current?.transcript?.profiles ?? []) as { stages: StageTiming[] }[]).flatMap(
          (p) => p.stages,
        );
      };
      for (let i = 0; i < 6; i++) {
        await drainOutbox(f.db, f.handlers);
        if ((await run())?.status === "waiting_input") break;
        await f.db.execute(
          sql`update outbox set next_attempt_at = to_timestamp(0) where status='pending' and kind='agent_run.execute'`,
        );
      }
      expect((await run())?.status).toBe("waiting_input");
      const calls = f.provider.calls.length;
      expect(calls).toBeGreaterThan(0);
      const failed = (await stages()).filter((s) => s.stage === "model_failed#1");
      expect(failed).toHaveLength(calls);
      for (const { queries } of failed) expect(queries).toBeGreaterThan(0);
      expect((await run())?.turns).toBe(0);
      down = false;
      await wakeParkedOnAiChange(f.db, f.org.id);
      await drainOutbox(f.db, f.handlers);
      expect((await run())?.status).toBe("done");
      expect((await stages()).filter((s) => s.stage === "model_failed#1")).toEqual(failed);
      const succeeded = (await stages()).filter((s) => s.stage === "model#1");
      expect(succeeded).toHaveLength(1);
      for (const { ms, attemptMs } of [...failed, ...succeeded]) {
        expect(attemptMs).toBeGreaterThanOrEqual(0);
        expect(attemptMs).toBeLessThanOrEqual(ms);
      }
      expect((await stages()).filter((s) => s.attemptMs !== undefined)).toHaveLength(calls + 1);
      expect((await run())?.turns).toBe(1);
    } finally {
      clearProviderFailures();
      forgetSpentModels();
      await f.close();
    }
  }
}, 30000);
