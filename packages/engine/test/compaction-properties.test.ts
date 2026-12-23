import { expect, test } from "bun:test";
import {
  type CompactionMode,
  type CompactionState,
  EMPTY_COMPACTION_STATE,
  effectiveWindow,
  onCompactionResult,
  onProviderRetry,
  onUsageObserved,
  planPreTurnCompaction,
} from "../src/brains/compaction";

const modes: CompactionMode[] = ["native", "events", "handoff", "unsupported"];
const windows = [null, 100, 8192, 128000];
const samples = (n: number) => [
  1,
  ...[0.5, 0.7, 0.8, 1].flatMap((p) => [Math.ceil(n * p) - 1, Math.ceil(n * p), Math.ceil(n * p) + 1]),
];

test("a missing usage event cannot consume a compaction reading or change its brake", () => {
  for (const contextWindow of windows)
    for (const limit of windows) {
      const window = effectiveWindow(contextWindow, limit);
      for (const usedTokens of samples(window ?? 100)) {
        let state: CompactionState = {
          ...EMPTY_COMPACTION_STATE,
          contextWindow,
          failedCompactions: 2,
          compactionStoppedReason: "failed",
        };
        for (let n = 1; n <= 3; n++) {
          const direct = onCompactionResult(state, { status: "completed", usedTokens }, limit);
          let late = onCompactionResult(state, { status: "completed" }, limit);
          for (const lastContextTokens of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
            late = onUsageObserved(late.next, { lastContextTokens }, limit, late.awaitingPostCompactionUsage);
            expect(late.awaitingPostCompactionUsage).toBe(true);
            expect(late.notice).toBeUndefined();
          }
          late = onUsageObserved(late.next, { lastContextTokens: usedTokens }, limit, late.awaitingPostCompactionUsage);
          expect(late).toEqual(direct);
          const high = window !== null && usedTokens * 10 >= window * 7;
          expect(direct.next.compactionStoppedReason).toBe(high && n >= 2 ? "ineffective" : null);
          expect(!!direct.notice).toBe(high && n === 2);
          expect(
            onUsageObserved(late.next, { lastContextTokens: usedTokens }, limit, late.awaitingPostCompactionUsage)
              .notice,
          ).toBeUndefined();
          state = direct.next;
        }
      }
    }
});

test("only a positive token window can schedule automatic compaction, and one retry notice per turn", () => {
  for (const missing of [null, undefined, -1, 0, 0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(effectiveWindow(missing, missing)).toBeNull();
    expect(effectiveWindow(100, missing)).toBe(100);
  }
  for (const mode of modes)
    for (const contextWindow of windows)
      for (const lastUsedTokens of samples(contextWindow ?? 100)) {
        const state = { ...EMPTY_COMPACTION_STATE, contextWindow, lastUsedTokens };
        const canSchedule = (mode === "events" || mode === "handoff") && contextWindow !== null;
        for (const chars of [0, 1, 4, 5, 21, 1600, 1640]) {
          const plan = planPreTurnCompaction(state, mode, " ".repeat(chars));
          const input = Math.ceil(chars / 4);
          // A turn of a twentieth of the window or more compacts in place earlier (72%), never by a new session.
          const bulky = mode === "events" && input * 20 >= (contextWindow ?? 0);
          const percent = bulky ? 72 : 80;
          const eligible = canSchedule && (lastUsedTokens + input) * 100 >= percent * (contextWindow ?? 0);
          expect(plan.action).toBe(eligible ? (mode === "handoff" ? "rotate_handoff" : "compact_first") : "none");
        }
        let notified = false;
        for (let i = 1; i <= 5; i++) {
          const retry = onProviderRetry(state, i, mode, null, notified);
          expect(retry.notify).toBe(i === 3);
          expect(retry.next.compactionPending).toBe(
            i === 3 && canSchedule && lastUsedTokens * 2 >= (contextWindow ?? 0),
          );
          notified ||= retry.notify;
        }
      }
});
