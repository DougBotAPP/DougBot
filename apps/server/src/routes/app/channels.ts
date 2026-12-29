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
  described,
  errors,
  json,
  noContent,
  OrgParams,
  objectBody,
  organizationRoutes,
  requireSession,
  returns,
  scalar,
} from "./context";
import { Channel, ChannelCategory, Message } from "./schemas";

const tags = ["Channels"];
const ChannelParams = OrgParams.extend({ channelId: scalar.uuid });
const PinParams = ChannelParams.extend({ messageId: scalar.uuid });
const CategoryParams = OrgParams.extend({ categoryId: scalar.uuid });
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
    messageId: scalar.uuid,
    channelId: scalar.uuid,
    threadId: described.nullableUuid("The message's thread (null: the main timeline)."),
    pinnedByUserId: described.nullableText("Null when that person was deleted."),
    pinnedAt: scalar.text,
    message: Message,
  })
  .openapi("Pin");

/** Channel management beyond chat (`chat.ts`): membership removal; open subscriptions are revoked at once. */
export function channelRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  app.use("/channel-icons/*", requireSession(deps.auth));
  const opts = { pubsub: adapters.pubsub };
  const icons = { db, blobs: adapters.platformBlobs, pubsub: adapters.pubsub };

  workspace.post(
    "/channels/{channelId}/leave",
    {
      summary: "Leave a channel",
      params: ChannelParams,
      responses: returns.done,
    },
    async (c, { orgId, channelId }, userId) => {
      await removeChannelMember(db, userId, orgId, channelId, { userId }, opts);
      return c.body(null, 204);
    },
  );

  workspace.delete(
    "/channels/{channelId}/members/people/{userId}",
    {
      summary: "Remove a person from a channel (creator or admin)",
      params: ChannelParams.extend({ userId: scalar.text }),
      responses: returns.done,
    },
    async (c, { orgId, channelId, userId }, viewerId) => {
      await removeChannelMember(db, viewerId, orgId, channelId, { userId }, opts);
      return c.body(null, 204);
    },
  );

  workspace.delete(
    "/channels/{channelId}/members/agents/{agentId}",
    {
      summary: "Remove an agent from a channel (creator or admin)",
      params: ChannelParams.extend({ agentId: scalar.uuid }),
      responses: returns.done,
    },
    async (c, { orgId, channelId, agentId }, userId) => {
      await removeChannelMember(db, userId, orgId, channelId, { agentId }, opts);
      return c.body(null, 204);
    },
  );

  workspace.patch(
    "/channels/{channelId}/members/agents/{agentId}",
    {
      summary: "Turn an agent's auto-reply in this channel on or off (creator, admin or the agent's owner)",
      params: ChannelParams.extend({ agentId: scalar.uuid }),
      body: objectBody({ autoReply: scalar.boolean }),
      responses: returns.done,
    },
    async (c, { orgId, channelId, agentId }, userId) => {
      await setChannelAgentAutoReply(db, userId, orgId, channelId, agentId, c.req.valid("json").autoReply, opts);
      return c.body(null, 204);
    },
  );

  workspace.delete(
    "/channels/{channelId}",
    {
      summary: "Archive a channel (creator or admin)",
      params: ChannelParams,
      responses: returns.done,
    },
    async (c, { orgId, channelId }, userId) => {
      await archiveChannel(db, userId, orgId, channelId, opts);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/channels/{channelId}/delete",
    {
      summary: "Delete a channel for good (owners and admins; never #general)",
      description:
        "Archived and marked deleted at once, its name freed and its routines removed; its messages, threads, files and the agents' memory of it are purged right after.",
      params: ChannelParams,
      body: objectBody({
        name: z.string().max(81).openapi({ description: "The channel's name, typed to confirm." }),
      }),
      responses: returns.done,
    },
    async (c, { orgId, channelId }, userId) => {
      await deleteChannel(
        { db, pubsub: adapters.pubsub, hub: deps.extras?.sandbox?.machines?.hub ?? null, mail: adapters.mail },
        userId,
        orgId,
        channelId,
        c.req.valid("json").name,
      );
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/archived-channels",
    {
      summary: "Archived channels the caller may bring back (their creator or who manages channels), the latest first",
      responses: returns.object({
        channels: z.array(
          z.object({
            id: scalar.uuid,
            name: scalar.text,
            topic: scalar.text,
            visibility: z.enum(["public", "private"]),
            archivedAt: scalar.text,
          }),
        ),
      }),
    },
    async (c, { orgId }, userId) => c.json({ channels: await listArchivedChannels(db, userId, orgId) }, 200),
  );

  workspace.post(
    "/channels/{channelId}/unarchive",
    {
      summary: "Bring an archived channel back as it was (creator or admin): the undo after archiving",
      params: ChannelParams,
      responses: returns.done,
    },
    async (c, { orgId, channelId }, userId) => {
      await unarchiveChannel(db, userId, orgId, channelId, opts);
      return c.body(null, 204);
    },
  );

  workspace.patch(
    "/channels/{channelId}",
    {
      summary: "Rename, change display name, topic or who may join (creator or admin)",
      params: ChannelParams,
      body: objectBody({
        name: z.string().min(1).max(80).optional(),
        displayName: z.string().max(CHANNEL_DISPLAY_NAME_MAX).nullable().optional().openapi({
          description:
            "What everyone sees instead of the name: free text (capitals, accents, spaces), 1–80 characters; null or blank clears it. `#name` still mentions the channel.",
        }),
        topic: z.string().max(500).optional(),
        visibility: z.enum(["public", "private"]).optional(),
        audienceRoleIds: z.array(scalar.uuid).max(100).optional().openapi({
          description:
            "Private only: people holding one of these roles (departments) also see it and may join (ADR 0125); empty: invite only.",
        }),
        leadMode: z.enum(CHANNEL_LEAD_MODES).optional().openapi({
          description: "Channel lead mode (docs/adr/doug-0097-channel-lead-and-context.md).",
        }),
        leadAgentId: z.uuid().nullable().optional().openapi({
          description: "Explicit channel lead agent when `leadMode` is `agent`; null otherwise.",
        }),
        isolated: described.optionalBoolean(
          "Keep memory and learning isolated to this channel (docs/adr/doug-0097-channel-lead-and-context.md §4).",
        ),
        browserMode: z.enum(CHANNEL_BROWSER_MODES).optional().openapi({
          description: "Channel browser rule (docs/adr/doug-0097-channel-lead-and-context.md §5).",
        }),
        browserAgentId: z.uuid().nullable().optional().openapi({
          description: "Sole agent allowed to use the browser here when `browserMode` is `agent`; null otherwise.",
        }),
      }),
      responses: returns.ok(Channel),
    },
    async (c, { orgId, channelId }, userId) => {
      const r = await updateChannel(db, userId, orgId, channelId, c.req.valid("json"), opts);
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
  workspace.put(
    "/channels/{channelId}/icon",
    {
      summary:
        "Set the channel's photo (JPEG, PNG or WebP up to 2 MB; metadata is removed). Whoever may rename the channel.",
      params: ChannelParams,
      body: objectBody({
        imageBase64: z
          .string()
          .min(1)
          .max(3_000_000)
          .openapi({ description: "The image bytes in base64 (a data: URL prefix is accepted)." }),
        contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
      }),
      responses: {
        200: json(z.object({ icon: scalar.text })),
        429: errorResponse("Too many photo changes"),
        ...errors,
      },
    },
    async (c, { orgId, channelId }, userId) => {
      const limit = await adapters.rateLimiter.consume(`channel-icon:${channelId}`, { limit: 20, windowMs: 3600_000 });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Too many photo changes. Try again later.");
      return c.json(await setChannelIcon(icons, userId, orgId, channelId, c.req.valid("json")), 200);
    },
  );

  workspace.delete(
    "/channels/{channelId}/icon",
    {
      summary: "Remove the channel's photo (back to the #). Whoever may rename the channel.",
      params: ChannelParams,
      responses: returns.done,
    },
    async (c, { orgId, channelId }, userId) => {
      await removeChannelIcon(icons, userId, orgId, channelId);
      return c.body(null, 204);
    },
  );

  // The photo's file, for the org's members, like the workspace logo. The name is a content hash: cached for good.
  app.get("/channel-icons/:orgId/:channelId/:file", async (c) =>
    imageFile(
      await channelIconFile(
        { db, blobs: adapters.platformBlobs },
        c.get("user").id,
        c.req.param("orgId"),
        c.req.param("channelId"),
        c.req.param("file"),
      ),
    ),
  );

  workspace.get(
    "/channels/{channelId}/permissions",
    {
      summary: "The channel's exceptions to the workspace's keys, per role or person (ADR 0134; who manages it)",
      params: ChannelParams,
      responses: returns.object({ keys: z.array(z.enum(CHANNEL_KEYS)), overrides: z.array(ChannelOverride) }),
    },
    async (c, { orgId, channelId }, userId) => {
      const r = await listChannelOverrides(db, userId, orgId, channelId);
      return c.json({ keys: [...r.keys], overrides: r.overrides }, 200);
    },
  );

  workspace.put(
    "/channels/{channelId}/permissions",
    {
      summary:
        "Set one exception of the channel (ADR 0134); empty allow and deny remove it (204). 403 `channel.permission_forbidden`: a key you don't hold here, a role or person not below you, or yourself",
      params: ChannelParams,
      body: objectBody({
        target: OverrideTarget,
        allow: z.array(z.enum(CHANNEL_KEYS)).max(CHANNEL_KEYS.length),
        deny: z.array(z.enum(CHANNEL_KEYS)).max(CHANNEL_KEYS.length),
      }),
      responses: { 200: json(ChannelOverride), 204: noContent[204], ...errors },
    },
    async (c, { orgId, channelId }, userId) => {
      const row = await setChannelOverride(db, userId, orgId, channelId, c.req.valid("json"), opts);
      return row ? c.json(row, 200) : c.body(null, 204);
    },
  );

  // ── Sidebar categories (ADR 0080): the org's layout, the same for everyone ──

  workspace.get(
    "/channel-categories",
    {
      summary: "The sidebar's channel categories, in order",
      responses: returns.object({ categories: z.array(ChannelCategory) }),
    },
    async (c, { orgId }, userId) => {
      const rows = await listChannelCategories(db, userId, orgId);
      return c.json({ categories: rows.map(categoryJson) }, 200);
    },
  );

  workspace.post(
    "/channel-categories",
    {
      summary: "Create a category at the end of the sidebar, optionally with channels (admins)",
      body: objectBody({
        name: z.string().min(1).max(40),
        channelIds: z.array(scalar.uuid).max(200).optional().openapi({ description: "Channels it takes, in order." }),
      }),
      responses: returns.created(ChannelCategory),
    },
    async (c, { orgId }, userId) => {
      const r = await createChannelCategory(db, userId, orgId, c.req.valid("json"), opts);
      return c.json(categoryJson(r), 201);
    },
  );

  workspace.patch(
    "/channel-categories/{categoryId}",
    {
      summary: "Rename a category (admins)",
      params: CategoryParams,
      body: objectBody({ name: z.string().min(1).max(40) }),
      responses: returns.ok(ChannelCategory),
    },
    async (c, { orgId, categoryId }, userId) => {
      const r = await renameChannelCategory(db, userId, orgId, categoryId, c.req.valid("json"), opts);
      return c.json(categoryJson(r), 200);
    },
  );

  workspace.delete(
    "/channel-categories/{categoryId}",
    {
      summary: "Delete a category; its channels go on top, with none (admins)",
      params: CategoryParams,
      responses: returns.done,
    },
    async (c, { orgId, categoryId }, userId) => {
      await deleteChannelCategory(db, userId, orgId, categoryId, opts);
      return c.body(null, 204);
    },
  );

  workspace.put(
    "/channel-categories/{categoryId}/place",
    {
      summary: "Move a category before another one, or to the end (admins)",
      params: CategoryParams,
      body: objectBody({ beforeCategoryId: described.nullableUuid("Null: to the end.") }),
      responses: returns.done,
    },
    async (c, { orgId, categoryId }, userId) => {
      await placeChannelCategory(db, userId, orgId, categoryId, c.req.valid("json"), opts);
      return c.body(null, 204);
    },
  );

  workspace.put(
    "/channels/{channelId}/place",
    {
      summary: "Put a channel in a category, before another channel or at its end (creator or admin)",
      params: ChannelParams,
      body: objectBody({
        categoryId: described.nullableUuid("Null: on top, with no category."),
        beforeChannelId: z.uuid().nullable().optional().openapi({ description: "Absent or null: at the end." }),
      }),
      responses: returns.done,
    },
    async (c, { orgId, channelId }, userId) => {
      await placeChannel(db, userId, orgId, channelId, c.req.valid("json"), opts);
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/channels/{channelId}/roster",
    {
      summary: "Channel members with names (people and agents)",
      params: ChannelParams,
      responses: returns.object({
        members: z.array(
          z.object({
            type: z.enum(["person", "agent"]),
            id: scalar.text,
            name: scalar.text,
            handle: scalar.nullableText,
            autoReply: described.nullableBoolean("Agents: answers without a mention here."),
            joinedAt: scalar.text,
          }),
        ),
      }),
    },
    async (c, { orgId, channelId }, viewerId) => {
      await requireChannelAccess(db, viewerId, orgId, channelId);
      const rows = await channelMembersDetail(db, orgId, channelId);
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

  workspace.get(
    "/channels/{channelId}/pins",
    {
      summary: "Pinned messages of a channel or DM, newest pin first",
      params: ChannelParams,
      responses: returns.object({ pins: z.array(Pin) }),
    },
    async (c, { orgId, channelId }, userId) => c.json({ pins: await listPins(db, userId, orgId, channelId) }, 200),
  );

  workspace.post(
    "/channels/{channelId}/pins/{messageId}",
    {
      summary: "Pin a message (anyone who can post here; pinning again keeps the first pin)",
      description:
        "Members of the channel or DM see `message.pinned`. At most 100 pins per conversation (`pins.limit`).",
      params: PinParams,
      responses: returns.ok(Pin),
    },
    async (c, { orgId, channelId, messageId }, userId) =>
      c.json(await pinMessage({ db, pubsub: opts.pubsub }, userId, orgId, channelId, messageId), 200),
  );

  workspace.delete(
    "/channels/{channelId}/pins/{messageId}",
    {
      summary: "Unpin a message (anyone who can post here)",
      description: "Members see `message.unpinned`. Not pinned: nothing changes.",
      params: PinParams,
      responses: returns.done,
    },
    async (c, { orgId, channelId, messageId }, userId) => {
      await unpinMessage({ db, pubsub: opts.pubsub }, userId, orgId, channelId, messageId);
      return c.body(null, 204);
    },
  );

  return app;
}
