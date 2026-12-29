import {
  type BrainCompactionStatus,
  type BrainCompactionTrigger,
  SESSION_COMPACTION_PROTOCOL,
} from "@dougbot/adapters";
import { and, desc, type Executor, eq, schema, sql } from "@dougbot/db";
import type { BrainKind } from "./types";

/**
 * Pre-turn context compaction state machine, safety brakes and `brain_sessions` persistence
 * (docs/adr/doug-0093-stable-cli-session.md).
 *
 * Rules:
 * - Missing usage is `null`, never coerced to `0`.
 * - Unknown context window is `null`, never guessed to a fixed ceiling.
 * - Pre-turn trigger: `lastUsedTokens + ceil(inputChars / 4) >= 0.8 * window` (or `compactionPending` from retries),
 *   with a 72% threshold in events mode for input at least 5% of the window,
 *   guarded by minimum growth `max(1024, floor(window * 0.05))` since the last compaction.
 * - Brakes: 2 consecutive compactions leaving >= 70% pause auto-compaction (`context_compaction_ineffective`, resets
 *   below 70%); 2 consecutive failures/timeouts pause auto-compaction (`context_compaction_stopped`, resets on
 *   successful compaction or occupancy < 80%).
 * - Provider retries: on the 3rd retry in a turn, emit `provider_retrying` once; if occupancy >= 50% and the provider
 *   supports requested compaction or handoff, mark `compactionPending = true` for the next turn.
 */

export const CONTEXT_COMPACTION_THRESHOLD = 0.8;
export const INEFFECTIVE_COMPACTION_SHARE = 0.7;
export const INEFFECTIVE_COMPACTION_LIMIT = 2;
export const FAILED_COMPACTION_LIMIT = 2;
export const RETRY_COMPACTION_SHARE = 0.5;
export const RETRY_NOTICE_ATTEMPTS = 3;
export const CHARACTERS_PER_TOKEN = 4;
export const DEFAULT_COMPACTION_TIMEOUT_MS = 120_000;

export const minimumGrowth = (window: number): number => Math.max(1024, Math.floor(window * 0.05));

export type CompactionMode = "native" | "events" | "handoff" | "unsupported";
export type CompactionStoppedReason = "ineffective" | "failed" | null;
export type CompactionBrakeNoticeKind = "context_compaction_ineffective" | "context_compaction_stopped";

export type BrainSessionRow = typeof schema.brainSessions.$inferSelect;

export interface CompactionState {
  lastUsedTokens: number | null;
  contextWindow: number | null;
  compactionPending: boolean;
  compactionInstructions: string | null;
  compactionStoppedReason: CompactionStoppedReason;
  ineffectiveCompactions: number;
  failedCompactions: number;
  lastCompactedTokens: number | null;
}

export const EMPTY_COMPACTION_STATE: CompactionState = {
  lastUsedTokens: null,
  contextWindow: null,
  compactionPending: false,
  compactionInstructions: null,
  compactionStoppedReason: null,
  ineffectiveCompactions: 0,
  failedCompactions: 0,
  lastCompactedTokens: null,
};

/** Provider ownership table for pre-turn compaction (docs/adr/doug-0093-stable-cli-session.md §5). */
export function compactionModeOf(kind: BrainKind, protocol: number | null | undefined): CompactionMode {
  if (kind === "claude_code") return "native";
  if (kind === "codex") return (protocol ?? 0) >= SESSION_COMPACTION_PROTOCOL ? "events" : "unsupported";
  if (kind === "antigravity") return "handoff";
  return "unsupported";
}

const positiveTokens = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0.5 ? Math.round(value) : null;

/**
 * Real window to judge occupancy against: when the user explicitly configured `agents.context_tokens`, take the
 * smaller of the provider's reported window and that limit; otherwise use only the reported window (null if unknown).
 */
export function effectiveWindow(
  sessionWindow: number | null | undefined,
  explicitAgentLimit: number | null | undefined,
): number | null {
  const reported = positiveTokens(sessionWindow);
  const limit = positiveTokens(explicitAgentLimit);
  if (reported !== null && limit !== null) return Math.min(reported, limit);
  return reported ?? limit;
}

export interface PreTurnCompactionPlan {
  action: "none" | "compact_first" | "rotate_handoff";
  estimatedTokens: number | null;
  window: number | null;
}

/** Decides whether to compact (or rotate via handoff) before sending the turn's input. */
export function planPreTurnCompaction(
  state: CompactionState,
  mode: CompactionMode,
  inputText: string,
  explicitAgentLimit?: number | null,
  options?: { autoCompact?: boolean },
): PreTurnCompactionPlan {
  const window = effectiveWindow(state.contextWindow, explicitAgentLimit);
  if (mode === "unsupported") {
    return { action: "none", estimatedTokens: null, window };
  }
  const action = mode === "handoff" ? "rotate_handoff" : "compact_first";
  // Explicit/pending compaction runs even when auto-compaction is turned off or a brake was hit.
  if (state.compactionPending) {
    return { action, estimatedTokens: state.lastUsedTokens, window };
  }
  if (options?.autoCompact === false || mode === "native") {
    return { action: "none", estimatedTokens: null, window };
  }
  if (state.compactionStoppedReason !== null) {
    return { action: "none", estimatedTokens: null, window };
  }
  if (state.lastUsedTokens === null || window === null) {
    return { action: "none", estimatedTokens: null, window };
  }
  if (state.lastCompactedTokens !== null && state.lastUsedTokens < state.lastCompactedTokens + minimumGrowth(window)) {
    return { action: "none", estimatedTokens: state.lastUsedTokens, window };
  }
  const estimatedInput = Math.ceil(inputText.length / CHARACTERS_PER_TOKEN);
  const estimatedTokens = state.lastUsedTokens + estimatedInput;
  // A large incoming turn leaves less headroom for its own tool results. Only
  // compact early if the provider can do so in place, keeping the same thread.
  const bulky = mode === "events" && estimatedInput >= window * 0.05;
  const threshold = bulky ? 0.72 : CONTEXT_COMPACTION_THRESHOLD;
  if (estimatedTokens / window >= threshold) {
    return { action, estimatedTokens, window };
  }
  return { action: "none", estimatedTokens, window };
}

export interface CompactionOutcome {
  next: CompactionState;
  notice?: { kind: CompactionBrakeNoticeKind; percent?: number };
  /** True when compaction completed without reporting post-compaction token usage (evaluate on next `usage`). */
  awaitingPostCompactionUsage?: boolean;
}

/** Folds a runner `compaction` event into the session's compaction state and brake counters. */
export function onCompactionResult(
  state: CompactionState,
  event: {
    status: BrainCompactionStatus;
    trigger?: BrainCompactionTrigger;
    usedTokens?: number;
    contextWindow?: number;
    reason?: string;
  },
  explicitAgentLimit?: number | null,
): CompactionOutcome {
  if (event.status === "started") return { next: state };
  if (event.status === "unsupported") {
    return { next: { ...state, compactionPending: false, compactionInstructions: null } };
  }
  if (event.status === "failed" || event.status === "timed_out") {
    const failedCompactions = state.failedCompactions + 1;
    const stoppedNow = failedCompactions >= FAILED_COMPACTION_LIMIT;
    const next: CompactionState = {
      ...state,
      compactionPending: false,
      compactionInstructions: null,
      failedCompactions,
      lastCompactedTokens: state.lastUsedTokens,
      compactionStoppedReason: stoppedNow ? "failed" : state.compactionStoppedReason,
    };
    return {
      next,
      ...(failedCompactions === FAILED_COMPACTION_LIMIT ? { notice: { kind: "context_compaction_stopped" } } : {}),
    };
  }
  // status === "completed"
  const next: CompactionState = {
    ...state,
    contextWindow: positiveTokens(event.contextWindow) ?? state.contextWindow,
    compactionPending: false,
    compactionInstructions: null,
    failedCompactions: 0,
    compactionStoppedReason: state.compactionStoppedReason === "failed" ? null : state.compactionStoppedReason,
    lastCompactedTokens: state.lastUsedTokens,
  };
  // An explicit successful compaction can report zero. A usage event uses zero for an unknown reading.
  const used = event.usedTokens;
  return typeof used === "number" && Number.isFinite(used) && used >= 0
    ? measuredUsage(next, Math.round(used), explicitAgentLimit, true)
    : { next, awaitingPostCompactionUsage: true };
}

/** A window update without a token count leaves a pending post-compaction measurement for the next usage event. */
export function onUsageObserved(
  state: CompactionState,
  usage: { lastContextTokens?: number | null; contextWindow?: number | null },
  explicitAgentLimit?: number | null,
  awaitingPostCompactionUsage = false,
): CompactionOutcome {
  const contextWindow = positiveTokens(usage.contextWindow) ?? state.contextWindow;
  const next = contextWindow === state.contextWindow ? state : { ...state, contextWindow };
  const used = positiveTokens(usage.lastContextTokens);
  if (used === null) return awaitingPostCompactionUsage ? { next, awaitingPostCompactionUsage: true } : { next };
  return measuredUsage(next, used, explicitAgentLimit, awaitingPostCompactionUsage);
}

/** Apply the brakes once, whether the reading came with the compaction or later. */
function measuredUsage(
  state: CompactionState,
  used: number,
  limit: number | null | undefined,
  compacted: boolean,
): CompactionOutcome {
  const window = effectiveWindow(state.contextWindow, limit);
  const next = { ...state, lastUsedTokens: used };
  if (compacted) next.lastCompactedTokens = used;
  if (window === null) return { next };

  const share = used / window;
  if (share < CONTEXT_COMPACTION_THRESHOLD) {
    next.failedCompactions = 0;
    if (next.compactionStoppedReason === "failed") next.compactionStoppedReason = null;
    if (!compacted) next.lastCompactedTokens = null;
  }
  if (share < INEFFECTIVE_COMPACTION_SHARE) {
    next.ineffectiveCompactions = 0;
    if (next.compactionStoppedReason === "ineffective") next.compactionStoppedReason = null;
  } else if (compacted) {
    next.ineffectiveCompactions++;
    if (next.ineffectiveCompactions >= INEFFECTIVE_COMPACTION_LIMIT) next.compactionStoppedReason = "ineffective";
    if (next.ineffectiveCompactions === INEFFECTIVE_COMPACTION_LIMIT)
      return { next, notice: { kind: "context_compaction_ineffective", percent: Math.round(share * 100) } };
  }
  return { next };
}

/**
 * Handles a provider retry event in the current turn. On the 3rd retry (deduplicated via `alreadyNoticed`), returns
 * `notify: true`; when occupancy is >= 50% and the provider supports pre-turn compaction or handoff, sets
 * `compactionPending = true` for the next turn.
 */
export function onProviderRetry(
  state: CompactionState,
  attempt: number,
  mode: CompactionMode,
  explicitAgentLimit: number | null | undefined,
  alreadyNoticed: boolean,
): { next: CompactionState; notify: boolean; largeContext: boolean } {
  if (attempt < RETRY_NOTICE_ATTEMPTS || alreadyNoticed) {
    return { next: state, notify: false, largeContext: false };
  }
  const window = effectiveWindow(state.contextWindow, explicitAgentLimit);
  const large =
    state.lastUsedTokens !== null && window !== null && state.lastUsedTokens / window >= RETRY_COMPACTION_SHARE;
  const canSchedule = (mode === "events" || mode === "handoff") && state.compactionStoppedReason === null;
  const schedule = large && canSchedule;
  return {
    next: schedule ? { ...state, compactionPending: true } : state,
    notify: true,
    largeContext: schedule,
  };
}

export function compactionStateOf(row: BrainSessionRow | null | undefined): CompactionState {
  if (!row) return { ...EMPTY_COMPACTION_STATE };
  return {
    lastUsedTokens: row.lastUsedTokens ?? null,
    contextWindow: row.contextWindow ?? null,
    compactionPending: row.compactionPending === true,
    compactionInstructions: row.compactionInstructions ?? null,
    compactionStoppedReason: row.compactionStoppedReason ?? null,
    ineffectiveCompactions: row.ineffectiveCompactions ?? 0,
    failedCompactions: row.failedCompactions ?? 0,
    lastCompactedTokens: row.lastCompactedTokens ?? null,
  };
}

/** Loads a `brain_sessions` row by its session id (scoped to `orgId`). */
export async function loadBrainSession(
  db: Executor,
  orgId: string,
  sessionId: string,
): Promise<BrainSessionRow | null> {
  const [row] = await db
    .select()
    .from(schema.brainSessions)
    .where(and(eq(schema.brainSessions.orgId, orgId), eq(schema.brainSessions.id, sessionId)))
    .limit(1);
  return row ?? null;
}

/**
 * Loads the most recently updated `brain_sessions` row for a conversation/thread (and optional agent). A row keeps the
 * root of the run that started it (`ensureBrainSession`), so the main conversation's are found by their runs: the ones
 * answered there, not in a thread nor in the background. `since`: only runs made from then on (the session open now).
 */
export async function loadLatestConversationBrainSession(
  db: Executor,
  orgId: string,
  channelId: string,
  opts: { threadRootId?: string | null; agentId?: string | null; since?: Date | null } = {},
): Promise<BrainSessionRow | null> {
  const { agentRuns, brainSessions } = schema;
  if (opts.threadRootId) {
    const [row] = await db
      .select()
      .from(brainSessions)
      .where(
        and(
          eq(brainSessions.orgId, orgId),
          eq(brainSessions.channelId, channelId),
          eq(brainSessions.threadRootId, opts.threadRootId),
          ...(opts.agentId ? [eq(brainSessions.agentId, opts.agentId)] : []),
        ),
      )
      .orderBy(desc(brainSessions.updatedAt))
      .limit(1);
    return row ?? null;
  }
  // Split `thread_root_id IS NULL OR EXISTS (...)` into two bounded `ORDER BY updated_at DESC LIMIT 1` branches
  // so Postgres avoids a correlated Seq Scan across every session in the channel.
  const agentFilter = opts.agentId ? sql`and agent_id = ${opts.agentId}::uuid` : sql``;
  const bsAgentFilter = opts.agentId ? sql`and bs.agent_id = ${opts.agentId}::uuid` : sql``;
  const sinceFilter = opts.since ? sql`and r.created_at >= ${opts.since.toISOString()}::timestamptz` : sql``;
  const [row] = await db
    .select()
    .from(brainSessions)
    .where(
      and(
        eq(brainSessions.orgId, orgId),
        eq(
          brainSessions.id,
          sql`(select id from (
            (select id, updated_at from ${brainSessions}
             where org_id = ${orgId}::uuid and channel_id = ${channelId}::uuid ${agentFilter}
               and thread_root_id is null
             order by updated_at desc limit 1)
            union all
            (select bs.id, bs.updated_at from ${brainSessions} bs
             join ${agentRuns} r
               on r.org_id = bs.org_id and r.channel_id = bs.channel_id and r.brain_session_id = bs.id
             where bs.org_id = ${orgId}::uuid and bs.channel_id = ${channelId}::uuid ${bsAgentFilter}
               and r.thread_root_id = r.trigger_message_id and not r.reply_in_thread and not r.background
               ${sinceFilter}
             order by bs.updated_at desc limit 1)
          ) best order by updated_at desc limit 1)`,
        ),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Ensures a `brain_sessions` row exists for this session id, preserving any existing budget telemetry. */
export async function ensureBrainSession(
  db: Executor,
  input: {
    id: string;
    orgId: string;
    agentId: string;
    channelId: string;
    threadRootId: string | null;
    provider: string;
    machineId: string | null;
    accountId: string | null;
    pinnedModel?: string | null;
    standingKey?: string | null;
  },
  now = new Date(),
): Promise<BrainSessionRow> {
  const { brainSessions } = schema;
  const [row] = await db
    .insert(brainSessions)
    .values({
      id: input.id,
      orgId: input.orgId,
      agentId: input.agentId,
      channelId: input.channelId,
      threadRootId: input.threadRootId,
      provider: input.provider,
      machineId: input.machineId,
      accountId: input.accountId,
      pinnedModel: input.pinnedModel ?? null,
      standingKey: input.standingKey ?? null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: brainSessions.id,
      set: {
        updatedAt: now,
        ...(input.pinnedModel !== undefined ? { pinnedModel: input.pinnedModel } : {}),
        ...(input.standingKey !== undefined ? { standingKey: input.standingKey } : {}),
      },
    })
    .returning();
  if (!row) throw new Error("brain_sessions upsert returned nothing");
  return row;
}

/** Persists updated compaction budget and brake counters for a session. */
export async function saveBrainSessionBudget(
  db: Executor,
  orgId: string,
  sessionId: string,
  state: CompactionState,
  now = new Date(),
): Promise<void> {
  await db
    .update(schema.brainSessions)
    .set({
      lastUsedTokens: state.lastUsedTokens,
      contextWindow: state.contextWindow,
      compactionPending: state.compactionPending,
      compactionInstructions: state.compactionInstructions,
      compactionStoppedReason: state.compactionStoppedReason,
      ineffectiveCompactions: state.ineffectiveCompactions,
      failedCompactions: state.failedCompactions,
      lastCompactedTokens: state.lastCompactedTokens,
      updatedAt: now,
    })
    .where(and(eq(schema.brainSessions.orgId, orgId), eq(schema.brainSessions.id, sessionId)));
}
