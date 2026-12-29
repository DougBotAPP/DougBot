import { describe, expect, test } from "bun:test";
import {
  API_CACHE_TTL_MS,
  compactionLifecycleEvent,
  createCompactionRuntime,
  LEAD_MS,
  SUBSCRIPTION_CACHE_TTL_MS,
} from "../src";

describe("CompactionRuntime live wiring (ADR doug-0253)", () => {
  test("tracks promptCacheExpiresAt from provider cache_creation split and renews TTL on cache reads", () => {
    const rt = createCompactionRuntime();
    const t0 = new Date("2026-12-29T10:00:00Z");
    const d1 = rt.recordUsage({
      conversationId: "conv-1",
      sessionId: "sess-1",
      nativeSessionId: "native-1",
      accountId: "acc-1",
      model: "claude-sonnet-4-6",
      lastContextTokens: 120_000,
      contextWindow: 200_000,
      usage: {
        cacheWriteTokens: 120_000,
        cacheCreation: { ephemeral_1h_input_tokens: 120_000 },
      },
      now: t0,
    });
    expect(d1.promptCacheExpiresAt?.getTime()).toBe(t0.getTime() + SUBSCRIPTION_CACHE_TTL_MS);
    expect(d1.shouldPrepareBackground).toBe(true); // 120k >= 0.65 * (0.85 * 200k = 170k -> 110.5k)

    // Subsequent cache-only read renews the 1h TTL without needing cache_creation again
    const t1 = new Date(t0.getTime() + 10 * 60_000);
    const d2 = rt.recordUsage({
      conversationId: "conv-1",
      sessionId: "sess-1",
      nativeSessionId: "native-1",
      accountId: "acc-1",
      model: "claude-sonnet-4-6",
      lastContextTokens: 125_000,
      contextWindow: 200_000,
      usage: { cacheReadTokens: 120_000 },
      now: t1,
    });
    expect(d2.promptCacheExpiresAt?.getTime()).toBe(t1.getTime() + SUBSCRIPTION_CACHE_TTL_MS);
    expect(
      rt.hasMatchingPreparation({
        sessionId: "sess-1",
        nativeSessionId: "native-1",
        accountId: "acc-1",
        model: "claude-sonnet-4-6",
      }),
    ).toBe(true);
  });

  test("triggers warm-cache idle compaction only inside the warm lead window and >= 100k tokens", () => {
    const rt = createCompactionRuntime();
    const t0 = new Date("2026-12-29T10:00:00Z");
    rt.recordUsage({
      conversationId: "conv-2",
      sessionId: "sess-2",
      model: "claude-sonnet-4-6",
      lastContextTokens: 130_000,
      contextWindow: 200_000,
      usage: { cacheCreation: { ephemeral_5m_input_tokens: 130_000 } },
      now: t0,
    });
    const expiresAt = t0.getTime() + API_CACHE_TTL_MS;
    const baseInput = {
      sessionId: "sess-2",
      mode: "native" as const,
      autoCompact: true,
      compaction: { lastUsedTokens: 130_000, compactionStoppedReason: null },
      lastRun: { id: "run-1", status: "done", message: "hello", model: "claude-sonnet-4-6" },
      model: "claude-sonnet-4-6",
    };

    // Too early (before lead window)
    expect(rt.shouldCompactWarmIdle({ ...baseInput, nowMs: expiresAt - LEAD_MS - 1_000 })).toBe(false);
    // Inside warm lead window -> triggers compaction before cache goes cold
    expect(rt.shouldCompactWarmIdle({ ...baseInput, nowMs: expiresAt - LEAD_MS + 5_000 })).toBe(true);
    // Cache already expired -> never triggers cold compaction
    expect(rt.shouldCompactWarmIdle({ ...baseInput, nowMs: expiresAt + 1_000 })).toBe(false);
  });

  test("invalidates prepared background compaction on model change, native compaction, or session end", () => {
    const rt = createCompactionRuntime();
    rt.recordUsage({
      conversationId: "conv-3",
      sessionId: "sess-3",
      nativeSessionId: "native-3",
      accountId: "acc-1",
      model: "claude-sonnet-4-6",
      lastContextTokens: 120_000,
      contextWindow: 200_000,
      billing: "subscription",
      usage: { cacheReadTokens: 120_000 },
    });
    expect(
      rt.hasMatchingPreparation({
        sessionId: "sess-3",
        nativeSessionId: "native-3",
        accountId: "acc-1",
        model: "claude-sonnet-4-6",
      }),
    ).toBe(true);

    // Native compaction invalidates prepared state
    expect(rt.recordEvent(compactionLifecycleEvent("sess-3", "completed"))).toBe(true);
    expect(
      rt.hasMatchingPreparation({
        sessionId: "sess-3",
        nativeSessionId: "native-3",
        accountId: "acc-1",
        model: "claude-sonnet-4-6",
      }),
    ).toBe(false);

    // Session end clears promptCacheExpiresAt
    rt.recordEvent({ type: "session_ended", sessionId: "sess-3" });
    expect(rt.promptCacheExpiryOf("sess-3")).toBeNull();
  });
});
