import {
  CALL_ABOUT_MAX,
  CALL_TARGETS,
  listSessions,
  myPhoneNumber,
  NotFoundError,
  type PhoneDeps,
  phoneCallReadiness,
  phoneCallView,
  reopenSession,
  requestPhoneCall,
  saveMyPhoneNumber,
  sessionMessages,
  startSession,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";
import { Message } from "./schemas";

const ChannelParams = OrgParams.extend({ channelId: z.uuid() });
/** `first`: the conversation's first session, before any "Nova sessão". */
const SessionParams = ChannelParams.extend({
  sessionId: z.union([z.uuid(), z.literal("first")]).openapi({ description: "A session's id, or `first`." }),
});
const sessionIdOf = (id: string) => (id === "first" ? null : id);

const Span = z.object({ from: z.string(), until: z.string() });
export const ConversationSession = z
  .object({
    id: z.uuid().nullable().openapi({ description: "Null: the conversation's first session, before any boundary." }),
    startedAt: z.string(),
    endedAt: z.string().nullable(),
    current: z.boolean(),
    title: z.string().nullable().openapi({ description: "The first thing a person said in it." }),
    messages: z.number().int(),
    spans: z.array(Span).openapi({ description: "What a reopened session carries from the one it reopened." }),
    heldRunIds: z.array(z.string()).openapi({
      description: "Runs at work when it started: they and their messages stay in the session before.",
    }),
    continuesId: z.uuid().nullable(),
    startedBy: z
      .object({ id: z.string(), name: z.string() })
      .nullable()
      .openapi({ description: "Who started it with the pencil; null for the first session." }),
    summary: z
      .object({
        status: z.enum(["pending", "done", "empty", "failed"]),
        title: z.string().nullable(),
        text: z.string().nullable(),
        decisions: z.array(z.string()),
        openItems: z.array(z.string()),
        files: z.array(z.string()),
      })
      .nullable()
      .openapi({
        description:
          "A closed session's compaction (`pending` while it is written or retried; `empty`: nothing was said). Null for the current one.",
      }),
  })
  .openapi("ConversationSession");

const Readiness = z
  .object({
    state: z.enum(["ready", "no_line", "not_allowed"]),
    canSetUp: z.boolean(),
    myNumber: z.string().nullable(),
  })
  .openapi("PhoneCallReadiness");

export const PhoneCall = z
  .object({
    id: z.uuid(),
    to: z.string(),
    status: z.enum(["calling", "ended", "failed"]),
    seconds: z.number().int().nullable(),
    lines: z.array(z.object({ who: z.enum(["agent", "person"]), text: z.string() })),
    createdAt: z.string(),
    endedAt: z.string().nullable(),
  })
  .openapi("PhoneCall");

const tags = ["Conversations"];
const SESSION_WRITES = { limit: 30, windowMs: 60_000 };
const CALLS = { limit: 6, windowMs: 60_000 };

/**
 * "Nova sessão" (docs/adr/doug-0056-conversation-sessions.md) and a person asking their Doug for a phone call
 * (docs/adr/doug-0055-redesign-vidro.md), for the web and the phone app alike.
 */
export function sessionsAndCallsRoutes(deps: AppDeps) {
  const { db } = deps;
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  app.use("/account/*", requireSession(deps.auth));
  const allowed = async (key: string, limit: { limit: number; windowMs: number }) =>
    (await deps.adapters.rateLimiter.consume(key, limit)).allowed;
  const tooMany = { 429: errorResponse("Too many tries (`rate_limited`)") };
  const phone = (): PhoneDeps => {
    const d = deps.extras?.phone;
    if (!d) throw new NotFoundError();
    return d;
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/channels/{channelId}/sessions",
      tags,
      security,
      summary: "A conversation's sessions: the current one first, then the earlier ones",
      description:
        "Empty while nobody ever started a new session there: the whole conversation is one. Each has its title (the first thing a person said in it) and when it started and ended; `heldRunIds` are runs that were at work when it started and stay in the session before (docs/adr/doug-0056-conversation-sessions.md).",
      request: { params: ChannelParams },
      responses: { 200: json(z.object({ sessions: z.array(ConversationSession) })), ...errors },
    }),
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      return c.json({ sessions: await listSessions(db, c.get("user").id, orgId, channelId) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/channels/{channelId}/sessions",
      tags,
      security,
      summary: "Start a new session (the pencil)",
      description:
        "The agents here start fresh from now, for everyone in the conversation: their runs read only what comes after it (their memory, skills, the workspace's context and the earlier sessions' summaries stay), and a computer brain starts a new session. Runs at work keep going in the session before. The session it closes is compacted into a summary and memory by a job. Who may write here starts one, an administrator always (403 `session.not_allowed`). Earlier sessions stay listed.",
      request: { params: ChannelParams },
      responses: { 200: json(z.object({ session: ConversationSession.nullable() })), ...errors, ...tooMany },
    }),
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const user = c.get("user");
      if (!(await allowed(`sessions:${user.id}`, SESSION_WRITES)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const session = await startSession(db, user.id, orgId, channelId, { pubsub: deps.adapters.pubsub });
      return c.json({ session }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/channels/{channelId}/sessions/{sessionId}/messages",
      tags,
      security,
      summary: "The messages of one session, oldest first",
      request: { params: SessionParams },
      responses: { 200: json(z.object({ messages: z.array(Message) })), ...errors },
    }),
    async (c) => {
      const { orgId, channelId, sessionId } = c.req.valid("param");
      const messages = await sessionMessages(db, c.get("user").id, orgId, channelId, sessionIdOf(sessionId));
      return c.json({ messages }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/channels/{channelId}/sessions/{sessionId}/reopen",
      tags,
      security,
      summary: "Reopen an earlier session to go on with it",
      description:
        "A new session now that carries the earlier one: the agents read it again and the conversation shows it. The session that was current stays listed (404 for the current one or an unknown id).",
      request: { params: SessionParams },
      responses: { 200: json(z.object({ session: ConversationSession.nullable() })), ...errors, ...tooMany },
    }),
    async (c) => {
      const { orgId, channelId, sessionId } = c.req.valid("param");
      const user = c.get("user");
      if (!(await allowed(`sessions:${user.id}`, SESSION_WRITES)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const session = await reopenSession(db, user.id, orgId, channelId, sessionIdOf(sessionId), {
        pubsub: deps.adapters.pubsub,
      });
      return c.json({ session }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/organizations/{orgId}/channels/{channelId}/sessions/current",
      tags,
      security,
      summary: "Go back to an earlier session (the phone app's way to reopen one)",
      description:
        "The same as `POST …/sessions/{sessionId}/reopen`: `id` is the session's id, null or `first` for the conversation's first.",
      request: {
        params: ChannelParams,
        body: body(z.object({ id: z.union([z.uuid(), z.literal("first")]).nullable() })),
      },
      responses: { 200: json(z.object({ session: ConversationSession.nullable() })), ...errors, ...tooMany },
    }),
    async (c) => {
      const { orgId, channelId } = c.req.valid("param");
      const { id } = c.req.valid("json");
      const user = c.get("user");
      if (!(await allowed(`sessions:${user.id}`, SESSION_WRITES)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const session = await reopenSession(db, user.id, orgId, channelId, id === null ? null : sessionIdOf(id), {
        pubsub: deps.adapters.pubsub,
      });
      return c.json({ session }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/phone-calls/ready",
      tags: ["Phone calls"],
      security,
      summary: "Whether the Doug here can call for you, and your own number",
      description:
        "`ready`: it can call now; `no_line`: no owner connected a phone line (`canSetUp`: you can, Settings › Voz); `not_allowed`: only owners and administrators ask for calls.",
      request: { params: OrgParams },
      responses: { 200: json(Readiness), ...errors },
    }),
    async (c) => c.json(await phoneCallReadiness(phone(), c.get("user").id, c.req.valid("param").orgId), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/phone-calls",
      tags: ["Phone calls"],
      security,
      summary: "Ask the Doug to call: you (`me`) or someone else (`other`)",
      description:
        "`me` calls your own number: `to` once (kept on your account), then nothing (400 `phone.number_needed` while none is kept). `other` needs `to` and `about`. The workspace's phone rules apply: owners and administrators only (403 `phone.not_allowed`), an owner's line (400 `phone.no_line`), the voice and its credits (`phone.engine`, `phone.no_wallet`, `phone.no_credits`); `phone.failed` when the calling service refused. The call shows in `channelId` (default: your DM with the Doug) as a card, and what was said comes back to the Doug there.",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            target: z.enum(CALL_TARGETS),
            to: z.string().trim().max(40).nullable().optional(),
            name: z.string().trim().max(120).nullable().optional(),
            about: z.string().trim().max(CALL_ABOUT_MAX).nullable().optional(),
            channelId: z.uuid().nullable().optional(),
          }),
        ),
      },
      responses: {
        200: json(z.object({ call: PhoneCall, channelId: z.uuid(), messageId: z.uuid() })),
        ...errors,
        ...tooMany,
      },
    }),
    async (c) => {
      const user = c.get("user");
      if (!(await allowed(`phone-calls:${user.id}`, CALLS)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      return c.json(await requestPhoneCall(phone(), user.id, c.req.valid("param").orgId, c.req.valid("json")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/phone-calls/{callId}",
      tags: ["Phone calls"],
      security,
      summary: "One call: how it is going and, once it ended, what was said",
      request: { params: OrgParams.extend({ callId: z.uuid() }) },
      responses: { 200: json(PhoneCall), ...errors },
    }),
    async (c) => {
      const { orgId, callId } = c.req.valid("param");
      return c.json(await phoneCallView(phone(), c.get("user").id, orgId, callId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/account/phone",
      tags: ["Phone calls"],
      security,
      summary: "Your own number for “Me ligue”",
      responses: { 200: json(z.object({ number: z.string().nullable() })), ...errors },
    }),
    async (c) => c.json({ number: await myPhoneNumber({ db }, c.get("user").id) }, 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/account/phone",
      tags: ["Phone calls"],
      security,
      summary: "Save or forget your own number for “Me ligue”",
      description: "E.164, with the country code (400 `phone.number_invalid`); null forgets it. Yours alone.",
      request: { body: body(z.object({ number: z.string().trim().max(40).nullable() })) },
      responses: { 200: json(z.object({ number: z.string().nullable() })), ...errors },
    }),
    async (c) => c.json({ number: await saveMyPhoneNumber({ db }, c.get("user").id, c.req.valid("json").number) }, 200),
  );

  return app;
}
