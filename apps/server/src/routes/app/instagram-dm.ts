import { connectorOAuthApps } from "@dougbot/config";
import {
  createInstagramDmCampaign,
  deleteInstagramDmCampaign,
  duplicateInstagramDmCampaign,
  getInstagramDmCampaign,
  listInstagramAccountMediaForOrg,
  listInstagramDmCampaigns,
  listInstagramDmLogs,
  listInstagramDmOverview,
  resumeInstagramAccount,
  updateInstagramDmCampaign,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  routineConnectorDeps,
  security,
} from "./context";

const tags = ["Instagram"];

const AccountParams = OrgParams.extend({
  accountId: z.uuid().openapi({ param: { name: "accountId", in: "path" } }),
});
const CampaignParams = OrgParams.extend({
  campaignId: z.uuid().openapi({ param: { name: "campaignId", in: "path" } }),
});

const LinkInput = z.object({
  id: z.uuid().optional(),
  label: z.string().max(40).nullish(),
  destinationUrl: z.string().min(1).max(2048),
});

const CampaignInput = z
  .object({
    accountId: z.uuid(),
    name: z.string().min(1).max(120),
    postId: z.string().max(120).nullish(),
    postUrl: z.string().max(500).nullish(),
    postCaption: z.string().max(1000).nullish(),
    postThumbnailUrl: z.string().max(1000).nullish(),
    matchAnyPost: z.boolean().optional(),
    pendingNextReel: z.boolean().optional(),
    dmTriggerEnabled: z.boolean().optional(),
    keywords: z.array(z.string().max(80)).max(50).optional(),
    matchAnyWord: z.boolean().optional(),
    wholeWordMatch: z.boolean().optional(),
    dmMessage: z.string().min(1).max(1000),
    linkButtonLabel: z.string().max(40).nullish(),
    openingDmEnabled: z.boolean().optional(),
    openingDmMessage: z.string().max(1000).nullish(),
    openingDmButtonLabel: z.string().max(40).nullish(),
    requireFollow: z.boolean().optional(),
    followPromptMessage: z.string().max(1000).nullish(),
    followPromptButtonLabel: z.string().max(40).nullish(),
    followUpEnabled: z.boolean().optional(),
    followUpMessage: z.string().max(1000).nullish(),
    followUpDelayMinutes: z.number().int().min(0).max(1440).optional(),
    publicReplyEnabled: z.boolean().optional(),
    publicReplyMessages: z.array(z.string().max(300)).max(10).optional(),
    isActive: z.boolean().optional(),
    links: z.array(LinkInput).max(3).optional(),
  })
  .openapi("InstagramCampaignInput");

const CampaignPatch = CampaignInput.omit({ accountId: true }).partial().openapi("InstagramCampaignPatch");

const TrackedLink = z.object({
  id: z.uuid(),
  slug: z.string(),
  label: z.string().nullable(),
  destinationUrl: z.string(),
  position: z.number().int(),
  clicks: z.number().int(),
});

const CampaignStats = z.object({
  sent: z.number().int(),
  failed: z.number().int(),
  clicks: z.number().int(),
  uniqueClicks: z.number().int(),
  ctr: z.number(),
});

const Campaign = z
  .object({
    id: z.uuid(),
    orgId: z.uuid(),
    accountId: z.uuid(),
    accountUsername: z.string().nullable(),
    name: z.string(),
    postId: z.string().nullable(),
    postUrl: z.string().nullable(),
    postCaption: z.string().nullable(),
    postThumbnailUrl: z.string().nullable(),
    matchAnyPost: z.boolean(),
    pendingNextReel: z.boolean(),
    dmTriggerEnabled: z.boolean(),
    keywords: z.array(z.string()),
    matchAnyWord: z.boolean(),
    wholeWordMatch: z.boolean(),
    dmMessage: z.string(),
    linkButtonLabel: z.string().nullable(),
    openingDmEnabled: z.boolean(),
    openingDmMessage: z.string().nullable(),
    openingDmButtonLabel: z.string().nullable(),
    requireFollow: z.boolean(),
    followPromptMessage: z.string().nullable(),
    followPromptButtonLabel: z.string().nullable(),
    followUpEnabled: z.boolean(),
    followUpMessage: z.string().nullable(),
    followUpDelayMinutes: z.number().int(),
    publicReplyEnabled: z.boolean(),
    publicReplyMessages: z.array(z.string()),
    isActive: z.boolean(),
    trackedLinks: z.array(TrackedLink),
    stats: CampaignStats,
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("InstagramDmCampaign");

const Account = z
  .object({
    id: z.uuid(),
    instagramId: z.string(),
    username: z.string(),
    name: z.string().nullable(),
    profilePictureUrl: z.string().nullable(),
    followersCount: z.number().int().nullable(),
    webhookSubscribed: z.boolean(),
    webhookError: z.string().nullable(),
    pausedUntil: z.string().nullable(),
    pauseReason: z.string().nullable(),
    campaignCount: z.number().int(),
    activeCampaignCount: z.number().int(),
  })
  .openapi("InstagramDmAccount");

const Overview = z
  .object({
    configured: z.boolean(),
    manage: z.boolean(),
    accounts: z.array(Account),
    summary: z.object({
      campaigns: z.number().int(),
      activeCampaigns: z.number().int(),
      dmsSent: z.number().int(),
      clicks: z.number().int(),
      uniqueClicks: z.number().int(),
      ctr: z.number(),
    }),
  })
  .openapi("InstagramDmOverview");

const MediaItem = z
  .object({
    id: z.string(),
    caption: z.string().optional(),
    mediaType: z.string().optional(),
    mediaProductType: z.string().optional(),
    permalink: z.string().optional(),
    thumbnailUrl: z.string().optional(),
    mediaUrl: z.string().optional(),
    timestamp: z.string().optional(),
    commentsCount: z.number().int().optional(),
    likeCount: z.number().int().optional(),
  })
  .openapi("InstagramMediaSummary");

const LogItem = z
  .object({
    id: z.uuid(),
    campaignId: z.uuid(),
    campaignName: z.string(),
    accountId: z.uuid(),
    triggerKind: z.string(),
    externalId: z.string(),
    recipientId: z.string(),
    recipientUsername: z.string().nullable(),
    triggerText: z.string(),
    matchedKeyword: z.string().nullable(),
    status: z.string(),
    attempts: z.number().int(),
    dmSentAt: z.string().nullable(),
    dmDeliveryUnconfirmed: z.boolean(),
    errorMessage: z.string().nullable(),
    publicReplySentAt: z.string().nullable(),
    publicReplyDeliveryUnconfirmed: z.boolean(),
    publicReplyError: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi("InstagramDmLog");

const CampaignsQuery = z.object({
  accountId: z
    .uuid()
    .optional()
    .openapi({ param: { name: "accountId", in: "query" } }),
});

const LogsQuery = z.object({
  campaignId: z
    .uuid()
    .optional()
    .openapi({ param: { name: "campaignId", in: "query" } }),
  accountId: z
    .uuid()
    .optional()
    .openapi({ param: { name: "accountId", in: "query" } }),
  status: z
    .string()
    .max(40)
    .optional()
    .openapi({ param: { name: "status", in: "query" } }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .openapi({ param: { name: "limit", in: "query" } }),
  before: z
    .string()
    .max(64)
    .optional()
    .openapi({ param: { name: "before", in: "query" } }),
});

/** Workspace API routes for native Instagram DM automation (`docs/adr/doug-0146-native-instagram-and-dm-automation.md`). */
export function instagramDmRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const connectorDeps = routineConnectorDeps(deps);
  const configured = Boolean(connectorOAuthApps(deps.config).instagram);

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/instagram/overview",
      tags,
      security,
      summary: "Instagram DM automation overview, connected accounts, and CTR summary",
      request: { params: OrgParams },
      responses: { 200: json(Overview), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await listInstagramDmOverview(deps.db, c.get("user").id, orgId, configured), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/instagram/accounts/{accountId}/media",
      tags,
      security,
      summary: "List recent posts and reels for a connected Instagram account",
      request: { params: AccountParams },
      responses: { 200: json(z.object({ media: z.array(MediaItem) })), ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      const media = await listInstagramAccountMediaForOrg(
        { db: deps.db, connectors: connectorDeps },
        c.get("user").id,
        orgId,
        accountId,
      );
      return c.json({ media }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/instagram/accounts/{accountId}/resume",
      tags,
      security,
      summary: "Clear an active rate-limit or account-block pause on an Instagram account",
      request: { params: AccountParams },
      responses: { 200: json(z.object({ ok: z.literal(true) })), ...errors },
    }),
    async (c) => {
      const { orgId, accountId } = c.req.valid("param");
      await resumeInstagramAccount(deps.db, c.get("user").id, orgId, accountId);
      return c.json({ ok: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/instagram/campaigns",
      tags,
      security,
      summary: "List Instagram DM automation campaigns with tracked links and CTR metrics",
      request: { params: OrgParams, query: CampaignsQuery },
      responses: { 200: json(z.object({ campaigns: z.array(Campaign) })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const { accountId } = c.req.valid("query");
      const campaigns = await listInstagramDmCampaigns(deps.db, c.get("user").id, orgId, { accountId });
      return c.json({ campaigns }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/instagram/campaigns",
      tags,
      security,
      summary: "Create a new Instagram DM automation campaign",
      request: { params: OrgParams, body: body(CampaignInput) },
      responses: { 201: json(z.object({ campaign: Campaign }), "Created"), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const campaign = await createInstagramDmCampaign(deps.db, c.get("user").id, orgId, c.req.valid("json"));
      return c.json({ campaign }, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/instagram/campaigns/{campaignId}",
      tags,
      security,
      summary: "Get one Instagram DM automation campaign",
      request: { params: CampaignParams },
      responses: { 200: json(z.object({ campaign: Campaign })), ...errors },
    }),
    async (c) => {
      const { orgId, campaignId } = c.req.valid("param");
      const campaign = await getInstagramDmCampaign(deps.db, c.get("user").id, orgId, campaignId);
      return c.json({ campaign }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/instagram/campaigns/{campaignId}",
      tags,
      security,
      summary: "Update an Instagram DM automation campaign (preserving existing tracked-link slugs)",
      request: { params: CampaignParams, body: body(CampaignPatch) },
      responses: { 200: json(z.object({ campaign: Campaign })), ...errors },
    }),
    async (c) => {
      const { orgId, campaignId } = c.req.valid("param");
      const campaign = await updateInstagramDmCampaign(
        deps.db,
        c.get("user").id,
        orgId,
        campaignId,
        c.req.valid("json"),
      );
      return c.json({ campaign }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/instagram/campaigns/{campaignId}",
      tags,
      security,
      summary: "Delete an Instagram DM automation campaign",
      request: { params: CampaignParams },
      responses: { ...noContent, ...errors },
    }),
    async (c) => {
      const { orgId, campaignId } = c.req.valid("param");
      await deleteInstagramDmCampaign(deps.db, c.get("user").id, orgId, campaignId);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/instagram/campaigns/{campaignId}/duplicate",
      tags,
      security,
      summary: "Duplicate an Instagram DM automation campaign as an inactive copy with fresh slugs",
      request: { params: CampaignParams },
      responses: { 201: json(z.object({ campaign: Campaign }), "Created"), ...errors },
    }),
    async (c) => {
      const { orgId, campaignId } = c.req.valid("param");
      const campaign = await duplicateInstagramDmCampaign(deps.db, c.get("user").id, orgId, campaignId);
      return c.json({ campaign }, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/instagram/logs",
      tags,
      security,
      summary: "List Instagram DM automation delivery logs newest-first",
      request: { params: OrgParams, query: LogsQuery },
      responses: {
        200: json(z.object({ logs: z.array(LogItem), next: z.string().nullable() })),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const query = c.req.valid("query");
      return c.json(await listInstagramDmLogs(deps.db, c.get("user").id, orgId, query), 200);
    },
  );

  return app;
}
