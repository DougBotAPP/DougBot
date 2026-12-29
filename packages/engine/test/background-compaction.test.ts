import { describe, expect, test } from "bun:test";
import {
  BACKGROUND_COMPACTION_START_RATIO,
  type BackgroundCompactionEvent,
  type BackgroundCompactionSource,
  type BackgroundCompactionStart,
  backgroundCompactionApplyReason,
  backgroundCompactionMatches,
  backgroundCompactionTokenCounts,
  compactionMessageKind,
  invalidatesBackgroundCompaction,
  type PreparedBackgroundCompaction,
  sessionCompactionThreshold,
  shouldPrepareBackgroundCompaction,
} from "../src";

/**
 * When a compacted copy is prepared beside a session, dropped, and taken
 * (docs/adr/doug-0253-background-idle-compaction-and-portable-handoff.md).
 */

const source: BackgroundCompactionSource = {
  phase: "prepared",
  conversationId: "thread-1",
  sessionId: "session-1",
  nativeSessionId: "native-1",
  accountId: "account-1",
  model: "model-1",
  usedTokensAtCut: 120_000,
};
const starting: BackgroundCompactionStart = {
  phase: "starting",
  conversationId: "thread-1",
  sessionId: "session-1",
};
const ready = (prepared: PreparedBackgroundCompaction["prepared"]): PreparedBackgroundCompaction => ({
  ...source,
  prepared,
});

describe("shouldPrepareBackgroundCompaction", () => {
  test("starts at 65% of the session's own compaction point, which is 80% of its window", () => {
    expect(BACKGROUND_COMPACTION_START_RATIO).toBe(0.65);
    const threshold = sessionCompactionThreshold({ contextWindow: 200_000 });
    expect(threshold).toBe(160_000);
    expect(shouldPrepareBackgroundCompaction({ usedTokens: 103_999 }, threshold)).toBe(false);
    expect(shouldPrepareBackgroundCompaction({ usedTokens: 104_000 }, threshold)).toBe(true);
  });

  test("an agent's lower context limit moves the point, and the provider's own one wins over ours", () => {
    expect(sessionCompactionThreshold({ contextWindow: 200_000 }, 100_000)).toBe(80_000);
    expect(sessionCompactionThreshold({ contextWindow: null })).toBeNull();
    expect(shouldPrepareBackgroundCompaction({ usedTokens: 60_000, autoCompactThreshold: 90_000 }, 160_000)).toBe(true);
    expect(shouldPrepareBackgroundCompaction({ usedTokens: 110_000, autoCompactThreshold: 180_000 }, 160_000)).toBe(
      false,
    );
  });

  test("measures above what a compaction can't remove, and never prepares when nothing could be freed", () => {
    // (used - 40k) must reach 65% of (160k - 40k) = 78k.
    expect(shouldPrepareBackgroundCompaction({ usedTokens: 117_999 }, 160_000, 40_000)).toBe(false);
    expect(shouldPrepareBackgroundCompaction({ usedTokens: 118_000 }, 160_000, 40_000)).toBe(true);
    expect(shouldPrepareBackgroundCompaction({ usedTokens: 159_000 }, 160_000, 160_000)).toBe(false);
    expect(shouldPrepareBackgroundCompaction({ usedTokens: 104_000 }, 160_000, -5)).toBe(true);
  });

  test("an unknown reading is not zero and prepares nothing", () => {
    for (const usedTokens of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(shouldPrepareBackgroundCompaction({ usedTokens }, 160_000)).toBe(false);
    for (const usage of [null, undefined]) expect(shouldPrepareBackgroundCompaction(usage, 160_000)).toBe(false);
    for (const threshold of [null, undefined, 0, Number.NaN])
      expect(shouldPrepareBackgroundCompaction({ usedTokens: 150_000 }, threshold)).toBe(false);
  });
});

describe("invalidatesBackgroundCompaction", () => {
  const same = { conversationId: "thread-1", sessionId: "session-1", model: "model-1" };
  const cases: [string, BackgroundCompactionEvent, prepared: boolean, starting: boolean][] = [
    ["a run on the same session and model", { type: "run_started", ...same }, false, true],
    ["a run on another session", { type: "run_started", ...same, sessionId: "session-2" }, true, true],
    ["a run without a session", { type: "run_started", ...same, sessionId: null }, true, true],
    ["a run on another model", { type: "run_started", ...same, model: "model-2" }, true, true],
    ["a run elsewhere", { type: "run_started", ...same, conversationId: "thread-2" }, false, false],
    ["a model change", { type: "model_changed", conversationId: "thread-1", model: "model-2" }, true, true],
    ["the same model again", { type: "model_changed", conversationId: "thread-1", model: "model-1" }, false, true],
    ["an interrupt", { type: "run_interrupted", sessionId: "session-1" }, true, true],
    ["another session's interrupt", { type: "run_interrupted", sessionId: "session-2" }, false, false],
    ["the session's end", { type: "session_ended", sessionId: "session-1" }, true, true],
    [
      "another native session under the same row",
      { type: "session_changed", conversationId: "thread-1", sessionId: "session-1", nativeSessionId: "native-2" },
      true,
      true,
    ],
    [
      "the same native session",
      { type: "session_changed", conversationId: "thread-1", sessionId: "session-1", nativeSessionId: "native-1" },
      false,
      true,
    ],
    ["a manual reset", { type: "conversation_reset", conversationId: "thread-1" }, true, true],
    ["another conversation's reset", { type: "conversation_reset", conversationId: "thread-2" }, false, false],
    ["an archive", { type: "conversation_archived", conversationId: "thread-1" }, true, true],
  ];
  for (const [name, event, prepared, begun] of cases)
    test(name, () => {
      expect(invalidatesBackgroundCompaction(source, event)).toBe(prepared);
      expect(invalidatesBackgroundCompaction(starting, event)).toBe(begun);
    });

  test("a native compaction drops it, finished or not, and only an unsupported one leaves it", () => {
    for (const status of ["started", "completed", "failed"] as const)
      expect(invalidatesBackgroundCompaction(source, { type: "compaction", sessionId: "session-1", status })).toBe(
        true,
      );
    expect(
      invalidatesBackgroundCompaction(source, { type: "compaction", sessionId: "session-1", status: "unsupported" }),
    ).toBe(false);
    expect(
      invalidatesBackgroundCompaction(source, { type: "compaction", sessionId: "session-2", status: "completed" }),
    ).toBe(false);
  });

  test("the copy is only for the session, account and model it was made from", () => {
    expect(backgroundCompactionMatches(source, source)).toBe(true);
    for (const change of [
      { sessionId: "x" },
      { nativeSessionId: "x" },
      { accountId: "x" },
      { accountId: null },
      { model: null },
    ])
      expect(backgroundCompactionMatches(source, { ...source, ...change })).toBe(false);
  });
});

describe("backgroundCompactionApplyReason", () => {
  const threshold = 160_000;
  const decide = (
    message: "compaction" | "other_slash" | "normal",
    used: number[],
    prepared: PreparedBackgroundCompaction["prepared"] = { afterTokenCount: 20_000 },
    sessionThreshold: number | null = threshold,
  ) =>
    backgroundCompactionApplyReason({
      compaction: ready(prepared),
      message,
      usageByRun: used.map((usedTokens) => ({ usedTokens })),
      sessionThreshold,
    });

  test("the copy's size grows with what the session did since the cut", () => {
    const counts = (prepared: PreparedBackgroundCompaction["prepared"], usedTokens: number) =>
      backgroundCompactionTokenCounts(ready(prepared), { usedTokens });
    expect(counts({ afterTokenCount: 20_000 }, 135_000)).toEqual({
      beforeTokenCount: 135_000,
      afterTokenCount: 35_000,
    });
    // Cut behind the usage it started with: the tail is longer.
    expect(counts({ afterTokenCount: 20_000, tokensAtCut: 100_000 }, 135_000)?.afterTokenCount).toBe(55_000);
    // A reading below the cut is no negative tail.
    expect(counts({ afterTokenCount: 20_000 }, 90_000)?.afterTokenCount).toBe(20_000);
    expect(counts({}, 135_000)).toBeNull();
    expect(backgroundCompactionTokenCounts(ready({ afterTokenCount: 1 }), null)).toBeNull();
  });

  test("words take it only when growing like the last run would reach the compaction point", () => {
    expect(decide("normal", [130_000, 144_999])).toBeNull();
    expect(decide("normal", [130_000, 145_000])).toBe("compaction_due");
    // One run says nothing of how fast it grows; a shrinking one doesn't grow.
    expect(decide("normal", [150_000])).toBeNull();
    expect(decide("normal", [155_000, 150_000])).toBeNull();
    expect(decide("normal", [150_000, 160_000])).toBe("compaction_due");
  });

  test("a bare /compact takes it at any size, and any other native command never does", () => {
    expect(decide("compaction", [121_000])).toBe("compaction_command");
    expect(decide("other_slash", [150_000, 159_000])).toBeNull();
    expect(compactionMessageKind("  /COMPACT ")).toBe("compaction");
    expect(compactionMessageKind("/compact keep the schema")).toBe("other_slash");
    expect(compactionMessageKind("/review")).toBe("other_slash");
    expect(compactionMessageKind("/home/me/file.ts is broken")).toBe("normal");
    expect(compactionMessageKind("use /compact later")).toBe("normal");
  });

  test("a copy that would itself be over the point is dropped, whatever was asked", () => {
    for (const message of ["normal", "compaction"] as const)
      expect(decide(message, [150_000, 158_000], { afterTokenCount: 122_000 })).toBe("does_not_fit");
  });

  test("an unknown threshold or usage keeps the copy for later; an unknown copy size still applies when due", () => {
    expect(decide("normal", [150_000, 159_000], { afterTokenCount: 20_000 }, null)).toBeNull();
    expect(decide("compaction", [], { afterTokenCount: 20_000 })).toBeNull();
    expect(decide("normal", [150_000, 159_000], {})).toBe("compaction_due");
    expect(decide("compaction", [], {})).toBe("compaction_command");
  });
});
