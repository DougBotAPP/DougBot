import {
  archiveThread,
  closeThread,
  countUnreadThreads,
  countWaitingThreads,
  createThreadFromRange,
  deleteThread,
  getThread,
  listThreadContext,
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
import {
  type AppDeps,
  described,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
  security,
} from "./context";
import { MediaKind, Message, PreviewMeta } from "./schemas";

const tags = ["Threads"];
const Actor = z.object({ type: z.enum(["person", "agent", "app"]), id: scalar.nullableText });
const State = z.enum(["open", "closed", "archived"]);
const Tab = z.enum(["all", "working", "missions", "closed", "archived"]);

const Thread = z
  .object({
    id: described.uuid("The root message id (what replies carry as `threadId`)."),
    channelId: scalar.uuid,
    channelName: scalar.text,
    channelKind: z.enum(["channel", "dm", "task", "file"]),
    title: described.nullableText("Null: show `rootText`."),
    rootText: scalar.text,
    rootAuthor: Actor,
    state: State,
    createdBy: scalar.nullableText,
    closedBy: scalar.nullableText,
    closedAt: scalar.nullableText,
    archivedBy: scalar.nullableText,
    archivedAt: scalar.nullableText,
    context: z
      .object({
        channelId: scalar.uuid,
        firstMessageId: scalar.uuid,
        lastMessageId: scalar.uuid,
        excludedMessageIds: z.array(scalar.uuid),
        moved: described.boolean("The range left the channel (a stub stays there)."),
        count: scalar.number,
        direct: z.boolean().optional(),
      })
      .nullable()
      .openapi({ description: "The range of a conversation this thread was made from." }),
    replyCount: scalar.number,
    lastActivityAt: scalar.text,
    lastMessage: z
      .object({ author: Actor, excerpt: scalar.text, meta: PreviewMeta, mediaKind: MediaKind, createdAt: scalar.text })
      .nullable(),
    participants: z.array(Actor),
    working: described.boolean(
      "An agent run is queued or running in this thread, or one a run here handed work to (`tell_agent`, `ask_agent`) is.",
    ),
    needsYou: described.boolean("An agent's question here waits on you, or an approval here that you may decide."),
    wait: z.enum(["approval", "input", "computer", "queued"]).nullable().openapi({
      description:
        "With nothing of its work running and nothing waiting on you: what it waits on (someone's approval or answer, its computer, a place in line).",
    }),
    since: described.nullableText(
      "Since when the thread's state holds: what waits on you, the work (since it started or was handed off), or the wait.",
    ),
    worker: described.nullableUuid(
      "The agent of the run at it longest (working, else waiting): the state's orbit takes its tones.",
    ),
    laterAt: described.nullableText(
      'The soonest return an agent set here, still ahead (`GET …/channels/{channelId}/follow-ups`): "Retorno às 00:32" when nothing else is on.',
    ),
    openedByReplyAt: described.nullableText(
      "When someone first replied from the thread panel (`openThread` on the reply): replies from then on live in the panel and the channel shows one line. Null: the channel shows its replies in the timeline.",
    ),
    suggestedResolved: described.boolean(
      "Open, and a model judged its matter done after its last message: offer to close it. Cleared by a new message, closing or reopening; never closes by itself.",
    ),
    canManage: described.boolean("You may close, archive, rename or change the context."),
    following: described.boolean(
      "You follow it: notified of its replies, which count as unread in the channel. By default whoever started it or wrote in it; `PUT`/`DELETE …/follow` choose. Left out of `thread.updated` events.",
    ),
    unread: described.integer(
      "Replies you haven't read in a thread you follow (0 otherwise), at most 100: not yours, not moved in from the channel, after your read of the thread (`POST …/read`, or your joining its channel). Left out of `thread.updated` events.",
    ),
    mission: z
      .object({
        id: scalar.uuid,
        agentId: described.text("The mission's agent."),
        status: z.enum(["proposed", "active", "paused", "done", "canceled", "awaiting_close"]),
        planDone: scalar.number,
        planTotal: scalar.number,
        waitingYou: described.number(
          "Plan items waiting for people, pending decisions and reviews; command cards and a mission waiting to be concluded for whoever answers them.",
        ),
      })
      .nullable()
      .openapi({ description: "The thread's mission, in short (details: `GET …/threads/{id}/mission`)." }),
    task: z
      .object({
        id: scalar.uuid,
        number: scalar.integer,
        title: scalar.text,
        status: z.enum(["todo", "in_progress", "in_review", "done", "canceled"]),
      })
      .nullable()
      .optional()
      .openapi({
        description:
          "The task this thread is the conversation of, when you see that task. Left out of `thread.updated` events.",
      }),
    createdAt: scalar.text,
  })
  .openapi("Thread");

const ThreadParams = OrgParams.extend({ threadId: scalar.uuid });
const ChannelParams = OrgParams.extend({ channelId: scalar.uuid });
const ListQuery = z.object({
  tab: Tab.optional(),
  agentId: scalar.optionalUuid,
  needsYou: z.stringbool().optional(),
  mine: z.stringbool().optional(),
  q: z.string().max(200).optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const ThreadList = z.object({ threads: z.array(Thread), nextCursor: scalar.nullableText });

/**
 * Threads (ADR 0029): the Threads page, a thread made from a range of a
 * conversation, moving that range out of the channel and back, closing and
 * archiving. Everyone who reads the channel sees its threads; its creator,
 * the root's author and admins manage them.
 */
export function threadRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  const threads = (): ThreadDeps => ({ db, pubsub: adapters.pubsub });

  workspace.get(
    "/threads",
    {
      summary: "Threads you can see, most recent activity first",
      query: ListQuery.extend({ channelId: scalar.optionalUuid }),
      responses: returns.ok(ThreadList),
    },
    async (c, { orgId }, userId) => {
      const list = await listThreads(db, userId, { orgId, ...c.req.valid("query") });
      return c.json(list, 200);
    },
  );

  workspace.get(
    "/channels/{channelId}/threads",
    {
      summary: 'A channel\'s threads (its "Threads (N)")',
      params: ChannelParams,
      query: ListQuery.extend({ unreadOnly: z.stringbool().optional() }),
      responses: returns.ok(ThreadList.extend({ readThrough: z.iso.datetime() })),
    },
    async (c, { orgId, channelId }, userId) => {
      const readThrough = new Date().toISOString();
      const list = await listThreads(db, userId, { orgId, channelId, ...c.req.valid("query") });
      return c.json({ ...list, readThrough }, 200);
    },
  );

  workspace.post(
    "/channels/{channelId}/threads/read",
    {
      summary: "Mark the listed unread threads in this channel read through the time of the list",
      params: ChannelParams,
      body: objectBody({ ids: z.array(scalar.uuid).min(1).max(100), through: z.iso.datetime() }),
      responses: returns.done,
    },
    async (c, { orgId, channelId }, userId) => {
      await markChannelThreadsRead(threads(), userId, orgId, channelId, c.req.valid("json"));
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/threads",
    {
      summary: "Create a thread from a range of a conversation (the range is its context; nothing moves)",
      body: objectBody({
        channelId: described.uuid("Where the thread lives."),
        contextChannelId: described.optionalUuid(
          "Where the range comes from (default: `channelId`). Refused with `thread.context_not_visible` when someone in `channelId` can't see it.",
        ),
        firstMessageId: scalar.uuid,
        lastMessageId: scalar.uuid,
        excludedMessageIds: z.array(scalar.uuid).max(500).optional(),
        title: z.string().max(200).nullable().optional().openapi({
          description: "Default: made from the first message of the range.",
        }),
      }),
      responses: returns.created(Thread),
    },
    async (c, { orgId }, userId) => {
      const thread = await createThreadFromRange(threads(), userId, { orgId, ...c.req.valid("json") });
      return c.json(thread, 201);
    },
  );

  workspace.get(
    "/threads/{threadId}",
    {
      summary: "One thread (any state)",
      params: ThreadParams,
      responses: returns.ok(Thread),
    },
    async (c, { orgId, threadId }, userId) => c.json(await getThread(db, userId, orgId, threadId), 200),
  );

  workspace.get(
    "/threads/{threadId}/context",
    {
      summary: "Live messages of the thread's context range, oldest first",
      params: ThreadParams,
      responses: returns.object({ messages: z.array(Message) }),
    },
    async (c, { orgId, threadId }, userId) =>
      c.json({ messages: await listThreadContext(db, userId, orgId, threadId) }, 200),
  );

  workspace.patch(
    "/threads/{threadId}",
    {
      summary: 'Rename a thread or change its range ("Ajustar trecho")',
      params: ThreadParams,
      body: objectBody({
        title: z.string().max(200).nullable().optional().openapi({ description: "Empty or null: no title." }),
        firstMessageId: scalar.optionalUuid,
        lastMessageId: scalar.optionalUuid,
        excludedMessageIds: z.array(scalar.uuid).max(500).optional(),
      }),
      responses: returns.ok(Thread),
    },
    async (c, { orgId, threadId }, userId) =>
      c.json(await updateThread(threads(), userId, orgId, threadId, c.req.valid("json")), 200),
  );

  workspace.delete(
    "/threads/{threadId}",
    {
      summary: "Undo a thread made from a range, while nobody replied in it",
      params: ThreadParams,
      responses: returns.done,
    },
    async (c, { orgId, threadId }, userId) => {
      await deleteThread(threads(), userId, orgId, threadId);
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
        responses: returns.ok(Thread),
      }),
      async (c) => {
        const { orgId, threadId } = c.req.valid("param");
        return c.json(await run(threads(), c.get("user").id, orgId, threadId), 200);
      },
    );
  }

  workspace.post(
    "/threads/{threadId}/read",
    {
      summary: "Mark a thread's replies read up to now",
      description: "Whoever reads the thread's channel. Your other devices hear `thread.read` on your own topic.",
      params: ThreadParams,
      body: objectBody({}),
      responses: returns.done,
    },
    async (c, { orgId, threadId }, userId) => {
      await markThreadRead(threads(), userId, orgId, threadId);
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/unread-threads",
    {
      summary: "How many threads you follow have a reply you haven't read, and how many wait on you (at most 100 each)",
      description:
        "`waiting`: a question for you, an approval you may decide or an unread mention of you, outside missions' threads.",
      responses: returns.object({ count: scalar.integer, waiting: scalar.integer }),
    },
    async (c, { orgId }, userId) => {
      const [count, waiting] = await Promise.all([
        countUnreadThreads(db, userId, orgId),
        countWaitingThreads(db, userId, orgId),
      ]);
      return c.json({ count, waiting }, 200);
    },
  );

  const UnreadTask = z
    .object({ issueId: scalar.uuid, unread: scalar.integer, mentions: scalar.integer })
    .openapi("UnreadTask");
  workspace.get(
    "/unread-tasks",
    {
      summary: "Tasks whose conversation has a reply you haven't read, with the ones that mention you",
      description:
        "Only tasks you see. A reply counts when you follow the conversation or it mentions you, at most 100 each.",
      responses: returns.object({ tasks: z.array(UnreadTask) }),
    },
    async (c, { orgId }, userId) => c.json({ tasks: await unreadTaskConversations(db, userId, orgId) }, 200),
  );

  const UnreadFile = z
    .object({ artifactId: scalar.uuid, unread: scalar.integer, mentions: scalar.integer })
    .openapi("UnreadFile");
  workspace.get(
    "/unread-files",
    {
      summary: "Live files whose conversation has a reply you haven't read, with the ones that mention you",
      description:
        "Only files you read (ADR 0199). A reply counts when you follow the conversation or it mentions you, at most 100 each.",
      responses: returns.object({ files: z.array(UnreadFile) }),
    },
    async (c, { orgId }, userId) => c.json({ files: await unreadFileConversations(db, userId, orgId) }, 200),
  );

  const Follow = z
    .object({ threadId: scalar.uuid, channelId: scalar.uuid, following: scalar.boolean })
    .openapi("ThreadFollow");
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
        responses: returns.ok(Follow),
      }),
      async (c) => {
        const { orgId, threadId } = c.req.valid("param");
        return c.json(await setThreadFollow(threads(), c.get("user").id, orgId, threadId, following), 200);
      },
    );
  }

  return app;
}
