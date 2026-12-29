import {
  addAgentsToLiveRoom,
  addLiveLines,
  askFromLiveRoom,
  channelLiveRoom,
  clearAgentSessionStage,
  clearRoomStage,
  endLiveRoom,
  endLiveSession,
  inviteToLiveRoom,
  joinLiveRoom,
  LIVE_ROOM_MAX_AGENTS,
  LIVE_ROOM_MAX_INVITES,
  type LiveVoiceDeps,
  leaveLiveRoom,
  liveVoiceView,
  localPointerScope,
  NotFoundError,
  type PhoneDeps,
  phoneLineView,
  pickLiveSpeaker,
  pingLiveRoom,
  prepareLiveCommand,
  relayLiveSignal,
  removeAgentFromLiveRoom,
  removeLiveVoiceKey,
  removePhoneLine,
  saveLiveCallNotes,
  saveLiveVoiceKey,
  savePhoneLine,
  setAgentSessionScreen,
  setLiveFloor,
  setLiveSessionScreen,
  setLiveVoiceEngine,
  setLiveVoiceMonthlyCredits,
  setPhoneEngine,
  setRoomAgentScreen,
  startLiveSession,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
import {
  type AppDeps,
  body,
  described,
  errors,
  json,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
  security,
} from "./context";
import { ScreenRefInput } from "./screen-ref";

const tags = ["Live voice"];

const KEY_WRITES = { limit: 10, windowMs: 60_000 };
const SESSIONS = { limit: 40, windowMs: 60_000 };
const SCREEN_UPDATES = { limit: 15, windowMs: 60_000 };
/** WebRTC's offers, answers and candidates while people connect, and every line said. */
const SIGNALS = { limit: 600, windowMs: 60_000 };

const RoomParams = OrgParams.extend({ roomId: scalar.uuid });
const ChannelParams = OrgParams.extend({ channelId: scalar.uuid });
const SessionParams = OrgParams.extend({ sessionId: scalar.uuid });

const View = z
  .object({
    state: z.enum(["off", "ok"]).openapi({ description: "`ok`: calls and Ouvir work in this workspace." }),
    engine: z.enum(["house", "gpt-live", "gemini"]).openapi({
      description:
        "The voice calls use here now: the house voice (credits), GPT-Live (the key) or Gemini Live (a Gemini key).",
    }),
    chosenEngine: z.enum(["house", "gpt-live", "gemini"]).nullable().openapi({
      description: "What the workspace picked; null: the default (the house voice where the server has it).",
    }),
    gptLiveKey: described.boolean("Whether GPT-Live has a key: the workspace's own or the voice messages' OpenAI key."),
    sharedKey: described.boolean(
      "GPT-Live calls on the OpenAI key saved for voice messages, not one of the workspace's own.",
    ),
    house: z
      .object({
        perMinute: described.integer("Credits a minute."),
        balance: described.nullableInteger("The wallet's credits; null when it didn't answer."),
        monthlyCredits: described.nullableInteger("The monthly limit in credits; null: none."),
        spentThisMonth: described.integer("Credits the house voice took this month."),
      })
      .nullable()
      .openapi({ description: "The house voice, where this server has it (docs/adr/doug-0036-house-voice.md)." }),
    gptLive: z
      .object({
        paidBy: z.enum(["own", "wallet", "none"]).openapi({
          description:
            "Who pays GPT-Live here: a key of the workspace's own (or the owner's speech key), Doug Wallet, or nobody.",
        }),
        perMinute: described.nullableInteger("With the wallet: a minute in credits (price plus the margin)."),
        balance: described.nullableInteger("With the wallet: its credits; null when it didn't answer."),
      })
      .openapi({ description: "GPT-Live's payer (docs/adr/doug-0135-doug-wallet.md §8.3)." }),
    gemini: z
      .object({
        paidBy: z.enum(["own", "platform", "wallet", "none"]).openapi({
          description:
            "Whose key Gemini Live calls on: the workspace's Gemini key, the server's, DougBot's wallet relay paid in credits (docs/adr/doug-0135-doug-wallet.md, addendum 2026-12-11), or none.",
        }),
      })
      .nullable()
      .openapi({ description: "Gemini Live, where this server offers it (docs/adr/doug-0157-gemini-live-voice.md)." }),
    hint: described.nullableText("The key's last 4 characters, for who configures. Never the key."),
    editable: scalar.boolean,
    callNotes: described.text("How the agents behave on calls here, on top of the base rules."),
  })
  .openapi("LiveVoice");

const PhoneLine = z
  .object({
    state: z
      .enum(["off", "ok"])
      .openapi({ description: "`ok`: the Doug here may call, through an owner's line or the house line." }),
    source: z.enum(["none", "house", "owner"]),
    hasHouseLine: scalar.boolean,
    capabilities: z.array(scalar.text),
    fromNumber: described.text("The number calls go out from here."),
    mine: z
      .object({ url: scalar.text, fromNumber: scalar.text, hint: scalar.text })
      .nullable()
      .openapi({ description: "The person's own line, only to them: its token's last 4 characters, never the token." }),
    editable: described.boolean("Only an owner connects a line, and only their own."),
    engine: z.enum(["gpt-live", "qwen"]).openapi({ description: "The voice calls here go out with." }),
    engines: z.array(z.enum(["gpt-live", "qwen"])).openapi({ description: "The voices the line can use." }),
    canChoose: described.boolean("Whether this person may change the voice (`configure`)."),
    credits: z
      .object({ perMinute: scalar.number, balance: scalar.number })
      .nullable()
      .openapi({ description: "The house voice's price per minute and the workspace's credits (Mídia)." }),
  })
  .openapi("PhoneLine");

const Line = z.object({
  at: scalar.text,
  who: z.object({ type: z.enum(["person", "agent"]), id: scalar.text }),
  text: scalar.text,
});

const StageWork = z
  .object({
    agentId: scalar.uuid,
    fileId: scalar.uuid,
    kind: z.enum(["spreadsheet", "document", "slides", "canvas"]),
  })
  .openapi("LiveStageWork");

const Room = z
  .object({
    id: scalar.uuid,
    channelId: scalar.uuid,
    hostUserId: described.nullableText("Whose app runs the agents' voices."),
    agentIds: z.array(scalar.uuid),
    screenAgentIds: z
      .array(scalar.uuid)
      .openapi({ description: "Agents in the room currently sharing their desktop screen." }),
    stageWork: StageWork.nullable().openapi({ description: "Live file currently shown on the room's stage, or null." }),
    topic: scalar.nullableText,
    people: z.array(
      z.object({
        userId: scalar.text,
        joinedAt: scalar.text,
        phone: described.optionalBoolean("In from the phone app."),
      }),
    ),
    status: z.enum(["live", "ended"]),
    startedAt: scalar.text,
    endedAt: scalar.nullableText,
    lines: z.array(Line),
    reportMessageId: scalar.nullableUuid,
  })
  .openapi("LiveRoom");

const Session = z
  .discriminatedUnion("transport", [
    z.object({
      transport: z.literal("webrtc"),
      id: scalar.uuid,
      sdp: described.text("OpenAI's WebRTC answer, for the app's `setRemoteDescription`."),
      voice: scalar.text,
      maxSeconds: scalar.integer,
      minSeconds: scalar.integer,
    }),
    z.object({
      transport: z.literal("relay"),
      id: scalar.uuid,
      ticket: described.text("Opens the relay socket once, within a minute."),
      path: described.text("The relay socket's path on this server (`?ticket=`)."),
      engine: z.enum(["house", "gemini"]).optional().openapi({ description: "The voice the relay carries." }),
      sampleRate: described.integer(
        "The voice's audio, and the microphone's unless `inputSampleRate` says: 16-bit mono PCM.",
      ),
      inputSampleRate: described.optionalInteger("The microphone's rate when it differs (Gemini Live: 16000)."),
      voice: scalar.text,
      maxSeconds: scalar.integer,
      minSeconds: scalar.integer,
    }),
    z.object({ transport: z.literal("offer") }).openapi({
      description: "The workspace's calls are on GPT-Live: start again with the app's WebRTC offer.",
    }),
  ])
  .openapi("LiveSession");

const Sdp = z.string().min(10).max(40_000);

/**
 * Live voice with GPT-Live (ADR doug-0006): the workspace's key, sessions the server opens with it (the app sends its
 * WebRTC offer, the key stays here), and voice rooms where people and agents talk, with their notes posted when the
 * call ends.
 */
export function liveVoiceRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);
  const live = (): LiveVoiceDeps => {
    const d = deps.extras?.liveVoice;
    if (!d) throw new NotFoundError();
    return d;
  };
  const allowed = async (key: string, limit: { limit: number; windowMs: number }) =>
    (await deps.adapters.rateLimiter.consume(key, limit)).allowed;
  const tooMany = { 429: errorResponse("Too many tries (`rate_limited`)") };

  workspace.get(
    "/live-voice",
    {
      summary: "Whether calls and Ouvir work here, and the key's last 4 characters for who configures",
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) => c.json(await liveVoiceView(live(), userId, orgId), 200),
  );

  workspace.put(
    "/live-voice",
    {
      summary: "Add or replace the workspace's OpenAI key for GPT-Live",
      description:
        "Needs `configure`. Checked with OpenAI first (422 `live_voice.key_invalid`, `live_voice.no_access`, `live_voice.unchecked`); sealed like provider keys and never returned. Recorded in the audit log with its last 4 characters.",
      body: objectBody({ apiKey: z.string().trim().min(20).max(300) }),
      responses: { 200: json(View), ...errors, ...tooMany },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`live-voice-key:${user.id}`, KEY_WRITES)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const { orgId } = params;
      return c.json(await saveLiveVoiceKey(live(), user.id, orgId, c.req.valid("json").apiKey), 200);
    },
  );

  workspace.delete(
    "/live-voice",
    {
      summary: "Remove the workspace's GPT-Live key: calls with agents and Ouvir stop",
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) => c.json(await removeLiveVoiceKey(live(), userId, orgId), 200),
  );

  workspace.put(
    "/live-voice/engine",
    {
      summary: "Pick the voice of calls, Ouvir and samples here",
      description:
        "Needs `configure`. `house`: the house voice, paid by the minute in credits (422 `live_voice.no_house` where the server has none). `gpt-live`: the workspace's own GPT-Live key. `gemini`: Gemini Live on the workspace's Gemini key or the server's (422 `live_voice.no_gemini` where the server has none, `live_voice.no_gemini_key` without a key). Null: the default.",
      body: objectBody({ engine: z.enum(["house", "gpt-live", "gemini"]).nullable() }),
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) =>
      c.json(await setLiveVoiceEngine(live(), userId, orgId, c.req.valid("json").engine), 200),
  );

  workspace.put(
    "/live-voice/monthly-limit",
    {
      summary: "Set the most credits the house voice may spend here in a month",
      description: "Needs `configure`. Null: no limit but the wallet.",
      body: objectBody({ credits: z.number().int().min(0).max(10_000_000).nullable() }),
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) =>
      c.json(await setLiveVoiceMonthlyCredits(live(), userId, orgId, c.req.valid("json").credits), 200),
  );

  const phone = (): PhoneDeps => {
    const d = deps.extras?.phone;
    if (!d) throw new NotFoundError();
    return d;
  };

  workspace.get(
    "/phone-line",
    {
      summary: "Whether the Doug here may call phones, and the person's own line",
      responses: returns.ok(PhoneLine),
    },
    async (c, { orgId }, userId) => c.json(await phoneLineView(phone(), userId, orgId), 200),
  );

  workspace.put(
    "/phone-line",
    {
      summary: "Connect or replace the person's own phone line, for every workspace they own",
      description:
        "Only an owner of this workspace (403 `phone.not_owner`). The calling service's address (https) and token, checked with the service first (422 `phone.url_invalid`, `phone.token_invalid`, `phone.unreachable`); the token is sealed like provider keys and never returned (docs/adr/doug-0035-phone-calls.md).",
      body: objectBody({ url: z.string().trim().min(8).max(500), token: z.string().trim().min(16).max(300) }),
      responses: { 200: json(PhoneLine), ...errors, ...tooMany },
    },
    async (c, { orgId }) => {
      const user = c.get("user");
      if (!(await allowed(`phone-line:${user.id}`, KEY_WRITES)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      return c.json(await savePhoneLine(phone(), user.id, orgId, c.req.valid("json")), 200);
    },
  );

  workspace.put(
    "/phone-line/engine",
    {
      summary: "Pick the voice of the Doug's phone calls here",
      description:
        "Needs `configure`. `gpt-live`: GPT-Live 1 on the calling service's key. `qwen`: Qwen Audio 3.1 Flash on the house key, paid by the second from the workspace's credits (422 `phone.no_credits` without a wallet on this server).",
      body: objectBody({ engine: z.enum(["gpt-live", "qwen"]) }),
      responses: returns.ok(PhoneLine),
    },
    async (c, { orgId }, userId) =>
      c.json(await setPhoneEngine(phone(), userId, orgId, c.req.valid("json").engine), 200),
  );

  workspace.delete(
    "/phone-line",
    {
      summary: "Remove the person's own phone line: the Doug of the workspaces they own stops calling through it",
      responses: returns.ok(PhoneLine),
    },
    async (c, { orgId }, userId) => c.json(await removePhoneLine(phone(), userId, orgId), 200),
  );

  workspace.post(
    "/live-voice/sessions",
    {
      summary: "Open a voice session: the house voice through this server, or GPT-Live from the app's WebRTC offer",
      description:
        "The workspace's engine decides (docs/adr/doug-0036-house-voice.md). On the house voice, with `relay` in `transports`: a ticket for the relay socket, the session paid by the minute in credits (422 `live_voice.no_credits`, `live_voice.month_limit`). On Gemini Live (docs/adr/doug-0157-gemini-live-voice.md), with `relay`: a ticket the same way, the microphone at `inputSampleRate`, billed by the token on the workspace's Gemini key or the server's (422 `live_voice.no_gemini_key`); an app that only carries WebRTC and has no GPT-Live key: 422 `live_voice.gemini_app`. On GPT-Live without `sdp`: `{ transport: \"offer\" }`, and the app starts again with its offer. An app that only carries WebRTC, on a workspace on the house voice without a GPT-Live key: 422 `live_voice.update_app`. `call`: an agent's voice in a voice room, opened by the room's host. `agent`: a call with one agent from its conversation (`channelId`), the agent working behind its voice. `listen`: a message told, in its agent's voice, as a colleague would tell it. `sample`: a voice saying hello. The agent's budget and the person's limit are checked first; the session is billed by the second when it ends.",
      body: objectBody({
        kind: z.enum(["call", "agent", "listen", "sample"]),
        surface: z.literal("pointer").optional(),
        sdp: Sdp.nullish(),
        transports: z
          .array(z.enum(["webrtc", "relay"]))
          .max(2)
          .nullish(),
        agentId: z.uuid().nullish(),
        roomId: z.uuid().nullish(),
        channelId: z.uuid().nullish(),
        messageId: z.uuid().nullish(),
        voice: z.string().max(40).nullish(),
        language: z.string().max(16).nullish(),
      }),
      responses: { 200: json(Session), ...errors, ...tooMany },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`live-voice-session:${user.id}`, SESSIONS)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const { orgId } = params;
      return c.json(await startLiveSession(live(), user.id, orgId, c.req.valid("json")), 200);
    },
  );

  workspace.post(
    "/live-voice/sessions/{sessionId}/screen",
    {
      summary: "Set the agent's screen sharing or replace the caller's Pointer selection",
      description:
        "Send on for the agent desktop, or screen for the person's local context. Neither operation grants control.",
      params: SessionParams,
      body: body(
        z.union([
          z.object({ on: scalar.boolean }).strict(),
          z
            .object({
              screen: ScreenRefInput.nullable(),
              focusApp: z.string().min(1).max(64).optional(),
              localNavigation: z.literal(true).optional(),
            })
            .strict(),
        ]),
      ),
      responses: {
        200: json(
          z.union([
            z.object({ screenOn: scalar.boolean }),
            z.object({
              ok: z.literal(true),
              focusApp: scalar.optionalText,
              local: z.object({ machineId: scalar.uuid, scopeId: scalar.uuid }).optional(),
            }),
          ]),
        ),
        ...errors,
        ...tooMany,
      },
    },
    async (c, { orgId, sessionId }) => {
      const input = c.req.valid("json");
      const user = c.get("user");
      if ("on" in input) return c.json(await setAgentSessionScreen(live(), user.id, orgId, sessionId, input.on), 200);
      const { screen, focusApp, localNavigation } = input;
      if ((screen || focusApp) && !(await allowed(`live-voice-screen:${user.id}`, SCREEN_UPDATES)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const agentId = await setLiveSessionScreen(live(), user.id, orgId, sessionId, screen, focusApp);
      const hub = deps.extras?.sandbox?.machines?.hub;
      const local =
        localNavigation && agentId && hub && deps.config.PERSON_APPS_ENABLED
          ? await localPointerScope(deps.db, hub, orgId, agentId, user.id).catch(() => undefined)
          : undefined;
      return c.json({ ok: true as const, ...(focusApp ? { focusApp } : {}), ...(local ? { local } : {}) }, 200);
    },
  );

  workspace.post(
    "/live-voice/sessions/{sessionId}/command",
    {
      summary: "Submit one reviewed command for the pinned app in your private agent call",
      description:
        "Requires a connected agent call. Reuse the request ID for retries. A command never approves a desktop action.",
      params: SessionParams,
      body: body(
        z
          .object({
            requestId: z.string().uuid(),
            focusApp: z.string().min(1).max(64),
            text: z.string().trim().min(1).max(200),
          })
          .strict(),
      ),
      responses: { 200: json(z.object({ ok: z.literal(true) })), ...errors, ...tooMany },
    },
    async (c, { orgId, sessionId }) => {
      const user = c.get("user");
      if (!(await allowed(`live-voice-command:${user.id}`, SCREEN_UPDATES)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      await prepareLiveCommand(live(), user.id, orgId, sessionId, c.req.valid("json"));
      return c.json({ ok: true as const }, 200);
    },
  );
  workspace.post(
    "/live-voice/sessions/{sessionId}/end",
    {
      summary: "End a GPT-Live session the app opened",
      params: SessionParams,
      responses: { 204: { description: "Ending" }, ...errors },
    },
    async (c, { orgId, sessionId }, userId) => {
      await endLiveSession(live(), userId, orgId, sessionId);
      return c.body(null, 204);
    },
  );

  workspace.get(
    "/channels/{channelId}/live-room",
    {
      summary: "The conversation's voice room while it is live (its Join banner), or null",
      params: ChannelParams,
      responses: returns.object({ room: Room.nullable() }),
    },
    async (c, { orgId, channelId }, userId) =>
      c.json({ room: await channelLiveRoom(live(), userId, orgId, channelId) }, 200),
  );

  workspace.post(
    "/channels/{channelId}/live-room",
    {
      summary: "Start the conversation's voice room, or join it when one is live",
      description: `Agents only when starting it, up to ${LIVE_ROOM_MAX_AGENTS}, and only those this person may talk to here; joining keeps the room's.`,
      params: ChannelParams,
      body: objectBody({
        agentIds: z.array(scalar.uuid).max(LIVE_ROOM_MAX_AGENTS).default([]),
        topic: z.string().max(500).nullable().optional(),
        language: z.string().max(12).optional().openapi({ description: "The app's language (`pt-BR`)." }),
        phone: described.optionalBoolean(
          "From the phone app: a person on the web or the desktop app runs the agents' voices when one is in.",
        ),
      }),
      responses: returns.ok(Room),
    },
    async (c, { orgId, channelId }) => {
      const user = c.get("user");
      const input = c.req.valid("json");
      const room = await joinLiveRoom(live(), user.id, orgId, channelId, input);
      deps.wakeWorkers?.();
      return c.json(room, 200);
    },
  );

  const roomAction = (path: string, summary: string) =>
    createRoute({
      method: "post",
      path: `/organizations/{orgId}/live-rooms/{roomId}/${path}`,
      tags,
      security,
      summary,
      request: { params: RoomParams },
      responses: returns.ok(Room),
    });

  app.openapi(roomAction("ping", "Still in the call (every 20 s): who left without saying goes"), async (c) => {
    const { orgId, roomId } = c.req.valid("param");
    return c.json(await pingLiveRoom(live(), c.get("user").id, orgId, roomId), 200);
  });

  workspace.post(
    "/live-rooms/{roomId}/leave",
    {
      summary: "Leave the call; the host's place goes to the next person, the call ends when nobody is left",
      params: RoomParams,
      responses: { 204: { description: "Left" }, ...errors },
    },
    async (c, { orgId, roomId }, userId) => {
      await leaveLiveRoom(live(), userId, orgId, roomId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/live-rooms/{roomId}/end",
    {
      summary:
        "End the call for everyone; its notes go to the conversation, asking the team's right hand for the report",
      params: RoomParams,
      responses: returns.object({ room: Room.nullable() }),
    },
    async (c, { orgId, roomId }, userId) => {
      const room = await endLiveRoom(live(), userId, orgId, roomId);
      deps.wakeWorkers?.();
      return c.json({ room }, 200);
    },
  );

  workspace.post(
    "/live-rooms/{roomId}/signal",
    {
      summary: "Pass a WebRTC offer, answer or candidate to another person in the call",
      params: RoomParams,
      body: objectBody({
        to: z.string().min(1).max(100),
        data: z.record(scalar.text, z.unknown()).openapi({ description: "Passed on as it is (at most 40 kB)." }),
      }),
      responses: { 204: { description: "Sent" }, ...errors, ...tooMany },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`live-signal:${user.id}`, SIGNALS)))
        return apiError(c, 429, "rate_limited", "Too many signals.");
      const { orgId, roomId } = params;
      const { to, data } = c.req.valid("json");
      if (JSON.stringify(data).length > 40_000) return apiError(c, 413, "live_room.signal_too_large", "Too large");
      await relayLiveSignal(live(), user.id, orgId, roomId, to, data);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/live-rooms/{roomId}/lines",
    {
      summary: "What was said: one's own words, or (the host) the agents'",
      params: RoomParams,
      body: objectBody({
        lines: z
          .array(
            z.object({
              who: z.object({ type: z.enum(["person", "agent"]), id: z.string().max(100) }),
              // Long speech without a pause comes as one line: taken whole, kept in pieces (`addLiveLines`).
              text: z.string().max(100_000),
            }),
          )
          .max(20),
      }),
      responses: { 204: { description: "Kept" }, ...errors, ...tooMany },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`live-signal:${user.id}`, SIGNALS)))
        return apiError(c, 429, "rate_limited", "Too many lines.");
      const { orgId, roomId } = params;
      await addLiveLines(live(), user.id, orgId, roomId, c.req.valid("json").lines);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/live-rooms/{roomId}/floor",
    {
      summary: "Give the word to an agent, or to the people (null); the host's app applies it",
      params: RoomParams,
      body: objectBody({ holder: scalar.nullableUuid, reason: z.string().max(40).default("manual") }),
      responses: { 204: { description: "Sent" }, ...errors, ...tooMany },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`live-signal:${user.id}`, SIGNALS))) return apiError(c, 429, "rate_limited", "Too many.");
      const { orgId, roomId } = params;
      const { holder, reason } = c.req.valid("json");
      await setLiveFloor(live(), user.id, orgId, roomId, holder, reason);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/live-rooms/{roomId}/next",
    {
      summary: "The host asks which agent speaks next, and when (the workspace's small model decides)",
      description:
        "`person` (default): after a person spoke to nobody by name. `after`: an agent just finished; does a colleague build on it? `during`: an agent is talking (`speaking.text`, its words so far); does a colleague cut in now (`when: now`) or speak right after? `skip`: agents the room's limits keep out.",
      params: RoomParams,
      body: {
        required: false,
        content: {
          "application/json": {
            schema: z.object({
              moment: z.enum(["person", "after", "during"]).optional(),
              speaking: z
                .object({ agentId: scalar.uuid, text: z.string().max(4000).optional() })
                .nullable()
                .optional(),
              skip: z.array(scalar.uuid).max(20).optional(),
            }),
          },
        },
      },
      responses: {
        200: json(z.object({ agentId: scalar.nullableUuid, when: z.enum(["now", "after"]).nullable() })),
        ...errors,
        ...tooMany,
      },
    },
    async (c, params) => {
      const user = c.get("user");
      // An agent's every sentence may ask while it talks: about one ask in four seconds, with room for the rest.
      if (!(await allowed(`live-next:${user.id}`, { limit: 40, windowMs: 60_000 })))
        return c.json({ agentId: null, when: null }, 200);
      const { orgId, roomId } = params;
      const ask = c.req.valid("json") ?? {};
      return c.json(await pickLiveSpeaker(live(), user.id, orgId, roomId, ask), 200);
    },
  );

  workspace.post(
    "/live-rooms/{roomId}/ask",
    {
      summary:
        "An agent on the call took on work: it goes to the conversation and the agent works on it during the call",
      description:
        "From the host's app when an agent delegates (GPT-Live's `session.delegation.created`). Posts what was asked as the host's message mentioning the agent (`meta.via: call`); everyone on the call gets `live.working`, and the host gets `live.answer` with the agent's answer, made speakable (or, when it wrote something in the chat, a cue to confirm it aloud), once it comes (null after 4 minutes).",
      params: RoomParams,
      body: objectBody({
        agentId: scalar.uuid,
        // The call's latest lines come with the ask: long speech makes it long.
        ask: z.string().trim().min(1).max(100_000),
        delegationId: z.string().min(1).max(200),
      }),
      responses: { 200: json(z.object({ askId: scalar.uuid })), ...errors, ...tooMany },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`live-ask:${user.id}`, { limit: 20, windowMs: 60_000 })))
        return apiError(c, 429, "rate_limited", "Too many asks.");
      const { orgId, roomId } = params;
      const asked = await askFromLiveRoom(live(), user.id, orgId, roomId, c.req.valid("json"));
      deps.wakeWorkers?.();
      return c.json(asked, 200);
    },
  );

  workspace.put(
    "/live-voice/notes",
    {
      summary: "How the agents behave on calls in this workspace, on top of the base rules",
      description: "Needs `configure`. Up to 3,000 characters; empty clears them.",
      body: objectBody({ notes: z.string().max(3000) }),
      responses: returns.ok(View),
    },
    async (c, { orgId }, userId) =>
      c.json(await saveLiveCallNotes(live(), userId, orgId, c.req.valid("json").notes), 200),
  );

  workspace.post(
    "/live-rooms/{roomId}/invite",
    {
      summary: "Calls people into the call: added to the conversation when needed, mentioned there, and rung",
      params: RoomParams,
      body: objectBody({
        userIds: z.array(z.string().min(1).max(64)).min(1).max(LIVE_ROOM_MAX_INVITES),
        language: z.string().max(20).nullish(),
      }),
      responses: {
        200: json(z.object({ invited: z.array(scalar.text), refused: z.array(scalar.text) }), "Who was called"),
        ...errors,
        ...tooMany,
      },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`live-invite:${user.id}`, { limit: 30, windowMs: 60_000 })))
        return apiError(c, 429, "rate_limited", "Too many.");
      const { orgId, roomId } = params;
      const invited = await inviteToLiveRoom(live(), user.id, orgId, roomId, c.req.valid("json"));
      deps.wakeWorkers?.();
      return c.json(invited, 200);
    },
  );

  workspace.post(
    "/live-rooms/{roomId}/agents",
    {
      summary: "Invite agents into an ongoing voice call",
      description: `Brings up to ${LIVE_ROOM_MAX_AGENTS} agents total into the live room: only agents this caller may talk to here, with workspace live voice enabled and billing/limits checked.`,
      params: RoomParams,
      body: objectBody({ agentIds: z.array(scalar.uuid).min(1).max(LIVE_ROOM_MAX_AGENTS) }),
      responses: { 200: json(Room), ...errors, ...tooMany },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`live-agents:${user.id}`, SESSIONS)))
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      const { orgId, roomId } = params;
      return c.json(await addAgentsToLiveRoom(live(), user.id, orgId, roomId, c.req.valid("json")), 200);
    },
  );

  workspace.delete(
    "/live-rooms/{roomId}/agents/{agentId}",
    {
      summary: "Remove an agent from an ongoing voice call",
      params: RoomParams.extend({ agentId: scalar.uuid }),
      responses: returns.ok(Room),
    },
    async (c, { orgId, roomId, agentId }, userId) =>
      c.json(await removeAgentFromLiveRoom(live(), userId, orgId, roomId, agentId), 200),
  );

  workspace.post(
    "/live-rooms/{roomId}/screen",
    {
      summary: "Turn an agent's shared desktop screen on or off in an ongoing voice call",
      params: RoomParams,
      body: objectBody({ agentId: scalar.uuid, on: scalar.boolean }),
      responses: returns.ok(Room),
    },
    async (c, { orgId, roomId }, userId) => {
      const { agentId, on } = c.req.valid("json");
      return c.json(await setRoomAgentScreen(live(), userId, orgId, roomId, agentId, on), 200);
    },
  );

  workspace.delete(
    "/live-rooms/{roomId}/stage",
    {
      summary: "Dismiss the live file currently shown on a voice call's stage",
      params: RoomParams,
      responses: returns.ok(Room),
    },
    async (c, { orgId, roomId }, userId) => c.json(await clearRoomStage(live(), userId, orgId, roomId), 200),
  );

  workspace.delete(
    "/live-voice/sessions/{sessionId}/stage",
    {
      summary: "Dismiss the live file shown on an active 1:1 agent voice call's stage",
      params: SessionParams,
      responses: { 204: { description: "Cleared" }, ...errors },
    },
    async (c, { orgId, sessionId }, userId) => {
      await clearAgentSessionStage(live(), userId, orgId, sessionId);
      return c.body(null, 204);
    },
  );

  return app;
}
