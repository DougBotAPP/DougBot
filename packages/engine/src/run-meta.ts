import { and, gte, lte, type SQL, schema } from "@dougbot/db";
import type { AgentRun } from "./runs";

const { agentRuns, messages } = schema;

/** An `agent_runs` row without its `transcript` JSONB payload (which can hold megabytes of TOASTed history). */
export type AgentRunMetaRow = Omit<AgentRun, "transcript">;

/**
 * Every column of `agent_runs` except `transcript`. Checked at compile time against `AgentRunMetaRow` so a newly added
 * column cannot be silently omitted and `transcript` cannot creep back in.
 */
export const AGENT_RUN_META_COLUMNS = {
  id: agentRuns.id,
  orgId: agentRuns.orgId,
  agentId: agentRuns.agentId,
  channelId: agentRuns.channelId,
  threadRootId: agentRuns.threadRootId,
  replyInThread: agentRuns.replyInThread,
  triggerMessageId: agentRuns.triggerMessageId,
  trigger: agentRuns.trigger,
  hop: agentRuns.hop,
  stretchId: agentRuns.stretchId,
  status: agentRuns.status,
  error: agentRuns.error,
  replyMessageId: agentRuns.replyMessageId,
  turns: agentRuns.turns,
  pendingMessageIds: agentRuns.pendingMessageIds,
  afterMessageIds: agentRuns.afterMessageIds,
  issueId: agentRuns.issueId,
  browserProfileId: agentRuns.browserProfileId,
  browserProfileOwn: agentRuns.browserProfileOwn,
  browserProfileTurnAt: agentRuns.browserProfileTurnAt,
  heartbeatAt: agentRuns.heartbeatAt,
  workingSince: agentRuns.workingSince,
  waitingMachineId: agentRuns.waitingMachineId,
  brainSessionId: agentRuns.brainSessionId,
  background: agentRuns.background,
  brain: agentRuns.brain,
  workId: agentRuns.workId,
  createdAt: agentRuns.createdAt,
  startedAt: agentRuns.startedAt,
  finishedAt: agentRuns.finishedAt,
  updatedAt: agentRuns.updatedAt,
} satisfies { [K in keyof AgentRunMetaRow]: unknown };

/**
 * Adapts an `AgentRunMetaRow` for callers typed with `AgentRun` that are verified not to read `transcript`.
 */
export const asRunWithNullTranscript = (row: AgentRunMetaRow): AgentRun => ({
  ...row,
  transcript: null,
});

const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Tolerance around UUIDv7 timestamps for `messages.created_at` partition pruning (ADR 0009): covers `PLACE_KEPT_MS`
 * back-placement, clock skew, and short back-dated rows while still pruning monthly partitions down to 1 (or 2 across
 * month boundaries).
 */
export const MESSAGE_ID_BOUND_PAD_MS = 24 * 3600_000;

/** Extracts the embedded Unix ms timestamp from a UUIDv7 string, or null for non-v7 UUIDs. */
export function uuidv7TimestampMs(id: string): number | null {
  if (!UUIDV7_RE.test(id)) return null;
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/**
 * Partition-pruning `created_at` range predicate for `messages` lookups by UUIDv7 id(s).
 * Returns `undefined` if `ids` is empty or any id is not a valid UUIDv7 (safe fallback to an unpruned scan).
 */
export function messagesCreatedAtBound(
  ids: string | readonly string[],
  padMs = MESSAGE_ID_BOUND_PAD_MS,
): SQL | undefined {
  const list = typeof ids === "string" ? [ids] : ids;
  if (list.length === 0) return undefined;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const id of list) {
    const ms = uuidv7TimestampMs(id);
    if (ms === null) return undefined;
    if (ms < min) min = ms;
    if (ms > max) max = ms;
  }
  return and(gte(messages.createdAt, new Date(min - padMs)), lte(messages.createdAt, new Date(max + padMs)));
}
