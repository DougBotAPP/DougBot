import {
  archiveThread,
  closeThread,
  countUnreadThreads,
  countWaitingThreads,
  createThreadFromRange,
  deleteThread,
  getThread,
  listThreads,
  markChannelThreadsRead,
  markThreadRead,
  moveContextIntoThread,
  reopenThread,
  returnContextToChannel,
  setThreadFollow,
  type ThreadDeps,
  unarchiveThread,
  unreadFileConversations,
  unreadTaskConversations,
  updateThread,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { createJsonRouteCache, invalidateAfter } from "../../http/w19-route-cache";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  requireSession,
  security,
  sessionRoutes,
} from "./context";
import { MediaKind, PreviewMeta } from "./schemas";

const tags = ["Threads"];
const Actor = z.object({ type: z.enum(["person", "agent", "app"]), id: z.string().nullable() });
const State = z.enum(["open", "closed", "archived"]);
const Tab = z.enum(["all", "working", "missions", "closed", "archived"]);

const Thread = z
  .object({
    id: z.uuid().openapi({ description: "The root message id (what replies carry as `threadId`)." }),
    channelId: z.uuid(),
    channelName: z.string(),
    channelKind: z.enum(["channel", "dm", "task", "file"]),
    title: z.string().nullable().openapi({ description: "Null: show `rootText`." }),
    rootText: z.string(),
    rootAuthor: Actor,
    state: State,
    createdBy: z.string().nullable(),
    closedBy: z.string().nullable(),
    closedAt: z.string().nullable(),
    archivedBy: z.string().nullable(),
    archivedAt: z.string().nullable(),
    context: z
      .object({
        channelId: z.uuid(),
        firstMessageId: z.uuid(),
        lastMessageId: z.uuid(),
        excludedMessageIds: z.array(z.uuid()),
        moved: z.boolean().openapi({ description: "The range left the channel (a stub stays there)." }),
        count: z.number(),
      })
      .nullable()
      .openapi({ description: "The range of a conversation this thread was made from." }),
    replyCount: z.number(),
    lastActivityAt: z.string(),
    lastMessage: z
      .object({ author: Actor, excerpt: z.string(), meta: PreviewMeta, mediaKind: MediaKind, createdAt: z.string() })
      .nullable(),
    participants: z.array(Actor),
    working: z.boolean().openapi({
      description:
        "An agent run is queued or running in this thread, or one a run here handed work to (`tell_agent`, `ask_agent`) is.",
    }),
    needsYou: z.boolean().openapi({
      description: "An agent's question here waits on you, or an approval here that you may decide.",
    }),
    wait: z.enum(["approval", "input", "computer", "queued"]).nullable().openapi({
      description:
        "With nothing of its work running and nothing waiting on you: what it waits on (someone's approval or answer, its computer, a place in line).",
    }),
    since: z.string().nullable().openapi({
      description:
        "Since when the thread's state holds: what waits on you, the work (since it started or was handed off), or the wait.",
    }),
    worker: z.uuid().nullable().openapi({
      description: "The agent of the run at it longest (working, else waiting): the state's orbit takes its tones.",
    }),
    laterAt: z.string().nullable().openapi({
      description:
        'The soonest return an agent set here, still ahead (`GET …/channels/{channelId}/follow-ups`): "Retorno às 00:32" when nothing else is on.',
    }),
    openedByReplyAt: z.string().nullable().openapi({
      description:
        "When someone first replied from the thread panel (`openThread` on the reply): replies from then on live in the panel and the channel shows one line. Null: the channel shows its replies in the timeline.",
    }),
    suggestedResolved: z.boolean().openapi({
      description:
        "Open, and a model judged its matter done after its last message: offer to close it. Cleared by a new message, closing or reopening; never closes by itself.",
    }),
    canManage: z.boolean().openapi({ description: "You may close, archive, rename or change the context." }),
    following: z.boolean().openapi({
      description:
        "You follow it: notified of its replies, which count as unread in the channel. By default whoever started it or wrote in it; `PUT`/`DELETE …/follow` choose. Left out of `thread.updated` events.",
    }),
    unread: z.number().int().openapi({
      description:
        "Replies you haven't read in a thread you follow (0 otherwise), at most 100: not yours, not moved in from the channel, after your read of the thread (`POST …/read`, or your joining its channel). Left out of `thread.updated` events.",
    }),
    mission: z
      .object({
        id: z.uuid(),
        agentId: z.string().openapi({ description: "The mission's agent." }),
        status: z.enum(["proposed", "active", "paused", "done", "canceled", "awaiting_close"]),
        planDone: z.number(),
        planTotal: z.number(),
        waitingYou: z.number().openapi({
          description:
            "Plan items waiting for people, pending decisions and reviews; command cards and a mission waiting to be concluded for whoever answers them.",
        }),
      })
      .nullable()
      .openapi({ description: "The thread's mission, in short (details: `GET …/threads/{id}/mission`)." }),
    task: z
      .object({
        id: z.uuid(),
        number: z.number().int(),
        title: z.string(),
        status: z.enum(["todo", "in_progress", "in_review", "done", "canceled"]),
      })
      .nullable()
      .optional()
      .openapi({
        description:
          "The task this thread is the conversation of, when you see that task. Left out of `thread.updated` events.",
      }),
    createdAt: z.string(),
  })
  .openapi("Thread");

const ThreadParams = OrgParams.extend({ threadId: z.uuid() });
const ChannelParams = OrgParams.extend({ channelId: z.uuid() });
const ListQuery = z.object({
  tab: Tab.optional(),
  agentId: z.uuid().optional(),
  needsYou: z.stringbool().optional(),
  mine: z.stringbool().optional(),
  q: z.string().max(200).optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const ThreadList = z.object({ threads: z.array(Thread), nextCursor: z.string().nullable() });

/**
 * Threads (ADR 0029): the Threads page, a thread made from a range of a
 * conversation, moving that range out of the channel and back, closing and
 * archiving. Everyone who reads the channel sees its threads; its creator,
 * the root's author and admins manage them.
 */
export function threadRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  const threadDeps: ThreadDeps = { db, pubsub: adapters.pubsub };
  const cache = createJsonRouteCache({
    ttlMs: 10_000,
    maxEntries: 1024,
    etag: false,
    pubsub: adapters.pubsub,
    invalidatedBy: { org: true, channel: true, user: true },
  });
  const mutate = <T>(orgId: string, run: () => Promise<T>) => invalidateAfter(run, () => cache.invalidateOrg(orgId));

  endpoints.get(
    "/organizations/{orgId}/threads",
    {
      summary: "Threads you can see, most recent activity first",
      request: { params: OrgParams, query: ListQuery.extend({ channelId: z.uuid().optional() }) },
      responses: { 200: json(ThreadList), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const query = c.req.valid("query");
      const userId = c.get("user").id;
      const key = `${orgId}:${userId}:threads:${query.tab ?? ""}:${query.channelId ?? ""}:${query.agentId ?? ""}:${query.needsYou ?? ""}:${query.mine ?? ""}:${query.q ?? ""}:${query.cursor ?? ""}:${query.limit ?? ""}`;
      return cache.respond(c, key, () => listThreads(db, userId, { orgId, ...query }));
    },
  );

  endpoints.get(
    "/organizations/{orgId}/channels/{channelId}/threads",
    {
      summary: 'A channel\'s threads (its "Threads (N)")',
      request: { params: ChannelParams, query: ListQuery.extend({ unreadOnly: z.stringbool().optional() }) },
      responses: { 200: json(ThreadList.extend({ readThrough: z.iso.datetime() })), ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const query = c.req.valid("query");
      const userId = c.get("user").id;
      const key = `${orgId}:${userId}:ch-threads:${channelId}:${query.tab ?? ""}:${query.agentId ?? ""}:${query.needsYou ?? ""}:${query.mine ?? ""}:${query.unreadOnly ?? ""}:${query.q ?? ""}:${query.cursor ?? ""}:${query.limit ?? ""}`;
      return cache.respond(c, key, async () => {
        // Capture readThrough before the DB read so it never advances past the returned snapshot.
        const readThrough = new Date().toISOString();
        const list = await listThreads(db, userId, { orgId, channelId, ...query });
        return { ...list, readThrough };
      });
    },
  );

  endpoints.post(
    "/organizations/{orgId}/channels/{channelId}/threads/read",
    {
      summary: "Mark the listed unread threads in this channel read through the time of the list",
      request: {
        params: ChannelParams,
        body: body(z.object({ ids: z.array(z.uuid()).min(1).max(100), through: z.iso.datetime() })),
      },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      await mutate(orgId, () =>
        markChannelThreadsRead(threadDeps, c.get("user").id, orgId, channelId, c.req.valid("json")),
      );
      return c.body(null, 204);
    },
  );

  endpoints.post(
    "/organizations/{orgId}/threads",
    {
      summary: "Create a thread from a range of a conversation (the range is its context; nothing moves)",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            channelId: z.uuid().openapi({ description: "Where the thread lives." }),
            contextChannelId: z.uuid().optional().openapi({
              description:
                "Where the range comes from (default: `channelId`). Refused with `thread.context_not_visible` when someone in `channelId` can't see it.",
            }),
            firstMessageId: z.uuid(),
            lastMessageId: z.uuid(),
            excludedMessageIds: z.array(z.uuid()).max(500).optional(),
            title: z.string().max(200).nullable().optional().openapi({
              description: "Default: made from the first message of the range.",
            }),
          }),
        ),
      },
      responses: { 201: json(Thread, "Created"), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const thread = await mutate(orgId, () =>
        createThreadFromRange(threadDeps, c.get("user").id, { orgId, ...c.req.valid("json") }),
      );
      return c.json(thread, 201);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/threads/{threadId}",
    {
      summary: "One thread (any state)",
      request: { params: ThreadParams },
      responses: { 200: json(Thread), ...errors },
    },
    async (c) => {
      const { orgId, threadId } = c.req.valid("param");
      return c.json(await getThread(db, c.get("user").id, orgId, threadId), 200);
    },
  );

  endpoints.patch(
    "/organizations/{orgId}/threads/{threadId}",
    {
      summary: 'Rename a thread or change its range ("Ajustar trecho")',
      request: {
        params: ThreadParams,
        body: body(
          z.object({
            title: z.string().max(200).nullable().optional().openapi({ description: "Empty or null: no title." }),
            firstMessageId: z.uuid().optional(),
            lastMessageId: z.uuid().optional(),
            excludedMessageIds: z.array(z.uuid()).max(500).optional(),
          }),
        ),
      },
      responses: { 200: json(Thread), ...errors },
    },
    async (c) => {
      const { orgId, threadId } = c.req.valid("param");
      return c.json(
        await mutate(orgId, () => updateThread(threadDeps, c.get("user").id, orgId, threadId, c.req.valid("json"))),
        200,
      );
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/threads/{threadId}",
    {
      summary: "Undo a thread made from a range, while nobody replied in it",
      request: { params: ThreadParams },
      responses: { ...noContent, ...errors },
    },
    async (c) => {
      const { orgId, threadId } = c.req.valid("param");
      await mutate(orgId, () => deleteThread(threadDeps, c.get("user").id, orgId, threadId));
      return c.body(null, 204);
    },
  );

  const actions = [
    ["move", moveContextIntoThread, "Take the range out of the channel into the thread (a stub stays)"],
    ["return", returnContextToChannel, "Put the moved messages back in the channel"],
    ["close", closeThread, "Close: resolved; reopens when someone replies"],
    ["reopen", reopenThread, "Reopen a closed thread"],
    ["archive", archiveThread, "Archive: hidden from lists by default and read only"],
    ["unarchive", unarchiveThread, "Unarchive (back to open or closed)"],
  ] as const;
  for (const [action, run, summary] of actions) {
    app.openapi(
      createRoute({
        method: "post",
        path: `/organizations/{orgId}/threads/{threadId}/${action}`,
        tags,
        security,
        summary,
        request: { params: ThreadParams },
        responses: { 200: json(Thread), ...errors },
      }),
      async (c) => {
        const { orgId, threadId } = c.req.valid("param");
        return c.json(await mutate(orgId, () => run(threadDeps, c.get("user").id, orgId, threadId)), 200);
      },
    );
  }

  endpoints.post(
    "/organizations/{orgId}/threads/{threadId}/read",
    {
      summary: "Mark a thread's replies read up to now",
      description: "Whoever reads the thread's channel. Your other devices hear `thread.read` on your own topic.",
      request: { params: ThreadParams, body: body(z.object({})) },
      responses: { 204: noContent[204], ...errors },
    },
    async (c) => {
      const { orgId, threadId } = c.req.valid("param");
      await mutate(orgId, () => markThreadRead(threadDeps, c.get("user").id, orgId, threadId));
      return c.body(null, 204);
    },
  );

  endpoints.get(
    "/organizations/{orgId}/unread-threads",
    {
      summary: "How many threads you follow have a reply you haven't read, and how many wait on you (at most 100 each)",
      description:
        "`waiting`: a question for you, an approval you may decide or an unread mention of you, outside missions' threads.",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ count: z.number().int(), waiting: z.number().int() })), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      const [count, waiting] = await Promise.all([
        countUnreadThreads(db, userId, orgId),
        countWaitingThreads(db, userId, orgId),
      ]);
      return c.json({ count, waiting }, 200);
    },
  );

  const UnreadTask = z
    .object({ issueId: z.uuid(), unread: z.number().int(), mentions: z.number().int() })
    .openapi("UnreadTask");
  endpoints.get(
    "/organizations/{orgId}/unread-tasks",
    {
      summary: "Tasks whose conversation has a reply you haven't read, with the ones that mention you",
      description:
        "Only tasks you see. A reply counts when you follow the conversation or it mentions you, at most 100 each.",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ tasks: z.array(UnreadTask) })), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(c, `${orgId}:${userId}:unread-tasks`, async () => ({
        tasks: await unreadTaskConversations(db, userId, orgId),
      }));
    },
  );

  const UnreadFile = z
    .object({ artifactId: z.uuid(), unread: z.number().int(), mentions: z.number().int() })
    .openapi("UnreadFile");
  endpoints.get(
    "/organizations/{orgId}/unread-files",
    {
      summary: "Live files whose conversation has a reply you haven't read, with the ones that mention you",
      description:
        "Only files you read (ADR 0199). A reply counts when you follow the conversation or it mentions you, at most 100 each.",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ files: z.array(UnreadFile) })), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      return cache.respond(c, `${orgId}:${userId}:unread-files`, async () => ({
        files: await unreadFileConversations(db, userId, orgId),
      }));
    },
  );

  const Follow = z.object({ threadId: z.uuid(), channelId: z.uuid(), following: z.boolean() }).openapi("ThreadFollow");
  for (const [method, following] of [
    ["put", true],
    ["delete", false],
  ] as const) {
    app.openapi(
      createRoute({
        method,
        path: "/organizations/{orgId}/threads/{threadId}/follow",
        tags,
        security,
        summary: following
          ? "Follow a thread: be notified of its replies, which count as unread in the channel"
          : "Unfollow a thread: no reply notifications nor unread from it, even where you wrote (mentions still notify)",
        description: "Whoever reads the thread's channel. Your other devices hear `thread.follow` on your own topic.",
        request: { params: ThreadParams },
        responses: { 200: json(Follow), ...errors },
      }),
      async (c) => {
        const { orgId, threadId } = c.req.valid("param");
        return c.json(
          await mutate(orgId, () => setThreadFollow(threadDeps, c.get("user").id, orgId, threadId, following)),
          200,
        );
      },
    );
  }

  return app;
}
