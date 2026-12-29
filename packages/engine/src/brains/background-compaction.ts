import type { BrainCompactionStatus } from "@dougbot/adapters";
import { CONTEXT_COMPACTION_THRESHOLD, type CompactionState, effectiveWindow } from "./compaction";

/**
 * When to prepare a compacted copy of a session beside it, what makes that copy stale, and when a run may move to it
 * (docs/adr/doug-0253-background-idle-compaction-and-portable-handoff.md). Pure decisions modeled on T3 Code's
 * `BackgroundCompaction.ts` (MIT, see NOTICE): nothing here reads a session, writes one or calls a model.
 *
 * An unknown usage, threshold or size never triggers anything, as in `compaction.ts`: missing is not zero.
 */

/** Preparation starts at this share of the point where the session would compact by itself. */
export const BACKGROUND_COMPACTION_START_RATIO = 0.65;

export interface CompactionUsage {
  /** Context occupancy of the run's last model call, not the sum of its calls. */
  usedTokens: number;
  /** Where the provider compacts by itself, when it says so. */
  autoCompactThreshold?: number | null;
}

/** A preparation registered before it has read what it copies: any change to its session drops it. */
export interface BackgroundCompactionStart {
  phase: "starting";
  /** The thread's root message id, or the channel id for a flat conversation. */
  conversationId: string;
  sessionId: string;
}

/** What a prepared copy was made from, kept to tell whether the session moved on since. */
export interface BackgroundCompactionSource {
  phase: "prepared";
  conversationId: string;
  sessionId: string;
  /** The CLI's own session id, which changes when the provider starts another conversation under the same row. */
  nativeSessionId: string;
  accountId: string | null;
  model: string | null;
  /** The session's context when the copy was started. */
  usedTokensAtCut: number;
}

export interface PreparedBackgroundCompaction extends BackgroundCompactionSource {
  prepared: {
    /** The copy's own size; absent when the provider didn't say. */
    afterTokenCount?: number;
    /** The context at the entry the copy was really cut at, when it is behind `usedTokensAtCut`. */
    tokensAtCut?: number;
  };
}

/** What happened to a conversation or its session since the preparation. */
export type BackgroundCompactionEvent =
  | { type: "run_started"; conversationId: string; sessionId: string | null; model: string | null }
  | { type: "run_interrupted"; sessionId: string }
  | { type: "model_changed"; conversationId: string; model: string | null }
  | { type: "session_changed"; conversationId: string; sessionId: string; nativeSessionId: string | null }
  | { type: "session_ended"; sessionId: string }
  | { type: "compaction"; sessionId: string; status: BrainCompactionStatus }
  | { type: "conversation_reset"; conversationId: string }
  | { type: "conversation_archived"; conversationId: string };

const known = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** Where this session compacts, for a provider that doesn't report its own point. Null while the window is unknown. */
export function sessionCompactionThreshold(
  state: Pick<CompactionState, "contextWindow">,
  explicitAgentLimit?: number | null,
): number | null {
  const window = effectiveWindow(state.contextWindow, explicitAgentLimit);
  return window === null ? null : Math.floor(window * CONTEXT_COMPACTION_THRESHOLD);
}

const thresholdOf = (usage: CompactionUsage | null | undefined, sessionThreshold: number | null | undefined) => {
  const threshold = usage?.autoCompactThreshold ?? sessionThreshold;
  return known(threshold) ? threshold : null;
};

/**
 * Whether the session is close enough to its compaction point to prepare a copy. `retainedTokens` is what a compaction
 * can't remove (the system text, the tools): both sides are measured above it, so a session with a large fixed part
 * doesn't prepare as soon as it starts.
 */
export function shouldPrepareBackgroundCompaction(
  usage: CompactionUsage | null | undefined,
  sessionThreshold?: number | null,
  retainedTokens = 0,
): boolean {
  const threshold = thresholdOf(usage, sessionThreshold);
  if (!usage || !known(usage.usedTokens) || threshold === null) return false;
  const retained = Math.max(0, retainedTokens);
  // Nothing a compaction could free: preparing would repeat after every run.
  if (retained >= threshold) return false;
  return usage.usedTokens - retained >= BACKGROUND_COMPACTION_START_RATIO * (threshold - retained);
}

/** Whether `event` shows the session moved on from what the copy was made from. */
export function invalidatesBackgroundCompaction(
  source: BackgroundCompactionStart | BackgroundCompactionSource,
  event: BackgroundCompactionEvent,
): boolean {
  switch (event.type) {
    // A run on the same session and model only adds to the end, which the copy takes as its tail.
    case "run_started":
      return (
        event.conversationId === source.conversationId &&
        (source.phase === "starting" || event.sessionId !== source.sessionId || event.model !== source.model)
      );
    case "model_changed":
      return (
        event.conversationId === source.conversationId && (source.phase === "starting" || event.model !== source.model)
      );
    case "session_changed":
      return (
        event.conversationId === source.conversationId &&
        (source.phase === "starting" ||
          event.sessionId !== source.sessionId ||
          event.nativeSessionId !== source.nativeSessionId)
      );
    case "run_interrupted":
    case "session_ended":
      return event.sessionId === source.sessionId;
    // One that began may already have rewritten the history. Only "unsupported" says nothing was touched.
    case "compaction":
      return event.sessionId === source.sessionId && event.status !== "unsupported";
    case "conversation_reset":
    case "conversation_archived":
      return event.conversationId === source.conversationId;
  }
}

/** Whether the run about to start is on exactly the session, account and model the copy was made from. */
export function backgroundCompactionMatches(
  source: BackgroundCompactionSource,
  current: Pick<BackgroundCompactionSource, "sessionId" | "nativeSessionId" | "accountId" | "model">,
): boolean {
  return (
    current.sessionId === source.sessionId &&
    current.nativeSessionId === source.nativeSessionId &&
    current.accountId === source.accountId &&
    current.model === source.model
  );
}

/**
 * The context before and after moving to the copy: its own size plus what the session grew since the cut. Null when
 * either size is unknown.
 */
export function backgroundCompactionTokenCounts(
  compaction: PreparedBackgroundCompaction,
  latest: CompactionUsage | null | undefined,
): { beforeTokenCount: number; afterTokenCount: number } | null {
  const { afterTokenCount, tokensAtCut } = compaction.prepared;
  if (afterTokenCount === undefined || !latest) return null;
  // Work in flight puts the cut behind the usage the preparation started with.
  const tail = Math.max(0, latest.usedTokens - (tokensAtCut ?? compaction.usedTokensAtCut));
  return { beforeTokenCount: latest.usedTokens, afterTokenCount: afterTokenCount + tail };
}

export type BackgroundCompactionApplyReason = "compaction_command" | "compaction_due" | "does_not_fit";

/** How a run's message counts here: a bare `/compact`, any other native command (`/compact <focus>` too), or words. */
export function compactionMessageKind(text: string): "compaction" | "other_slash" | "normal" {
  const line = text.trim();
  if (line.toLowerCase() === "/compact") return "compaction";
  // A path is words: a command's name has no other slash.
  return /^\/[a-z][\w:-]*(?:\s|$)/i.test(line) ? "other_slash" : "normal";
}

/**
 * Why the starting run moves to the copy; `does_not_fit` when it never can (the copy is dropped); null to keep it for
 * later. A bare `/compact` takes it. Another native command never does: it is for the session as it is. Words take it
 * only when growing as much as the last run did would pass the compaction point.
 */
export function backgroundCompactionApplyReason(input: {
  compaction: PreparedBackgroundCompaction;
  message: ReturnType<typeof compactionMessageKind>;
  /** Each run's last usage since the session's latest compaction, oldest first. */
  usageByRun: readonly CompactionUsage[];
  sessionThreshold?: number | null;
}): BackgroundCompactionApplyReason | null {
  if (input.message === "other_slash") return null;
  const latest = input.usageByRun.at(-1);
  const threshold = thresholdOf(latest, input.sessionThreshold);
  if (input.compaction.prepared.afterTokenCount !== undefined) {
    const counts = backgroundCompactionTokenCounts(input.compaction, latest);
    if (counts === null || threshold === null) return null;
    if (counts.afterTokenCount >= threshold) return "does_not_fit";
  }
  if (input.message === "compaction") return "compaction_command";
  const previous = input.usageByRun.at(-2);
  if (!latest || !previous || threshold === null) return null;
  const growth = Math.max(0, latest.usedTokens - previous.usedTokens);
  return latest.usedTokens + growth >= threshold ? "compaction_due" : null;
}
