import { describe, expect, test } from "bun:test";
import {
  API_CACHE_TTL_MS,
  EMPTY_COMPACTION_STATE,
  IDLE_COMPACTION_MIN_TOKENS,
  type IdleSession,
  idleCompactionWindow,
  isPromptCacheWarm,
  LEAD_MS,
  promptCacheExpiry,
  promptCacheTtlMs,
  SUBSCRIPTION_CACHE_TTL_MS,
} from "../src";

/**
 * Compacting an idle session just before its prompt cache expires
 * (docs/adr/doug-0253-background-idle-compaction-and-portable-handoff.md).
 */

const now = Date.parse("2026-01-10T12:00:00Z");
const expiresAt = new Date(now + 30 * 60_000);
const idle: IdleSession = {
  mode: "native",
  autoCompact: true,
  compaction: { ...EMPTY_COMPACTION_STATE, lastUsedTokens: 150_000 },
  promptCacheExpiresAt: expiresAt,
  lastRun: { id: "run-1", status: "done", message: "ship it", model: "model-1" },
  model: "model-1",
  activeRuns: 0,
  pendingRequests: 0,
  backgroundTasks: 0,
};
const lastRun = idle.lastRun as NonNullable<IdleSession["lastRun"]>;

describe("prompt cache lifetime", () => {
  test("the provider's own split decides, over how the session is paid", () => {
    expect(promptCacheTtlMs({ cacheCreation: { ephemeral_1h_input_tokens: 10 } }, { billing: "api" })).toBe(
      SUBSCRIPTION_CACHE_TTL_MS,
    );
    expect(promptCacheTtlMs({ cacheCreation: { ephemeral_5m_input_tokens: 10 } }, { billing: "subscription" })).toBe(
      API_CACHE_TTL_MS,
    );
    expect(SUBSCRIPTION_CACHE_TTL_MS).toBe(3_600_000);
    expect(API_CACHE_TTL_MS).toBe(300_000);
  });

  test("a call served from cache renews the lifetime before it; without one it stays unknown", () => {
    const read = {
      cacheReadTokens: 90_000,
      cacheCreation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
    };
    expect(promptCacheTtlMs(read, { previousTtlMs: SUBSCRIPTION_CACHE_TTL_MS })).toBe(SUBSCRIPTION_CACHE_TTL_MS);
    expect(promptCacheTtlMs(read, { billing: "subscription" })).toBeNull();
  });

  test("billing decides only for a provider that sends no split, and no cache use means no expiry", () => {
    expect(promptCacheTtlMs({ cacheWriteTokens: 5 }, { billing: "subscription" })).toBe(SUBSCRIPTION_CACHE_TTL_MS);
    expect(promptCacheTtlMs({ cacheReadTokens: 5 }, { billing: "api" })).toBe(API_CACHE_TTL_MS);
    expect(promptCacheTtlMs({ cacheReadTokens: 5 })).toBeNull();
    expect(promptCacheTtlMs({}, { billing: "subscription", previousTtlMs: API_CACHE_TTL_MS })).toBeNull();
    expect(promptCacheTtlMs({ cacheReadTokens: Number.NaN }, { billing: "api" })).toBeNull();
  });

  test("the expiry counts from when the call was sent, and is warm until that instant", () => {
    const end = promptCacheExpiry(new Date(now), API_CACHE_TTL_MS);
    expect(end?.getTime()).toBe(now + 300_000);
    expect(promptCacheExpiry(new Date(now), null)).toBeNull();
    expect(isPromptCacheWarm(end, now + 299_999)).toBe(true);
    expect(isPromptCacheWarm(end, now + 300_000)).toBe(false);
    for (const missing of [null, undefined, new Date(Number.NaN)]) expect(isPromptCacheWarm(missing, now)).toBe(false);
  });
});

describe("idleCompactionWindow", () => {
  test("opens two minutes before the cache expires and closes with it", () => {
    expect(LEAD_MS).toBe(120_000);
    expect(idleCompactionWindow(idle, now)).toEqual({
      runId: "run-1",
      startMs: expiresAt.getTime() - LEAD_MS,
      endMs: expiresAt.getTime(),
    });
    // Found late, it is already open; once cold it is gone.
    const late = idleCompactionWindow(idle, expiresAt.getTime() - 30_000);
    expect(late?.startMs).toBeLessThan(expiresAt.getTime() - 30_000);
    expect(idleCompactionWindow(idle, expiresAt.getTime())).toBeNull();
  });

  test("only a large context is worth it", () => {
    const withTokens = (lastUsedTokens: number | null) =>
      idleCompactionWindow({ ...idle, compaction: { ...idle.compaction, lastUsedTokens } }, now);
    expect(IDLE_COMPACTION_MIN_TOKENS).toBe(100_000);
    expect(withTokens(99_999)).toBeNull();
    expect(withTokens(100_000)).not.toBeNull();
    expect(withTokens(null)).toBeNull();
  });

  const refusals: [string, Partial<IdleSession>][] = [
    ["a run queued or working", { activeRuns: 1 }],
    ["an approval or question waiting on a person", { pendingRequests: 1 }],
    ["a background task alive in the CLI", { backgroundTasks: 1 }],
    ["no run yet", { lastRun: null }],
    ["a last run still open", { lastRun: { ...lastRun, status: "running" } }],
    ["a last run waiting for approval", { lastRun: { ...lastRun, status: "waiting_approval" } }],
    ["a last run that failed", { lastRun: { ...lastRun, status: "error" } }],
    ["a last turn that was a compaction", { lastRun: { ...lastRun, message: "/compact" } }],
    ["a last run that only compacted", { lastRun: { ...lastRun, compactedOnly: true } }],
    ["another model since, whose cache is cold", { model: "model-2" }],
    ["an unknown cache expiry", { promptCacheExpiresAt: null }],
    ["automatic compaction switched off", { autoCompact: false }],
    [
      "a brake that paused compaction",
      { compaction: { lastUsedTokens: 150_000, compactionStoppedReason: "ineffective" } },
    ],
    ["a provider that hands off instead", { mode: "handoff" }],
    ["a provider that can't compact", { mode: "unsupported" }],
    ["a closed conversation", { closed: true }],
  ];
  for (const [name, change] of refusals)
    test(`never with ${name}`, () => {
      expect(idleCompactionWindow({ ...idle, ...change }, now)).toBeNull();
    });
});
