import { expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { ProviderError, providerCause } from "@dougbot/providers";
import { claimJobs, enqueue, failJob, RETRY_BACKOFF_MS } from "../src/outbox";
import { setup } from "./fixtures";

const start = Date.parse("2026-12-03T23:59:59.321Z");

test("e0259cb3d6, 466b8cd811 masking preserves the kind and exact deadline of every 429", async () => {
  let refusal: ProviderError;
  const platformKey = "test-platform-key";
  const f = await setup({ reply: () => refusal, platform: { resolve: async () => ({ apiKey: platformKey }) } });
  try {
    const request = { orgId: f.org.id, system: "", messages: [], maxTokens: 1 };
    for (const [platform, call] of [
      [false, () => f.gateway.stream({ ...request, agentId: f.agent.id, onDelta: () => {} })],
      [true, () => f.gateway.complete({ ...request, kind: "summary", model: "gemini-3.8-flash" })],
    ] as const) {
      const key = platform ? platformKey : "sk-ant-test-key-1234";
      for (const delay of [undefined, 1, 5001, 37_000, 10_800_001, 86_400_000]) {
        const at = delay === undefined ? undefined : start + delay;
        for (const kind of ["temporary", "daily", "none"]) {
          refusal = new ProviderError(`limit for ${key}`, true, 429, undefined, `retry ${key}`);
          if (kind === "temporary") refusal.retryNotBefore = at;
          if (kind === "daily") refusal.quota = at ? { retryAt: at } : {};
          if (kind === "none") refusal.quota = { none: true };
          const error = await call().catch((e: unknown) => e);
          if (!(error instanceof ProviderError)) throw new Error("Missing masked provider error");
          expect(error).not.toBe(refusal);
          expect(error).toMatchObject({
            status: 429,
            retryable: true,
            platformKey: platform,
            message: "limit for ••••",
            said: "retry ••••",
          });
          expect(providerCause(error)).toBe(kind === "temporary" ? "rate_limit" : "daily_quota");
          expect(error.retryNotBefore).toBe(kind === "temporary" ? at : undefined);
          if (kind === "temporary") expect(error.quota).toBeUndefined();
          if (kind === "daily") expect(error.quota).toEqual(at ? { retryAt: at } : {});
          if (kind === "none") expect(error.quota).toEqual({ none: true });
        }
      }
    }
    expect(await f.db.select().from(schema.usageRecords)).toHaveLength(0);
    expect(await f.db.select().from(schema.budgetReservations)).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 30_000);

test("7236781406 each retry becomes claimable exactly at the later deadline within the queue's bounds", async () => {
  const { db, close } = await createTestDatabase();
  try {
    const cap = Math.max(...RETRY_BACKOFF_MS);
    const claim = (ms: number) => claimJobs(db, { workerId: "test", now: new Date(ms) });
    const boundaries = RETRY_BACKOFF_MS.flatMap((ms) => [ms - 1, ms, ms + 1]);
    for (const delay of [-1, ...boundaries, Number.NaN, Infinity]) {
      let now = start;
      await enqueue(db, {
        orgId: null,
        kind: "test.limit",
        payload: {},
        runAt: new Date(now),
        maxAttempts: RETRY_BACKOFF_MS.length + 1,
      });
      for (const [index, backoff] of RETRY_BACKOFF_MS.entries()) {
        const [job] = await claim(now);
        if (!job) throw new Error(`Missing attempt ${index + 1} at delay ${delay}`);
        expect(job.attempts).toBe(index + 1);
        const error = new ProviderError("limit", true, 429);
        error.retryNotBefore = now + delay;
        expect(await failJob(db, job, error, { retryable: true, now: new Date(now) })).toBe("retry");
        now += Number.isFinite(delay) && delay > backoff ? Math.min(delay, cap) : backoff;
        expect(await claim(now - 1)).toHaveLength(0);
      }
      const [last] = await claim(now);
      if (!last) throw new Error("Missing final attempt");
      expect(
        await failJob(db, last, new ProviderError("limit", true, 429), { retryable: true, now: new Date(now) }),
      ).toBe("failed");
      expect(await claim(now + cap)).toHaveLength(0);
    }
  } finally {
    await close();
  }
}, 30_000);

test("an HTTP 503 honors the service's minimum without shortening normal backoff or changing quota limits", async () => {
  const { db, close } = await createTestDatabase();
  try {
    let now = start;
    const claim = () => claimJobs(db, { workerId: "test", now: new Date(now) });
    for (const [status, deadline, delay] of [
      [503, 14400000, 14400000],
      [503, 30000, 30000],
      [503, 3000, 5000],
      [503, 0, 5000],
      [429, 14400000, 10800000],
    ] as const) {
      await enqueue(db, { orgId: null, kind: "test.service", payload: {}, runAt: new Date(now) });
      const [job] = await claim();
      if (!job) throw Error("missing job");
      const error = new ProviderError("busy", true, status);
      if (deadline) error.retryNotBefore = now + deadline;
      await failJob(db, job, error, { retryable: true, now: new Date(now) });
      now += delay - 1;
      expect(await claim()).toHaveLength(0);
      now++;
      const [retry] = await claim();
      expect(retry?.id).toBe(job.id);
      if (retry) await failJob(db, retry, error, { retryable: false, now: new Date(now) });
    }
  } finally {
    await close();
  }
}, 30_000);
