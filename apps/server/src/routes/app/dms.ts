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
import {
  type AppDeps,
  body,
  described,
  fromExtensionPanel,
  iso,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
  security,
} from "./context";
import { MediaKind, PreviewMeta } from "./schemas";

const tags = ["Chat"];

/** One conversation of a DM: the DM itself, or one of the tabs open with an agent. */
const conversation = {
  channelId: described.uuid("Use the channel message endpoints and WebSocket with this id."),
  lastMessage: z
    .object({
      id: scalar.uuid,
      body: scalar.text,
      meta: PreviewMeta,
      mediaKind: MediaKind,
      createdAt: scalar.text,
      authorType: scalar.text,
    })
    .nullable()
    .openapi({
      description:
        "The latest message (an agent's sticker or GIF after its own reply is part of that reply, so the reply shows).",
    }),
  unread: described.number(
    "Messages since you last read it, not yours; an agent's sticker or GIF after its reply never.",
  ),
  lastReadAt: described.nullableText("Where the unread starts: when you last read it; null when you never did."),
  everRead: described.boolean(
    "False until you first read it (`POST …/channels/{channelId}/read`): the right hand waves on that first visit.",
  ),
  openedAt: described.text("When the DM began: where it sorts until its first message."),
};

const Dm = z
  .object({
    ...conversation,
    with: z.object({
      type: z.enum(["person", "agent"]),
      id: scalar.text,
      name: scalar.text,
      handle: scalar.nullableText,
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
  const { app, workspace } = organizationRoutes(deps, tags);

  workspace.get(
    "/dms",
    {
      summary: "My direct conversations, with unread counts",
      query: z.object({ surface: DmSurfaceParam }),
      responses: returns.object({ dms: z.array(Dm) }),
    },
    async (c, { orgId }, userId) => {
      const { surface } = c.req.valid("query");
      const dms = await listDms(db, userId, orgId, undefined, surfaceOf(c.req.raw.headers, surface));
      return c.json({ dms: dms.map(dmView) }, 200);
    },
  );

  workspace.get(
    "/dms/{agentId}/tabs",
    {
      summary: "List independent conversations with an agent",
      params: OrgParams.extend({ agentId: scalar.uuid }),
      query: z.object({ surface: DmSurfaceParam }),
      responses: returns.object({
        tabs: z.array(
          z.object({
            id: scalar.uuid,
            startedAt: scalar.text,
            title: scalar.nullableText,
            name: scalar.nullableText,
            used: scalar.boolean,
            lastAt: described.nullableText("When something was last said in it."),
          }),
        ),
      }),
    },
    async (c, { orgId, agentId }, userId) => {
      const surface = surfaceOf(c.req.raw.headers, c.req.valid("query").surface);
      return c.json({ tabs: await dmTabs(db, userId, orgId, agentId, surface) }, 200);
    },
  );

  workspace.get(
    "/me/most-talked-agents",
    {
      summary: "The agents I write to: the most, and the latest",
      description:
        "`talked`: first the one I write to most; `recent`: first the one I wrote to last. From my own messages of the last 30 days: in an agent's direct conversation, or naming it anywhere else. An agent I never wrote to isn't in it.",
      responses: returns.object({ talked: z.array(scalar.uuid), recent: z.array(scalar.uuid) }),
    },
    async (c, { orgId }, userId) => c.json(await mostTalkedAgents(db, userId, orgId), 200),
  );

  workspace.post(
    "/dms",
    {
      summary: "Open (or create) a direct conversation with a person or an agent",
      description:
        "`dm`: the conversation as `GET …/dms` lists it, so an app shows it there without asking again; none while it isn't in that list yet (an empty one the other person opened). While the workspace is being deleted, a conversation it has opens as it is and a new one is refused (`org.deleting`).",
      body: body(
        z.union([
          z.object({ userId: scalar.text }),
          z.object({ agentId: scalar.uuid, surface: DmSurfaceParam, tabId: scalar.optionalUuid }),
        ]),
      ),
      responses: returns.object({ channelId: scalar.uuid, dm: Dm.optional() }),
    },
    async (c, params, userId) => {
      const { orgId } = params;
      const { surface, tabId, ...target } = { surface: undefined, tabId: undefined, ...c.req.valid("json") };
      const channel = await openDm(db, userId, orgId, target, {
        pubsub: adapters.pubsub,
        surface: surfaceOf(c.req.raw.headers, surface),
        tabId,
      });
      const [dm] = await listDms(db, userId, orgId, channel.id);
      return c.json({ channelId: channel.id, ...(dm ? { dm: dmView(dm) } : {}) }, 200);
    },
  );

  workspace.post(
    "/channels/{channelId}/read",
    {
      summary: "Mark a channel or DM read up to now",
      params: OrgParams.extend({ channelId: scalar.uuid }),
      body: objectBody({}),
      responses: returns.done,
    },
    async (c, { orgId, channelId }, userId) => {
      await markChannelRead(db, userId, orgId, channelId, new Date(), adapters.pubsub);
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
        request: { params: OrgParams.extend({ channelId: scalar.uuid }) },
        responses: returns.done,
      }),
      async (c) => {
        const { orgId, channelId } = c.req.valid("param");
        await setChannelMuted(db, c.get("user").id, orgId, channelId, muted, adapters.pubsub);
        return c.body(null, 204);
      },
    );
  }

  workspace.get(
    "/channels/{channelId}/reads",
    {
      summary: 'Where the other people of a DM stopped reading ("Visto"); empty for any other channel',
      params: OrgParams.extend({ channelId: scalar.uuid }),
      responses: returns.object({ reads: z.array(z.object({ userId: scalar.text, lastReadAt: scalar.text })) }),
    },
    async (c, { orgId, channelId }, userId) => c.json({ reads: await dmReads(db, userId, orgId, channelId) }, 200),
  );

  return app;
}
