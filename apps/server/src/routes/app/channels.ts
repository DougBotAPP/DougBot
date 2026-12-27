import { and, eq, schema } from "@dougbot/db";
import {
  archiveChannel,
  CHANNEL_BROWSER_MODES,
  CHANNEL_DISPLAY_NAME_MAX,
  CHANNEL_KEYS,
  CHANNEL_LEAD_MODES,
  channelIconFile,
  channelMembersDetail,
  createChannelCategory,
  deleteChannel,
  deleteChannelCategory,
  getMembership,
  isUuid,
  listArchivedChannels,
  listChannelCategories,
  listChannelOverrides,
  listPins,
  pinMessage,
  placeChannel,
  placeChannelCategory,
  removeChannelIcon,
  removeChannelMember,
  renameChannelCategory,
  requireChannelAccess,
  setChannelAgentAutoReply,
  setChannelIcon,
  setChannelOverride,
  unarchiveChannel,
  unpinMessage,
  updateChannel,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
import { imageFile } from "../../http/image-file";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  sessionRoutes,
} from "./context";
import { Channel, ChannelCategory, Message } from "./schemas";

const tags = ["Channels"];
const CHANNEL_ICON_FILE_RE = /^[0-9a-f]{16}\.(jpg|png|webp)$/;

/** Weak ETag comparison for `If-None-Match` (RFC 9110 §13.1.2). */
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header === etag) return true;
  const target = etag.startsWith("W/") ? etag.slice(2) : etag;
  for (const raw of header.split(",")) {
    const part = raw.trim();
    if (part === "*" || part === etag || (part.startsWith("W/") ? part.slice(2) : part) === target) return true;
  }
  return false;
}
const ChannelParams = OrgParams.extend({ channelId: z.uuid() });
const PinParams = ChannelParams.extend({ messageId: z.uuid() });
const CategoryParams = OrgParams.extend({ categoryId: z.uuid() });
const categoryJson = (r: { id: string; name: string; position: number }) => ({
  id: r.id,
  name: r.name,
  position: r.position,
});
const OverrideTarget = z.object({
  type: z.enum(["role", "person"]),
  id: z.string().min(1).openapi({ description: "A role's id (`everyone`, \"Todos\", too) or a person's user id." }),
});
const ChannelOverride = z
  .object({
    target: OverrideTarget,
    allow: z.array(z.enum(CHANNEL_KEYS)),
    deny: z.array(z.enum(CHANNEL_KEYS)),
  })
  .openapi("ChannelPermissionOverride");
const Pin = z
  .object({
    messageId: z.uuid(),
    channelId: z.uuid(),
    threadId: z.uuid().nullable().openapi({ description: "The message's thread (null: the main timeline)." }),
    pinnedByUserId: z.string().nullable().openapi({ description: "Null when that person was deleted." }),
    pinnedAt: z.string(),
    message: Message,
  })
  .openapi("Pin");

/** Channel management beyond chat (`chat.ts`): membership removal; open subscriptions are revoked at once. */
export function channelRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  app.use("/channel-icons/*", requireSession(deps.auth));
  const opts = { pubsub: adapters.pubsub };
  const icons = { db, blobs: adapters.platformBlobs, pubsub: adapters.pubsub };

  endpoints.post(
    "/organizations/{orgId}/channels/{channelId}/leave",
    {
      summary: "Leave a channel",
      request: { params: ChannelParams },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const userId = c.get("user").id;
      await removeChannelMember(db, userId, orgId, channelId, { userId }, opts);
      return c.body(null, 204);
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/channels/{channelId}/members/people/{userId}",
    {
      summary: "Remove a person from a channel (creator or admin)",
      request: { params: ChannelParams.extend({ userId: z.string() }) },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId, userId } = c.req.valid("param");
      await removeChannelMember(db, c.get("user").id, orgId, channelId, { userId }, opts);
      return c.body(null, 204);
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/channels/{channelId}/members/agents/{agentId}",
    {
      summary: "Remove an agent from a channel (creator or admin)",
      request: { params: ChannelParams.extend({ agentId: z.uuid() }) },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId, agentId } = c.req.valid("param");
      await removeChannelMember(db, c.get("user").id, orgId, channelId, { agentId }, opts);
      return c.body(null, 204);
    },
  );

  endpoints.patch(
    "/organizations/{orgId}/channels/{channelId}/members/agents/{agentId}",
    {
      summary: "Turn an agent's auto-reply in this channel on or off (creator, admin or the agent's owner)",
      request: {
        params: ChannelParams.extend({ agentId: z.uuid() }),
        body: body(z.object({ autoReply: z.boolean() })),
      },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId, agentId } = c.req.valid("param");
      await setChannelAgentAutoReply(
        db,
        c.get("user").id,
        orgId,
        channelId,
        agentId,
        c.req.valid("json").autoReply,
        opts,
      );
      return c.body(null, 204);
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/channels/{channelId}",
    {
      summary: "Archive a channel (creator or admin)",
      request: { params: ChannelParams },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      await archiveChannel(db, c.get("user").id, orgId, channelId, opts);
      return c.body(null, 204);
    },
  );

  endpoints.post(
    "/organizations/{orgId}/channels/{channelId}/delete",
    {
      summary: "Delete a channel for good (owners and admins; never #general)",
      description:
        "Archived and marked deleted at once, its name freed and its routines removed; its messages, threads, files and the agents' memory of it are purged right after.",
      request: {
        params: ChannelParams,
        body: body(
          z.object({ name: z.string().max(81).openapi({ description: "The channel's name, typed to confirm." }) }),
        ),
      },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      await deleteChannel(
        { db, pubsub: adapters.pubsub, hub: deps.extras?.sandbox?.machines?.hub ?? null, mail: adapters.mail },
        c.get("user").id,
        orgId,
        channelId,
        c.req.valid("json").name,
      );
      return c.body(null, 204);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/archived-channels",
    {
      summary: "Archived channels the caller may bring back (their creator or who manages channels), the latest first",
      request: { params: OrgParams },
      responses: {
        200: json(
          z.object({
            channels: z.array(
              z.object({
                id: z.uuid(),
                name: z.string(),
                topic: z.string(),
                visibility: z.enum(["public", "private"]),
                archivedAt: z.string(),
              }),
            ),
          }),
        ),
        ...errors,
      },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json({ channels: await listArchivedChannels(db, c.get("user").id, orgId) }, 200);
    },
  );

  endpoints.post(
    "/organizations/{orgId}/channels/{channelId}/unarchive",
    {
      summary: "Bring an archived channel back as it was (creator or admin): the undo after archiving",
      request: { params: ChannelParams },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      await unarchiveChannel(db, c.get("user").id, orgId, channelId, opts);
      return c.body(null, 204);
    },
  );

  endpoints.patch(
    "/organizations/{orgId}/channels/{channelId}",
    {
      summary: "Rename, change display name, topic or who may join (creator or admin)",
      request: {
        params: ChannelParams,
        body: body(
          z.object({
            name: z.string().min(1).max(80).optional(),
            displayName: z.string().max(CHANNEL_DISPLAY_NAME_MAX).nullable().optional().openapi({
              description:
                "What everyone sees instead of the name: free text (capitals, accents, spaces), 1–80 characters; null or blank clears it. `#name` still mentions the channel.",
            }),
            topic: z.string().max(500).optional(),
            visibility: z.enum(["public", "private"]).optional(),
            audienceRoleIds: z.array(z.uuid()).max(100).optional().openapi({
              description:
                "Private only: people holding one of these roles (departments) also see it and may join (ADR 0125); empty: invite only.",
            }),
            leadMode: z.enum(CHANNEL_LEAD_MODES).optional().openapi({
              description: "Channel lead mode (docs/adr/doug-0097-channel-lead-and-context.md).",
            }),
            leadAgentId: z.uuid().nullable().optional().openapi({
              description: "Explicit channel lead agent when `leadMode` is `agent`; null otherwise.",
            }),
            isolated: z.boolean().optional().openapi({
              description:
                "Keep memory and learning isolated to this channel (docs/adr/doug-0097-channel-lead-and-context.md §4).",
            }),
            browserMode: z.enum(CHANNEL_BROWSER_MODES).optional().openapi({
              description: "Channel browser rule (docs/adr/doug-0097-channel-lead-and-context.md §5).",
            }),
            browserAgentId: z.uuid().nullable().optional().openapi({
              description: "Sole agent allowed to use the browser here when `browserMode` is `agent`; null otherwise.",
            }),
          }),
        ),
      },
      responses: { 200: json(Channel), ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const r = await updateChannel(db, c.get("user").id, orgId, channelId, c.req.valid("json"), opts);
      return c.json(
        {
          id: r.id,
          name: r.name,
          displayName: r.displayName,
          icon: r.icon,
          topic: r.topic,
          visibility: r.visibility,
          audienceRoleIds: r.audienceRoleIds,
          leadMode: r.leadMode === "agent" || r.leadMode === "none" ? r.leadMode : ("inherit" as const),
          leadAgentId: r.leadAgentId ?? null,
          isolated: r.isolated === true,
          browserMode: r.browserMode === "agent" || r.browserMode === "none" ? r.browserMode : ("members" as const),
          browserAgentId: r.browserAgentId ?? null,
          isMember: true,
          createdByUserId: r.createdByUserId,
          createdAt: r.createdAt.toISOString(),
          categoryId: r.categoryId,
          position: r.position,
        },
        200,
      );
    },
  );

  // The channel's photo, like a group's picture: whoever may rename it; the workspace logo's checks and storage.
  endpoints.put(
    "/organizations/{orgId}/channels/{channelId}/icon",
    {
      summary:
        "Set the channel's photo (JPEG, PNG or WebP up to 2 MB; metadata is removed). Whoever may rename the channel.",
      request: {
        params: ChannelParams,
        body: body(
          z.object({
            imageBase64: z
              .string()
              .min(1)
              .max(3_000_000)
              .openapi({ description: "The image bytes in base64 (a data: URL prefix is accepted)." }),
            contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
          }),
        ),
      },
      responses: {
        200: json(z.object({ icon: z.string() })),
        429: errorResponse("Too many photo changes"),
        ...errors,
      },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const limit = await adapters.rateLimiter.consume(`channel-icon:${channelId}`, { limit: 20, windowMs: 3600_000 });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Too many photo changes. Try again later.");
      return c.json(await setChannelIcon(icons, c.get("user").id, orgId, channelId, c.req.valid("json")), 200);
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/channels/{channelId}/icon",
    {
      summary: "Remove the channel's photo (back to the #). Whoever may rename the channel.",
      request: { params: ChannelParams },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      await removeChannelIcon(icons, c.get("user").id, orgId, channelId);
      return c.body(null, 204);
    },
  );

  // The photo's file, for the org's members, like the workspace logo. The name is a content hash: cached for good.
  app.get("/channel-icons/:orgId/:channelId/:file", async (c) => {
    const orgId = c.req.param("orgId");
    const channelId = c.req.param("channelId");
    const file = c.req.param("file");
    const userId = c.get("user").id;
    const etag = `"${file}"`;
    const inm = c.req.header("if-none-match");
    if (inm && etagMatches(inm, etag) && CHANNEL_ICON_FILE_RE.test(file) && isUuid(orgId) && isUuid(channelId)) {
      const expected = `/api/app/channel-icons/${encodeURIComponent(orgId)}/${encodeURIComponent(channelId)}/${file}`;
      const [member, rows] = await Promise.all([
        getMembership(db, userId, orgId),
        db
          .select({ icon: schema.channels.icon })
          .from(schema.channels)
          .where(and(eq(schema.channels.id, channelId), eq(schema.channels.orgId, orgId)))
          .limit(1),
      ]);
      if (member && rows[0]?.icon === expected) {
        return new Response(null, {
          status: 304,
          headers: {
            etag,
            "cache-control": "private, max-age=31536000, immutable",
            "x-content-type-options": "nosniff",
            "content-security-policy": "sandbox",
          },
        });
      }
    }
    return imageFile(await channelIconFile({ db, blobs: adapters.platformBlobs }, userId, orgId, channelId, file), {
      etag,
    });
  });

  endpoints.get(
    "/organizations/{orgId}/channels/{channelId}/permissions",
    {
      summary: "The channel's exceptions to the workspace's keys, per role or person (ADR 0134; who manages it)",
      request: { params: ChannelParams },
      responses: {
        200: json(z.object({ keys: z.array(z.enum(CHANNEL_KEYS)), overrides: z.array(ChannelOverride) })),
        ...errors,
      },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const r = await listChannelOverrides(db, c.get("user").id, orgId, channelId);
      return c.json({ keys: [...r.keys], overrides: r.overrides }, 200);
    },
  );

  endpoints.put(
    "/organizations/{orgId}/channels/{channelId}/permissions",
    {
      summary:
        "Set one exception of the channel (ADR 0134); empty allow and deny remove it (204). 403 `channel.permission_forbidden`: a key you don't hold here, a role or person not below you, or yourself",
      request: {
        params: ChannelParams,
        body: body(
          z.object({
            target: OverrideTarget,
            allow: z.array(z.enum(CHANNEL_KEYS)).max(CHANNEL_KEYS.length),
            deny: z.array(z.enum(CHANNEL_KEYS)).max(CHANNEL_KEYS.length),
          }),
        ),
      },
      responses: { 200: json(ChannelOverride), 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const row = await setChannelOverride(db, c.get("user").id, orgId, channelId, c.req.valid("json"), opts);
      return row ? c.json(row, 200) : c.body(null, 204);
    },
  );

  // ── Sidebar categories (ADR 0080): the org's layout, the same for everyone ──

  endpoints.get(
    "/organizations/{orgId}/channel-categories",
    {
      summary: "The sidebar's channel categories, in order",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ categories: z.array(ChannelCategory) })), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const rows = await listChannelCategories(db, c.get("user").id, orgId);
      return c.json({ categories: rows.map(categoryJson) }, 200);
    },
  );

  endpoints.post(
    "/organizations/{orgId}/channel-categories",
    {
      summary: "Create a category at the end of the sidebar, optionally with channels (admins)",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            name: z.string().min(1).max(40),
            channelIds: z.array(z.uuid()).max(200).optional().openapi({ description: "Channels it takes, in order." }),
          }),
        ),
      },
      responses: { 201: json(ChannelCategory, "Created"), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const r = await createChannelCategory(db, c.get("user").id, orgId, c.req.valid("json"), opts);
      return c.json(categoryJson(r), 201);
    },
  );

  endpoints.patch(
    "/organizations/{orgId}/channel-categories/{categoryId}",
    {
      summary: "Rename a category (admins)",
      request: { params: CategoryParams, body: body(z.object({ name: z.string().min(1).max(40) })) },
      responses: { 200: json(ChannelCategory), ...errors },
    },
    async (c) => {
      const { orgId, categoryId } = c.req.valid("param");
      const r = await renameChannelCategory(db, c.get("user").id, orgId, categoryId, c.req.valid("json"), opts);
      return c.json(categoryJson(r), 200);
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/channel-categories/{categoryId}",
    {
      summary: "Delete a category; its channels go on top, with none (admins)",
      request: { params: CategoryParams },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, categoryId } = c.req.valid("param");
      await deleteChannelCategory(db, c.get("user").id, orgId, categoryId, opts);
      return c.body(null, 204);
    },
  );

  endpoints.put(
    "/organizations/{orgId}/channel-categories/{categoryId}/place",
    {
      summary: "Move a category before another one, or to the end (admins)",
      request: {
        params: CategoryParams,
        body: body(z.object({ beforeCategoryId: z.uuid().nullable().openapi({ description: "Null: to the end." }) })),
      },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, categoryId } = c.req.valid("param");
      await placeChannelCategory(db, c.get("user").id, orgId, categoryId, c.req.valid("json"), opts);
      return c.body(null, 204);
    },
  );

  endpoints.put(
    "/organizations/{orgId}/channels/{channelId}/place",
    {
      summary: "Put a channel in a category, before another channel or at its end (creator or admin)",
      request: {
        params: ChannelParams,
        body: body(
          z.object({
            categoryId: z.uuid().nullable().openapi({ description: "Null: on top, with no category." }),
            beforeChannelId: z.uuid().nullable().optional().openapi({ description: "Absent or null: at the end." }),
          }),
        ),
      },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      await placeChannel(db, c.get("user").id, orgId, channelId, c.req.valid("json"), opts);
      return c.body(null, 204);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/channels/{channelId}/roster",
    {
      summary: "Channel members with names (people and agents)",
      request: { params: ChannelParams },
      responses: {
        200: json(
          z.object({
            members: z.array(
              z.object({
                type: z.enum(["person", "agent"]),
                id: z.string(),
                name: z.string(),
                handle: z.string().nullable(),
                autoReply: z.boolean().nullable().openapi({ description: "Agents: answers without a mention here." }),
                joinedAt: z.string(),
              }),
            ),
          }),
        ),
        ...errors,
      },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const [access, detail] = await Promise.allSettled([
        requireChannelAccess(db, c.get("user").id, orgId, channelId),
        channelMembersDetail(db, orgId, channelId),
      ]);
      if (access.status === "rejected") throw access.reason;
      if (detail.status === "rejected") throw detail.reason;
      const rows = detail.value;
      return c.json(
        {
          members: rows.map((m) =>
            m.agentId
              ? {
                  type: "agent" as const,
                  id: m.agentId,
                  name: m.agentName ?? "",
                  handle: m.agentHandle,
                  autoReply: m.autoReply,
                  joinedAt: m.joinedAt.toISOString(),
                }
              : {
                  type: "person" as const,
                  id: m.userId ?? "",
                  name: m.userName ?? "",
                  handle: null,
                  autoReply: null,
                  joinedAt: m.joinedAt.toISOString(),
                },
          ),
        },
        200,
      );
    },
  );

  endpoints.get(
    "/organizations/{orgId}/channels/{channelId}/pins",
    {
      summary: "Pinned messages of a channel or DM, newest pin first",
      request: { params: ChannelParams },
      responses: { 200: json(z.object({ pins: z.array(Pin) })), ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      return c.json({ pins: await listPins(db, c.get("user").id, orgId, channelId) }, 200);
    },
  );

  endpoints.post(
    "/organizations/{orgId}/channels/{channelId}/pins/{messageId}",
    {
      summary: "Pin a message (anyone who can post here; pinning again keeps the first pin)",
      description:
        "Members of the channel or DM see `message.pinned`. At most 100 pins per conversation (`pins.limit`).",
      request: { params: PinParams },
      responses: { 200: json(Pin), ...errors },
    },
    async (c) => {
      const { orgId, channelId, messageId } = c.req.valid("param");
      return c.json(await pinMessage({ db, pubsub: opts.pubsub }, c.get("user").id, orgId, channelId, messageId), 200);
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/channels/{channelId}/pins/{messageId}",
    {
      summary: "Unpin a message (anyone who can post here)",
      description: "Members see `message.unpinned`. Not pinned: nothing changes.",
      request: { params: PinParams },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId, messageId } = c.req.valid("param");
      await unpinMessage({ db, pubsub: opts.pubsub }, c.get("user").id, orgId, channelId, messageId);
      return c.body(null, 204);
    },
  );

  return app;
}
