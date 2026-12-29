import {
  CALL_ABOUT_MAX,
  CALL_TARGETS,
  compactConversationNow,
  endPhoneCall,
  getConversationContextStatus,
  listSessions,
  myPhoneNumber,
  myPhoneProfile,
  NotFoundError,
  type PhoneDeps,
  phoneCallReadiness,
  phoneCallRecording,
  phoneCallView,
  renameSession,
  reopenSession,
  requestPhoneCall,
  SESSION_TITLE_MAX,
  saveMyPhoneNumber,
  sessionMessages,
  setUseMyCallerId,
  startPhoneCallerIdVerification,
  startSession,
  takeOverPhoneCall,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { rangedResponse } from "../../http/byte-range";
import { apiError, errorResponse } from "../../http/errors";
import {
  type AppDeps,
  createAppRouter,
  described,
  errors,
  json,
  OrgParams,
  objectBody,
  requireSession,
  returns,
  scalar,
  sessionRoutes,
  workspaceRoutes,
} from "./context";
import { Message } from "./schemas";

const ChannelParams = OrgParams.extend({ channelId: scalar.uuid });
/** `first`: the conversation's first session, before any "Nova sessão". */
const SessionParams = ChannelParams.extend({
  sessionId: z.union([scalar.uuid, z.literal("first")]).openapi({ description: "A session's id, or `first`." }),
});
const sessionIdOf = (id: string) => (id === "first" ? null : id);

const Span = z.object({ from: scalar.text, until: scalar.text });
export const ConversationSession = z
  .object({
    id: described.nullableUuid("Null: the conversation's first session, before any boundary."),
    startedAt: scalar.text,
    endedAt: scalar.nullableText,
    current: scalar.boolean,
    title: described.nullableText("The first thing a person said in it."),
    name: described.nullableText("The name a person gave its tab, shown before the title."),
    messages: described.integer("Visible top-level messages in this session, including carried stretches."),
    ownMessages: described.integer(
      "Top-level messages in this session's own stretch alone (0 for an empty reopening).",
    ),
    spans: z.array(Span).openapi({ description: "What a reopened session carries from the one it reopened." }),
    heldRunIds: z.array(scalar.text).openapi({
      description: "Runs at work when it started: they and their messages stay in the session before.",
    }),
    continuesId: scalar.nullableUuid,
    startedBy: z
      .object({ id: scalar.text, name: scalar.text })
      .nullable()
      .openapi({ description: "Who started it with the pencil; null for the first session." }),
    summary: z
      .object({
        status: z.enum(["pending", "done", "empty", "failed"]),
        title: scalar.nullableText,
        text: scalar.nullableText,
        decisions: z.array(scalar.text),
        openItems: z.array(scalar.text),
        files: z.array(scalar.text),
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
    canSetUp: scalar.boolean,
    source: z.enum(["none", "house", "owner"]),
    fromNumber: scalar.text,
    myNumber: scalar.nullableText,
    myNumberVerified: scalar.boolean,
    useMyNumber: scalar.boolean,
    canVerifyNumber: scalar.boolean,
    canTakeOver: scalar.boolean,
    canEndCall: scalar.boolean,
  })
  .openapi("PhoneCallReadiness");

export const PhoneCall = z
  .object({
    id: scalar.uuid,
    to: scalar.text,
    fromNumber: scalar.nullableText,
    name: scalar.nullableText,
    status: z.enum(["calling", "live", "taken_over", "wrapping_up", "ended", "failed"]),
    seconds: scalar.nullableInteger,
    lines: z.array(
      z.object({
        who: z.enum(["agent", "person", "owner"]),
        text: scalar.text,
        at: scalar.optionalText,
      }),
    ),
    createdAt: scalar.text,
    answeredAt: scalar.nullableText,
    takenOverBy: scalar.nullableText,
    takenOverAt: scalar.nullableText,
    hasRecording: scalar.boolean,
    canEnd: scalar.boolean,
    canTakeOver: scalar.boolean,
    endedAt: scalar.nullableText,
  })
  .openapi("PhoneCall");

const CallerIdProfile = z
  .object({
    number: scalar.nullableText,
    verified: scalar.boolean,
    useAsCallerId: scalar.boolean,
    pending: z
      .object({
        number: scalar.text,
        code: scalar.text,
        expiresAt: scalar.text,
      })
      .nullable(),
  })
  .openapi("PhoneCallerIdProfile");

const TakeOverResult = z
  .discriminatedUnion("transport", [
    z.object({
      transport: z.literal("relay"),
      ticket: scalar.text,
      path: scalar.text,
      sampleRate: scalar.integer,
      call: PhoneCall,
    }),
    z.object({
      transport: z.literal("phone"),
      to: scalar.text,
      call: PhoneCall,
    }),
  ])
  .openapi("PhoneTakeOverResult");

const ContextSummary = z.object({
  id: scalar.uuid,
  content: scalar.text,
  coversUntil: scalar.nullableText,
  updatedAt: scalar.text,
});

export const ConversationContextStatus = z
  .object({
    channelId: scalar.uuid,
    channelKind: scalar.text,
    threadId: scalar.nullableUuid,
    agent: z
      .object({
        id: scalar.uuid,
        name: scalar.text,
        handle: scalar.text,
        brain: scalar.text,
        model: scalar.nullableText,
        autoCompact: scalar.boolean,
        contextTokens: scalar.nullableInteger,
      })
      .nullable(),
    session: z
      .object({
        id: scalar.uuid,
        provider: scalar.text,
        compactionMode: z.enum(["native", "events", "handoff", "unsupported"]),
        usedTokens: scalar.nullableInteger,
        windowTokens: scalar.nullableInteger,
        effectiveWindowTokens: scalar.nullableInteger,
        percent: scalar.nullableInteger,
        compactionPending: scalar.boolean,
        compactionStoppedReason: z.enum(["ineffective", "failed"]).nullable(),
        compactionInstructions: scalar.nullableText,
        updatedAt: scalar.text,
      })
      .nullable(),
    conversation: z.object({
      messageCount: scalar.integer,
      summary: ContextSummary.nullable(),
    }),
  })
  .openapi("ConversationContextStatus");

export const CompactConversationResult = z
  .object({
    mode: z.enum(["scheduled", "summarized", "nothing_to_compact", "unavailable"]),
    sessionId: scalar.nullableUuid,
    provider: scalar.nullableText,
    agentId: scalar.nullableUuid,
    instructions: scalar.nullableText,
    messageCount: scalar.nullableInteger,
    summaryId: scalar.nullableUuid,
    summaryPreview: scalar.nullableText,
  })
  .openapi("CompactConversationResult");

const tags = ["Conversations"];
const SESSION_WRITES = { limit: 30, windowMs: 60_000 };
const CALLS = { limit: 6, windowMs: 60_000 };
const CALL_CONTROLS = { limit: 20, windowMs: 60_000 };
const VERIFY_CALLER_ID = { limit: 5, windowMs: 60_000 };

/**
 * "Nova sessão" (docs/adr/doug-0056-conversation-sessions.md) and a person asking their Doug for a phone call
 * (docs/adr/doug-0055-redesign-vidro.md), for the web and the phone app alike.
 */
export function sessionsAndCallsRoutes(deps: AppDeps) {
  const { db } = deps;
  const app = createAppRouter(deps);
  const phoneEndpoints = workspaceRoutes(app, ["Phone calls"]);
  const account = sessionRoutes(app, ["Phone calls"]);
  const endpoints = workspaceRoutes(app, tags);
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

  endpoints.get(
    "/channels/{channelId}/sessions",
    {
      summary: "A conversation's sessions: the current one first, then the earlier ones",
      description:
        "Empty while nobody ever started a new session there: the whole conversation is one. Each has its title (the first thing a person said in it) and when it started and ended; `heldRunIds` are runs that were at work when it started and stay in the session before (docs/adr/doug-0056-conversation-sessions.md).",
      params: ChannelParams,
      responses: returns.object({ sessions: z.array(ConversationSession) }),
    },
    async (c, { orgId, channelId }, actorId) =>
      c.json({ sessions: await listSessions(db, actorId, orgId, channelId) }, 200),
  );

  endpoints.post(
    "/channels/{channelId}/sessions",
    {
      summary: "Start a new session (the pencil)",
      description:
        "The agents here start fresh from now, for everyone in the conversation: their runs read only what comes after it (their memory, skills, the workspace's context and the earlier sessions' summaries stay), and a computer brain starts a new session. Runs at work keep going in the session before. The session it closes is compacted into a summary and memory by a job. Who may write here starts one, an administrator always (403 `session.not_allowed`). Earlier sessions stay listed.",
      params: ChannelParams,
      responses: { 200: json(z.object({ session: ConversationSession.nullable() })), ...errors, ...tooMany },
    },
    async (c, { orgId, channelId }) => {
      const user = c.get("user");
      if (!(await allowed(`sessions:${user.id}`, SESSION_WRITES)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const session = await startSession(db, user.id, orgId, channelId, { pubsub: deps.adapters.pubsub });
      return c.json({ session }, 200);
    },
  );

  endpoints.get(
    "/channels/{channelId}/sessions/{sessionId}/messages",
    {
      summary: "The messages of one session, oldest first",
      params: SessionParams,
      responses: returns.object({ messages: z.array(Message) }),
    },
    async (c, { orgId, channelId, sessionId }, actorId) => {
      const messages = await sessionMessages(db, actorId, orgId, channelId, sessionIdOf(sessionId));
      return c.json({ messages }, 200);
    },
  );

  endpoints.post(
    "/channels/{channelId}/sessions/{sessionId}/reopen",
    {
      summary: "Reopen an earlier session to go on with it",
      description:
        "A new session now that carries the earlier one: the agents read it again and the conversation shows it. The session that was current stays listed (404 for the current one or an unknown id).",
      params: SessionParams,
      responses: { 200: json(z.object({ session: ConversationSession.nullable() })), ...errors, ...tooMany },
    },
    async (c, { orgId, channelId, sessionId }) => {
      const user = c.get("user");
      if (!(await allowed(`sessions:${user.id}`, SESSION_WRITES)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const session = await reopenSession(db, user.id, orgId, channelId, sessionIdOf(sessionId), {
        pubsub: deps.adapters.pubsub,
      });
      return c.json({ session }, 200);
    },
  );

  endpoints.put(
    "/channels/{channelId}/sessions/{sessionId}/title",
    {
      summary: "Name a session's tab",
      description:
        "The name goes to the tab the session belongs to (its chain of reopenings), for everyone in the conversation; blank gives the tab back its first line (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-11). 404 for an unknown session, 403 `session.not_allowed` for who may not start a session here.",
      params: SessionParams,
      body: objectBody({ title: z.string().max(SESSION_TITLE_MAX * 4) }),
      responses: { 200: json(z.object({ session: ConversationSession.nullable() })), ...errors, ...tooMany },
    },
    async (c, { orgId, channelId, sessionId }) => {
      const { title } = c.req.valid("json");
      const user = c.get("user");
      if (!(await allowed(`sessions:${user.id}`, SESSION_WRITES)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const session = await renameSession(db, user.id, orgId, channelId, sessionIdOf(sessionId), title, {
        pubsub: deps.adapters.pubsub,
      });
      return c.json({ session }, 200);
    },
  );

  endpoints.put(
    "/channels/{channelId}/sessions/current",
    {
      summary: "Go back to an earlier session (the phone app's way to reopen one)",
      description:
        "The same as `POST …/sessions/{sessionId}/reopen`: `id` is the session's id, null or `first` for the conversation's first.",
      params: ChannelParams,
      body: objectBody({ id: z.union([scalar.uuid, z.literal("first")]).nullable() }),
      responses: { 200: json(z.object({ session: ConversationSession.nullable() })), ...errors, ...tooMany },
    },
    async (c, { orgId, channelId }) => {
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

  endpoints.get(
    "/channels/{channelId}/context-status",
    {
      summary: "Live context usage, auto-compaction settings and summary state for `/context`",
      params: ChannelParams,
      query: z.object({
        threadId: scalar.optionalUuid,
        agentId: scalar.optionalUuid,
      }),
      responses: returns.ok(ConversationContextStatus),
    },
    async (c, { orgId, channelId }, actorId) => {
      const { threadId, agentId } = c.req.valid("query");
      const status = await getConversationContextStatus(db, actorId, orgId, channelId, {
        threadId: threadId ?? null,
        agentId: agentId ?? null,
        machines: deps.extras?.sandbox?.machines?.hub ?? null,
      });
      return c.json(status, 200);
    },
  );

  endpoints.post(
    "/channels/{channelId}/compact",
    {
      summary: "Manually compact context (`/compact [instructions]`) without clearing visible messages",
      params: ChannelParams,
      body: {
        required: false,
        content: {
          "application/json": {
            schema: z.object({
              threadId: z.uuid().nullable().optional(),
              agentId: z.uuid().nullable().optional(),
              instructions: z.string().trim().max(500).nullable().optional(),
            }),
          },
        },
      },
      responses: { 200: json(CompactConversationResult), ...errors, ...tooMany },
    },
    async (c, { orgId, channelId }) => {
      const user = c.get("user");
      if (!(await allowed(`compact:${user.id}`, SESSION_WRITES))) {
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      }
      const input = c.req.valid("json") ?? {};
      const result = await compactConversationNow(
        { db, context: deps.extras?.context ?? null },
        user.id,
        orgId,
        channelId,
        {
          threadId: input.threadId ?? null,
          agentId: input.agentId ?? null,
          instructions: input.instructions ?? null,
        },
      );
      return c.json(result, 200);
    },
  );

  phoneEndpoints.get(
    "/phone-calls/ready",
    {
      summary: "Whether the Doug here can call for you, and your own number",
      description:
        "`ready`: it can call now; `no_line`: no owner connected a phone line (`canSetUp`: you can, Settings › Voz); `not_allowed`: only owners and administrators ask for calls.",
      responses: returns.ok(Readiness),
    },
    async (c, { orgId }, actorId) => c.json(await phoneCallReadiness(phone(), actorId, orgId), 200),
  );

  phoneEndpoints.post(
    "/phone-calls",
    {
      summary: "Ask the Doug to call: you (`me`) or someone else (`other`)",
      description:
        "`me` calls your own number: `to` once (kept on your account), then nothing (400 `phone.number_needed` while none is kept). `other` needs `to` and `about`. The workspace's phone rules apply: owners and administrators only (403 `phone.not_allowed`), an owner's line (400 `phone.no_line`), the voice and its credits (`phone.engine`, `phone.no_wallet`, `phone.no_credits`); `phone.failed` when the calling service refused. The call shows in `channelId` (default: your DM with the Doug) as a card, and what was said comes back to the Doug there.",
      body: objectBody({
        target: z.enum(CALL_TARGETS),
        to: z.string().trim().max(40).nullable().optional(),
        name: z.string().trim().max(120).nullable().optional(),
        about: z.string().trim().max(CALL_ABOUT_MAX).nullable().optional(),
        channelId: z.uuid().nullable().optional(),
      }),
      responses: {
        200: json(z.object({ call: PhoneCall, channelId: scalar.uuid, messageId: scalar.uuid })),
        ...errors,
        ...tooMany,
      },
    },
    async (c, { orgId }) => {
      const user = c.get("user");
      if (!(await allowed(`phone-calls:${user.id}`, CALLS)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      return c.json(await requestPhoneCall(phone(), user.id, orgId, c.req.valid("json")), 200);
    },
  );

  phoneEndpoints.get(
    "/phone-calls/{callId}",
    {
      summary: "One call: how it is going and, once it ended, what was said",
      params: OrgParams.extend({ callId: scalar.uuid }),
      responses: returns.ok(PhoneCall),
    },
    async (c, { orgId, callId }, actorId) => c.json(await phoneCallView(phone(), actorId, orgId, callId), 200),
  );

  phoneEndpoints.post(
    "/phone-calls/{callId}/end",
    {
      summary: "Hang up an active phone call",
      params: OrgParams.extend({ callId: scalar.uuid }),
      responses: { 200: json(PhoneCall), ...errors, ...tooMany },
    },
    async (c, { orgId, callId }) => {
      const user = c.get("user");
      if (!(await allowed(`phone-call-ctrl:${user.id}`, CALL_CONTROLS)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      return c.json(await endPhoneCall(phone(), user.id, orgId, callId), 200);
    },
  );

  phoneEndpoints.post(
    "/phone-calls/{callId}/takeover",
    {
      summary: "Take over an active phone call in-app or on your own phone",
      params: OrgParams.extend({ callId: scalar.uuid }),
      body: {
        required: false,
        content: {
          "application/json": {
            schema: z.object({
              mode: z.enum(["relay", "phone"]).optional(),
              sampleRate: z.number().int().min(8000).max(48000).optional(),
            }),
          },
        },
      },
      responses: { 200: json(TakeOverResult), ...errors, ...tooMany },
    },
    async (c, { orgId, callId }) => {
      const user = c.get("user");
      if (!(await allowed(`phone-call-ctrl:${user.id}`, CALL_CONTROLS)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const options = c.req.valid("json") ?? {};
      return c.json(await takeOverPhoneCall(phone(), user.id, orgId, callId, options), 200);
    },
  );

  phoneEndpoints.get(
    "/phone-calls/{callId}/recording",
    {
      summary: "Stream the stored audio recording of an ended phone call",
      params: OrgParams.extend({ callId: scalar.uuid }),
      responses: {
        200: { description: "Audio recording stream" },
        206: { description: "Partial audio recording stream" },
        ...errors,
      },
    },
    async (c, { orgId, callId }, actorId) => {
      const { bytes, contentType } = await phoneCallRecording(phone(), actorId, orgId, callId);
      return rangedResponse(bytes, c.req.header("range"), {
        "content-type": contentType,
        "cache-control": "private, max-age=300",
        "x-content-type-options": "nosniff",
      });
    },
  );

  phoneEndpoints.get(
    "/phone-caller-id",
    {
      summary: "Your own number and its Verified Caller ID state for this workspace's line",
      responses: returns.ok(CallerIdProfile),
    },
    async (c, { orgId }, actorId) => c.json(await myPhoneProfile(phone(), actorId, orgId), 200),
  );

  phoneEndpoints.post(
    "/phone-caller-id/verify",
    {
      summary: "Start 1-step verification to make eligible calls display your own phone number",
      body: objectBody({ number: z.string().trim().min(6).max(40) }),
      responses: {
        200: json(z.object({ number: scalar.text, code: scalar.text, expiresAt: scalar.text })),
        ...errors,
        ...tooMany,
      },
    },
    async (c, { orgId }) => {
      const user = c.get("user");
      if (!(await allowed(`phone-verify:${user.id}`, VERIFY_CALLER_ID)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      return c.json(await startPhoneCallerIdVerification(phone(), user.id, orgId, c.req.valid("json").number), 200);
    },
  );

  account.get(
    "/account/phone",
    {
      summary: "Your own number for “Me ligue”",
      responses: returns.object({ number: scalar.nullableText }),
    },
    async (c) => c.json({ number: await myPhoneNumber({ db }, c.get("user").id) }, 200),
  );

  account.put(
    "/account/phone",
    {
      summary: "Save or forget your own number for “Me ligue”",
      description: "E.164, with the country code (400 `phone.number_invalid`); null forgets it. Yours alone.",
      request: { body: objectBody({ number: z.string().trim().max(40).nullable() }) },
      responses: returns.object({ number: scalar.nullableText }),
    },
    async (c) => c.json({ number: await saveMyPhoneNumber({ db }, c.get("user").id, c.req.valid("json").number) }, 200),
  );

  account.put(
    "/account/phone/caller-id",
    {
      summary: "Enable or disable calling with your verified number on eligible destinations",
      request: { body: objectBody({ enabled: scalar.boolean }) },
      responses: returns.object({ useAsCallerId: scalar.boolean }),
    },
    async (c) => c.json(await setUseMyCallerId({ db }, c.get("user").id, c.req.valid("json").enabled), 200),
  );

  return app;
}
