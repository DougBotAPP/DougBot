import { compactionMessageKind } from "./background-compaction";
import type { CompactionMode, CompactionState } from "./compaction";

/**
 * When an idle session should compact while its prompt cache is still warm
 * (docs/adr/doug-0253-background-idle-compaction-and-portable-handoff.md). Pure decisions modeled on T3 Code's
 * `IdleCompaction.ts` (MIT, see NOTICE).
 *
 * Compacting reads the whole conversation once more. Before the cache expires that read costs a fraction of the price;
 * after it, all of it. An expiry nobody reported is null and never compacts.
 */

/** Below this a cold read is cheap, so compacting would mostly lose detail. */
export const IDLE_COMPACTION_MIN_TOKENS = 100_000;
/** How long before the cache expires it starts: enough to resume the session and send the request. */
export const LEAD_MS = 2 * 60_000;
/** The two lifetimes a provider gives a prompt cache entry: a subscription's, and an API key's default. */
export const SUBSCRIPTION_CACHE_TTL_MS = 60 * 60_000;
export const API_CACHE_TTL_MS = 5 * 60_000;

/** What a model call says of its prompt cache. */
export interface PromptCacheUsage {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** The provider's own split of what it wrote (`usage.cache_creation`), the only certain word on the lifetime. */
  cacheCreation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number } | null;
}

const some = (value: number | undefined) => typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * How long the cache of this call lasts, or null when unknown. The provider's split decides. A call served wholly from
 * cache wrote nothing and reports no lifetime, but renews the one before it (`previousTtlMs`). Only a provider that
 * sends no split at all falls back to how the session is paid.
 */
export function promptCacheTtlMs(
  usage: PromptCacheUsage,
  known: { billing?: "subscription" | "api"; previousTtlMs?: number | null } = {},
): number | null {
  if (some(usage.cacheCreation?.ephemeral_1h_input_tokens)) return SUBSCRIPTION_CACHE_TTL_MS;
  if (some(usage.cacheCreation?.ephemeral_5m_input_tokens)) return API_CACHE_TTL_MS;
  if (!some(usage.cacheReadTokens) && !some(usage.cacheWriteTokens)) return null;
  if (usage.cacheCreation || known.previousTtlMs) return known.previousTtlMs ?? null;
  if (!known.billing) return null;
  return known.billing === "subscription" ? SUBSCRIPTION_CACHE_TTL_MS : API_CACHE_TTL_MS;
}

/** When the cache of a call sent at `requestedAt` expires; null when its lifetime is unknown. */
export function promptCacheExpiry(requestedAt: Date, ttlMs: number | null): Date | null {
  return ttlMs === null ? null : new Date(requestedAt.getTime() + ttlMs);
}

export function isPromptCacheWarm(promptCacheExpiresAt: Date | null | undefined, nowMs: number): boolean {
  const end = promptCacheExpiresAt?.getTime();
  return end !== undefined && Number.isFinite(end) && nowMs < end;
}

export interface IdleSession {
  mode: CompactionMode;
  /** The agent's own switch for automatic compaction (`agents.auto_compact`). */
  autoCompact: boolean;
  /** The session's stored budget: its context, and whether a brake paused automatic compaction. */
  compaction: Pick<CompactionState, "lastUsedTokens" | "compactionStoppedReason">;
  promptCacheExpiresAt: Date | null;
  /** The conversation's newest run, or null with none. */
  lastRun: { id: string; status: string; message: string; compactedOnly?: boolean; model: string | null } | null;
  /** The model the next request would use: the cache is per model. */
  model: string | null;
  /** Runs of the conversation queued or working, the last one aside. */
  activeRuns: number;
  /** Approvals, questions and secrets still waiting on a person. */
  pendingRequests: number;
  /** Commands, monitors and subagents alive inside the CLI's process. */
  backgroundTasks: number;
  /** Archived, deleted or closed by "New session". */
  closed?: boolean;
}

/**
 * When this idle session should compact, or null when it shouldn't. The window ends as the cache expires; `startMs` may
 * be in the past, which means now.
 */
export function idleCompactionWindow(
  session: IdleSession,
  nowMs: number,
): { runId: string; startMs: number; endMs: number } | null {
  const { lastRun } = session;
  if (session.closed || !session.autoCompact || session.compaction.compactionStoppedReason !== null) return null;
  // A handoff rotates the session and an unsupported provider can't compact: neither gains from a warm cache.
  if (session.mode !== "native" && session.mode !== "events") return null;
  if (lastRun?.status !== "done" || lastRun.model !== session.model) return null;
  // Never compacts a compaction, so one quiet spell compacts once.
  if (lastRun.compactedOnly || compactionMessageKind(lastRun.message) === "compaction") return null;
  if (session.activeRuns > 0 || session.pendingRequests > 0 || session.backgroundTasks > 0) return null;
  if ((session.compaction.lastUsedTokens ?? 0) < IDLE_COMPACTION_MIN_TOKENS) return null;
  if (!session.promptCacheExpiresAt || !isPromptCacheWarm(session.promptCacheExpiresAt, nowMs)) return null;
  const endMs = session.promptCacheExpiresAt.getTime();
  return { runId: lastRun.id, startMs: endMs - LEAD_MS, endMs };
}
