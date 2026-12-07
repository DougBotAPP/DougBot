import { and, asc, count, type Database, desc, eq, inArray, isNull, lt, schema, sql } from "@dougbot/db";
import { recordAudit } from "../audit";
import type { ConnectorDeps } from "../connectors/connections";
import { type InstagramMediaSummary, listInstagramMedia } from "../connectors/native/instagram";
import { NotFoundError, ValidationError } from "../errors";
import { can, requireActiveMembership, requirePermission } from "../organizations";
import { extractInlineUrls, generateTrackingSlug, validateDestinationUrl } from "./tracking";
import { resolveInstagramAccountContext } from "./worker";

const { instagramAccounts, instagramDmCampaigns, instagramDmLogs, instagramLinkClicks, instagramTrackedLinks } = schema;

const MAX_LINKS_PER_CAMPAIGN = 3;
const MAX_KEYWORDS = 50;
const MAX_PUBLIC_REPLIES = 10;

export interface CampaignLinkInput {
  id?: string;
  label?: string | null;
  destinationUrl: string;
}

export interface CreateInstagramCampaignInput {
  accountId: string;
  name: string;
  postId?: string | null;
  postUrl?: string | null;
  postCaption?: string | null;
  postThumbnailUrl?: string | null;
  matchAnyPost?: boolean;
  pendingNextReel?: boolean;
  dmTriggerEnabled?: boolean;
  keywords?: string[];
  matchAnyWord?: boolean;
  wholeWordMatch?: boolean;
  dmMessage: string;
  linkButtonLabel?: string | null;
  openingDmEnabled?: boolean;
  openingDmMessage?: string | null;
  openingDmButtonLabel?: string | null;
  requireFollow?: boolean;
  followPromptMessage?: string | null;
  followPromptButtonLabel?: string | null;
  followUpEnabled?: boolean;
  followUpMessage?: string | null;
  followUpDelayMinutes?: number;
  publicReplyEnabled?: boolean;
  publicReplyMessages?: string[];
  isActive?: boolean;
  links?: CampaignLinkInput[];
}

export type UpdateInstagramCampaignInput = Partial<Omit<CreateInstagramCampaignInput, "accountId">>;

export interface TrackedLinkOutput {
  id: string;
  slug: string;
  label: string | null;
  destinationUrl: string;
  position: number;
  clicks: number;
}

export interface CampaignStatsOutput {
  sent: number;
  failed: number;
  clicks: number;
  uniqueClicks: number;
  ctr: number;
}

export interface InstagramDmCampaignView {
  id: string;
  orgId: string;
  accountId: string;
  accountUsername: string | null;
  name: string;
  postId: string | null;
  postUrl: string | null;
  postCaption: string | null;
  postThumbnailUrl: string | null;
  matchAnyPost: boolean;
  pendingNextReel: boolean;
  dmTriggerEnabled: boolean;
  keywords: string[];
  matchAnyWord: boolean;
  wholeWordMatch: boolean;
  dmMessage: string;
  linkButtonLabel: string | null;
  openingDmEnabled: boolean;
  openingDmMessage: string | null;
  openingDmButtonLabel: string | null;
  requireFollow: boolean;
  followPromptMessage: string | null;
  followPromptButtonLabel: string | null;
  followUpEnabled: boolean;
  followUpMessage: string | null;
  followUpDelayMinutes: number;
  publicReplyEnabled: boolean;
  publicReplyMessages: string[];
  isActive: boolean;
  trackedLinks: TrackedLinkOutput[];
  stats: CampaignStatsOutput;
  createdAt: string;
  updatedAt: string;
}

export interface InstagramDmAccountView {
  id: string;
  instagramId: string;
  username: string;
  name: string | null;
  profilePictureUrl: string | null;
  followersCount: number | null;
  webhookSubscribed: boolean;
  webhookError: string | null;
  pausedUntil: string | null;
  pauseReason: string | null;
  campaignCount: number;
  activeCampaignCount: number;
}

export interface InstagramDmOverview {
  configured: boolean;
  manage: boolean;
  accounts: InstagramDmAccountView[];
  summary: {
    campaigns: number;
    activeCampaigns: number;
    dmsSent: number;
    clicks: number;
    uniqueClicks: number;
    ctr: number;
  };
}

export interface InstagramDmLogView {
  id: string;
  campaignId: string;
  campaignName: string;
  accountId: string;
  triggerKind: string;
  externalId: string;
  recipientId: string;
  recipientUsername: string | null;
  triggerText: string;
  matchedKeyword: string | null;
  status: string;
  attempts: number;
  dmSentAt: string | null;
  dmDeliveryUnconfirmed: boolean;
  errorMessage: string | null;
  publicReplySentAt: string | null;
  publicReplyDeliveryUnconfirmed: boolean;
  publicReplyError: string | null;
  createdAt: string;
}

function cleanText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function normalizeKeywords(input: readonly string[] | undefined): string[] {
  if (!input) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed.slice(0, 80));
    if (out.length >= MAX_KEYWORDS) break;
  }
  return out;
}

function normalizePublicReplies(input: readonly string[] | undefined): string[] {
  if (!input) return [];
  return input
    .map((s) => s.trim().slice(0, 300))
    .filter(Boolean)
    .slice(0, MAX_PUBLIC_REPLIES);
}

function normalizeLinks(
  links: readonly CampaignLinkInput[] | undefined,
  dmMessage: string,
): Array<{ id?: string; label: string | null; destinationUrl: string }> {
  if (links !== undefined) {
    if (links.length > MAX_LINKS_PER_CAMPAIGN) {
      throw new ValidationError(
        `At most ${MAX_LINKS_PER_CAMPAIGN} tracked links are supported`,
        "instagram_dm.too_many_links",
      );
    }
    return links.map((link) => ({
      ...(link.id ? { id: link.id } : {}),
      label: cleanText(link.label, 20),
      destinationUrl: validateDestinationUrl(link.destinationUrl),
    }));
  }
  return extractInlineUrls(dmMessage)
    .slice(0, MAX_LINKS_PER_CAMPAIGN)
    .map((destinationUrl) => ({ label: null, destinationUrl }));
}

function computeCtr(uniqueClicks: number, sent: number): number {
  if (sent <= 0) return 0;
  return Math.round((uniqueClicks / sent) * 10_000) / 100;
}

async function hydrateCampaigns(
  db: Database,
  rows: Array<{ campaign: typeof instagramDmCampaigns.$inferSelect; accountUsername: string | null }>,
): Promise<InstagramDmCampaignView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.campaign.id);

  const [links, linkClicks, dmCounts, clickCounts] = await Promise.all([
    db
      .select()
      .from(instagramTrackedLinks)
      .where(inArray(instagramTrackedLinks.campaignId, ids))
      .orderBy(
        asc(instagramTrackedLinks.position),
        asc(instagramTrackedLinks.createdAt),
        asc(instagramTrackedLinks.id),
      ),
    db
      .select({
        trackedLinkId: instagramLinkClicks.trackedLinkId,
        n: count(),
      })
      .from(instagramLinkClicks)
      .where(inArray(instagramLinkClicks.campaignId, ids))
      .groupBy(instagramLinkClicks.trackedLinkId),
    db
      .select({
        campaignId: instagramDmLogs.campaignId,
        status: instagramDmLogs.status,
        n: count(),
      })
      .from(instagramDmLogs)
      .where(inArray(instagramDmLogs.campaignId, ids))
      .groupBy(instagramDmLogs.campaignId, instagramDmLogs.status),
    db
      .select({
        campaignId: instagramLinkClicks.campaignId,
        clicks: count(),
        uniqueClicks: sql<number>`count(distinct coalesce(${instagramLinkClicks.recipientHash}, ${instagramLinkClicks.ipHash}, ${instagramLinkClicks.id}::text))::int`,
      })
      .from(instagramLinkClicks)
      .where(inArray(instagramLinkClicks.campaignId, ids))
      .groupBy(instagramLinkClicks.campaignId),
  ]);

  const clicksByLink = new Map(linkClicks.map((r) => [r.trackedLinkId, Number(r.n ?? 0)]));
  const linksByCampaign = new Map<string, TrackedLinkOutput[]>();
  for (const link of links) {
    const arr = linksByCampaign.get(link.campaignId) ?? [];
    arr.push({
      id: link.id,
      slug: link.slug,
      label: link.label,
      destinationUrl: link.destinationUrl,
      position: link.position,
      clicks: clicksByLink.get(link.id) ?? 0,
    });
    linksByCampaign.set(link.campaignId, arr);
  }

  const sentMap = new Map<string, number>();
  const failedMap = new Map<string, number>();
  for (const row of dmCounts) {
    if (row.status === "sent") sentMap.set(row.campaignId, Number(row.n ?? 0));
    if (row.status === "failed") failedMap.set(row.campaignId, Number(row.n ?? 0));
  }

  const clickMap = new Map(
    clickCounts.map((c) => [
      c.campaignId,
      { clicks: Number(c.clicks ?? 0), uniqueClicks: Number(c.uniqueClicks ?? 0) },
    ]),
  );

  return rows.map(({ campaign, accountUsername }) => {
    const sent = sentMap.get(campaign.id) ?? 0;
    const failed = failedMap.get(campaign.id) ?? 0;
    const click = clickMap.get(campaign.id) ?? { clicks: 0, uniqueClicks: 0 };
    return {
      id: campaign.id,
      orgId: campaign.orgId,
      accountId: campaign.accountId,
      accountUsername,
      name: campaign.name,
      postId: campaign.postId,
      postUrl: campaign.postUrl,
      postCaption: campaign.postCaption,
      postThumbnailUrl: campaign.postThumbnailUrl,
      matchAnyPost: campaign.matchAnyPost,
      pendingNextReel: campaign.pendingNextReel,
      dmTriggerEnabled: campaign.dmTriggerEnabled,
      keywords: campaign.keywords,
      matchAnyWord: campaign.matchAnyWord,
      wholeWordMatch: campaign.wholeWordMatch,
      dmMessage: campaign.dmMessage,
      linkButtonLabel: campaign.linkButtonLabel,
      openingDmEnabled: campaign.openingDmEnabled,
      openingDmMessage: campaign.openingDmMessage,
      openingDmButtonLabel: campaign.openingDmButtonLabel,
      requireFollow: campaign.requireFollow,
      followPromptMessage: campaign.followPromptMessage,
      followPromptButtonLabel: campaign.followPromptButtonLabel,
      followUpEnabled: campaign.followUpEnabled,
      followUpMessage: campaign.followUpMessage,
      followUpDelayMinutes: campaign.followUpDelayMinutes,
      publicReplyEnabled: campaign.publicReplyEnabled,
      publicReplyMessages: campaign.publicReplyMessages,
      isActive: campaign.isActive,
      trackedLinks: linksByCampaign.get(campaign.id) ?? [],
      stats: {
        sent,
        failed,
        clicks: click.clicks,
        uniqueClicks: click.uniqueClicks,
        ctr: computeCtr(click.uniqueClicks, sent),
      },
      createdAt: campaign.createdAt.toISOString(),
      updatedAt: campaign.updatedAt.toISOString(),
    };
  });
}

/** Returns connected Instagram accounts, pause status, and workspace DM/CTR KPIs. */
export async function listInstagramDmOverview(
  db: Database,
  actorId: string,
  orgId: string,
  configured: boolean,
): Promise<InstagramDmOverview> {
  const membership = await requireActiveMembership(db, actorId, orgId);
  const manage = can(membership, "manage_connectors");

  const [accountRows, campaignCounts, dmSentRow, clickSummary] = await Promise.all([
    db
      .select()
      .from(instagramAccounts)
      .where(and(eq(instagramAccounts.orgId, orgId), isNull(instagramAccounts.revokedAt)))
      .orderBy(asc(instagramAccounts.createdAt)),
    db
      .select({
        accountId: instagramDmCampaigns.accountId,
        isActive: instagramDmCampaigns.isActive,
        n: count(),
      })
      .from(instagramDmCampaigns)
      .where(eq(instagramDmCampaigns.orgId, orgId))
      .groupBy(instagramDmCampaigns.accountId, instagramDmCampaigns.isActive),
    db
      .select({ n: count() })
      .from(instagramDmLogs)
      .where(and(eq(instagramDmLogs.orgId, orgId), eq(instagramDmLogs.status, "sent"))),
    db
      .select({
        clicks: count(),
        uniqueClicks: sql<number>`count(distinct coalesce(${instagramLinkClicks.recipientHash}, ${instagramLinkClicks.ipHash}, ${instagramLinkClicks.id}::text))::int`,
      })
      .from(instagramLinkClicks)
      .where(eq(instagramLinkClicks.orgId, orgId)),
  ]);

  const totalPerAccount = new Map<string, number>();
  const activePerAccount = new Map<string, number>();
  let totalCampaigns = 0;
  let activeCampaigns = 0;

  for (const row of campaignCounts) {
    const n = Number(row.n ?? 0);
    totalCampaigns += n;
    totalPerAccount.set(row.accountId, (totalPerAccount.get(row.accountId) ?? 0) + n);
    if (row.isActive) {
      activeCampaigns += n;
      activePerAccount.set(row.accountId, (activePerAccount.get(row.accountId) ?? 0) + n);
    }
  }

  const dmsSent = Number(dmSentRow[0]?.n ?? 0);
  const clicks = Number(clickSummary[0]?.clicks ?? 0);
  const uniqueClicks = Number(clickSummary[0]?.uniqueClicks ?? 0);

  return {
    configured,
    manage,
    accounts: accountRows.map((a) => ({
      id: a.id,
      instagramId: a.instagramId,
      username: a.username,
      name: a.name,
      profilePictureUrl: a.profilePictureUrl,
      followersCount: a.followersCount,
      webhookSubscribed: a.webhookSubscribed,
      webhookError: a.webhookError,
      pausedUntil: a.pausedUntil ? a.pausedUntil.toISOString() : null,
      pauseReason: a.pauseReason,
      campaignCount: totalPerAccount.get(a.id) ?? 0,
      activeCampaignCount: activePerAccount.get(a.id) ?? 0,
    })),
    summary: {
      campaigns: totalCampaigns,
      activeCampaigns,
      dmsSent,
      clicks,
      uniqueClicks,
      ctr: computeCtr(uniqueClicks, dmsSent),
    },
  };
}

/** Lists recent posts/reels for an active connected Instagram account (`GET .../media`). */
export async function listInstagramAccountMediaForOrg(
  deps: { db: Database; connectors: ConnectorDeps },
  actorId: string,
  orgId: string,
  accountId: string,
): Promise<InstagramMediaSummary[]> {
  await requireActiveMembership(deps.db, actorId, orgId);
  const ctx = await resolveInstagramAccountContext(deps.db, deps.connectors, accountId);
  if (!ctx || ctx.account.orgId !== orgId) {
    throw new NotFoundError("Instagram account not found", "instagram_dm.account_not_found");
  }
  return listInstagramMedia(ctx.account.instagramId, ctx.accessToken, ctx.http, 25);
}

/** Manually clears an active rate-limit or account-block pause on an Instagram account. */
export async function resumeInstagramAccount(
  db: Database,
  actorId: string,
  orgId: string,
  accountId: string,
): Promise<void> {
  await requirePermission(db, actorId, orgId, "manage_connectors");
  const updated = await db
    .update(instagramAccounts)
    .set({ pausedUntil: null, pauseReason: null, refusalBurstIds: [], updatedAt: new Date() })
    .where(
      and(eq(instagramAccounts.id, accountId), eq(instagramAccounts.orgId, orgId), isNull(instagramAccounts.revokedAt)),
    )
    .returning({ id: instagramAccounts.id });
  if (updated.length === 0) {
    throw new NotFoundError("Instagram account not found", "instagram_dm.account_not_found");
  }
  await recordAudit(db, {
    orgId,
    actor: { type: "person", id: actorId },
    action: "instagram_dm.account_resumed",
    target: { type: "instagram_account", id: accountId },
  });
}

export async function listInstagramDmCampaigns(
  db: Database,
  actorId: string,
  orgId: string,
  options: { accountId?: string } = {},
): Promise<InstagramDmCampaignView[]> {
  await requireActiveMembership(db, actorId, orgId);
  const rows = await db
    .select({
      campaign: instagramDmCampaigns,
      accountUsername: instagramAccounts.username,
    })
    .from(instagramDmCampaigns)
    .leftJoin(instagramAccounts, eq(instagramDmCampaigns.accountId, instagramAccounts.id))
    .where(
      and(
        eq(instagramDmCampaigns.orgId, orgId),
        ...(options.accountId ? [eq(instagramDmCampaigns.accountId, options.accountId)] : []),
      ),
    )
    .orderBy(desc(instagramDmCampaigns.createdAt), asc(instagramDmCampaigns.id));

  return hydrateCampaigns(db, rows);
}

export async function getInstagramDmCampaign(
  db: Database,
  actorId: string,
  orgId: string,
  campaignId: string,
): Promise<InstagramDmCampaignView> {
  await requireActiveMembership(db, actorId, orgId);
  const [row] = await db
    .select({
      campaign: instagramDmCampaigns,
      accountUsername: instagramAccounts.username,
    })
    .from(instagramDmCampaigns)
    .leftJoin(instagramAccounts, eq(instagramDmCampaigns.accountId, instagramAccounts.id))
    .where(and(eq(instagramDmCampaigns.id, campaignId), eq(instagramDmCampaigns.orgId, orgId)))
    .limit(1);
  if (!row) {
    throw new NotFoundError("Instagram DM campaign not found", "instagram_dm.campaign_not_found");
  }
  const [hydrated] = await hydrateCampaigns(db, [row]);
  if (!hydrated) {
    throw new NotFoundError("Instagram DM campaign not found", "instagram_dm.campaign_not_found");
  }
  return hydrated;
}

/** Creates a DM automation campaign and generates unique `/r/:slug` tracked links. */
export async function createInstagramDmCampaign(
  db: Database,
  actorId: string,
  orgId: string,
  input: CreateInstagramCampaignInput,
): Promise<InstagramDmCampaignView> {
  await requirePermission(db, actorId, orgId, "manage_connectors");
  const name = cleanText(input.name, 120);
  const dmMessage = cleanText(input.dmMessage, 1000);
  if (!name) throw new ValidationError("Campaign name is required", "instagram_dm.invalid_name");
  if (!dmMessage) throw new ValidationError("DM message is required", "instagram_dm.invalid_message");

  const [account] = await db
    .select({ id: instagramAccounts.id })
    .from(instagramAccounts)
    .where(
      and(
        eq(instagramAccounts.id, input.accountId),
        eq(instagramAccounts.orgId, orgId),
        isNull(instagramAccounts.revokedAt),
      ),
    )
    .limit(1);
  if (!account) {
    throw new NotFoundError("Instagram account not found", "instagram_dm.account_not_found");
  }

  const keywords = normalizeKeywords(input.keywords);
  const matchAnyWord = Boolean(input.matchAnyWord);
  if (!matchAnyWord && keywords.length === 0) {
    throw new ValidationError("Add at least one keyword or enable Match any word", "instagram_dm.keywords_required");
  }

  const normalizedLinks = normalizeLinks(input.links, dmMessage);
  const publicReplies = normalizePublicReplies(input.publicReplyMessages);

  const created = await db.transaction(async (tx) => {
    const [campaign] = await tx
      .insert(instagramDmCampaigns)
      .values({
        orgId,
        accountId: account.id,
        name,
        postId: input.matchAnyPost || input.pendingNextReel ? null : cleanText(input.postId, 120),
        postUrl: cleanText(input.postUrl, 500),
        postCaption: cleanText(input.postCaption, 1000),
        postThumbnailUrl: cleanText(input.postThumbnailUrl, 1000),
        matchAnyPost: Boolean(input.matchAnyPost),
        pendingNextReel: Boolean(input.pendingNextReel && !input.matchAnyPost && !input.postId),
        dmTriggerEnabled: Boolean(input.dmTriggerEnabled),
        keywords,
        matchAnyWord,
        wholeWordMatch: input.wholeWordMatch ?? true,
        dmMessage,
        linkButtonLabel: cleanText(input.linkButtonLabel, 20),
        openingDmEnabled: Boolean(input.openingDmEnabled),
        openingDmMessage: cleanText(input.openingDmMessage, 1000),
        openingDmButtonLabel: cleanText(input.openingDmButtonLabel, 20),
        requireFollow: Boolean(input.requireFollow),
        followPromptMessage: cleanText(input.followPromptMessage, 1000),
        followPromptButtonLabel: cleanText(input.followPromptButtonLabel, 20),
        followUpEnabled: Boolean(input.followUpEnabled),
        followUpMessage: cleanText(input.followUpMessage, 1000),
        followUpDelayMinutes: Math.min(Math.max(Math.trunc(input.followUpDelayMinutes ?? 0), 0), 1440),
        publicReplyEnabled: Boolean(input.publicReplyEnabled),
        publicReplyMessages: publicReplies,
        isActive: input.isActive ?? true,
        createdBy: actorId,
      })
      .returning();

    if (!campaign) throw new Error("Failed to insert Instagram DM campaign");

    if (normalizedLinks.length > 0) {
      await tx.insert(instagramTrackedLinks).values(
        normalizedLinks.map((link, position) => ({
          orgId,
          campaignId: campaign.id,
          slug: generateTrackingSlug(),
          label: link.label,
          destinationUrl: link.destinationUrl,
          position,
        })),
      );
    }

    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "instagram_dm.campaign_created",
      target: { type: "instagram_dm_campaign", id: campaign.id },
      details: { name: campaign.name, accountId: account.id },
    });

    return campaign;
  });

  return getInstagramDmCampaign(db, actorId, orgId, created.id);
}

/**
 * Updates a DM automation campaign while preserving existing `/r/:slug` codes whenever a tracked link retains its ID
 * or destination URL, so already-delivered DMs never break.
 */
export async function updateInstagramDmCampaign(
  db: Database,
  actorId: string,
  orgId: string,
  campaignId: string,
  patch: UpdateInstagramCampaignInput,
): Promise<InstagramDmCampaignView> {
  await requirePermission(db, actorId, orgId, "manage_connectors");

  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(instagramDmCampaigns)
      .where(and(eq(instagramDmCampaigns.id, campaignId), eq(instagramDmCampaigns.orgId, orgId)))
      .for("update");
    if (!existing) {
      throw new NotFoundError("Instagram DM campaign not found", "instagram_dm.campaign_not_found");
    }

    const nextName = patch.name !== undefined ? cleanText(patch.name, 120) : existing.name;
    const nextMessage = patch.dmMessage !== undefined ? cleanText(patch.dmMessage, 1000) : existing.dmMessage;
    if (!nextName) throw new ValidationError("Campaign name is required", "instagram_dm.invalid_name");
    if (!nextMessage) throw new ValidationError("DM message is required", "instagram_dm.invalid_message");

    const nextKeywords = patch.keywords !== undefined ? normalizeKeywords(patch.keywords) : existing.keywords;
    const nextMatchAnyWord = patch.matchAnyWord !== undefined ? patch.matchAnyWord : existing.matchAnyWord;
    if (!nextMatchAnyWord && nextKeywords.length === 0) {
      throw new ValidationError("Add at least one keyword or enable Match any word", "instagram_dm.keywords_required");
    }

    const nextMatchAnyPost = patch.matchAnyPost !== undefined ? patch.matchAnyPost : existing.matchAnyPost;
    const nextPendingReel = patch.pendingNextReel !== undefined ? patch.pendingNextReel : existing.pendingNextReel;
    const rawPostId = patch.postId !== undefined ? cleanText(patch.postId, 120) : existing.postId;
    const nextPostId = nextMatchAnyPost || nextPendingReel ? null : rawPostId;

    await tx
      .update(instagramDmCampaigns)
      .set({
        name: nextName,
        postId: nextPostId,
        postUrl: patch.postUrl !== undefined ? cleanText(patch.postUrl, 500) : existing.postUrl,
        postCaption: patch.postCaption !== undefined ? cleanText(patch.postCaption, 1000) : existing.postCaption,
        postThumbnailUrl:
          patch.postThumbnailUrl !== undefined ? cleanText(patch.postThumbnailUrl, 1000) : existing.postThumbnailUrl,
        matchAnyPost: nextMatchAnyPost,
        pendingNextReel: nextPendingReel && !nextMatchAnyPost && !nextPostId,
        dmTriggerEnabled: patch.dmTriggerEnabled ?? existing.dmTriggerEnabled,
        keywords: nextKeywords,
        matchAnyWord: nextMatchAnyWord,
        wholeWordMatch: patch.wholeWordMatch ?? existing.wholeWordMatch,
        dmMessage: nextMessage,
        linkButtonLabel:
          patch.linkButtonLabel !== undefined ? cleanText(patch.linkButtonLabel, 20) : existing.linkButtonLabel,
        openingDmEnabled: patch.openingDmEnabled ?? existing.openingDmEnabled,
        openingDmMessage:
          patch.openingDmMessage !== undefined ? cleanText(patch.openingDmMessage, 1000) : existing.openingDmMessage,
        openingDmButtonLabel:
          patch.openingDmButtonLabel !== undefined
            ? cleanText(patch.openingDmButtonLabel, 20)
            : existing.openingDmButtonLabel,
        requireFollow: patch.requireFollow ?? existing.requireFollow,
        followPromptMessage:
          patch.followPromptMessage !== undefined
            ? cleanText(patch.followPromptMessage, 1000)
            : existing.followPromptMessage,
        followPromptButtonLabel:
          patch.followPromptButtonLabel !== undefined
            ? cleanText(patch.followPromptButtonLabel, 20)
            : existing.followPromptButtonLabel,
        followUpEnabled: patch.followUpEnabled ?? existing.followUpEnabled,
        followUpMessage:
          patch.followUpMessage !== undefined ? cleanText(patch.followUpMessage, 1000) : existing.followUpMessage,
        followUpDelayMinutes:
          patch.followUpDelayMinutes !== undefined
            ? Math.min(Math.max(Math.trunc(patch.followUpDelayMinutes), 0), 1440)
            : existing.followUpDelayMinutes,
        publicReplyEnabled: patch.publicReplyEnabled ?? existing.publicReplyEnabled,
        publicReplyMessages:
          patch.publicReplyMessages !== undefined
            ? normalizePublicReplies(patch.publicReplyMessages)
            : existing.publicReplyMessages,
        isActive: patch.isActive ?? existing.isActive,
        updatedAt: new Date(),
      })
      .where(eq(instagramDmCampaigns.id, campaignId));

    if (patch.links !== undefined) {
      const normalized = normalizeLinks(patch.links, nextMessage);
      const existingLinks = await tx
        .select()
        .from(instagramTrackedLinks)
        .where(eq(instagramTrackedLinks.campaignId, campaignId));
      const byId = new Map(existingLinks.map((l) => [l.id, l]));
      const byUrl = new Map(existingLinks.map((l) => [l.destinationUrl, l]));
      const keptIds = new Set<string>();
      const now = new Date();

      for (let position = 0; position < normalized.length; position++) {
        const item = normalized[position];
        if (!item) continue;
        const reuse = (item.id ? byId.get(item.id) : undefined) ?? byUrl.get(item.destinationUrl);
        if (reuse && !keptIds.has(reuse.id)) {
          keptIds.add(reuse.id);
          await tx
            .update(instagramTrackedLinks)
            .set({
              label: item.label,
              destinationUrl: item.destinationUrl,
              position,
              updatedAt: now,
            })
            .where(eq(instagramTrackedLinks.id, reuse.id));
        } else {
          const [inserted] = await tx
            .insert(instagramTrackedLinks)
            .values({
              orgId,
              campaignId,
              slug: generateTrackingSlug(),
              label: item.label,
              destinationUrl: item.destinationUrl,
              position,
            })
            .returning({ id: instagramTrackedLinks.id });
          if (inserted) keptIds.add(inserted.id);
        }
      }

      const toDelete = existingLinks.filter((l) => !keptIds.has(l.id)).map((l) => l.id);
      if (toDelete.length > 0) {
        await tx.delete(instagramTrackedLinks).where(inArray(instagramTrackedLinks.id, toDelete));
      }
    }

    await recordAudit(tx, {
      orgId,
      actor: { type: "person", id: actorId },
      action: "instagram_dm.campaign_updated",
      target: { type: "instagram_dm_campaign", id: campaignId },
      details: { name: nextName },
    });
  });

  return getInstagramDmCampaign(db, actorId, orgId, campaignId);
}

export async function deleteInstagramDmCampaign(
  db: Database,
  actorId: string,
  orgId: string,
  campaignId: string,
): Promise<void> {
  await requirePermission(db, actorId, orgId, "manage_connectors");
  const deleted = await db
    .delete(instagramDmCampaigns)
    .where(and(eq(instagramDmCampaigns.id, campaignId), eq(instagramDmCampaigns.orgId, orgId)))
    .returning({ id: instagramDmCampaigns.id, name: instagramDmCampaigns.name });
  if (deleted.length === 0) {
    throw new NotFoundError("Instagram DM campaign not found", "instagram_dm.campaign_not_found");
  }
  await recordAudit(db, {
    orgId,
    actor: { type: "person", id: actorId },
    action: "instagram_dm.campaign_deleted",
    target: { type: "instagram_dm_campaign", id: campaignId },
    details: { name: deleted[0]?.name ?? "" },
  });
}

/** Clones an existing campaign into a paused draft with fresh tracked-link slugs. */
export async function duplicateInstagramDmCampaign(
  db: Database,
  actorId: string,
  orgId: string,
  campaignId: string,
): Promise<InstagramDmCampaignView> {
  const source = await getInstagramDmCampaign(db, actorId, orgId, campaignId);
  return createInstagramDmCampaign(db, actorId, orgId, {
    accountId: source.accountId,
    name: `${source.name} (cópia)`.slice(0, 120),
    postId: source.postId,
    postUrl: source.postUrl,
    postCaption: source.postCaption,
    postThumbnailUrl: source.postThumbnailUrl,
    matchAnyPost: source.matchAnyPost,
    pendingNextReel: source.pendingNextReel,
    dmTriggerEnabled: source.dmTriggerEnabled,
    keywords: source.keywords,
    matchAnyWord: source.matchAnyWord,
    wholeWordMatch: source.wholeWordMatch,
    dmMessage: source.dmMessage,
    linkButtonLabel: source.linkButtonLabel,
    openingDmEnabled: source.openingDmEnabled,
    openingDmMessage: source.openingDmMessage,
    openingDmButtonLabel: source.openingDmButtonLabel,
    requireFollow: source.requireFollow,
    followPromptMessage: source.followPromptMessage,
    followPromptButtonLabel: source.followPromptButtonLabel,
    followUpEnabled: source.followUpEnabled,
    followUpMessage: source.followUpMessage,
    followUpDelayMinutes: source.followUpDelayMinutes,
    publicReplyEnabled: source.publicReplyEnabled,
    publicReplyMessages: source.publicReplyMessages,
    isActive: false,
    links: source.trackedLinks.map((l) => ({ label: l.label, destinationUrl: l.destinationUrl })),
  });
}

/** Lists delivery logs newest-first with cursor pagination by `createdAt` ISO timestamp. */
export async function listInstagramDmLogs(
  db: Database,
  actorId: string,
  orgId: string,
  options: { campaignId?: string; accountId?: string; status?: string; limit?: number; before?: string } = {},
): Promise<{ logs: InstagramDmLogView[]; next: string | null }> {
  await requireActiveMembership(db, actorId, orgId);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
  const beforeDate = options.before ? new Date(options.before) : null;
  const validBefore = beforeDate && !Number.isNaN(beforeDate.getTime()) ? beforeDate : null;

  const rows = await db
    .select({
      log: instagramDmLogs,
      campaignName: instagramDmCampaigns.name,
    })
    .from(instagramDmLogs)
    .innerJoin(instagramDmCampaigns, eq(instagramDmLogs.campaignId, instagramDmCampaigns.id))
    .where(
      and(
        eq(instagramDmLogs.orgId, orgId),
        ...(options.campaignId ? [eq(instagramDmLogs.campaignId, options.campaignId)] : []),
        ...(options.accountId ? [eq(instagramDmLogs.accountId, options.accountId)] : []),
        ...(options.status ? [eq(instagramDmLogs.status, options.status)] : []),
        ...(validBefore ? [lt(instagramDmLogs.createdAt, validBefore)] : []),
      ),
    )
    .orderBy(desc(instagramDmLogs.createdAt), desc(instagramDmLogs.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];

  return {
    logs: page.map(({ log, campaignName }) => ({
      id: log.id,
      campaignId: log.campaignId,
      campaignName,
      accountId: log.accountId,
      triggerKind: log.triggerKind,
      externalId: log.externalId,
      recipientId: log.recipientId,
      recipientUsername: log.recipientUsername,
      triggerText: log.triggerText,
      matchedKeyword: log.matchedKeyword,
      status: log.status,
      attempts: log.attempts,
      dmSentAt: log.dmSentAt ? log.dmSentAt.toISOString() : null,
      dmDeliveryUnconfirmed: log.dmDeliveryUnconfirmed,
      errorMessage: log.errorMessage,
      publicReplySentAt: log.publicReplySentAt ? log.publicReplySentAt.toISOString() : null,
      publicReplyDeliveryUnconfirmed: log.publicReplyDeliveryUnconfirmed,
      publicReplyError: log.publicReplyError,
      createdAt: log.createdAt.toISOString(),
    })),
    next: hasMore && last ? last.log.createdAt.toISOString() : null,
  };
}
