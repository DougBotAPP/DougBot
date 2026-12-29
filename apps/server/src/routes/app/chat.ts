import {
  ANNOTATION_FRAMEWORKS,
  activeRunsIn,
  addChannelMember,
  answerNow,
  cachesEnabled,
  cancelFollowUp,
  canViewCost,
  channelCard,
  consultationConversation,
  consultationsIn,
  createChannel,
  generationsOfArtifacts,
  idRef,
  joinChannel,
  listChannelMemberLists,
  listChannelMembers,
  listChannels,
  listMessages,
  listWorkingRuns,
  MAX_MESSAGE_LENGTH,
  MEDIA_REFUSALS,
  type MessageCards,
  type MessageView,
  messageApprovals,
  messageCard,
  messageCards,
  openConsultationsIn,
  PAGE_LIMITS,
  pendingReturns,
  postPersonMessage,
  type RunConsultation,
  requireChannelAccess,
  STICKER_MOODS,
  setFileComment,
  ValidationError,
  withPersonFacts,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
import { Approval } from "./approvals";
import { ArtifactDetail, BlockState, Choices, Poll } from "./artifacts";
import {
  type AppDeps,
  aiStatusDeps,
  body,
  described,
  errors,
  fromExtensionPanel,
  iso,
  isUuid,
  json,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
} from "./context";
import { Channel, LiveSelection, Message, PendingReturn } from "./schemas";
import { ScreenRefInput } from "./screen-ref";

const tags = ["Chat"];
const ChannelParams = OrgParams.extend({ channelId: scalar.uuid });

/** A question an agent asked another from a conversation, or work it handed one (`consultationsIn`). */
export const Consultation = z.object({
  id: scalar.uuid,
  kind: z
    .enum(["question", "note"])
    .openapi({ description: "`question`: `ask_agent`. `note`: work or news handed off with `tell_agent`." }),
  runId: described.uuid("The asking run: its reply (`agentRunId`) shows the list."),
  parentConsultationId: described.nullableUuid(
    "Parent consultation when this hop was delegated inside another consultation.",
  ),
  depth: z.number().int().min(0).openapi({ description: "Nesting depth (0 = direct, 1+ = nested sub-delegation)." }),
  agentId: scalar.uuid,
  consultedAgentId: scalar.uuid,
  consultedRunId: described.nullableUuid("The consulted agent's run: the cards it posts here carry it (`agentRunId`)."),
  status: z.enum(["open", "answered", "expired", "failed"]),
  waiting: z.enum(["approval", "input", "computer", "agents", "outage", "queued"]).nullable().openapi({
    description:
      "Open, and the consulted agent waits: on a person (`approval`; `input`: an answer or a secret), for its computer to come back online (`computer`), for its AI provider to come back (`outage`: it retries by itself), for a worker to take its run (`queued`), or, its part done, on agents it handed some to (`agents`).",
  }),
  waitingSince: described.nullableText("Since when it waits (`waiting`), for the row's clock; null while it works."),
  question: scalar.text,
  answer: described.nullableText("The answer once answered; why it couldn't once failed."),
  progress: z.object({ posts: scalar.integer, latest: scalar.text, at: scalar.text }).nullable().openapi({
    description:
      "Open: what the consulted agent posted in the agents' DM so far (how many messages, the start of the latest, when). Null when nothing yet.",
  }),
  durationMs: z
    .number()
    .int()
    .min(0)
    .nullable()
    .openapi({ description: "Execution duration of the consulted run in milliseconds, when available." }),
  usage: z
    .object({
      tokens: z.number().int().min(0),
      inputTokens: z.number().int().min(0),
      outputTokens: z.number().int().min(0),
      calls: z.number().int().min(0),
      costUsd: scalar.nullableNumber,
    })
    .nullable()
    .openapi({ description: "Token usage (and cost when viewer may see costs) of the consulted run, when available." }),
  createdAt: scalar.text,
  answeredAt: scalar.nullableText,
  expiresAt: scalar.text,
});

export function serializeConsultation(q: RunConsultation) {
  return {
    ...q,
    progress: q.progress ? { ...q.progress, at: q.progress.at.toISOString() } : null,
    waitingSince: q.waitingSince?.toISOString() ?? null,
    createdAt: q.createdAt.toISOString(),
    answeredAt: q.answeredAt?.toISOString() ?? null,
    expiresAt: q.expiresAt.toISOString(),
  };
}

/** Channels and messages. Real-time updates arrive over the WebSocket (`/api/ws`). */
export function chatRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  // A new top-level post reuses up to 99 message snapshots. Edits and receipt
  // changes replace them. Keep only small JSON fragments for their lifetime.
  const fragments = new WeakMap<MessageView, string>();
  function messageJson(view: MessageView) {
    const kept = fragments.get(view);
    if (kept) return kept;
    const json = JSON.stringify(view);
    if (json.length <= 2048) fragments.set(view, json);
    return json;
  }

  workspace.get(
    "/channels",
    {
      summary:
        "Public channels, the private ones you belong to and those limited to a role you hold, with your unread count and the last message",
      responses: returns.object({ channels: z.array(Channel) }),
    },
    async (c, { orgId }, actorId) => {
      const rows = await listChannels(db, actorId, orgId);
      return c.json(
        {
          channels: rows.map((r) => ({
            id: r.id,
            name: r.name,
            displayName: r.displayName,
            icon: r.icon,
            topic: r.topic,
            visibility: r.visibility,
            audienceRoleIds: r.audienceRoleIds,
            leadMode: r.leadMode,
            leadAgentId: r.leadAgentId,
            isolated: r.isolated,
            browserMode: r.browserMode,
            browserAgentId: r.browserAgentId,
            isMember: r.isMember,
            seenAsAdmin: r.seenAsAdmin,
            createdByUserId: r.createdByUserId,
            createdAt: r.createdAt.toISOString(),
            categoryId: r.categoryId,
            position: r.position,
            unreadCount: r.unreadCount,
            mentionCount: r.mentionCount,
            lastReadAt: iso(r.lastReadAt),
            muted: r.muted,
            can: r.can,
            lastMessage: r.lastMessage ? { ...r.lastMessage, createdAt: r.lastMessage.createdAt.toISOString() } : null,
          })),
        },
        200,
      );
    },
  );

  workspace.get(
    "/active-runs",
    {
      summary: "Agents working now in the conversations you are in (any member)",
      description:
        "Agent runs queued, running or waiting (approval or an answer) in the channels and DMs you are a member of, newest first (at most 100), and work agents handed each other from there (listed where it was handed off, with `forAgentId`). Never another person's DM or a private channel you're not in. No cost.",
      responses: returns.object({
        runs: z.array(
          z
            .object({
              runId: scalar.uuid,
              agentId: scalar.uuid,
              channelId: scalar.uuid,
              channelKind: z.enum(["channel", "dm"]),
              channelName: described.nullableText("Null for a DM."),
              threadId: described.nullableUuid("Null: the main timeline (DMs are flat)."),
              status: z.enum(["queued", "running", "waiting_approval", "waiting_input"]),
              startedAt: scalar.nullableText,
              createdAt: scalar.text,
              label: described.nullableText("What it works on: the thread's title, else its first message (≤ 80)."),
              pendingMessageIds: z.array(scalar.uuid).openapi({
                description: "Messages sent to it while it works that it hasn't read yet.",
              }),
              background: described.boolean("A routine's work in the background: people's messages never go to it."),
              work: z
                .object({
                  id: scalar.uuid,
                  title: scalar.text,
                  plan: z.object({ done: scalar.integer, total: scalar.integer }).nullable(),
                  steps: z
                    .array(
                      z.object({
                        text: scalar.text,
                        state: z.enum(["todo", "doing", "done"]),
                        detail: scalar.nullableText,
                      }),
                    )
                    .openapi({
                      description:
                        "Its plan's steps in the agent's own words, each with what it found or uses (`detail`).",
                    }),
                  since: scalar.text,
                })
                .nullable()
                .openapi({
                  description: "Long work in the background (ADR 0121): its title, plan, steps and start.",
                }),
              forAgentId: described.nullableUuid(
                "Work another agent handed it: that agent. It is listed where it was handed off (`channelId`, `threadId`), never in the two agents' DM.",
              ),
              anchorMessageId: described.nullableUuid("The reply that handed it off, once posted."),
            })
            .openapi("WorkingRun"),
        ),
      }),
    },
    async (c, { orgId }, actorId) => {
      const runs = await listWorkingRuns(db, actorId, orgId);
      return c.json({ runs }, 200);
    },
  );

  workspace.post(
    "/channels",
    {
      summary: "Create a channel (you join it)",
      body: objectBody({
        name: z.string().min(1).max(80),
        topic: z.string().max(500).optional(),
        visibility: z.enum(["public", "private"]).optional(),
        audienceRoleIds: z.array(scalar.uuid).max(100).optional().openapi({
          description:
            "Private only: people holding one of these roles (departments) also see it and may join (ADR 0125); empty: invite only.",
        }),
        categoryId: z.uuid().nullable().optional().openapi({ description: "Put it in this sidebar category." }),
      }),
      responses: returns.created(Channel),
    },
    async (c, { orgId }, actorId) => {
      const r = await createChannel(db, actorId, orgId, c.req.valid("json"), {
        pubsub: adapters.pubsub,
      });
      return c.json(
        {
          id: r.id,
          name: r.name,
          displayName: r.displayName,
          icon: r.icon,
          topic: r.topic,
          visibility: r.visibility,
          audienceRoleIds: r.audienceRoleIds,
          isMember: true,
          createdByUserId: r.createdByUserId,
          createdAt: r.createdAt.toISOString(),
          categoryId: r.categoryId,
          position: r.position,
        },
        201,
      );
    },
  );

  workspace.post(
    "/channels/{channelId}/join",
    {
      summary: "Join a public channel",
      params: ChannelParams,
      responses: returns.done,
    },
    async (c, { orgId, channelId }, actorId) => {
      await joinChannel(db, actorId, orgId, channelId, { pubsub: adapters.pubsub });
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/channels/{channelId}/card",
    {
      summary: "A #channel link's card: name, topic, counts, whether I'm in it (404 for a channel I can't see)",
      params: ChannelParams,
      responses: returns.object({
        id: scalar.uuid,
        name: scalar.text,
        displayName: described.nullableText("Shown instead of `name`; null: the name."),
        icon: described.nullableText("The channel's photo; null: the `#`."),
        topic: scalar.text,
        visibility: z.enum(["public", "private"]),
        audienceRoleIds: z.array(scalar.uuid),
        isMember: scalar.boolean,
        archived: scalar.boolean,
        people: scalar.integer,
        agents: scalar.integer,
      }),
    },
    async (c, { orgId, channelId }, actorId) => c.json(await channelCard(db, actorId, orgId, channelId), 200),
  );

  workspace.get(
    "/messages/{messageId}/card",
    {
      summary: "A message link's pill: where the message is and who wrote it, never its text",
      description:
        "404 for a message the viewer can't see: a private channel they can't see, a DM they aren't in, a deleted message. `name` is the channel's, or for a DM who else is in it. `threadId`: the thread a reply is in, else null.",
      params: OrgParams.extend({ messageId: scalar.uuid }),
      responses: returns.object({
        id: scalar.uuid,
        channelId: scalar.uuid,
        threadId: scalar.nullableUuid,
        kind: z.enum(["channel", "dm"]),
        name: scalar.text,
        author: scalar.text,
      }),
    },
    async (c, { orgId, messageId }, actorId) => c.json(await messageCard(db, actorId, orgId, messageId), 200),
  );

  workspace.get(
    "/refs/{id}",
    {
      summary: "What an internal id written in a text names, as its pill shows it",
      description:
        "A file, a task, or a message (a run's id: its reply; a background work's: its card, else where it started), only when the viewer may see it. 404 for anything else: the text shows the id as written.",
      params: OrgParams.extend({ id: z.string().max(64) }),
      responses: returns.ok(
        z.discriminatedUnion("kind", [
          z.object({
            kind: z.literal("file"),
            id: scalar.uuid,
            title: scalar.text,
            artifactKind: scalar.text,
            fileName: scalar.nullableText,
            contentType: scalar.nullableText,
          }),
          z.object({ kind: z.literal("task"), id: scalar.uuid, number: scalar.integer, title: scalar.text }),
          z.object({
            kind: z.literal("message"),
            message: z.object({
              id: scalar.uuid,
              channelId: scalar.uuid,
              threadId: scalar.nullableUuid,
              kind: z.enum(["channel", "dm"]),
              name: scalar.text,
              author: scalar.text,
            }),
          }),
        ]),
      ),
    },
    async (c, { orgId, id }, actorId) => c.json(await idRef(db, actorId, orgId, id), 200),
  );

  const members = z.array(
    z.object({
      type: z.enum(["person", "agent"]),
      id: scalar.text,
      machine: z
        .object({
          id: scalar.uuid,
          name: scalar.text,
          os: scalar.text,
          online: scalar.boolean,
          linked: scalar.boolean,
        })
        .nullable()
        .optional()
        .openapi({ description: "Agents: the computer it works on; null: none." }),
    }),
  );
  workspace.get(
    "/channel-members",
    {
      summary: "Members of up to 100 readable channels, omitting unavailable channels",
      query: z.object({
        ids: z
          .string()
          .max(3699)
          .refine((value) => value.split(",").every(isUuid)),
      }),
      responses: returns.object({ lists: z.array(z.object({ channelId: scalar.uuid, members })) }),
    },
    async (c, { orgId }, actorId) =>
      c.json(
        {
          lists: await listChannelMemberLists(db, actorId, orgId, c.req.valid("query").ids.split(",")),
        },
        200,
      ),
  );

  workspace.get(
    "/channels/{channelId}/members",
    {
      summary: "People and agents in a channel",
      params: ChannelParams,
      responses: returns.object({ members }),
    },
    async (c, { orgId, channelId }, actorId) =>
      c.json({ members: await listChannelMembers(db, actorId, orgId, channelId) }, 200),
  );

  workspace.post(
    "/channels/{channelId}/members",
    {
      summary: "Add a person or an agent to a channel (creator or admin; an agent also needs an admin or its owner)",
      params: ChannelParams,
      body: body(
        z.union([
          z.object({ userId: scalar.text }),
          z.object({
            agentId: scalar.uuid,
            autoReply: described.optionalBoolean("Answers here without a mention (router). Default true."),
          }),
        ]),
      ),
      responses: returns.done,
    },
    async (c, { orgId, channelId }, actorId) => {
      await addChannelMember(db, actorId, orgId, channelId, c.req.valid("json"), { pubsub: adapters.pubsub });
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/channels/{channelId}/active-runs",
    {
      summary: "Agent runs still in progress here (call on load and reconnect to drop stale live rows)",
      params: ChannelParams,
      responses: returns.object({
        runs: z.array(
          z.object({
            runId: scalar.uuid,
            agentId: scalar.uuid,
            channelId: scalar.uuid,
            status: z.enum(["queued", "running", "waiting_approval", "waiting_input"]),
            threadId: scalar.nullableUuid,
            triggerMessageId: scalar.uuid,
            startedAt: scalar.nullableText,
            heartbeatAt: described.nullableText("Last sign of life of its worker."),
            createdAt: scalar.text,
            workingMs: described.integer(
              "How long the work it is doing now has taken, in milliseconds, as this server counts it: since it last went back to work (after waiting for a person, an approval or its computer) or last posted, else since it was created. For the conversation's \"thinking for …\": count on from it with the app's own clock, never from `startedAt`, which stays at the run's first start.",
            ),
            pendingMessageIds: z.array(scalar.uuid).openapi({
              description:
                "Messages sent while it works that it hasn't read yet. A message whose `meta.steeredRunIds` names a run that is not here, or is here without it in this list, was read (or handed on: `agent.run.redispatched`).",
            }),
            background: described.boolean(
              "Work in the background (a routine's, or long work, ADR 0121): not the conversation's working row.",
            ),
            replyInThread: described.optionalBoolean(
              "It answers in the thread under the message that asked it (ADR 0214 / 0261): its own copy, never the channel's setting now.",
            ),
            work: z
              .array(
                z.object({
                  id: scalar.text,
                  tool: scalar.text,
                  connector: scalar.nullableText,
                  service: z.string().nullable().optional(),
                  serviceIcon: z.string().nullable().optional(),
                  detail: scalar.nullableText,
                  running: scalar.boolean,
                  since: scalar.number,
                  failed: scalar.optionalBoolean,
                  result: described.optionalText(
                    "Once it ended: what it delivered in a few words (a file's title, a task's number), never its output.",
                  ),
                  outcome: z
                    .object({
                      code: scalar.text,
                      count: scalar.integer,
                      of: scalar.optionalInteger,
                      n: scalar.optionalInteger,
                    })
                    .optional()
                    .openapi({
                      description:
                        'Once a call that did work ended: its counts, which the apps put in words (`places.run.outcome.<code>`: "3 cartões movidos").',
                    }),
                }),
              )
              .optional()
              .openapi({
                description:
                  "A running run's latest calls (the fields the task manager's steps show, never a tool's input or output), so its steps show again after a reload.",
              }),
            plan: z
              .array(z.object({ text: scalar.text, state: z.enum(["done", "now", "next"]) }))
              .optional()
              .openapi({
                description:
                  "A running run's plan as its computer brain last said it (Claude Code's TodoWrite, Codex's plan), the same as `agent.plan`: each step's words (the model's, plain, one line) and whether it is done, under way now or still to come. Absent on the API, whose runs keep none.",
              }),
          }),
        ),
        consults: z
          .array(
            z.object({
              consultationId: scalar.uuid,
              runId: described.uuid("The asking run (it may have ended: the answer wakes the agent)."),
              agentId: scalar.uuid,
              consultedAgentId: scalar.uuid,
              channelId: scalar.uuid,
              threadId: scalar.nullableUuid,
              since: scalar.text,
              kind: z
                .enum(["question", "note"])
                .openapi({ description: "A question (`ask_agent`) or work handed off (`tell_agent`)." }),
            }),
          )
          .openapi({
            description:
              "Questions agents asked from here (`ask_agent`) and work they handed off (`tell_agent`) still open: the working line says it until `agent.consulted`.",
          }),
      }),
    },
    async (c, { orgId, channelId }, actorId) => {
      await requireChannelAccess(db, actorId, orgId, channelId);
      const [runs, consults] = await Promise.all([
        activeRunsIn(db, orgId, channelId),
        openConsultationsIn(db, orgId, channelId),
      ]);
      return c.json(
        {
          runs: runs.map((r) => ({
            ...r,
            status: r.status as "queued" | "running" | "waiting_approval" | "waiting_input",
          })),
          consults: consults.map((q) => ({ ...q, since: q.since.toISOString() })),
        },
        200,
      );
    },
  );

  workspace.get(
    "/channels/{channelId}/consultations",
    {
      summary:
        "Questions agents asked other agents from here, and work they handed them, latest first (drawn inside the reply that asked)",
      params: ChannelParams,
      responses: returns.object({
        consultations: z.array(Consultation),
      }),
    },
    async (c, { orgId, channelId }, userId) => {
      await requireChannelAccess(db, userId, orgId, channelId);
      const seesCost = await canViewCost(db, userId, orgId);
      const list = await consultationsIn(db, orgId, channelId, { canViewCost: seesCost });
      return c.json({ consultations: list.map(serializeConsultation) }, 200);
    },
  );

  workspace.get(
    "/channels/{channelId}/consultations/{consultationId}",
    {
      summary: "One question asked from here, opened: what the two agents said for it (read only)",
      description:
        "The question as it went into the agents' DM, the consulted agent's messages there and the cards it posted here (approvals, questions, secret requests), oldest first. Only this question's part of their DM. 404 when it wasn't asked from this conversation.",
      params: ChannelParams.extend({ consultationId: scalar.uuid }),
      responses: returns.object({ consultation: Consultation, messages: z.array(Message) }),
    },
    async (c, { orgId, channelId, consultationId }, userId) => {
      await requireChannelAccess(db, userId, orgId, channelId);
      const seesCost = await canViewCost(db, userId, orgId);
      const found = await consultationConversation(db, orgId, channelId, consultationId, userId, {
        canViewCost: seesCost,
      });
      if (!found) return apiError(c, 404, "not_found", "Question not found");
      return c.json(
        {
          consultation: serializeConsultation(found.consultation),
          messages: found.messages,
        },
        200,
      );
    },
  );

  workspace.get(
    "/channels/{channelId}/messages",
    {
      summary: "Messages of a channel or of one thread",
      params: ChannelParams,
      query: z.object({
        threadId: scalar.optionalUuid,
        approvalSince: z.iso.datetime().optional().openapi({
          description: "With include=approvals alone, retain messages at or after this time within the selected page.",
        }),
        before: z.iso.datetime().optional().openapi({ description: "Page backwards from this time." }),
        after: z.iso
          .datetime()
          .optional()
          .openapi({ description: "Page forwards from this time: the oldest `limit` after it." }),
        limit: z.coerce.number().int().min(1).max(200).optional(),
        include: described.optionalText(
          "`approvals`: only the approvals on this page. `replies`: add reply count, last activity and the latest replies per thread. `cards`: add `cards`, what the messages' live blocks, votes, question cards, attached files and approval cards show, so they draw whole at once.",
        ),
      }),
      responses: returns.object({
        messages: z.array(Message),
        cards: z
          .object({
            artifacts: z.array(ArtifactDetail),
            polls: z.array(Poll),
            choices: z.array(Choices),
            blocks: z.array(BlockState),
            approvals: z.array(Approval).optional().openapi({
              description:
                "The approvals these messages' cards ask for (`meta.approvalId`), each as `GET …/approvals/{approvalId}` answers it. Absent from an older server.",
            }),
          })
          .optional()
          .openapi({
            description:
              "With `include=approvals`, just approvals and empty lists for the other cards. With `include=cards`: each card on these messages at the version it shows, with its state, the details of the files they attach (in `artifacts`, as `GET …/artifacts/{artifactId}` answers them, the newest 40) and the approvals their cards ask for (cards the reader can't see are left out).",
          }),
      }),
    },
    async (c, { orgId, channelId }, userId) => {
      const q = c.req.valid("query");
      const include = q.include?.split(",") ?? [];
      const messages = await listMessages(db, userId, orgId, channelId, {
        threadId: q.threadId,
        before: q.before ? new Date(q.before) : undefined,
        after: q.after ? new Date(q.after) : undefined,
        limit: q.limit,
        includeReplies: include.includes("replies"),
      });
      const artifacts = deps.extras?.artifacts;
      if (include.includes("approvals") && !include.includes("cards")) {
        // Keep newest-first pagination and leave the shared channel cache intact.
        const since = q.approvalSince ? Date.parse(q.approvalSince) : undefined;
        const recent = since === undefined ? messages : messages.filter((m) => Date.parse(m.createdAt) >= since);
        const approvals = await messageApprovals(db, userId, orgId, recent);
        return c.json(
          { messages: recent, cards: { approvals, artifacts: [], blocks: [], polls: [], choices: [] } },
          200,
        );
      }
      // Access was checked by listMessages. Cards and approvals belong to this reader.
      const page = <T extends { cards?: MessageCards }>(extra: T) => {
        const payload = { messages, ...extra };
        if (
          !cachesEnabled(db) ||
          q.before ||
          q.after ||
          q.threadId ||
          include.includes("replies") ||
          messages.length > 100
        )
          return c.json(payload, 200);
        const tail = extra.cards ? `,"cards":${JSON.stringify(extra.cards)}` : "";
        const json = `{"messages":[${messages.map(messageJson).join(",")}]${tail}}`;
        return c.newResponse(json, 200, { "content-type": "application/json" }) as ReturnType<
          typeof c.json<typeof payload, 200>
        >;
      };
      if (!include.includes("cards") || !artifacts) return page({});
      const cards = await messageCards(artifacts, userId, orgId, messages);
      if (cards.artifacts.length === 0) return page({ cards });
      // As `GET …/artifacts/{id}` answers each: a generated picture keeps its frame (model, price) on the reply.
      const fileIds = cards.artifacts.filter((a) => a.content.kind === "file").map((a) => a.id);
      const [made, withFacts] = await Promise.all([
        fileIds.length > 0 ? generationsOfArtifacts(db, orgId, fileIds) : Promise.resolve(new Map()),
        withPersonFacts(db, userId, orgId, cards.artifacts),
      ]);
      const details =
        made.size === 0
          ? withFacts
          : withFacts.map((a) => {
              const generation = made.get(a.id);
              return generation ? { ...a, generation } : a;
            });
      return page({ cards: { ...cards, artifacts: details } });
    },
  );

  workspace.post(
    "/channels/{channelId}/messages",
    {
      summary: "Post a message",
      description:
        "@mentioning an agent that is a member of the channel starts an agent run; its reply streams over the WebSocket.",
      params: ChannelParams,
      body: objectBody({
        // Only a bound on what is parsed: the limit people are told is the engine's (`message.too_long`).
        body: z
          .string()
          .max(MAX_MESSAGE_LENGTH * 10)
          .openapi({
            description: `Markdown, up to ${MAX_MESSAGE_LENGTH} characters (400 \`message.too_long\` with \`params.length\` and \`params.max\`). May be empty only when \`attachments\` has files or \`media\` is set.`,
          }),
        threadId: z.uuid().nullable().optional(),
        replyTo: z.uuid().nullable().optional().openapi({
          description:
            "Quote reply: a message of this channel and, from a thread, of that thread. Stored as `meta.replyTo` ({ messageId, threadId, author, authorName, excerpt, mediaKind?, deleted? }), `deleted` once the original is gone; `mediaKind` (`gif` or `sticker`) when the quoted message has one (ADR 0091), so a quote of a GIF or sticker with no text still says what it was.",
        }),
        media: z
          .discriminatedUnion("kind", [
            z.object({ kind: z.literal("gif"), id: z.string().max(64) }),
            z.object({ kind: z.literal("sticker"), agentId: scalar.uuid, mood: z.enum(STICKER_MOODS) }),
          ])
          .optional()
          .openapi({
            description:
              "A GIF (its `id` from `GET …/gifs`) or an agent's sticker (ADR 0091); `body` may be empty then. Looked up on the server and stored as `meta.media`: a GIF as { kind, provider, id, title, width, height } at the workspace's rating, a sticker as { kind, agentId, mood } of an agent of this workspace. 422 `message.media_off` (GIFs or stickers off here, or no GIF provider), 422 `message.media_not_found`.",
          }),
        attachments: z.array(scalar.uuid).max(10).optional().openapi({
          description:
            "Files (artifact ids) you uploaded or files of this channel. Stored as `meta.artifacts` ({ id, version, title }).",
        }),
        openThread: described.optionalBoolean(
          'Sent from the thread panel ("Responder"), with `threadId`: the thread gets `openedByReplyAt`, so from this reply on the channel shows one line instead of its replies.',
        ),
        steer: z.literal("now").optional().openapi({
          description:
            "Sent while an agent works here (it goes into its task): stop its current model call and read this message now. Without it, the agent reads it at its next step.",
        }),
        liveRef: z
          .object({ artifactId: scalar.uuid, selection: LiveSelection.optional() })
          .nullable()
          .optional()
          .openapi({
            description:
              "In a live file's conversation (ADR 0199): what you had selected in the file. Stored as `meta.liveRef` ({ artifactId, kind, title, selection? }) and shown as the message's `liveRef`. Only that conversation's own file (400 `message.live_ref`).",
          }),
        comment: described.optionalBoolean(
          "With `liveRef`: a comment on that part of the file, which the agent it names carries out in the file (docs/adr/doug-0152-comments-the-agent-carries-out.md). Stored as `meta.comment` ({ state: `open` }); it becomes `done` when the agent's run changes the file, or by `PUT …/messages/{messageId}/comment`. 400 `message.comment` without `liveRef`.",
        ),
        page: z
          .object({
            url: z.string().max(PAGE_LIMITS.url),
            title: z
              .string()
              .max(PAGE_LIMITS.title * 4)
              .optional(),
            selection: z
              .string()
              .max(PAGE_LIMITS.selection * 4)
              .optional(),
            text: z
              .string()
              .max(PAGE_LIMITS.text * 4)
              .optional(),
            viewport: z
              .object({
                width: z.number().finite().positive().max(100_000),
                height: z.number().finite().positive().max(100_000),
                dpr: z.number().finite().min(0.1).max(10).optional(),
              })
              .optional(),
            annotations: z
              .array(
                z.object({
                  index: z.number().int().min(1).max(PAGE_LIMITS.maxAnnotations),
                  note: z.string().max(PAGE_LIMITS.note * 2),
                  tag: z.string().min(1).max(PAGE_LIMITS.tag),
                  id: z.string().max(PAGE_LIMITS.id).optional(),
                  classes: z.array(z.string().max(PAGE_LIMITS.className)).max(PAGE_LIMITS.maxClasses).optional(),
                  role: z.string().max(PAGE_LIMITS.role).optional(),
                  accessibleName: z
                    .string()
                    .max(PAGE_LIMITS.accessibleName * 2)
                    .optional(),
                  dataTestId: z.string().max(PAGE_LIMITS.dataTestId).optional(),
                  selector: z
                    .string()
                    .min(1)
                    .max(PAGE_LIMITS.selector * 2),
                  ancestorChain: z.array(z.string().max(PAGE_LIMITS.ancestor)).max(PAGE_LIMITS.maxAncestors).optional(),
                  text: z
                    .string()
                    .max(PAGE_LIMITS.elementText * 2)
                    .optional(),
                  outerHtmlSnippet: z
                    .string()
                    .max(PAGE_LIMITS.outerHtmlSnippet * 2)
                    .optional(),
                  rect: z.object({
                    x: z.number().finite().min(-100_000).max(100_000),
                    y: z.number().finite().min(-100_000).max(100_000),
                    width: z.number().finite().min(0).max(100_000),
                    height: z.number().finite().min(0).max(100_000),
                  }),
                  styles: z
                    .object({
                      color: z.string().max(PAGE_LIMITS.styleValue).optional(),
                      backgroundColor: z.string().max(PAGE_LIMITS.styleValue).optional(),
                      fontSize: z.string().max(PAGE_LIMITS.styleValue).optional(),
                      fontFamily: z.string().max(PAGE_LIMITS.styleValue).optional(),
                      display: z.string().max(PAGE_LIMITS.styleValue).optional(),
                      position: z.string().max(PAGE_LIMITS.styleValue).optional(),
                      padding: z.string().max(PAGE_LIMITS.styleValue).optional(),
                      margin: z.string().max(PAGE_LIMITS.styleValue).optional(),
                      borderRadius: z.string().max(PAGE_LIMITS.styleValue).optional(),
                    })
                    .optional(),
                  framework: z
                    .object({
                      kind: z.enum(ANNOTATION_FRAMEWORKS).optional(),
                      component: z.string().max(PAGE_LIMITS.frameworkComponent).optional(),
                      ancestors: z
                        .array(z.string().max(PAGE_LIMITS.frameworkComponent))
                        .max(PAGE_LIMITS.maxFrameworkAncestors)
                        .optional(),
                      source: z
                        .object({
                          file: z.string().min(1).max(PAGE_LIMITS.frameworkFile),
                          line: z.number().int().min(0).max(1_000_000).optional(),
                          col: z.number().int().min(0).max(1_000_000).optional(),
                        })
                        .optional(),
                    })
                    .optional(),
                }),
              )
              .max(PAGE_LIMITS.maxAnnotations)
              .optional(),
          })
          .nullable()
          .optional()
          .openapi({
            description:
              "The web page open beside the conversation (docs/adr/doug-0078-browser-extension.md) or annotated visually (docs/adr/doug-0087-browser-annotation-mode.md). Stored as `meta.page` ({ url, title, selection?, text?, viewport?, annotations? }); every DOM-originated field is read by the agent as outside data, while each annotation's `note` is trusted author text. 400 `message.page` when `url` isn't http or https.",
          }),
        googleFile: z
          .object({
            url: z.string().min(1).max(2048),
            title: z.string().max(240).optional(),
          })
          .nullable()
          .optional()
          .openapi({
            description:
              "The Google Docs, Sheets or Slides file open in the side panel beside the conversation. Stored as `meta.googleFile` ({ url, kind, documentId, title? }). 400 `message.google_file` when `url` isn't a Google Docs, Sheets or Slides link.",
          }),
        clientId: z
          .string()
          .max(64)
          .optional()
          .openapi({ description: "Your id for the optimistic copy; echoed back on the message and its event." }),
        fromBrowser: z.literal(true).optional().openapi({
          description:
            "Sent from the DougBot panel in the person's own Chrome (docs/adr/doug-0079-person-browser.md, addendum 2026-12-07): stored as `meta.fromBrowser`, it tells the agents to do this turn's web work in that browser.",
        }),
        tabLink: z.string().uuid().optional().openapi({
          description:
            "The panel it was typed in, its tab link's id (docs/adr/doug-0079-person-browser.md, addendum 2026-12-11), only with `fromBrowser`: stored as `meta.tabLink`, the run acts in that panel's tab and no other.",
        }),
        panelSession: z.literal(true).optional().openapi({
          description:
            "Starts a session of the DougBot panel (docs/adr/doug-0079-person-browser.md, addendum 2026-12-11), only with `fromBrowser` on a new message: stored as `meta.panelSession`, the session is the thread under it, answered there.",
        }),
        openedSession: z.string().uuid().optional().openapi({
          description:
            "The one-use token of a session an agent opened in a new tab and the person let open, only with `panelSession`: stored as `meta.openedBy` (the agent and its run).",
        }),
        qa: z.literal(true).optional().openapi({
          description:
            "The panel's QA mode (docs/adr/doug-0079-person-browser.md, addendum 2026-12-09), only with `fromBrowser`: stored as `meta.qa`, the agent tests what the message names in that browser and ends with a report.",
        }),
        screen: ScreenRefInput.nullish().openapi({
          description:
            "An element or region on the person's screen pointed at from the desktop floating overlay. Stored as `meta.screen` and handed to the agent inside `<external_data>`.",
        }),
      }),
      responses: {
        201: json(Message, "Created"),
        422: errorResponse("A GIF or sticker that can't be sent (`message.media_off`, `message.media_not_found`)"),
        429: errorResponse("Too many messages"),
        ...errors,
      },
    },
    async (c, { orgId, channelId }) => {
      const user = c.get("user");
      const limit = await adapters.rateLimiter.consume(`post:${user.id}`, { limit: 30, windowMs: 10_000 });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      const started = performance.now();
      let message: MessageView;
      try {
        message = await postPersonMessage(
          {
            db,
            pubsub: adapters.pubsub,
            judge: deps.extras?.context?.judge,
            gifs: adapters.gifs,
          },
          user.id,
          orgId,
          channelId,
          {
            ...c.req.valid("json"),
            ...(fromExtensionPanel(c.req.raw.headers) ? { fromBrowser: true } : {}),
            origin: "app",
          },
        );
      } catch (error) {
        // A GIF or sticker that can't go (ADR 0091): the request was fine, what it names can't be sent.
        if (error instanceof ValidationError && MEDIA_REFUSALS.includes(error.code)) {
          return apiError(c, 422, error.code, error.message);
        }
        throw error;
      }
      // Wake the workers now (router, runs, indexing) instead of waiting for the poll.
      deps.wakeWorkers?.();
      // post → `message.created` published (the commit and the event happen inside postPersonMessage).
      c.header("server-timing", `created;dur=${(performance.now() - started).toFixed(1)}`);
      return c.json(message, 201);
    },
  );

  workspace.post(
    "/messages/{messageId}/answer-now",
    {
      summary: "Once an AI is connected, the agent answers what it couldn't (Responder agora)",
      description:
        "The id is a no-AI card (`meta.noAi`: its agent's failed run in that conversation starts again on the person's message) or the person's message (its failed runs start again on that same message, \"Tentar de novo\" with no second copy, else a `no_ai` decision is routed again; long work goes on with its own Continuar). Who asked, the agent's owner or an admin. 409 `ai.still_missing` while there's still no AI; 409 `run.not_restartable` when that run had already done something (a tool, a reply, an approval), so starting over would repeat it; 403 `audience.only` or `audience.nobody` when the agent no longer answers who asked (an agent moved onto a plan answers only its owner until they turn on \"Atende outras pessoas\"). Pressed again, it returns the runs that answer it. On a stretch's pause card (`meta.actionCard.kind` `stretch_paused`, ADR 0089) it is Continuar: the wake-ups it holds start at hop 1 in a fresh stretch, once (pressed again, no runs); who asked, the agents' owners or an admin. On a long-work pause card (`usage_paused`, ADR 0118) it is Continuar agora: where the agent's long work never uses paid extra usage (someone else's plan lent to it, or the team's right hand) the run goes on up to the plan's own allowance, and 409 `run.continue_extra_off` once that window is used up (`run.continue_extra_used_up` when the plan has no extra usage left).",
      params: OrgParams.extend({ messageId: scalar.uuid }),
      responses: {
        200: json(z.object({ runs: z.array(z.object({ agentId: scalar.uuid, runId: scalar.uuid })) })),
        429: errorResponse("Too many requests"),
        ...errors,
      },
    },
    async (c, { orgId, messageId }) => {
      const user = c.get("user");
      // It sends the message again, in effect: the same limit as posting.
      const limit = await adapters.rateLimiter.consume(`post:${user.id}`, { limit: 30, windowMs: 10_000 });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      const result = await answerNow(
        { ...aiStatusDeps(deps), db, pubsub: adapters.pubsub, router: deps.extras?.router ?? null },
        user.id,
        orgId,
        messageId,
      );
      deps.wakeWorkers?.();
      return c.json(result, 200);
    },
  );

  workspace.put(
    "/messages/{messageId}/comment",
    {
      summary: "Resolves a comment on a live file, or opens it again",
      description:
        "A comment (`meta.comment`, docs/adr/doug-0152-comments-the-agent-carries-out.md) in a live file's conversation: `done` closes it, `open` opens it again. Whoever may write in that conversation. Everyone there hears `message.comment`. 404 `comment.not_found` for a message that isn't a comment or one you don't read.",
      params: OrgParams.extend({ messageId: scalar.uuid }),
      body: objectBody({ state: z.enum(["open", "done"]) }),
      responses: returns.object({
        state: z.enum(["open", "done"]),
        doneAt: scalar.optionalText,
        doneBy: z.object({ type: z.enum(["agent", "person"]), id: scalar.text }).optional(),
      }),
    },
    async (c, { orgId, messageId }, actorId) => {
      const comment = await setFileComment(
        { db, pubsub: adapters.pubsub },
        actorId,
        orgId,
        messageId,
        c.req.valid("json").state,
      );
      return c.json(comment, 200);
    },
  );

  workspace.get(
    "/channels/{channelId}/follow-ups",
    {
      summary: "Returns agents set here, still to come: the bar above the composer holds them",
      description:
        "An agent's `follow_up` brings it back to this conversation at a time (ADR 0037): a line nobody sees in the timeline, listed here while its wake is queued, the soonest first, with who may cancel it. A thread's are those with its `threadId`; the main timeline's have none. Live: a `message.created` of a `follow_up` notice here changes the list (set, canceled, come).",
      params: ChannelParams,
      responses: returns.object({ followUps: z.array(PendingReturn) }),
    },
    async (c, { orgId, channelId }, userId) => {
      await requireChannelAccess(db, userId, orgId, channelId);
      const followUps = await pendingReturns(db, userId, orgId, { channelId });
      return c.json({ followUps }, 200);
    },
  );

  workspace.post(
    "/messages/{messageId}/cancel-follow-up",
    {
      summary: "Cancel a return an agent set (its follow-up)",
      description:
        "The id is the return's line (`meta.notice.kind` `follow_up`, `GET …/channels/{channelId}/follow-ups`). The person it is for, the agent's owner or an admin, reading the conversation; anyone else gets 403 `follow_up.not_yours`. The line changes in place (`message.created` with the same id) and the agent's status moves (`agent.status`); at its time the agent isn't woken. 409 `follow_up.not_pending` once it came or was canceled.",
      params: OrgParams.extend({ messageId: scalar.uuid }),
      responses: returns.done,
    },
    async (c, { orgId, messageId }, actorId) => {
      await cancelFollowUp({ db, pubsub: adapters.pubsub }, actorId, orgId, messageId);
      return c.body(null, 204);
    },
  );

  return app;
}
