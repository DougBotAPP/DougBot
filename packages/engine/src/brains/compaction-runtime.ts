import type { BrainCompactionStatus } from "@dougbot/adapters";
import {
  type BackgroundCompactionEvent,
  type BackgroundCompactionSource,
  type BackgroundCompactionStart,
  backgroundCompactionMatches,
  invalidatesBackgroundCompaction,
  sessionCompactionThreshold,
  shouldPrepareBackgroundCompaction,
} from "./background-compaction";
import type { CompactionMode, CompactionState } from "./compaction";
import {
  type IdleSession,
  idleCompactionWindow,
  type PromptCacheUsage,
  promptCacheExpiry,
  promptCacheTtlMs,
} from "./idle-compaction";

/**
 * Live in-memory runtime tracker that connects ADR doug-0253's pure background-compaction and idle-compaction
 * decisions to real session usage and lifecycle events without requiring any database schema migration.
 */

const MAX_TRACKED_SESSIONS = 512;

export interface SessionCompactionRecord {
  conversationId: string;
  sessionId: string;
  nativeSessionId: string | null;
  accountId: string | null;
  model: string | null;
  lastUsedTokens: number | null;
  contextWindow: number | null;
  previousTtlMs: number | null;
  promptCacheExpiresAt: Date | null;
  prepared: BackgroundCompactionStart | BackgroundCompactionSource | null;
  lastUpdatedAt: Date;
}

export interface RecordUsageInput {
  conversationId: string;
  sessionId: string;
  nativeSessionId?: string | null;
  accountId?: string | null;
  model?: string | null;
  lastContextTokens?: number | null;
  contextWindow?: number | null;
  explicitAgentLimit?: number | null;
  retainedTokens?: number;
  usage: PromptCacheUsage;
  billing?: "subscription" | "api";
  now?: Date;
}

export interface UsageDecision {
  promptCacheExpiresAt: Date | null;
  shouldPrepareBackground: boolean;
}

export interface CompactionRuntime {
  recordUsage(input: RecordUsageInput): UsageDecision;
  recordEvent(event: BackgroundCompactionEvent): boolean;
  promptCacheExpiryOf(sessionId: string): Date | null;
  stateOf(sessionId: string): SessionCompactionRecord | undefined;
  /**
   * Returns true when a session is ready for warm-cache idle compaction or has a valid prepared background cut
   * matching the current session/account/model.
   */
  shouldCompactWarmIdle(input: {
    sessionId: string;
    mode: CompactionMode;
    autoCompact: boolean;
    compaction: Pick<CompactionState, "lastUsedTokens" | "compactionStoppedReason">;
    lastRun: IdleSession["lastRun"];
    model: string | null;
    activeRuns?: number;
    pendingRequests?: number;
    backgroundTasks?: number;
    closed?: boolean;
    nowMs?: number;
  }): boolean;
  /**
   * Returns true if a background compaction preparation is active and matches the current turn's session/model.
   */
  hasMatchingPreparation(current: {
    sessionId: string;
    nativeSessionId: string;
    accountId: string | null;
    model: string | null;
  }): boolean;
  clear(sessionId: string): void;
}

export function createCompactionRuntime(maxSessions = MAX_TRACKED_SESSIONS): CompactionRuntime {
  const sessions = new Map<string, SessionCompactionRecord>();

  const touch = (record: SessionCompactionRecord) => {
    sessions.delete(record.sessionId);
    sessions.set(record.sessionId, record);
    for (const oldest of sessions.keys()) {
      if (sessions.size <= maxSessions) break;
      sessions.delete(oldest);
    }
  };

  return {
    recordUsage(input: RecordUsageInput): UsageDecision {
      const now = input.now ?? new Date();
      const prev = sessions.get(input.sessionId);
      const ttlMs = promptCacheTtlMs(input.usage, {
        billing: input.billing,
        previousTtlMs: prev?.previousTtlMs ?? null,
      });
      const expiresAt = promptCacheExpiry(now, ttlMs);
      const lastUsedTokens =
        typeof input.lastContextTokens === "number" &&
        Number.isFinite(input.lastContextTokens) &&
        input.lastContextTokens > 0
          ? input.lastContextTokens
          : (prev?.lastUsedTokens ?? null);
      const contextWindow =
        typeof input.contextWindow === "number" && Number.isFinite(input.contextWindow) && input.contextWindow > 0
          ? input.contextWindow
          : (prev?.contextWindow ?? null);

      const threshold = sessionCompactionThreshold({ contextWindow }, input.explicitAgentLimit);
      const shouldPrepare =
        lastUsedTokens !== null &&
        shouldPrepareBackgroundCompaction({ usedTokens: lastUsedTokens }, threshold, input.retainedTokens ?? 0);

      let prepared = prev?.prepared ?? null;
      if (shouldPrepare && !prepared && lastUsedTokens !== null) {
        prepared = input.nativeSessionId
          ? {
              phase: "prepared",
              conversationId: input.conversationId,
              sessionId: input.sessionId,
              nativeSessionId: input.nativeSessionId,
              accountId: input.accountId ?? null,
              model: input.model ?? null,
              usedTokensAtCut: lastUsedTokens,
            }
          : {
              phase: "starting",
              conversationId: input.conversationId,
              sessionId: input.sessionId,
            };
      }

      const record: SessionCompactionRecord = {
        conversationId: input.conversationId,
        sessionId: input.sessionId,
        nativeSessionId: input.nativeSessionId ?? prev?.nativeSessionId ?? null,
        accountId: input.accountId ?? prev?.accountId ?? null,
        model: input.model ?? prev?.model ?? null,
        lastUsedTokens,
        contextWindow,
        previousTtlMs: ttlMs ?? prev?.previousTtlMs ?? null,
        promptCacheExpiresAt: expiresAt ?? prev?.promptCacheExpiresAt ?? null,
        prepared,
        lastUpdatedAt: now,
      };
      touch(record);
      return { promptCacheExpiresAt: record.promptCacheExpiresAt, shouldPrepareBackground: shouldPrepare };
    },

    recordEvent(event: BackgroundCompactionEvent): boolean {
      let invalidatedAny = false;
      for (const record of sessions.values()) {
        if (record.prepared && invalidatesBackgroundCompaction(record.prepared, event)) {
          record.prepared = null;
          invalidatedAny = true;
        }
        if (
          (event.type === "session_ended" && event.sessionId === record.sessionId) ||
          ((event.type === "conversation_reset" || event.type === "conversation_archived") &&
            event.conversationId === record.conversationId)
        ) {
          record.promptCacheExpiresAt = null;
          record.previousTtlMs = null;
        }
      }
      return invalidatedAny;
    },

    promptCacheExpiryOf(sessionId: string): Date | null {
      return sessions.get(sessionId)?.promptCacheExpiresAt ?? null;
    },

    stateOf(sessionId: string): SessionCompactionRecord | undefined {
      return sessions.get(sessionId);
    },

    shouldCompactWarmIdle(input): boolean {
      const nowMs = input.nowMs ?? Date.now();
      const record = sessions.get(input.sessionId);
      const expiresAt = record?.promptCacheExpiresAt ?? null;
      const win = idleCompactionWindow(
        {
          mode: input.mode,
          autoCompact: input.autoCompact,
          compaction: input.compaction,
          promptCacheExpiresAt: expiresAt,
          lastRun: input.lastRun,
          model: input.model,
          activeRuns: input.activeRuns ?? 0,
          pendingRequests: input.pendingRequests ?? 0,
          backgroundTasks: input.backgroundTasks ?? 0,
          closed: input.closed,
        },
        nowMs,
      );
      return win !== null && nowMs >= win.startMs && nowMs < win.endMs;
    },

    hasMatchingPreparation(current): boolean {
      const record = sessions.get(current.sessionId);
      if (record?.prepared?.phase !== "prepared") return false;
      return backgroundCompactionMatches(record.prepared, current);
    },

    clear(sessionId: string): void {
      sessions.delete(sessionId);
    },
  };
}

/** Process-wide live compaction tracker (ADR doug-0253). */
export const liveCompactionRuntime = createCompactionRuntime();

/** Helper to map runner compaction events cleanly into `BackgroundCompactionEvent`. */
export function compactionLifecycleEvent(sessionId: string, status: BrainCompactionStatus): BackgroundCompactionEvent {
  return { type: "compaction", sessionId, status };
}
