import {
  type DmSurface,
  dmReads,
  dmTabs,
  listDms,
  markChannelRead,
  mostTalkedAgents,
  openDm,
  setChannelMuted,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { createJsonRouteCache, invalidateAfter } from "../../http/w19-route-cache";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  fromExtensionPanel,
  iso,
  json,
  noContent,
  OrgParams,
  requireSession,
  security,
  sessionRoutes,
} from "./context";
import { MediaKind, PreviewMeta } from "./schemas";

const tags = ["Chat"];

/** One conversation of a DM: the DM itself, or one of the tabs open with an agent. */
const conversation = {
  channelId: z.uuid().openapi({ description: "Use the channel message endpoints and WebSocket with this id." }),
  lastMessage: z
    .object({
      id: z.uuid(),
      body: z.string(),
      meta: PreviewMeta,
      mediaKind: MediaKind,
      createdAt: z.string(),
      authorType: z.string(),
    })
    .nullable()
    .openapi({
      description:
        "The latest message (an agent's sticker or GIF after its own reply is part of that reply, so the reply shows).",
    }),
  unread: z.number().openapi({
    description: "Messages since you last read it, not yours; an agent's sticker or GIF after its reply never.",
  }),
  lastReadAt: z.string().nullable().openapi({
    description: "Where the unread starts: when you last read it; null when you never did.",
  }),
  everRead: z.boolean().openapi({
    description:
      "False until you first read it (`POST …/channels/{channelId}/read`): the right hand waves on that first visit.",
  }),
  openedAt: z.string().openapi({ description: "When the DM began: where it sorts until its first message." }),
};

const Dm = z
  .object({
    ...conversation,
    with: z.object({
      type: z.enum(["person", "agent"]),
      id: z.string(),
      name: z.string(),
      handle: z.string().nullable(),
    }),
    tabs: z.array(z.object(conversation).openapi("DirectMessageTab")).optional().openapi({
      description:
        "In the list, the other conversations open with this agent (`tabId`), latest activity first, at most 20; absent for a person.",
    }),
  })
  .openapi("DirectMessage");

type DmRow = Awaited<ReturnType<typeof listDms>>[number];

const conversationView = <T extends Pick<DmRow, "lastReadAt" | "openedAt" | "lastMessage">>(d: T) => ({
  ...d,
  lastReadAt: iso(d.lastReadAt),
  openedAt: d.openedAt.toISOString(),
  lastMessage: d.lastMessage ? { ...d.lastMessage, createdAt: d.lastMessage.createdAt.toISOString() } : null,
});

/** A DM as the list has it, its dates as strings. */
const dmView = ({ tabs, ...d }: DmRow) => ({
  ...conversationView(d),
  ...(tabs ? { tabs: tabs.map(conversationView) } : {}),
});

/**
 * What an app may say of where it is. `desktop` had conversations of its own for a day; an app installed then still
 * says it, and gets the conversation every app shares.
 */
export const DmSurfaceParam = z.enum(["chrome", "desktop"]).optional().openapi({
  description:
    "Agent conversations for the browser panel (`chrome`); absent, the ones the web, desktop and phone share (`desktop`, from older apps, is the same). Person-to-person DMs are shared by all.",
});

const surfaceOf = (headers: Headers, asked?: "chrome" | "desktop"): DmSurface | undefined =>
  asked === "chrome" || fromExtensionPanel(headers) ? "chrome" : undefined;

/** Direct conversations (person↔person, person↔agent). In an agent DM the agent answers every message. */
export function dmRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const cache = createJsonRouteCache({
    ttlMs: 15_000,
    maxEntries: 1024,
    etag: false,
    pubsub: adapters.pubsub,
    invalidatedBy: { org: true, channel: true },
  });

  endpoints.get(
    "/organizations/{orgId}/dms",
    {
      summary: "My direct conversations, with unread counts",
      request: { params: OrgParams, query: z.object({ surface: DmSurfaceParam }) },
      responses: { 200: json(z.object({ dms: z.array(Dm) })), ...errors },
    },
    async (c) => {
      const { surface } = c.req.valid("query");
      const dms = await listDms(
        db,
        c.get("user").id,
        c.req.valid("param").orgId,
        undefined,
        surfaceOf(c.req.raw.headers, surface),
      );
      return c.json({ dms: dms.map(dmView) }, 200);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/dms/{agentId}/tabs",
    {
      summary: "List independent conversations with an agent",
      request: { params: OrgParams.extend({ agentId: z.uuid() }), query: z.object({ surface: DmSurfaceParam }) },
      responses: {
        200: json(
          z.object({
            tabs: z.array(
              z.object({
                id: z.uuid(),
                startedAt: z.string(),
                title: z.string().nullable(),
                name: z.string().nullable(),
                used: z.boolean(),
                lastAt: z.string().nullable().openapi({ description: "When something was last said in it." }),
              }),
            ),
          }),
        ),
        ...errors,
      },
    },
    async (c) => {
      const { orgId, agentId } = c.req.valid("param");
      const surface = surfaceOf(c.req.raw.headers, c.req.valid("query").surface);
      const userId = c.get("user").id;
      return cache.respond(
        c,
        `${orgId}:${userId}:dm-tabs:${agentId}:${surface ?? ""}`,
        async () => ({ tabs: await dmTabs(db, userId, orgId, agentId, surface) }),
        { ttlMs: 15_000 },
      );
    },
  );

  endpoints.get(
    "/organizations/{orgId}/me/most-talked-agents",
    {
      summary: "The agents I write to: the most, and the latest",
      description:
        "`talked`: first the one I write to most; `recent`: first the one I wrote to last. From my own messages of the last 30 days: in an agent's direct conversation, or naming it anywhere else. An agent I never wrote to isn't in it.",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ talked: z.array(z.uuid()), recent: z.array(z.uuid()) })), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(c, `${orgId}:${userId}:most-talked`, () => mostTalkedAgents(db, userId, orgId), {
        ttlMs: 60_000,
      });
    },
  );

  endpoints.post(
    "/organizations/{orgId}/dms",
    {
      summary: "Open (or create) a direct conversation with a person or an agent",
      description:
        "`dm`: the conversation as `GET …/dms` lists it, so an app shows it there without asking again; none while it isn't in that list yet (an empty one the other person opened). While the workspace is being deleted, a conversation it has opens as it is and a new one is refused (`org.deleting`).",
      request: {
        params: OrgParams,
        body: body(
          z.union([
            z.object({ userId: z.string() }),
            z.object({ agentId: z.uuid(), surface: DmSurfaceParam, tabId: z.uuid().optional() }),
          ]),
        ),
      },
      responses: { 200: json(z.object({ channelId: z.uuid(), dm: Dm.optional() })), ...errors },
    },
    async (c) => {
      const userId = c.get("user").id;
      const { orgId } = c.req.valid("param");
      const { surface, tabId, ...target } = { surface: undefined, tabId: undefined, ...c.req.valid("json") };
      const channel = await invalidateAfter(
        () =>
          openDm(db, userId, orgId, target, {
            pubsub: adapters.pubsub,
            surface: surfaceOf(c.req.raw.headers, surface),
            tabId,
          }),
        () => cache.invalidateOrg(orgId),
      );
      const [dm] = await listDms(db, userId, orgId, channel.id);
      return c.json({ channelId: channel.id, ...(dm ? { dm: dmView(dm) } : {}) }, 200);
    },
  );

  endpoints.post(
    "/organizations/{orgId}/channels/{channelId}/read",
    {
      summary: "Mark a channel or DM read up to now",
      request: { params: OrgParams.extend({ channelId: z.uuid() }), body: body(z.object({})) },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      await markChannelRead(db, c.get("user").id, orgId, channelId, new Date(), adapters.pubsub);
      return c.body(null, 204);
    },
  );

  for (const [method, muted] of [
    ["put", true],
    ["delete", false],
  ] as const) {
    app.openapi(
      createRoute({
        method,
        path: "/organizations/{orgId}/channels/{channelId}/mute",
        tags,
        security,
        summary: muted
          ? "Mute a channel for you: it never looks unread (a mention of you still counts)"
          : "Unmute a channel for you",
        description:
          "Members only, channels only (a DM gets 400). Your other devices hear `channel.muted` on your own topic.",
        request: { params: OrgParams.extend({ channelId: z.uuid() }) },
        responses: { 204: noContent[204], ...errors },
      }),
      async (c) => {
        const { orgId, channelId } = c.req.valid("param");
        await setChannelMuted(db, c.get("user").id, orgId, channelId, muted, adapters.pubsub);
        return c.body(null, 204);
      },
    );
  }

  endpoints.get(
    "/organizations/{orgId}/channels/{channelId}/reads",
    {
      summary: 'Where the other people of a DM stopped reading ("Visto"); empty for any other channel',
      request: { params: OrgParams.extend({ channelId: z.uuid() }) },
      responses: {
        200: json(z.object({ reads: z.array(z.object({ userId: z.string(), lastReadAt: z.string() })) })),
        ...errors,
      },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      return c.json({ reads: await dmReads(db, c.get("user").id, orgId, channelId) }, 200);
    },
  );

  return app;
}
