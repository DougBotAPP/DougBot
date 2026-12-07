import { createHash } from "node:crypto";
import { and, asc, type Database, desc, eq, isNotNull, isNull, lt, ne, or, schema, sql } from "@dougbot/db";
import { type ConnectorDeps, connectionSecret } from "../connectors/connections";
import {
  getInstagramUserFollowStatus,
  replyToInstagramComment,
  resolveInstagramUserName,
  sendInstagramButtonTemplate,
  sendInstagramDirectMessage,
  sendInstagramPrivateReply,
} from "../connectors/native/instagram";
import { enqueue, type JobHandlers, type OutboxJob, PermanentJobError } from "../outbox";
import {
  classifyInstagramSendError,
  formatInstagramError,
  isConfirmedInstagramRejection,
  isInstagramDeliveryUnconfirmed,
  isInstagramRateLimited,
  isInstagramTemplateRejection,
  isInstagramThreadRefusal,
} from "./errors";
import {
  INSTAGRAM_DM_COMMENT_JOB,
  INSTAGRAM_DM_FOLLOWUP_JOB,
  INSTAGRAM_DM_MESSAGE_JOB,
  INSTAGRAM_DM_POSTBACK_JOB,
  type InstagramCommentJobPayload,
  type InstagramFollowUpJobPayload,
  type InstagramMessageJobPayload,
  type InstagramPostbackJobPayload,
} from "./jobs";
import { matchInstagramKeywords } from "./keywords";
import {
  INSTAGRAM_ACCOUNT_BLOCK_PAUSE_MS,
  INSTAGRAM_THROTTLE_PAUSE_MS,
  pauseInstagramAccount,
  recordInstagramDeliverySuccess,
  recordInstagramThreadRefusal,
  reserveInstagramDmSlot,
} from "./rate-limit";
import { buildTrackedUrl, hashTrackingValue, renderDmMessage, type TrackedLinkView } from "./tracking";

const {
  connectorConnections,
  instagramAccounts,
  instagramDmCampaigns,
  instagramDmClaims,
  instagramDmLogs,
  instagramTrackedLinks,
} = schema;

export const MAX_COMMENT_SEND_ATTEMPTS = 3;
const DEFAULT_FOLLOW_PROMPT = "Antes de enviar seu link: siga o perfil e toque no botão abaixo que eu envio na hora.";
const DEFAULT_FOLLOW_BUTTON = "Já estou seguindo";
const DEFAULT_LINK_FALLBACK_BODY = "Aqui está o seu link:";
const DEFAULT_LINK_BUTTON = "Abrir link";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InstagramDmWorkerDeps {
  db: Database;
  connectors: ConnectorDeps;
  publicUrl: string;
  secret: string;
  maxPerHour?: number;
  followRecheckDelaysMs?: readonly number[];
  now?: () => Date;
  log?: {
    info(message: string, data?: Record<string, unknown>): void;
    warn(message: string, data?: Record<string, unknown>): void;
  };
}

/** Parses `INSTAGRAM_DM_FOLLOW_RECHECK_MS` comma-separated millisecond delays into positive integers. */
export function parseFollowRecheckDelays(raw?: string): number[] {
  const source = raw ?? "20000,40000";
  return source
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((ms) => Number.isFinite(ms) && ms > 0);
}

/** Loads the live account + decrypted OAuth access token for an active Instagram connection. */
export async function resolveInstagramAccountContext(
  db: Database,
  connectors: ConnectorDeps,
  accountId: string,
): Promise<{
  account: typeof instagramAccounts.$inferSelect;
  accessToken: string;
  http: typeof fetch;
} | null> {
  const [row] = await db
    .select({
      account: instagramAccounts,
      connection: connectorConnections,
    })
    .from(instagramAccounts)
    .innerJoin(connectorConnections, eq(instagramAccounts.connectionId, connectorConnections.id))
    .where(
      and(
        eq(instagramAccounts.id, accountId),
        isNull(instagramAccounts.revokedAt),
        isNull(connectorConnections.revokedAt),
      ),
    )
    .limit(1);

  if (!row) return null;
  const secret = await connectionSecret(connectors, row.connection).catch(() => null);
  if (!secret?.accessToken) return null;

  return {
    account: row.account,
    accessToken: secret.accessToken,
    http: connectors.http ?? fetch,
  };
}

async function loadCampaignTrackedLinks(db: Database, campaignId: string): Promise<TrackedLinkView[]> {
  return db
    .select({
      slug: instagramTrackedLinks.slug,
      label: instagramTrackedLinks.label,
      destinationUrl: instagramTrackedLinks.destinationUrl,
    })
    .from(instagramTrackedLinks)
    .where(eq(instagramTrackedLinks.campaignId, campaignId))
    .orderBy(asc(instagramTrackedLinks.position), asc(instagramTrackedLinks.createdAt), asc(instagramTrackedLinks.id));
}

function buildLinkButtons(
  trackedLinks: readonly TrackedLinkView[],
  primaryLabel: string | null,
  publicUrl: string,
  recipientToken: string,
): Array<{ type: "web_url"; title: string; url: string }> {
  return trackedLinks.slice(0, 3).map((link, index) => ({
    type: "web_url" as const,
    title: ((index === 0 ? primaryLabel : link.label) || link.label || DEFAULT_LINK_BUTTON).slice(0, 20),
    url: buildTrackedUrl(publicUrl, link.slug, recipientToken),
  }));
}

async function resolveCachedOrGraphUsername(
  deps: InstagramDmWorkerDeps,
  accountId: string,
  userId: string,
  accessToken: string,
  http: typeof fetch,
): Promise<string | null> {
  const [known] = await deps.db
    .select({ username: instagramDmLogs.recipientUsername })
    .from(instagramDmLogs)
    .where(
      and(
        eq(instagramDmLogs.accountId, accountId),
        eq(instagramDmLogs.recipientId, userId),
        isNotNull(instagramDmLogs.recipientUsername),
      ),
    )
    .orderBy(desc(instagramDmLogs.createdAt))
    .limit(1);
  if (known?.username) return known.username;
  return resolveInstagramUserName(userId, accessToken, http);
}

/**
 * Atomically claims a durable operation ID before sending a postback or follow-up DM so repeated webhooks or crashes
 * never double-deliver. Releases the claim only on confirmed Meta rejections that prove no message left.
 */
async function sendWithDurableClaim(
  db: Database,
  orgId: string,
  operationId: string,
  send: () => Promise<unknown>,
): Promise<boolean> {
  const inserted = await db
    .insert(instagramDmClaims)
    .values({ id: operationId, orgId })
    .onConflictDoNothing()
    .returning({ id: instagramDmClaims.id });
  if (inserted.length === 0) return false;

  try {
    await send();
    return true;
  } catch (error) {
    if (isConfirmedInstagramRejection(error)) {
      await db
        .delete(instagramDmClaims)
        .where(eq(instagramDmClaims.id, operationId))
        .catch(() => {});
      throw error;
    }
    throw classifyInstagramSendError(error);
  }
}

async function sendRevealDirectMessage(options: {
  http: typeof fetch;
  accessToken: string;
  instagramId: string;
  recipientId: string;
  recipientUsername: string | null;
  campaign: typeof instagramDmCampaigns.$inferSelect;
  trackedLinks: readonly TrackedLinkView[];
  publicUrl: string;
  secret: string;
}): Promise<void> {
  const recipientToken = hashTrackingValue(options.secret, options.recipientId);
  if (options.trackedLinks.length === 0) {
    const text = renderDmMessage({
      message: options.campaign.dmMessage,
      username: options.recipientUsername,
      trackedLinks: [],
      publicUrl: options.publicUrl,
      recipientToken,
      includeLinks: true,
    });
    await sendInstagramDirectMessage(options.instagramId, options.recipientId, text, options.accessToken, options.http);
    return;
  }

  const bodyText =
    renderDmMessage({
      message: options.campaign.dmMessage,
      username: options.recipientUsername,
      trackedLinks: options.trackedLinks,
      publicUrl: options.publicUrl,
      recipientToken,
      includeLinks: false,
    }) || DEFAULT_LINK_FALLBACK_BODY;

  const buttons = buildLinkButtons(
    options.trackedLinks,
    options.campaign.linkButtonLabel,
    options.publicUrl,
    recipientToken,
  );

  try {
    await sendInstagramButtonTemplate(
      options.instagramId,
      { id: options.recipientId },
      bodyText,
      buttons,
      options.accessToken,
      options.http,
    );
  } catch (error) {
    if (!isInstagramTemplateRejection(error)) throw error;
    const fallbackText =
      renderDmMessage({
        message: options.campaign.dmMessage,
        username: options.recipientUsername,
        trackedLinks: options.trackedLinks,
        publicUrl: options.publicUrl,
        recipientToken,
        includeLinks: true,
      }) || bodyText;
    try {
      await sendInstagramDirectMessage(
        options.instagramId,
        options.recipientId,
        fallbackText,
        options.accessToken,
        options.http,
      );
    } catch (fallbackError) {
      throw classifyInstagramSendError(fallbackError);
    }
  }
}

async function scheduleFollowUpJob(
  db: Database,
  campaign: typeof instagramDmCampaigns.$inferSelect,
  instagramId: string,
  userId: string,
  recipientUsername: string | null,
): Promise<void> {
  if (!campaign.followUpEnabled || !campaign.followUpMessage?.trim()) return;
  const delayMs = Math.max(0, campaign.followUpDelayMinutes ?? 0) * 60_000;
  await enqueue(db, {
    orgId: campaign.orgId,
    kind: INSTAGRAM_DM_FOLLOWUP_JOB,
    payload: {
      accountId: campaign.accountId,
      instagramId,
      campaignId: campaign.id,
      userId,
      recipientUsername,
    },
    dedupeKey: `instagram_dm.followup:${campaign.id}:${userId}`,
    runAt: new Date(Date.now() + delayMs),
  });
}

async function handlePublicReplyLeg(
  deps: InstagramDmWorkerDeps,
  campaign: typeof instagramDmCampaigns.$inferSelect,
  logRow: typeof instagramDmLogs.$inferSelect,
  payload: InstagramCommentJobPayload,
  trackedLinks: readonly TrackedLinkView[],
  accessToken: string,
  http: typeof fetch,
): Promise<void> {
  const pool = campaign.publicReplyMessages.map((m) => m.trim()).filter(Boolean);
  if (!campaign.publicReplyEnabled || pool.length === 0) return;
  if (logRow.publicReplySentAt || logRow.publicReplyDeliveryUnconfirmed) return;

  const claimed = await deps.db
    .update(instagramDmLogs)
    .set({ publicReplyDeliveryUnconfirmed: true, updatedAt: new Date() })
    .where(
      and(
        eq(instagramDmLogs.id, logRow.id),
        isNull(instagramDmLogs.publicReplySentAt),
        eq(instagramDmLogs.publicReplyDeliveryUnconfirmed, false),
      ),
    )
    .returning({ id: instagramDmLogs.id });
  if (claimed.length === 0) return;

  const chosen = pool[Math.floor(Math.random() * pool.length)] ?? pool[0] ?? "";
  const message = renderDmMessage({
    message: chosen,
    username: payload.commenterName,
    trackedLinks,
    publicUrl: deps.publicUrl,
    includeLinks: false,
  });
  if (!message) {
    await deps.db
      .update(instagramDmLogs)
      .set({ publicReplyDeliveryUnconfirmed: false, updatedAt: new Date() })
      .where(eq(instagramDmLogs.id, logRow.id));
    return;
  }

  try {
    await replyToInstagramComment(payload.commentId, message, accessToken, http);
    await deps.db
      .update(instagramDmLogs)
      .set({
        publicReplySentAt: new Date(),
        publicReplyDeliveryUnconfirmed: false,
        publicReplyError: null,
        updatedAt: new Date(),
      })
      .where(eq(instagramDmLogs.id, logRow.id));
  } catch (error) {
    const classified = classifyInstagramSendError(error);
    deps.log?.warn("Instagram public comment reply failed", {
      campaignId: campaign.id,
      commentId: payload.commentId,
      error: formatInstagramError(classified),
    });
    await deps.db
      .update(instagramDmLogs)
      .set({
        publicReplyError: formatInstagramError(classified),
        publicReplyDeliveryUnconfirmed: !isConfirmedInstagramRejection(error),
        updatedAt: new Date(),
      })
      .where(eq(instagramDmLogs.id, logRow.id))
      .catch(() => {});
  }
}

async function scheduleDelayedCommentRetry(
  db: Database,
  orgId: string,
  payload: InstagramCommentJobPayload,
  delayMs: number,
  dedupeSuffix: string,
  slotAt?: Date,
  now = new Date(),
): Promise<void> {
  const nextAttempt = (payload.requeueAttempt ?? 0) + 1;
  await enqueue(db, {
    orgId,
    kind: INSTAGRAM_DM_COMMENT_JOB,
    payload: {
      ...payload,
      requeueAttempt: nextAttempt,
      ...(slotAt ? { slotAt: slotAt.getTime() } : { slotAt: undefined }),
    },
    dedupeKey: `instagram_dm.comment:${payload.accountId}:${payload.commentId}:${dedupeSuffix}`,
    runAt: new Date(now.getTime() + Math.max(1_000, delayMs)),
  });
}

async function sendCommentPrivateReplyLeg(options: {
  deps: InstagramDmWorkerDeps;
  campaign: typeof instagramDmCampaigns.$inferSelect;
  account: typeof instagramAccounts.$inferSelect;
  payload: InstagramCommentJobPayload;
  trackedLinks: readonly TrackedLinkView[];
  accessToken: string;
  http: typeof fetch;
}): Promise<void> {
  const { deps, campaign, account, payload, trackedLinks, accessToken, http } = options;
  const recipientToken = hashTrackingValue(deps.secret, payload.commenterId);
  const useOpeningDm = Boolean(
    campaign.openingDmEnabled && campaign.openingDmMessage?.trim() && campaign.openingDmButtonLabel?.trim(),
  );

  if (useOpeningDm) {
    const openingText = renderDmMessage({
      message: campaign.openingDmMessage ?? "",
      username: payload.commenterName,
      trackedLinks: [],
      publicUrl: deps.publicUrl,
      recipientToken,
      includeLinks: false,
    });
    await sendInstagramButtonTemplate(
      account.instagramId,
      { comment_id: payload.commentId },
      openingText || DEFAULT_LINK_FALLBACK_BODY,
      [
        {
          type: "postback",
          title: (campaign.openingDmButtonLabel ?? DEFAULT_LINK_BUTTON).slice(0, 20),
          payload: `${campaign.requireFollow ? "followcheck" : "reveal"}:${campaign.id}:open`,
        },
      ],
      accessToken,
      http,
    );
    return;
  }

  let sendFollowPrompt = false;
  if (campaign.requireFollow) {
    const follows = await getInstagramUserFollowStatus(payload.commenterId, accessToken, http);
    sendFollowPrompt = follows !== true;
  }

  if (sendFollowPrompt) {
    const promptText = renderDmMessage({
      message: campaign.followPromptMessage?.trim() || DEFAULT_FOLLOW_PROMPT,
      username: payload.commenterName,
      trackedLinks: [],
      publicUrl: deps.publicUrl,
      recipientToken,
      includeLinks: false,
    });
    await sendInstagramButtonTemplate(
      account.instagramId,
      { comment_id: payload.commentId },
      promptText,
      [
        {
          type: "postback",
          title: (campaign.followPromptButtonLabel?.trim() || DEFAULT_FOLLOW_BUTTON).slice(0, 20),
          payload: `followcheck:${campaign.id}`,
        },
      ],
      accessToken,
      http,
    );
    return;
  }

  if (trackedLinks.length > 0) {
    const bodyText =
      renderDmMessage({
        message: campaign.dmMessage,
        username: payload.commenterName,
        trackedLinks,
        publicUrl: deps.publicUrl,
        recipientToken,
        includeLinks: false,
      }) || DEFAULT_LINK_FALLBACK_BODY;
    const buttons = buildLinkButtons(trackedLinks, campaign.linkButtonLabel, deps.publicUrl, recipientToken);
    try {
      await sendInstagramButtonTemplate(
        account.instagramId,
        { comment_id: payload.commentId },
        bodyText,
        buttons,
        accessToken,
        http,
      );
      return;
    } catch (buttonError) {
      if (!isInstagramTemplateRejection(buttonError)) throw buttonError;
      const fallbackText =
        renderDmMessage({
          message: campaign.dmMessage,
          username: payload.commenterName,
          trackedLinks,
          publicUrl: deps.publicUrl,
          recipientToken,
          includeLinks: true,
        }) || bodyText;
      await sendInstagramPrivateReply(account.instagramId, payload.commentId, fallbackText, accessToken, http);
      return;
    }
  }

  const plainText = renderDmMessage({
    message: campaign.dmMessage,
    username: payload.commenterName,
    trackedLinks: [],
    publicUrl: deps.publicUrl,
    recipientToken,
    includeLinks: true,
  });
  await sendInstagramPrivateReply(account.instagramId, payload.commentId, plainText, accessToken, http);
}

/** Processes one incoming or reconciled Instagram comment across matching active campaigns. */
export async function processInstagramCommentJob(
  deps: InstagramDmWorkerDeps,
  payload: InstagramCommentJobPayload,
): Promise<void> {
  const ctx = await resolveInstagramAccountContext(deps.db, deps.connectors, payload.accountId);
  if (!ctx) return;
  if (payload.commenterId === ctx.account.instagramId) return;

  const campaigns = await deps.db
    .select()
    .from(instagramDmCampaigns)
    .where(
      and(
        eq(instagramDmCampaigns.accountId, ctx.account.id),
        eq(instagramDmCampaigns.isActive, true),
        or(
          eq(instagramDmCampaigns.postId, payload.mediaId),
          ...(payload.originalMediaId ? [eq(instagramDmCampaigns.postId, payload.originalMediaId)] : []),
          eq(instagramDmCampaigns.matchAnyPost, true),
        ),
      ),
    )
    .orderBy(asc(instagramDmCampaigns.createdAt), asc(instagramDmCampaigns.id));

  let dmDeferred = false;

  for (const campaign of campaigns) {
    const match = campaign.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchInstagramKeywords(payload.commentText, campaign.keywords, campaign.wholeWordMatch);
    if (!match.matched) continue;

    await deps.db
      .insert(instagramDmLogs)
      .values({
        orgId: campaign.orgId,
        campaignId: campaign.id,
        accountId: campaign.accountId,
        triggerKind: "comment",
        externalId: payload.commentId,
        recipientId: payload.commenterId,
        recipientUsername: payload.commenterName,
        triggerText: payload.commentText,
        matchedKeyword: match.matchedKeyword,
        status: "pending",
      })
      .onConflictDoNothing();

    const [logRow] = await deps.db
      .select()
      .from(instagramDmLogs)
      .where(and(eq(instagramDmLogs.campaignId, campaign.id), eq(instagramDmLogs.externalId, payload.commentId)))
      .limit(1);
    if (!logRow) continue;

    const trackedLinks = await loadCampaignTrackedLinks(deps.db, campaign.id);
    await handlePublicReplyLeg(deps, campaign, logRow, payload, trackedLinks, ctx.accessToken, ctx.http);

    const needsDm =
      logRow.status !== "sent" &&
      logRow.status !== "skipped_dedup" &&
      !logRow.dmDeliveryUnconfirmed &&
      logRow.attempts < MAX_COMMENT_SEND_ATTEMPTS;

    if (!needsDm || dmDeferred) continue;

    const [priorSent] = await deps.db
      .select({ id: instagramDmLogs.id })
      .from(instagramDmLogs)
      .where(
        and(
          eq(instagramDmLogs.accountId, campaign.accountId),
          eq(instagramDmLogs.externalId, payload.commentId),
          eq(instagramDmLogs.status, "sent"),
          ne(instagramDmLogs.campaignId, campaign.id),
        ),
      )
      .limit(1);
    if (priorSent) {
      await deps.db
        .update(instagramDmLogs)
        .set({
          status: "skipped_dedup",
          errorMessage: "Another campaign already sent the single private reply Meta allows per comment.",
          updatedAt: new Date(),
        })
        .where(eq(instagramDmLogs.id, logRow.id));
      continue;
    }

    const now = deps.now?.() ?? new Date();
    const requeueAttempt = payload.requeueAttempt ?? 0;
    const slot = await reserveInstagramDmSlot(deps.db, {
      accountId: ctx.account.id,
      requeueAttempt,
      maxPerHour: deps.maxPerHour,
      slotAt: payload.slotAt,
      now,
    });
    if (!slot.allowed) {
      if (slot.shouldSkip) {
        await deps.db
          .update(instagramDmLogs)
          .set({
            status: "skipped_rate_limit",
            errorMessage: "Instagram DM rate limit reached (hourly cap or active pause).",
            updatedAt: now,
          })
          .where(eq(instagramDmLogs.id, logRow.id));
        continue;
      }
      await deps.db
        .update(instagramDmLogs)
        .set({
          status: "pending",
          errorMessage:
            slot.reason === "paced"
              ? "Waiting for paced private-reply send slot."
              : "Rate limited or paused; retry scheduled.",
          updatedAt: now,
        })
        .where(eq(instagramDmLogs.id, logRow.id));
      const suffix = slot.slotAt ? `slot_${slot.slotAt.getTime()}` : `retry_${requeueAttempt + 1}`;
      await scheduleDelayedCommentRetry(deps.db, campaign.orgId, payload, slot.delayMs, suffix, slot.slotAt, now);
      dmDeferred = true;
      continue;
    }

    const claimed = await deps.db
      .update(instagramDmLogs)
      .set({
        attempts: sql`${instagramDmLogs.attempts} + 1`,
        dmDeliveryUnconfirmed: true,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(instagramDmLogs.id, logRow.id),
          ne(instagramDmLogs.status, "sent"),
          eq(instagramDmLogs.dmDeliveryUnconfirmed, false),
          lt(instagramDmLogs.attempts, MAX_COMMENT_SEND_ATTEMPTS),
        ),
      )
      .returning({ attempts: instagramDmLogs.attempts });
    if (claimed.length === 0) continue;
    const attemptsNow = claimed[0]?.attempts ?? logRow.attempts + 1;

    try {
      await sendCommentPrivateReplyLeg({
        deps,
        campaign,
        account: ctx.account,
        payload,
        trackedLinks,
        accessToken: ctx.accessToken,
        http: ctx.http,
      });
      await deps.db
        .update(instagramDmLogs)
        .set({
          status: "sent",
          dmSentAt: new Date(),
          dmDeliveryUnconfirmed: false,
          errorMessage: null,
          updatedAt: new Date(),
        })
        .where(eq(instagramDmLogs.id, logRow.id));
      await recordInstagramDeliverySuccess(deps.db, ctx.account.id).catch(() => {});
    } catch (error) {
      const sendError = classifyInstagramSendError(error);

      if (isInstagramRateLimited(sendError)) {
        const errNow = deps.now?.() ?? new Date();
        const retryAt = (error as { retryAt?: Date }).retryAt;
        const retryMs = retryAt
          ? Math.max(INSTAGRAM_THROTTLE_PAUSE_MS, retryAt.getTime() - errNow.getTime())
          : INSTAGRAM_THROTTLE_PAUSE_MS;
        await pauseInstagramAccount(deps.db, ctx.account.id, retryMs, "rate_limit", errNow).catch(() => {});
        if (attemptsNow < MAX_COMMENT_SEND_ATTEMPTS) {
          await deps.db
            .update(instagramDmLogs)
            .set({
              status: "pending",
              dmDeliveryUnconfirmed: false,
              errorMessage: formatInstagramError(sendError),
              updatedAt: errNow,
            })
            .where(eq(instagramDmLogs.id, logRow.id));
          await scheduleDelayedCommentRetry(
            deps.db,
            campaign.orgId,
            payload,
            retryMs,
            `throttle_${errNow.getTime()}`,
            undefined,
            errNow,
          );
          dmDeferred = true;
          continue;
        }
      }

      if (isInstagramThreadRefusal(sendError)) {
        const errNow = deps.now?.() ?? new Date();
        const accountBlocked = await recordInstagramThreadRefusal(
          deps.db,
          ctx.account.id,
          payload.commenterId,
          errNow,
        ).catch(() => false);
        if (accountBlocked && attemptsNow < MAX_COMMENT_SEND_ATTEMPTS) {
          await deps.db
            .update(instagramDmLogs)
            .set({
              status: "pending",
              dmDeliveryUnconfirmed: false,
              errorMessage: "Instagram paused new conversations from this account; retry scheduled.",
              updatedAt: errNow,
            })
            .where(eq(instagramDmLogs.id, logRow.id));
          await scheduleDelayedCommentRetry(
            deps.db,
            campaign.orgId,
            payload,
            INSTAGRAM_ACCOUNT_BLOCK_PAUSE_MS,
            `block_${errNow.getTime()}`,
            undefined,
            errNow,
          );
          dmDeferred = true;
          continue;
        }
      }

      const unconfirmed = isInstagramDeliveryUnconfirmed(sendError);
      await deps.db
        .update(instagramDmLogs)
        .set({
          status: "failed",
          dmDeliveryUnconfirmed: unconfirmed,
          errorMessage: formatInstagramError(sendError),
          updatedAt: new Date(),
        })
        .where(eq(instagramDmLogs.id, logRow.id));
      throw new PermanentJobError(formatInstagramError(sendError));
    }
  }
}

/** Processes button taps (`reveal:` / `followcheck:`) and 5-minute opening-DM read fallbacks. */
export async function processInstagramPostbackJob(
  deps: InstagramDmWorkerDeps,
  payload: InstagramPostbackJobPayload,
): Promise<void> {
  const isFollowCheck = payload.payload.startsWith("followcheck:");
  const isReveal = payload.payload.startsWith("reveal:");
  if (!isFollowCheck && !isReveal) return;

  const rest = payload.payload.slice(isFollowCheck ? "followcheck:".length : "reveal:".length);
  const [campaignId, marker] = rest.split(":");
  if (!campaignId || !UUID_RE.test(campaignId)) return;
  const fromOpeningDm = marker === "open";

  const ctx = await resolveInstagramAccountContext(deps.db, deps.connectors, payload.accountId);
  if (!ctx) return;

  const [campaign] = await deps.db
    .select()
    .from(instagramDmCampaigns)
    .where(
      and(
        eq(instagramDmCampaigns.id, campaignId),
        eq(instagramDmCampaigns.accountId, ctx.account.id),
        eq(instagramDmCampaigns.isActive, true),
      ),
    )
    .limit(1);
  if (!campaign) return;

  const dedupeId = `reveal:${payload.userId}`;
  if (payload.fallback) {
    const [existing] = await deps.db
      .select({ status: instagramDmLogs.status, dmDeliveryUnconfirmed: instagramDmLogs.dmDeliveryUnconfirmed })
      .from(instagramDmLogs)
      .where(and(eq(instagramDmLogs.campaignId, campaign.id), eq(instagramDmLogs.externalId, dedupeId)))
      .limit(1);
    if (existing?.status === "sent" || existing?.dmDeliveryUnconfirmed) return;
  }

  const recipientUsername = await resolveCachedOrGraphUsername(
    deps,
    ctx.account.id,
    payload.userId,
    ctx.accessToken,
    ctx.http,
  );
  const trackedLinks = await loadCampaignTrackedLinks(deps.db, campaign.id);
  const operationId = createHash("sha256")
    .update(
      JSON.stringify([
        ctx.account.id,
        campaign.id,
        payload.userId,
        payload.mid ?? (payload.fallback ? "read_fallback" : payload.payload),
      ]),
    )
    .digest("hex");

  const recheckDelays = deps.followRecheckDelaysMs ?? parseFollowRecheckDelays();
  if ((isFollowCheck || payload.fallback) && campaign.requireFollow) {
    const follows = await getInstagramUserFollowStatus(payload.userId, ctx.accessToken, ctx.http);
    if (payload.fallback && follows !== true) return;
    if (follows === false) {
      if (!fromOpeningDm) {
        const recheckAttempt = payload.recheckAttempt ?? 0;
        const delayMs = recheckDelays[recheckAttempt];
        if (delayMs && delayMs > 0) {
          const bucket = Math.floor(Date.now() / delayMs);
          await enqueue(deps.db, {
            orgId: campaign.orgId,
            kind: INSTAGRAM_DM_POSTBACK_JOB,
            payload: { ...payload, recheckAttempt: recheckAttempt + 1 },
            dedupeKey: `instagram_dm.recheck:${campaign.id}:${payload.userId}:${recheckAttempt + 1}:${bucket}`,
            runAt: new Date(Date.now() + delayMs),
          });
          return;
        }
        await deps.db
          .insert(instagramDmLogs)
          .values({
            orgId: campaign.orgId,
            campaignId: campaign.id,
            accountId: ctx.account.id,
            triggerKind: "postback",
            externalId: `follow_rejected:${payload.userId}`,
            recipientId: payload.userId,
            recipientUsername,
            triggerText: payload.payload,
            status: "follow_rejected",
          })
          .onConflictDoUpdate({
            target: [instagramDmLogs.campaignId, instagramDmLogs.externalId],
            set: { recipientUsername, status: "follow_rejected", updatedAt: new Date() },
          });
      }

      const recipientToken = hashTrackingValue(deps.secret, payload.userId);
      const promptText = renderDmMessage({
        message: campaign.followPromptMessage?.trim() || DEFAULT_FOLLOW_PROMPT,
        username: recipientUsername,
        trackedLinks: [],
        publicUrl: deps.publicUrl,
        recipientToken,
        includeLinks: false,
      });
      await sendWithDurableClaim(deps.db, campaign.orgId, `${operationId}:followprompt`, () =>
        sendInstagramButtonTemplate(
          ctx.account.instagramId,
          { id: payload.userId },
          promptText,
          [
            {
              type: "postback",
              title: (campaign.followPromptButtonLabel?.trim() || DEFAULT_FOLLOW_BUTTON).slice(0, 20),
              payload: `followcheck:${campaign.id}`,
            },
          ],
          ctx.accessToken,
          ctx.http,
        ),
      ).catch(() => {});
      return;
    }
  }

  try {
    const delivered = await sendWithDurableClaim(deps.db, campaign.orgId, operationId, () =>
      sendRevealDirectMessage({
        http: ctx.http,
        accessToken: ctx.accessToken,
        instagramId: ctx.account.instagramId,
        recipientId: payload.userId,
        recipientUsername,
        campaign,
        trackedLinks,
        publicUrl: deps.publicUrl,
        secret: deps.secret,
      }),
    );
    if (!delivered) return;

    await scheduleFollowUpJob(deps.db, campaign, ctx.account.instagramId, payload.userId, recipientUsername);

    const now = new Date();
    await deps.db
      .insert(instagramDmLogs)
      .values({
        orgId: campaign.orgId,
        campaignId: campaign.id,
        accountId: ctx.account.id,
        triggerKind: payload.fallback ? "read_fallback" : "postback",
        externalId: dedupeId,
        recipientId: payload.userId,
        recipientUsername,
        triggerText: payload.fallback ? "(read fallback)" : payload.payload,
        status: "sent",
        dmSentAt: now,
      })
      .onConflictDoUpdate({
        target: [instagramDmLogs.campaignId, instagramDmLogs.externalId],
        set: {
          recipientUsername,
          status: "sent",
          dmSentAt: now,
          dmDeliveryUnconfirmed: false,
          errorMessage: null,
          updatedAt: now,
        },
      });
  } catch (error) {
    const sendError = classifyInstagramSendError(error);
    if (payload.fallback && !isInstagramDeliveryUnconfirmed(sendError)) return;

    const unconfirmed = isInstagramDeliveryUnconfirmed(sendError);
    await deps.db
      .insert(instagramDmLogs)
      .values({
        orgId: campaign.orgId,
        campaignId: campaign.id,
        accountId: ctx.account.id,
        triggerKind: payload.fallback ? "read_fallback" : "postback",
        externalId: dedupeId,
        recipientId: payload.userId,
        recipientUsername,
        triggerText: payload.payload,
        status: "failed",
        dmDeliveryUnconfirmed: unconfirmed,
        errorMessage: formatInstagramError(sendError),
      })
      .onConflictDoUpdate({
        target: [instagramDmLogs.campaignId, instagramDmLogs.externalId],
        set: {
          status: "failed",
          dmDeliveryUnconfirmed: unconfirmed,
          errorMessage: formatInstagramError(sendError),
          updatedAt: new Date(),
        },
      });
    throw new PermanentJobError(formatInstagramError(sendError));
  }
}

/** Processes inbound DM and Story-reply keyword triggers (direct reveal or follow gate, skipping opening DM). */
export async function processInstagramMessageJob(
  deps: InstagramDmWorkerDeps,
  payload: InstagramMessageJobPayload,
): Promise<void> {
  const ctx = await resolveInstagramAccountContext(deps.db, deps.connectors, payload.accountId);
  if (!ctx) return;
  if (payload.senderId === ctx.account.instagramId) return;

  const campaigns = await deps.db
    .select()
    .from(instagramDmCampaigns)
    .where(
      and(
        eq(instagramDmCampaigns.accountId, ctx.account.id),
        eq(instagramDmCampaigns.dmTriggerEnabled, true),
        eq(instagramDmCampaigns.isActive, true),
      ),
    )
    .orderBy(asc(instagramDmCampaigns.createdAt), asc(instagramDmCampaigns.id));

  const dedupeId = `dm:${payload.messageId}`;

  for (const campaign of campaigns) {
    const match = campaign.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchInstagramKeywords(payload.messageText, campaign.keywords, campaign.wholeWordMatch);
    if (!match.matched) continue;

    const [existing] = await deps.db
      .select({ status: instagramDmLogs.status, dmDeliveryUnconfirmed: instagramDmLogs.dmDeliveryUnconfirmed })
      .from(instagramDmLogs)
      .where(and(eq(instagramDmLogs.campaignId, campaign.id), eq(instagramDmLogs.externalId, dedupeId)))
      .limit(1);
    if (existing?.status === "sent" || existing?.dmDeliveryUnconfirmed) continue;

    const recipientUsername = await resolveCachedOrGraphUsername(
      deps,
      ctx.account.id,
      payload.senderId,
      ctx.accessToken,
      ctx.http,
    );
    const trackedLinks = await loadCampaignTrackedLinks(deps.db, campaign.id);

    let sendFollowPrompt = false;
    if (campaign.requireFollow) {
      const follows = await getInstagramUserFollowStatus(payload.senderId, ctx.accessToken, ctx.http);
      sendFollowPrompt = follows !== true;
    }

    try {
      if (sendFollowPrompt) {
        const recipientToken = hashTrackingValue(deps.secret, payload.senderId);
        const promptText = renderDmMessage({
          message: campaign.followPromptMessage?.trim() || DEFAULT_FOLLOW_PROMPT,
          username: recipientUsername,
          trackedLinks: [],
          publicUrl: deps.publicUrl,
          recipientToken,
          includeLinks: false,
        });
        await sendInstagramButtonTemplate(
          ctx.account.instagramId,
          { id: payload.senderId },
          promptText,
          [
            {
              type: "postback",
              title: (campaign.followPromptButtonLabel?.trim() || DEFAULT_FOLLOW_BUTTON).slice(0, 20),
              payload: `followcheck:${campaign.id}`,
            },
          ],
          ctx.accessToken,
          ctx.http,
        );
      } else {
        await sendRevealDirectMessage({
          http: ctx.http,
          accessToken: ctx.accessToken,
          instagramId: ctx.account.instagramId,
          recipientId: payload.senderId,
          recipientUsername,
          campaign,
          trackedLinks,
          publicUrl: deps.publicUrl,
          secret: deps.secret,
        });
        await scheduleFollowUpJob(deps.db, campaign, ctx.account.instagramId, payload.senderId, recipientUsername);
      }

      const now = new Date();
      await deps.db
        .insert(instagramDmLogs)
        .values({
          orgId: campaign.orgId,
          campaignId: campaign.id,
          accountId: ctx.account.id,
          triggerKind: "message",
          externalId: dedupeId,
          recipientId: payload.senderId,
          recipientUsername,
          triggerText: payload.messageText,
          matchedKeyword: match.matchedKeyword,
          status: "sent",
          attempts: 1,
          dmSentAt: now,
        })
        .onConflictDoUpdate({
          target: [instagramDmLogs.campaignId, instagramDmLogs.externalId],
          set: {
            recipientUsername,
            status: "sent",
            dmSentAt: now,
            dmDeliveryUnconfirmed: false,
            errorMessage: null,
            updatedAt: now,
          },
        });
    } catch (error) {
      const sendError = classifyInstagramSendError(error);
      const unconfirmed = isInstagramDeliveryUnconfirmed(sendError);
      await deps.db
        .insert(instagramDmLogs)
        .values({
          orgId: campaign.orgId,
          campaignId: campaign.id,
          accountId: ctx.account.id,
          triggerKind: "message",
          externalId: dedupeId,
          recipientId: payload.senderId,
          recipientUsername,
          triggerText: payload.messageText,
          matchedKeyword: match.matchedKeyword,
          status: "failed",
          attempts: 1,
          dmDeliveryUnconfirmed: unconfirmed,
          errorMessage: formatInstagramError(sendError),
        })
        .onConflictDoUpdate({
          target: [instagramDmLogs.campaignId, instagramDmLogs.externalId],
          set: {
            status: "failed",
            attempts: sql`${instagramDmLogs.attempts} + 1`,
            dmDeliveryUnconfirmed: unconfirmed,
            errorMessage: formatInstagramError(sendError),
            updatedAt: new Date(),
          },
        });
      throw new PermanentJobError(formatInstagramError(sendError));
    }
  }
}

/** Sends the scheduled post-delivery appreciation message once per user per campaign (best-effort). */
export async function processInstagramFollowUpJob(
  deps: InstagramDmWorkerDeps,
  payload: InstagramFollowUpJobPayload,
): Promise<void> {
  if (!UUID_RE.test(payload.campaignId)) return;
  const ctx = await resolveInstagramAccountContext(deps.db, deps.connectors, payload.accountId);
  if (!ctx) return;

  const [campaign] = await deps.db
    .select()
    .from(instagramDmCampaigns)
    .where(
      and(
        eq(instagramDmCampaigns.id, payload.campaignId),
        eq(instagramDmCampaigns.accountId, ctx.account.id),
        eq(instagramDmCampaigns.isActive, true),
        eq(instagramDmCampaigns.followUpEnabled, true),
      ),
    )
    .limit(1);
  if (!campaign?.followUpMessage?.trim()) return;

  const username =
    payload.recipientUsername ??
    (await resolveCachedOrGraphUsername(deps, ctx.account.id, payload.userId, ctx.accessToken, ctx.http));

  const message = renderDmMessage({
    message: campaign.followUpMessage,
    username,
    trackedLinks: [],
    publicUrl: deps.publicUrl,
    includeLinks: false,
  });
  if (!message) return;

  const operationId = `followup:${campaign.id}:${payload.userId}`;
  const externalId = `followup:${payload.userId}`;
  try {
    const sent = await sendWithDurableClaim(deps.db, campaign.orgId, operationId, () =>
      sendInstagramDirectMessage(ctx.account.instagramId, payload.userId, message, ctx.accessToken, ctx.http),
    );
    if (!sent) return;

    const now = new Date();
    await deps.db
      .insert(instagramDmLogs)
      .values({
        orgId: campaign.orgId,
        campaignId: campaign.id,
        accountId: ctx.account.id,
        triggerKind: "follow_up",
        externalId,
        recipientId: payload.userId,
        recipientUsername: username,
        triggerText: "(follow-up)",
        status: "sent",
        dmSentAt: now,
      })
      .onConflictDoUpdate({
        target: [instagramDmLogs.campaignId, instagramDmLogs.externalId],
        set: { status: "sent", dmSentAt: now, errorMessage: null, updatedAt: now },
      });
  } catch (error) {
    const sendError = classifyInstagramSendError(error);
    deps.log?.warn("Instagram appreciation follow-up failed", {
      campaignId: campaign.id,
      error: formatInstagramError(sendError),
    });
    await deps.db
      .insert(instagramDmLogs)
      .values({
        orgId: campaign.orgId,
        campaignId: campaign.id,
        accountId: ctx.account.id,
        triggerKind: "follow_up",
        externalId,
        recipientId: payload.userId,
        recipientUsername: username,
        triggerText: "(follow-up)",
        status: "failed",
        dmDeliveryUnconfirmed: isInstagramDeliveryUnconfirmed(sendError),
        errorMessage: formatInstagramError(sendError),
      })
      .onConflictDoNothing();
  }
}

/** Returns Outbox job handlers for all Instagram DM automation job kinds (`instagram_dm.*`). */
export function instagramDmJobHandlers(deps: InstagramDmWorkerDeps): JobHandlers {
  return {
    [INSTAGRAM_DM_COMMENT_JOB]: (job: OutboxJob) =>
      processInstagramCommentJob(deps, job.payload as unknown as InstagramCommentJobPayload),
    [INSTAGRAM_DM_POSTBACK_JOB]: (job: OutboxJob) =>
      processInstagramPostbackJob(deps, job.payload as unknown as InstagramPostbackJobPayload),
    [INSTAGRAM_DM_MESSAGE_JOB]: (job: OutboxJob) =>
      processInstagramMessageJob(deps, job.payload as unknown as InstagramMessageJobPayload),
    [INSTAGRAM_DM_FOLLOWUP_JOB]: (job: OutboxJob) =>
      processInstagramFollowUpJob(deps, job.payload as unknown as InstagramFollowUpJobPayload),
  };
}
