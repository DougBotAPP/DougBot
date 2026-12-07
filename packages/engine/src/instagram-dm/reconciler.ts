import { and, asc, type Database, eq, gt, inArray, isNotNull, isNull, lt, ne, or, schema, sql } from "@dougbot/db";
import type { ConnectorDeps } from "../connectors/connections";
import { listInstagramMedia, listInstagramMediaComments } from "../connectors/native/instagram";
import { enqueue } from "../outbox";
import { INSTAGRAM_DM_COMMENT_JOB } from "./jobs";
import { matchInstagramKeywords } from "./keywords";
import { MAX_COMMENT_SEND_ATTEMPTS, resolveInstagramAccountContext } from "./worker";

const { instagramAccounts, instagramDmCampaigns, instagramDmClaims, instagramDmLogs, instagramWebhookEvents } = schema;

const DEFAULT_LOOKBACK_HOURS = 72;
const DEFAULT_MAX_PER_SWEEP = 30;
const RECENT_MEDIA_LIMIT = 10;

export interface InstagramMaintenanceDeps {
  db: Database;
  connectors: ConnectorDeps;
  lookbackHours?: number;
  maxPerSweep?: number;
  now?: Date;
}

export interface InstagramMaintenanceResult {
  attached: number;
  enqueued: number;
  errors: string[];
}

/**
 * Matches queued "next reel" campaigns (`pendingNextReel = true`, `postId IS NULL`) to the newest reel published on
 * that Instagram account after the campaign was created.
 */
export async function attachPendingNextReels(
  deps: Pick<InstagramMaintenanceDeps, "db" | "connectors">,
): Promise<{ attachedCampaignIds: string[]; errors: string[] }> {
  const pending = await deps.db
    .select({
      campaign: instagramDmCampaigns,
      instagramId: instagramAccounts.instagramId,
    })
    .from(instagramDmCampaigns)
    .innerJoin(instagramAccounts, eq(instagramDmCampaigns.accountId, instagramAccounts.id))
    .where(
      and(
        eq(instagramDmCampaigns.isActive, true),
        eq(instagramDmCampaigns.pendingNextReel, true),
        isNull(instagramDmCampaigns.postId),
        isNull(instagramAccounts.revokedAt),
      ),
    )
    .orderBy(asc(instagramDmCampaigns.createdAt));

  const attachedCampaignIds: string[] = [];
  const errors: string[] = [];
  if (pending.length === 0) return { attachedCampaignIds, errors };

  const contextCache = new Map<string, Awaited<ReturnType<typeof resolveInstagramAccountContext>>>();
  const mediaCache = new Map<string, Awaited<ReturnType<typeof listInstagramMedia>>>();

  for (const row of pending) {
    const accountId = row.campaign.accountId;
    try {
      if (!contextCache.has(accountId)) {
        contextCache.set(accountId, await resolveInstagramAccountContext(deps.db, deps.connectors, accountId));
      }
      const ctx = contextCache.get(accountId);
      if (!ctx) continue;

      if (!mediaCache.has(accountId)) {
        mediaCache.set(accountId, await listInstagramMedia(ctx.account.instagramId, ctx.accessToken, ctx.http, 15));
      }
      const media = mediaCache.get(accountId) ?? [];
      const createdAtMs = row.campaign.createdAt.getTime();
      const candidate = media
        .filter((item) => {
          const isReel = item.mediaProductType === "REELS" || item.mediaType === "VIDEO";
          if (!isReel || !item.timestamp) return false;
          const publishedAt = Date.parse(item.timestamp);
          return Number.isFinite(publishedAt) && publishedAt > createdAtMs;
        })
        .sort((a, b) => Date.parse(b.timestamp ?? "") - Date.parse(a.timestamp ?? ""))[0];

      if (!candidate) continue;

      const updated = await deps.db
        .update(instagramDmCampaigns)
        .set({
          postId: candidate.id,
          postUrl: candidate.permalink ?? null,
          postCaption: candidate.caption ?? null,
          postThumbnailUrl: candidate.thumbnailUrl ?? candidate.mediaUrl ?? null,
          pendingNextReel: false,
          updatedAt: new Date(),
        })
        .where(and(eq(instagramDmCampaigns.id, row.campaign.id), isNull(instagramDmCampaigns.postId)))
        .returning({ id: instagramDmCampaigns.id });

      if (updated[0]) attachedCampaignIds.push(updated[0].id);
    } catch (error) {
      errors.push(`attachNextReel(${row.campaign.id}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { attachedCampaignIds, errors };
}

/**
 * Finds boosted ad media IDs observed in webhook comments whose `original_media_id` equals a post ID, so polling
 * checks comments on boosted ad copies too without requiring Ads Management permissions.
 */
export async function discoverBoostedAdMediaIds(db: Database, accountId: string, postId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ mediaId: instagramWebhookEvents.mediaId })
    .from(instagramWebhookEvents)
    .where(
      and(
        eq(instagramWebhookEvents.accountId, accountId),
        eq(instagramWebhookEvents.kind, "comment"),
        eq(instagramWebhookEvents.originalMediaId, postId),
        ne(instagramWebhookEvents.mediaId, postId),
        gt(instagramWebhookEvents.receivedAt, sql`now() - interval '90 days'`),
      ),
    );
  return rows.map((r) => r.mediaId).filter((id): id is string => Boolean(id));
}

function ownerAlreadyReplied(
  comment: Awaited<ReturnType<typeof listInstagramMediaComments>>[number],
  accountIgId: string,
  accountUsername: string,
): boolean {
  const normalizedOwner = accountUsername.toLowerCase();
  return (comment.replies ?? []).some((reply) => {
    if (reply.from?.id && reply.from.id === accountIgId) return true;
    const replyUser = (reply.from?.username ?? reply.username)?.toLowerCase();
    return Boolean(replyUser && replyUser === normalizedOwner);
  });
}

/**
 * Polling safety net across active campaigns: scans recent comments on target posts (and known boosted ad media),
 * filters out owner-replied or already-handled comments, and enqueues missed comments into Postgres Outbox.
 */
export async function reconcileInstagramComments(
  deps: InstagramMaintenanceDeps,
): Promise<{ enqueued: number; errors: string[] }> {
  const now = deps.now ?? new Date();
  const lookbackHours = deps.lookbackHours ?? DEFAULT_LOOKBACK_HOURS;
  const maxPerSweep = deps.maxPerSweep ?? DEFAULT_MAX_PER_SWEEP;
  const sinceMs = now.getTime() - lookbackHours * 3_600_000;

  const campaigns = await deps.db
    .select({
      campaign: instagramDmCampaigns,
      account: instagramAccounts,
    })
    .from(instagramDmCampaigns)
    .innerJoin(instagramAccounts, eq(instagramDmCampaigns.accountId, instagramAccounts.id))
    .where(
      and(
        eq(instagramDmCampaigns.isActive, true),
        isNull(instagramAccounts.revokedAt),
        or(isNotNull(instagramDmCampaigns.postId), eq(instagramDmCampaigns.matchAnyPost, true)),
      ),
    )
    .orderBy(asc(instagramDmCampaigns.createdAt));

  let enqueued = 0;
  const errors: string[] = [];
  const ctxCache = new Map<string, Awaited<ReturnType<typeof resolveInstagramAccountContext>>>();

  for (const { campaign, account } of campaigns) {
    if (account.pausedUntil && account.pausedUntil > now) continue;
    try {
      if (!ctxCache.has(account.id)) {
        ctxCache.set(account.id, await resolveInstagramAccountContext(deps.db, deps.connectors, account.id));
      }
      const ctx = ctxCache.get(account.id);
      if (!ctx) continue;

      let targetMediaIds: string[] = [];
      if (campaign.postId) {
        const adIds = await discoverBoostedAdMediaIds(deps.db, account.id, campaign.postId);
        targetMediaIds = [campaign.postId, ...adIds];
      } else if (campaign.matchAnyPost) {
        const media = await listInstagramMedia(account.instagramId, ctx.accessToken, ctx.http, RECENT_MEDIA_LIMIT);
        targetMediaIds = media.map((m) => m.id);
      }

      for (const mediaId of targetMediaIds) {
        const comments = await listInstagramMediaComments(mediaId, ctx.accessToken, ctx.http, { sinceMs });
        const matched = comments.filter((c) => {
          const commenterId = c.from?.id;
          if (!commenterId || commenterId === account.instagramId) return false;
          if (ownerAlreadyReplied(c, account.instagramId, account.username)) return false;
          if (campaign.matchAnyWord) return true;
          return matchInstagramKeywords(c.text ?? "", campaign.keywords, campaign.wholeWordMatch).matched;
        });

        if (matched.length === 0) continue;

        const existingLogs = await deps.db
          .select({
            externalId: instagramDmLogs.externalId,
            status: instagramDmLogs.status,
            attempts: instagramDmLogs.attempts,
            dmDeliveryUnconfirmed: instagramDmLogs.dmDeliveryUnconfirmed,
            publicReplySentAt: instagramDmLogs.publicReplySentAt,
            publicReplyDeliveryUnconfirmed: instagramDmLogs.publicReplyDeliveryUnconfirmed,
          })
          .from(instagramDmLogs)
          .where(
            and(
              eq(instagramDmLogs.campaignId, campaign.id),
              inArray(
                instagramDmLogs.externalId,
                matched.map((c) => c.id),
              ),
            ),
          );

        const handled = new Set(
          existingLogs
            .filter((log) => {
              const dmDone =
                log.status === "sent" ||
                log.status === "skipped_dedup" ||
                log.status === "skipped_rate_limit" ||
                log.dmDeliveryUnconfirmed ||
                log.attempts >= MAX_COMMENT_SEND_ATTEMPTS;
              const replyDone =
                !campaign.publicReplyEnabled || Boolean(log.publicReplySentAt) || log.publicReplyDeliveryUnconfirmed;
              return dmDone && replyDone;
            })
            .map((log) => log.externalId),
        );

        const fresh = matched
          .filter((c) => !handled.has(c.id))
          .sort((a, b) => Date.parse(a.timestamp ?? "") - Date.parse(b.timestamp ?? ""))
          .slice(0, maxPerSweep);

        for (const comment of fresh) {
          const commenterId = comment.from?.id;
          if (!commenterId) continue;
          const sweepBucket = Math.floor(now.getTime() / (5 * 60_000));
          const added = await enqueue(deps.db, {
            orgId: campaign.orgId,
            kind: INSTAGRAM_DM_COMMENT_JOB,
            payload: {
              accountId: account.id,
              instagramId: account.instagramId,
              commentId: comment.id,
              commentText: comment.text ?? "",
              commenterId,
              commenterName: comment.from?.username ?? null,
              mediaId,
              originalMediaId: campaign.postId && mediaId !== campaign.postId ? campaign.postId : null,
              source: "polling",
            },
            dedupeKey: `instagram_dm.poll:${campaign.id}:${comment.id}:${sweepBucket}`,
          });
          if (added) enqueued += 1;
        }
      }
    } catch (error) {
      errors.push(`reconcile(${campaign.id}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { enqueued, errors };
}

/** Runs one periodic maintenance tick: next-reel campaign attachment + missed-comment reconciliation. */
export async function runInstagramDmMaintenance(deps: InstagramMaintenanceDeps): Promise<InstagramMaintenanceResult> {
  const attached = await attachPendingNextReels(deps);
  const reconciled = await reconcileInstagramComments(deps);
  return {
    attached: attached.attachedCampaignIds.length,
    enqueued: reconciled.enqueued,
    errors: [...attached.errors, ...reconciled.errors],
  };
}

/** Drops durable postback/follow-up idempotency claims older than `keepDays` (default 30 days). */
export async function purgeInstagramDmClaims(db: Database, keepDays = 30): Promise<void> {
  await db
    .delete(instagramDmClaims)
    .where(lt(instagramDmClaims.createdAt, sql`now() - ${`${keepDays} days`}::interval`));
}
