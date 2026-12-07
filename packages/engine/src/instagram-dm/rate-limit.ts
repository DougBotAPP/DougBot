import { and, count, type Database, eq, gte, schema, sql } from "@dougbot/db";

const { instagramAccounts, instagramDmLogs } = schema;

/** Hard ceiling for private replies per Instagram account per rolling hour. */
export const INSTAGRAM_HOURLY_CAP = 750;
/** Default cooldown after Meta 429 / 613 / 368 rate-limit answers. */
export const INSTAGRAM_THROTTLE_PAUSE_MS = 15 * 60_000;
/** Pause after a burst of 2534001 thread refusals from distinct commenters indicates an account-wide block. */
export const INSTAGRAM_ACCOUNT_BLOCK_PAUSE_MS = 30 * 60_000;
export const INSTAGRAM_REFUSAL_BURST_THRESHOLD = 3;
export const INSTAGRAM_REFUSAL_BURST_WINDOW_MS = 10 * 60_000;
export const INSTAGRAM_MAX_REQUEUE_ATTEMPTS = 8;

export interface SlotReservationResult {
  allowed: boolean;
  shouldSkip: boolean;
  delayMs: number;
  slotAt?: Date;
  reason?: "paused" | "hourly_cap" | "paced";
}

/**
 * Reserves one private-reply send slot for an Instagram account inside a row-locked Postgres transaction,
 * honoring account pauses, the 750/hour Meta safety cap, and optional even pacing (`maxPerHour > 0`).
 */
export async function reserveInstagramDmSlot(
  db: Database,
  options: {
    accountId: string;
    requeueAttempt: number;
    maxPerHour?: number;
    slotAt?: number;
    now?: Date;
  },
): Promise<SlotReservationResult> {
  const now = options.now ?? new Date();
  const maxPerHour = Math.min(Math.max(Math.trunc(options.maxPerHour ?? 0), 0), INSTAGRAM_HOURLY_CAP);
  const oneHourAgo = new Date(now.getTime() - 3_600_000);

  return db.transaction(async (tx) => {
    const [account] = await tx
      .select({
        pausedUntil: instagramAccounts.pausedUntil,
        pauseReason: instagramAccounts.pauseReason,
        nextSlotAt: instagramAccounts.nextSlotAt,
      })
      .from(instagramAccounts)
      .where(eq(instagramAccounts.id, options.accountId))
      .for("update");

    if (!account) {
      return { allowed: false, shouldSkip: true, delayMs: 0, reason: "paused" };
    }

    if (account.pausedUntil && account.pausedUntil > now) {
      return {
        allowed: false,
        shouldSkip: options.requeueAttempt >= INSTAGRAM_MAX_REQUEUE_ATTEMPTS,
        delayMs: Math.max(5_000, account.pausedUntil.getTime() - now.getTime()),
        reason: "paused",
      };
    }

    const [sentRow] = await tx
      .select({ n: count() })
      .from(instagramDmLogs)
      .where(
        and(
          eq(instagramDmLogs.accountId, options.accountId),
          eq(instagramDmLogs.status, "sent"),
          gte(instagramDmLogs.dmSentAt, oneHourAgo),
        ),
      );
    const sentLastHour = Number(sentRow?.n ?? 0);
    if (sentLastHour >= INSTAGRAM_HOURLY_CAP) {
      return {
        allowed: false,
        shouldSkip: options.requeueAttempt >= INSTAGRAM_MAX_REQUEUE_ATTEMPTS,
        delayMs: 5 * 60_000,
        reason: "hourly_cap",
      };
    }

    if (options.slotAt !== undefined) {
      if (options.slotAt <= now.getTime()) {
        return { allowed: true, shouldSkip: false, delayMs: 0 };
      }
      return {
        allowed: false,
        shouldSkip: false,
        delayMs: Math.max(1_000, options.slotAt - now.getTime()),
        slotAt: new Date(options.slotAt),
        reason: "paced",
      };
    }

    if (maxPerHour > 0) {
      const intervalMs = Math.ceil(3_600_000 / maxPerHour);
      const next = account.nextSlotAt;
      if (next && next > now) {
        const slotAt = next;
        const afterSlot = new Date(slotAt.getTime() + intervalMs);
        await tx
          .update(instagramAccounts)
          .set({ nextSlotAt: afterSlot, updatedAt: now })
          .where(eq(instagramAccounts.id, options.accountId));
        return {
          allowed: false,
          shouldSkip: false,
          delayMs: Math.max(1_000, slotAt.getTime() - now.getTime()),
          slotAt,
          reason: "paced",
        };
      }
      await tx
        .update(instagramAccounts)
        .set({
          nextSlotAt: new Date(now.getTime() + intervalMs),
          pauseReason: account.pausedUntil ? null : account.pauseReason,
          updatedAt: now,
        })
        .where(eq(instagramAccounts.id, options.accountId));
      return { allowed: true, shouldSkip: false, delayMs: 0 };
    }

    if (account.pausedUntil || account.pauseReason) {
      await tx
        .update(instagramAccounts)
        .set({ pausedUntil: null, pauseReason: null, updatedAt: now })
        .where(eq(instagramAccounts.id, options.accountId));
    }

    return { allowed: true, shouldSkip: false, delayMs: 0 };
  });
}

/** Pauses DM automation sends for an account until at least `now + durationMs` (monotonic, never shortens a pause). */
export async function pauseInstagramAccount(
  db: Database,
  accountId: string,
  durationMs: number,
  reason: string,
  now = new Date(),
): Promise<Date> {
  const until = new Date(now.getTime() + Math.max(60_000, durationMs));
  const untilIso = until.toISOString();
  await db
    .update(instagramAccounts)
    .set({
      pausedUntil: sql`greatest(coalesce(${instagramAccounts.pausedUntil}, ${untilIso}::timestamptz), ${untilIso}::timestamptz)`,
      nextSlotAt: sql`greatest(coalesce(${instagramAccounts.nextSlotAt}, ${untilIso}::timestamptz), ${untilIso}::timestamptz)`,
      pauseReason: reason,
      updatedAt: now,
    })
    .where(eq(instagramAccounts.id, accountId));
  return until;
}

/** Clears recent refusal-burst state after a comment private reply succeeds. */
export async function recordInstagramDeliverySuccess(db: Database, accountId: string): Promise<void> {
  await db
    .update(instagramAccounts)
    .set({ refusalBurstIds: [], updatedAt: new Date() })
    .where(eq(instagramAccounts.id, accountId));
}

/**
 * Tracks distinct commenters hit with Meta 2534001 within 10 minutes. Returns `true` and pauses the account for 30 min
 * once `INSTAGRAM_REFUSAL_BURST_THRESHOLD` (3) distinct commenters refuse within the window.
 */
export async function recordInstagramThreadRefusal(
  db: Database,
  accountId: string,
  commenterId: string,
  now = new Date(),
): Promise<boolean> {
  const cutoffMs = now.getTime() - INSTAGRAM_REFUSAL_BURST_WINDOW_MS;
  return db.transaction(async (tx) => {
    const [account] = await tx
      .select({ refusalBurstIds: instagramAccounts.refusalBurstIds })
      .from(instagramAccounts)
      .where(eq(instagramAccounts.id, accountId))
      .for("update");
    if (!account) return false;

    const recent = (account.refusalBurstIds ?? []).filter((entry) => entry.at >= cutoffMs);
    const deduped = new Map<string, number>();
    for (const entry of recent) {
      deduped.set(entry.commenterId, entry.at);
    }
    deduped.set(commenterId, now.getTime());

    if (deduped.size >= INSTAGRAM_REFUSAL_BURST_THRESHOLD) {
      const until = new Date(now.getTime() + INSTAGRAM_ACCOUNT_BLOCK_PAUSE_MS);
      await tx
        .update(instagramAccounts)
        .set({
          refusalBurstIds: [],
          pausedUntil: until,
          pauseReason: "account_block",
          nextSlotAt: until,
          updatedAt: now,
        })
        .where(eq(instagramAccounts.id, accountId));
      return true;
    }

    const updated = [...deduped.entries()].map(([id, at]) => ({ commenterId: id, at }));
    await tx
      .update(instagramAccounts)
      .set({ refusalBurstIds: updated, updatedAt: now })
      .where(eq(instagramAccounts.id, accountId));
    return false;
  });
}
