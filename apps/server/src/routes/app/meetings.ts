import { MEETING_SESSION_PLATFORMS } from "@dougbot/adapters";
import {
  actingFor,
  askMeetingsHistory,
  CAPTURE_MAX_PIECE_BYTES,
  cancelScheduledMeeting,
  cancelShareTurns,
  createMeetingGptLiveResolver,
  createMeteredMeetingVoiceOut,
  ForbiddenError,
  generateMeetingFollowUp,
  generateMeetingStructuredSummary,
  getMeetingHubRules,
  getMeetingSessionView,
  getMeetingsInsights,
  getUpcomingMeetingBriefing,
  joinScheduledMeeting,
  keepCapturedMeeting,
  leaveMeetingSession,
  listMeetingLibrary,
  listMeetingSessions,
  listUpcomingMeetings,
  MEETING_AUTO_JOIN_MODES,
  MEETING_AUTO_JOIN_OVERRIDES,
  MEETING_INSIGHT_RANGES,
  MEETING_SCREEN_SOURCES,
  MEETING_SUMMARY_TEMPLATES,
  type MeetingDeps,
  type MeetingHubDeps,
  meetingActionProgress,
  meetingRefusalWords,
  meetingSettingsView,
  NotFoundError,
  readMeetingSession,
  recordAudit,
  requireChannelAccess,
  scheduleMeeting,
  searchMeetingHistory,
  sendMeetingActionItemToProject,
  sessionRowToView,
  setScheduledEventAutoJoin,
  silenceMeetingAssistant,
  speakable,
  speakInMeeting,
  startCapturedMeeting,
  startMeetingScreenShare,
  startMeetingSession,
  stopMeetingScreenShare,
  updateMeetingHubRules,
  updateMeetingSettings,
  updateScheduledMeeting,
  ValidationError,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import {
  type AppDeps,
  createAppRouter,
  OrgParams,
  objectBody,
  requireSession,
  returns,
  routineConnectorDeps,
  scalar,
  whatsappVoiceOut,
  workspaceRoutes,
} from "./context";

/**
 * External meeting bot HTTP routes (docs/adr/doug-0126-meeting-bot.md).
 * Lets users inspect readiness, configure workspace policies (STT mode, strict fixed IP,
 * per-platform kill-switches, display name, DougBot logo virtual camera), start a call
 * directly from the UI, inspect live transcripts, and stop/leave an active call.
 * The Meetings hub (docs/adr/doug-0127-meetings-hub.md) adds each person's upcoming agenda, scheduling, auto-join
 * rules and the transcripts library; its routes are registered before `/{sessionId}` so their paths win.
 */

const SessionParams = OrgParams.extend({ sessionId: scalar.uuid });

const ParticipantSchema = z.object({
  id: scalar.nullableText,
  name: scalar.text,
});

const SegmentSchema = z.object({
  id: scalar.uuid,
  seq: scalar.integer,
  kind: z.enum(["speech", "assistant", "gap", "system"]),
  speakerName: scalar.text,
  speakerConfidence: z.enum(["high", "medium", "low"]),
  text: scalar.text,
  startMs: scalar.integer,
  endMs: scalar.integer,
  sttProvider: scalar.nullableText,
  createdAt: scalar.text,
});

const AssistantStateEnum = z.enum(["idle", "listening", "thinking", "speaking", "sharing"]);
const ScreenSourceEnum = z.enum(
  MEETING_SCREEN_SOURCES as [string, ...string[]] as ["vm_desktop", "vm_browser", "artifact", "dashboard"],
);

const MediaCapabilitiesSchema = z.object({
  version: z.literal(2),
  microphone: scalar.boolean,
  screen: scalar.boolean,
  screenAudio: scalar.boolean,
  maxWidth: scalar.integer,
  maxHeight: scalar.integer,
  maxFps: scalar.integer,
});

const ScreenShareSchema = z.object({
  shareId: scalar.text,
  source: ScreenSourceEnum,
  label: scalar.text,
  artifactId: scalar.optionalText,
  dashboardId: scalar.optionalText,
  startedAt: scalar.text,
});

// The structured minutes (docs/adr/doug-0127-meetings-hub.md, phase 2).
const TemplateEnum = z.enum(MEETING_SUMMARY_TEMPLATES);

const StructuredSummarySchema = z.object({
  templateId: TemplateEnum,
  generatedAt: scalar.text,
  overview: scalar.text,
  highlights: z.array(z.object({ label: scalar.text, value: scalar.text })),
  decisions: z.array(z.object({ id: scalar.text, text: scalar.text, quoteSeq: scalar.nullableInteger })),
  actionItems: z.array(
    z.object({
      id: scalar.text,
      title: scalar.text,
      ownerHint: scalar.nullableText,
      dueHint: scalar.nullableText,
      quoteSeq: scalar.nullableInteger,
      issueId: scalar.nullableUuid,
      issueNumber: scalar.nullableInteger,
    }),
  ),
  topics: z.array(scalar.text),
  talkShare: z.array(
    z.object({
      speakerName: scalar.text,
      segmentCount: scalar.integer,
      durationMs: scalar.integer,
      sharePct: scalar.number,
    }),
  ),
});

/** A bot's call, or a meeting recorded by a person's browser. */
const PlatformEnum = z.enum(MEETING_SESSION_PLATFORMS);

const SessionSchema = z.object({
  id: scalar.uuid,
  orgId: scalar.uuid,
  channelId: scalar.uuid,
  threadId: scalar.nullableUuid,
  cardMessageId: scalar.nullableUuid,
  transcriptArtifactId: scalar.nullableUuid,
  platform: PlatformEnum,
  urlLabel: scalar.text,
  title: scalar.text,
  displayName: scalar.text,
  egressMode: z.enum(["direct", "fixed_ip"]),
  speechMode: z.enum(["local_only", "chain"]),
  status: scalar.text,
  failureReason: scalar.nullableText,
  transparencyPostedAt: scalar.nullableText,
  lastTransparencyAt: scalar.nullableText,
  participants: z.array(ParticipantSchema),
  durationSeconds: scalar.integer,
  startedAt: scalar.nullableText,
  endedAt: scalar.nullableText,
  createdAt: scalar.text,
  templateId: z.enum(MEETING_SUMMARY_TEMPLATES),
  summaryJson: StructuredSummarySchema.nullable(),
  interactive: scalar.boolean,
  assistantState: AssistantStateEnum,
  followUpUntil: scalar.nullableText,
  mediaCapabilities: MediaCapabilitiesSchema.nullable(),
  screenShare: ScreenShareSchema.nullable(),
  recentSegments: z.array(SegmentSchema).optional(),
});

const SettingsSchema = z.object({
  available: scalar.boolean,
  workersOnline: scalar.integer,
  workersBusy: scalar.integer,
  speechMode: z.enum(["local_only", "chain"]),
  defaultSpeechMode: z.enum(["local_only", "chain"]),
  speechAvailable: scalar.boolean,
  localSpeechFirst: scalar.boolean,
  egressMode: z.enum(["direct", "fixed_ip"]),
  fixedIpAvailable: scalar.boolean,
  platforms: z.object({
    google_meet: scalar.boolean,
    microsoft_teams: scalar.boolean,
  }),
  displayName: scalar.text,
  useLogoCamera: scalar.boolean,
  relay: z.object({ on: scalar.boolean, next: scalar.boolean, interactiveNext: scalar.optionalBoolean }).nullable(),
  interactive: scalar.boolean,
  voice: scalar.nullableText,
  voiceEngine: z.enum(["local", "gpt-live", "elevenlabs", "none"]),
  voicePaidBy: z.enum(["own", "wallet", "none"]),
  hasBotAccount: scalar.boolean,
  interactiveAvailable: scalar.boolean,
  interactiveUnavailableReason: z.enum(["local_only", "no_v2_worker", "no_voice"]).nullable().optional(),
  canConfigure: scalar.boolean,
});

const statusRoute = {
  responses: returns.ok(SettingsSchema, "Meeting bot readiness and workspace settings"),
};

const updateSettingsRoute = {
  body: objectBody({
    speechMode: z.enum(["local_only", "chain"]).optional(),
    egressMode: z.enum(["direct", "fixed_ip"]).optional(),
    platforms: z
      .object({
        google_meet: scalar.optionalBoolean,
        microsoft_teams: scalar.optionalBoolean,
      })
      .optional(),
    displayName: z.string().min(2).max(48).optional(),
    useLogoCamera: scalar.optionalBoolean,
    relay: scalar.optionalBoolean,
    interactive: scalar.optionalBoolean,
    voice: z.string().min(1).max(80).nullable().optional(),
  }),
  responses: returns.ok(SettingsSchema, "Updated meeting bot settings"),
};

const listRoute = {
  query: z.object({
    channelId: scalar.optionalUuid,
    limit: z.coerce.number().int().min(1).max(50).optional(),
  }),
  responses: returns.object({ sessions: z.array(SessionSchema) }, "Workspace meeting sessions"),
};

const joinRoute = {
  body: objectBody({
    meetingUrl: z.string().min(10).max(2048),
    title: z.string().max(120).optional(),
    channelId: scalar.optionalUuid,
    threadId: scalar.optionalUuid,
    interactive: scalar.optionalBoolean,
  }),
  responses: returns.object(
    { session: SessionSchema, deduplicated: scalar.boolean },
    "Meeting session started or attached",
  ),
};

const captureRoute = {
  body: objectBody({
    title: z.string().min(1).max(120),
    channelId: scalar.optionalUuid,
    threadId: scalar.optionalUuid,
  }),
  responses: returns.ok(SessionSchema, "A recording from this person's browser, started"),
};

const capturePieceRoute = {
  params: SessionParams,
  body: objectBody({
    elapsedMs: z.number().int().min(0).max(86_400_000),
    piece: z
      .object({
        seq: z.number().int().min(1).max(100_000),
        from: z.enum(["me", "meeting"]),
        startMs: z.number().int().min(0).max(86_400_000),
        /** Base64 of a 16-bit mono WAV at 16 kHz. */
        audio: z
          .string()
          .min(1)
          .max(Math.ceil(CAPTURE_MAX_PIECE_BYTES / 3) * 4),
      })
      .optional(),
  }),
  responses: returns.object(
    { segment: SegmentSchema.nullable() },
    "The recording goes on; what the piece said, if any",
  ),
};

const getRoute = {
  params: SessionParams,
  query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }),
  responses: returns.ok(SessionSchema, "Meeting session state and recent segments"),
};

const leaveRoute = {
  params: SessionParams,
  responses: returns.ok(SessionSchema, "Meeting leave requested"),
};

const speakRoute = {
  params: SessionParams,
  body: objectBody({ text: z.string().min(1).max(600) }),
  responses: returns.object({ ok: z.literal(true), utteranceId: scalar.text }, "Assistant line queued to speak"),
};

const silenceRoute = {
  params: SessionParams,
  responses: returns.ok(SessionSchema, "Assistant silenced in the call"),
};

const shareRoute = {
  params: SessionParams,
  body: objectBody({
    source: ScreenSourceEnum,
    artifactId: scalar.optionalUuid,
    dashboardId: scalar.optionalUuid,
    label: z.string().max(120).optional(),
    includeAudio: scalar.optionalBoolean,
  }),
  responses: returns.object(
    { ok: z.literal(true), shareId: scalar.text, label: scalar.text, session: SessionSchema },
    "Screen sharing started in the call",
  ),
};

const stopShareRoute = {
  params: SessionParams,
  responses: returns.object({ stopped: scalar.boolean, session: SessionSchema }, "Screen sharing stopped in the call"),
};

// ─── Meetings hub (docs/adr/doug-0127-meetings-hub.md) ───────────────────────

const EventParams = OrgParams.extend({ eventId: scalar.uuid });
const ProviderEnum = z.enum(["internal", "google_calendar", "microsoft_teams"]);
const AutoJoinModeEnum = z.enum(
  MEETING_AUTO_JOIN_MODES as unknown as ["manual", "ask_before", "auto_external", "auto_all"],
);
const OverrideEnum = z.enum(MEETING_AUTO_JOIN_OVERRIDES as unknown as ["inherit", "always", "never"]);

const AttendeeSchema = z.object({
  email: scalar.text,
  name: scalar.nullableText,
  responseStatus: scalar.optionalText,
});

const UpcomingSchema = z.object({
  id: scalar.uuid,
  provider: ProviderEnum,
  title: scalar.text,
  description: scalar.text,
  startAt: scalar.text,
  endAt: scalar.text,
  platform: z.enum(["google_meet", "microsoft_teams"]).nullable(),
  meetingUrlLabel: scalar.nullableText,
  hasMeetingUrl: scalar.boolean,
  attendees: z.array(AttendeeSchema),
  isPrivate: scalar.boolean,
  autoJoinOverride: OverrideEnum,
  autoJoin: z.object({
    decision: z.enum(["join", "ask", "skip"]),
    reason: scalar.text,
    willAutoJoin: scalar.boolean,
  }),
  linkedSession: z.object({ id: scalar.uuid, status: scalar.text, urlLabel: scalar.text }).nullable(),
  canEdit: scalar.boolean,
  syncedAt: scalar.text,
});

const ConnectionSchema = z.object({
  provider: ProviderEnum,
  connected: scalar.boolean,
  syncable: scalar.boolean,
  canSchedule: scalar.boolean,
  accountLabel: scalar.nullableText,
  personal: scalar.nullableBoolean,
});

const RulesSchema = z.object({
  autoJoinMode: AutoJoinModeEnum,
  skipPrivate: scalar.boolean,
  skipOneOnOne: scalar.boolean,
  followUpDays: scalar.integer,
  leadMinutes: scalar.integer,
  defaultChannelId: scalar.nullableUuid,
});

const UpcomingListSchema = z.object({
  meetings: z.array(UpcomingSchema),
  connections: z.array(ConnectionSchema),
  rules: RulesSchema,
  bridgeAvailable: scalar.boolean,
  syncedAt: scalar.nullableText,
  syncErrors: z.array(z.object({ provider: ProviderEnum, message: scalar.text })),
});

const LibraryItemSchema = z.object({
  id: scalar.uuid,
  title: scalar.text,
  platform: PlatformEnum,
  urlLabel: scalar.text,
  status: scalar.text,
  failureReason: scalar.nullableText,
  channelId: scalar.uuid,
  transcriptArtifactId: scalar.nullableUuid,
  durationSeconds: scalar.integer,
  participants: z.array(ParticipantSchema),
  segmentCount: scalar.integer,
  startedAt: scalar.nullableText,
  endedAt: scalar.nullableText,
  createdAt: scalar.text,
});

const AttendeesInput = z.array(z.string().min(3).max(320)).max(50);

const upcomingRoute = {
  query: z.object({ days: z.coerce.number().int().min(1).max(60).optional() }),
  responses: returns.ok(UpcomingListSchema, "The person's upcoming meetings, calendars and rules"),
};

const syncRoute = {
  body: objectBody({ days: z.number().int().min(1).max(60).optional() }),
  responses: returns.ok(UpcomingListSchema, "The agenda read again from the calendars"),
};

const scheduleRoute = {
  body: objectBody({
    title: z.string().min(1).max(200),
    description: z.string().max(4000).optional(),
    startAt: z.string().min(10).max(64),
    endAt: z.string().min(10).max(64).optional(),
    durationMinutes: z.number().int().min(5).max(1440).optional(),
    attendees: AttendeesInput.optional(),
    calendar: z.enum(["internal", "google_calendar"]),
    createMeet: scalar.optionalBoolean,
    meetingUrl: z.string().max(2048).nullable().optional(),
    timeZone: z.string().max(64).optional(),
  }),
  responses: returns.ok(UpcomingSchema, "The meeting made and its invitations sent"),
};

const patchUpcomingRoute = {
  params: EventParams,
  body: objectBody({
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(4000).optional(),
    startAt: z.string().min(10).max(64).optional(),
    endAt: z.string().min(10).max(64).optional(),
    durationMinutes: z.number().int().min(5).max(1440).optional(),
    attendees: AttendeesInput.optional(),
  }),
  responses: returns.ok(UpcomingSchema, "The meeting as changed"),
};

const cancelUpcomingRoute = {
  params: EventParams,
  responses: returns.object({ id: scalar.uuid, canceled: z.literal(true) }, "The meeting canceled"),
};

const autoJoinRoute = {
  params: EventParams,
  body: objectBody({ override: OverrideEnum }),
  responses: returns.ok(UpcomingSchema, "Whether the bot joins this meeting"),
};

const joinUpcomingRoute = {
  params: EventParams,
  responses: returns.object({ session: SessionSchema, deduplicated: scalar.boolean }, "The bot sent into the meeting"),
};

const rulesRoute = {
  responses: returns.ok(RulesSchema, "The person's auto-join rules"),
};

const putRulesRoute = {
  body: objectBody({
    autoJoinMode: AutoJoinModeEnum.optional(),
    skipPrivate: scalar.optionalBoolean,
    skipOneOnOne: scalar.optionalBoolean,
    followUpDays: z.union([z.literal(0), z.literal(1), z.literal(3), z.literal(7)]).optional(),
    leadMinutes: z.number().int().min(0).max(30).optional(),
    defaultChannelId: z.uuid().nullable().optional(),
  }),
  responses: returns.ok(RulesSchema, "The person's auto-join rules, saved"),
};

const libraryRoute = {
  query: z.object({
    q: z.string().max(200).optional(),
    platform: PlatformEnum.optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  }),
  responses: returns.object(
    {
      sessions: z.array(LibraryItemSchema),
      totals: z.object({ meetings: scalar.integer, minutes: scalar.integer }),
    },
    "Past and live meeting sessions the person can read",
  ),
};

// ─── Minutes, send to project, follow-up and briefing (doug-0127 phase 2) ─────

const ItemParams = SessionParams.extend({ itemId: z.string().min(1).max(80) });

const ProgressSchema = z.array(
  z.object({
    sessionId: scalar.uuid,
    itemId: scalar.text,
    title: scalar.text,
    issueNumber: scalar.integer,
    status: z.enum(["todo", "in_progress", "in_review", "done", "canceled"]),
    dueDate: scalar.nullableText,
    assignees: z.array(z.object({ type: z.enum(["person", "agent"]), id: scalar.text })),
  }),
);

const progressRoute = {
  params: SessionParams,
  responses: returns.ok(ProgressSchema, "Visible tasks from these minutes or previous related meetings during a call"),
};

const BriefingSchema = z.object({
  taskProgress: ProgressSchema.optional(),
  generatedAt: scalar.text,
  relatedSessions: z.array(
    z.object({ id: scalar.uuid, title: scalar.text, endedAt: scalar.nullableText, overview: scalar.text }),
  ),
  openActionItems: z.array(
    z.object({
      sessionId: scalar.uuid,
      sessionTitle: scalar.text,
      itemId: scalar.text,
      title: scalar.text,
      ownerHint: scalar.nullableText,
      dueHint: scalar.nullableText,
    }),
  ),
  recentDecisions: z.array(z.object({ sessionId: scalar.uuid, sessionTitle: scalar.text, text: scalar.text })),
  attendeeCount: scalar.integer,
});

const briefingRoute = {
  params: EventParams,
  query: z.object({ refresh: z.enum(["true", "false", "1", "0"]).optional() }),
  responses: returns.ok(BriefingSchema, "What to know before this meeting"),
};

const summaryRoute = {
  params: SessionParams,
  body: objectBody({ templateId: TemplateEnum.optional() }),
  responses: returns.ok(SessionSchema, "The meeting with its structured minutes written"),
};

const sendToProjectRoute = {
  params: ItemParams,
  body: objectBody({ projectId: z.uuid().nullable().optional() }),
  responses: returns.object(
    { issueId: scalar.uuid, issueNumber: scalar.integer, created: scalar.boolean, session: SessionSchema },
    "The task the next step became",
  ),
};

const followUpRoute = {
  params: SessionParams,
  body: objectBody({ channel: z.enum(["email", "whatsapp"]), recipientHint: z.string().max(120).optional() }),
  responses: returns.object(
    { channel: z.enum(["email", "whatsapp"]), subject: scalar.nullableText, body: scalar.text },
    "A follow-up draft to copy",
  ),
};

// ─── Search, questions and insights across meetings (doug-0127 phase 3) ─────────

const HistoryHitSchema = z.object({
  sessionId: scalar.uuid,
  sessionTitle: scalar.text,
  platform: PlatformEnum,
  endedAt: scalar.nullableText,
  seq: scalar.integer,
  startMs: scalar.integer,
  endMs: scalar.integer,
  speakerName: scalar.text,
  excerpt: scalar.text,
  score: scalar.number,
});

const searchRoute = {
  query: z.object({
    q: z.string().max(300).optional(),
    platform: PlatformEnum.optional(),
    speaker: z.string().max(120).optional(),
    days: z.coerce.number().int().min(1).max(3650).optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  }),
  responses: returns.object({ hits: z.array(HistoryHitSchema) }, "Lines of the meetings the person reads, best first"),
};

const askRoute = {
  body: objectBody({
    question: z.string().min(1).max(500),
    days: z.number().int().min(1).max(3650).optional(),
    platform: PlatformEnum.optional(),
  }),
  responses: returns.object(
    {
      answer: scalar.text,
      mode: z.enum(["llm", "extractive", "empty"]),
      citations: z.array(
        z.object({
          index: scalar.integer,
          sessionId: scalar.uuid,
          sessionTitle: scalar.text,
          platform: PlatformEnum,
          endedAt: scalar.nullableText,
          seq: scalar.integer,
          startMs: scalar.integer,
          speakerName: scalar.text,
          excerpt: scalar.text,
        }),
      ),
    },
    "An answer from the meetings the person reads, with its citations",
  ),
};

const insightsRoute = {
  query: z.object({ range: z.enum(MEETING_INSIGHT_RANGES).optional() }),
  responses: returns.object(
    {
      range: z.enum(MEETING_INSIGHT_RANGES),
      totals: z.object({
        sessionsCount: scalar.integer,
        totalMinutes: scalar.integer,
        meetCount: scalar.integer,
        teamsCount: scalar.integer,
        decisionsCount: scalar.integer,
        openActionItemsCount: scalar.integer,
      }),
      topTopics: z.array(z.object({ topic: scalar.text, count: scalar.integer })),
      recentDecisions: z.array(
        z.object({
          sessionId: scalar.uuid,
          sessionTitle: scalar.text,
          endedAt: scalar.nullableText,
          id: scalar.text,
          text: scalar.text,
          quoteSeq: scalar.nullableInteger,
        }),
      ),
      openActionItems: z.array(
        z.object({
          sessionId: scalar.uuid,
          sessionTitle: scalar.text,
          endedAt: scalar.nullableText,
          itemId: scalar.text,
          title: scalar.text,
          ownerHint: scalar.nullableText,
          dueHint: scalar.nullableText,
          quoteSeq: scalar.nullableInteger,
        }),
      ),
      topSpeakers: z.array(
        z.object({
          speakerName: scalar.text,
          durationMs: scalar.integer,
          sharePct: scalar.number,
          sessionsCount: scalar.integer,
        }),
      ),
    },
    "The meetings of the period, aggregated",
  ),
};

export function meetingRoutes(deps: AppDeps) {
  const router = createAppRouter(deps);
  router.use("/organizations/:orgId/meetings*", requireSession(deps.auth));

  const workspace = workspaceRoutes(router, ["Meetings"]);
  let fallbackMeetings: MeetingDeps | null = null;
  const meetingDeps = (): MeetingDeps => {
    if (deps.extras?.meetings) return deps.extras.meetings;
    if (fallbackMeetings) return fallbackMeetings;
    const keyWrappers = [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers];
    const wallet = deps.extras?.wallet?.wallet ?? null;
    const directCharges = wallet?.mode === "direct" ? (wallet.charges ?? null) : null;
    const baseVoice = whatsappVoiceOut(deps.config.ELEVENLABS_API_KEY, wallet);
    fallbackMeetings = {
      db: deps.db,
      bridge: deps.adapters.meeting ?? null,
      pubsub: deps.adapters.pubsub,
      keyWrapper: deps.adapters.keyWrapper,
      keyWrappers,
      speech: deps.extras?.speech ?? null,
      gptLiveVoiceFor: createMeetingGptLiveResolver({
        db: deps.db,
        keyWrappers,
        houseApiKey: deps.config.LIVE_VOICE_OPENAI_KEY ?? null,
        wallet:
          directCharges && wallet
            ? {
                ready: (orgId, svc) => wallet.ready(orgId, svc),
                hold: async ({ id, orgId, costNanoUsd, ttlMs }) =>
                  directCharges.hold({
                    id,
                    wallet: orgId,
                    credits: Math.max(1, Math.ceil(await directCharges.creditsFor(costNanoUsd))),
                    ttlMs,
                  }),
                release: (id) => directCharges.release(id),
                charge: ({ orgId, costNanoUsd, key }) =>
                  directCharges.charge({ wallet: orgId, service: "gpt-live", costNanoUsd, key }),
              }
            : null,
        relay:
          wallet?.mode === "relay" && wallet.relay
            ? {
                ready: (orgId) => wallet.ready(orgId, "gpt-live"),
                forget: (orgId) => wallet.forget(orgId),
                client: wallet.relay,
              }
            : null,
        sharedOpenAiKey: deps.extras?.speech?.openaiKey,
        log: deps.log,
      }),
      voiceOut:
        baseVoice && deps.config.ELEVENLABS_API_KEY && directCharges && wallet
          ? createMeteredMeetingVoiceOut(baseVoice, {
              ready: (orgId) => wallet.ready(orgId, "tts"),
              hold: async ({ id, orgId, costNanoUsd, ttlMs }) =>
                directCharges.hold({
                  id,
                  wallet: orgId,
                  credits: Math.max(1, Math.ceil(await directCharges.creditsFor(costNanoUsd))),
                  ttlMs,
                }),
              release: (id) => directCharges.release(id),
              charge: ({ orgId, costNanoUsd, key }) =>
                directCharges.charge({ wallet: orgId, service: "tts", costNanoUsd, key }),
              log: deps.log,
            })
          : baseVoice,
      stitchWaitMs: 1300,
      artifacts: deps.extras?.artifacts ?? null,
      fixedIpAvailable: Boolean(deps.adapters.zimMedia?.proxy),
      maxDurationMin: deps.config.MEETING_MAX_DURATION_MIN,
      lobbyTimeoutSec: deps.config.MEETING_LOBBY_TIMEOUT_SEC,
      log: deps.log,
    };
    return fallbackMeetings;
  };

  const hubDeps = (): MeetingHubDeps =>
    deps.extras?.meetingsHub ?? {
      db: deps.db,
      keyWrapper: deps.adapters.keyWrapper,
      keyWrappers: [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers],
      pubsub: deps.adapters.pubsub,
      publicUrl: deps.config.PUBLIC_URL,
      connectors: routineConnectorDeps(deps),
      meetings: meetingDeps(),
      log: deps.log,
    };

  // Hub routes first: `/meetings/{sessionId}` would otherwise read their paths as a session id.
  workspace.get("/meetings/upcoming", upcomingRoute, async (c, { orgId }, userId) => {
    return c.json(await listUpcomingMeetings(hubDeps(), userId, orgId, c.req.valid("query")), 200);
  });

  workspace.post("/meetings/upcoming/sync", syncRoute, async (c, { orgId }, userId) => {
    return c.json(await listUpcomingMeetings(hubDeps(), userId, orgId, { ...c.req.valid("json"), refresh: true }), 200);
  });

  workspace.post("/meetings/schedule", scheduleRoute, async (c, { orgId }, userId) => {
    const input = c.req.valid("json");
    return c.json(await scheduleMeeting(hubDeps(), { ...input, orgId, userId, source: "ui" }), 200);
  });

  workspace.patch("/meetings/upcoming/{eventId}", patchUpcomingRoute, async (c, { orgId, eventId }, userId) => {
    return c.json(await updateScheduledMeeting(hubDeps(), userId, orgId, eventId, c.req.valid("json")), 200);
  });

  workspace.delete("/meetings/upcoming/{eventId}", cancelUpcomingRoute, async (c, { orgId, eventId }, userId) => {
    return c.json(await cancelScheduledMeeting(hubDeps(), userId, orgId, eventId), 200);
  });

  workspace.put("/meetings/upcoming/{eventId}/auto-join", autoJoinRoute, async (c, { orgId, eventId }, userId) => {
    const { override } = c.req.valid("json");
    return c.json(await setScheduledEventAutoJoin(hubDeps(), userId, orgId, eventId, override), 200);
  });

  workspace.post("/meetings/upcoming/{eventId}/join", joinUpcomingRoute, async (c, { orgId, eventId }, userId) => {
    return c.json(await joinScheduledMeeting(hubDeps(), userId, orgId, eventId), 200);
  });

  workspace.get("/meetings/upcoming/{eventId}/briefing", briefingRoute, async (c, { orgId, eventId }, userId) => {
    const { refresh } = c.req.valid("query");
    const fresh = refresh === "true" || refresh === "1";
    return c.json(await getUpcomingMeetingBriefing(meetingDeps(), userId, orgId, eventId, { refresh: fresh }), 200);
  });

  workspace.get("/meetings/search", searchRoute, async (c, { orgId }, userId) => {
    const q = c.req.valid("query");
    const hits = await searchMeetingHistory(meetingDeps(), userId, orgId, {
      query: q.q ?? "",
      platform: q.platform,
      speaker: q.speaker,
      days: q.days,
      limit: q.limit,
    });
    return c.json({ hits }, 200);
  });

  workspace.post("/meetings/ask", askRoute, async (c, { orgId }, userId) => {
    return c.json(await askMeetingsHistory(meetingDeps(), userId, orgId, c.req.valid("json")), 200);
  });

  workspace.get("/meetings/insights", insightsRoute, async (c, { orgId }, userId) => {
    const { range } = c.req.valid("query");
    return c.json(await getMeetingsInsights(meetingDeps(), userId, orgId, { range }), 200);
  });

  workspace.get("/meetings/hub-rules", rulesRoute, async (c, { orgId }, userId) =>
    c.json(await getMeetingHubRules(hubDeps(), userId, orgId), 200),
  );

  workspace.put("/meetings/hub-rules", putRulesRoute, async (c, { orgId }, userId) =>
    c.json(await updateMeetingHubRules(hubDeps(), userId, orgId, c.req.valid("json")), 200),
  );

  workspace.get("/meetings/library", libraryRoute, async (c, { orgId }, userId) => {
    return c.json(await listMeetingLibrary(hubDeps(), userId, orgId, c.req.valid("query")), 200);
  });

  workspace.get("/meetings/status", statusRoute, async (c, { orgId }, userId) =>
    c.json(await meetingSettingsView(meetingDeps(), userId, orgId), 200),
  );

  workspace.put("/meetings/settings", updateSettingsRoute, async (c, { orgId }, userId) =>
    c.json(await updateMeetingSettings(meetingDeps(), userId, orgId, c.req.valid("json")), 200),
  );

  workspace.get("/meetings", listRoute, async (c, { orgId }, userId) => {
    const q = c.req.valid("query");
    const sessions = await listMeetingSessions(meetingDeps(), userId, orgId, {
      channelId: q.channelId,
      limit: q.limit,
    });
    return c.json({ sessions }, 200);
  });

  workspace.post("/meetings/join", joinRoute, async (c, { orgId }, userId) => {
    const input = c.req.valid("json");
    const result = await startMeetingSession(meetingDeps(), {
      orgId,
      userId,
      meetingUrl: input.meetingUrl,
      title: input.title ?? null,
      channelId: input.channelId ?? null,
      threadId: input.threadId ?? null,
      source: "ui",
      ...(input.interactive !== undefined ? { interactive: input.interactive } : {}),
    });
    return c.json(result, 200);
  });

  workspace.post("/meetings/capture", captureRoute, async (c, { orgId }, userId) => {
    return c.json(await startCapturedMeeting(meetingDeps(), { orgId, userId, ...c.req.valid("json") }), 200);
  });

  workspace.post("/meetings/{sessionId}/capture", capturePieceRoute, async (c, { orgId, sessionId }, userId) => {
    const { elapsedMs, piece } = c.req.valid("json");
    return c.json(
      await keepCapturedMeeting(meetingDeps(), userId, orgId, sessionId, {
        elapsedMs,
        piece: piece && { ...piece, audio: new Uint8Array(Buffer.from(piece.audio, "base64")) },
      }),
      200,
    );
  });

  workspace.get("/meetings/{sessionId}", getRoute, async (c, { orgId, sessionId }, userId) => {
    const { limit } = c.req.valid("query");
    return c.json(await getMeetingSessionView(meetingDeps(), userId, orgId, sessionId, limit ?? 30), 200);
  });

  workspace.get("/meetings/{sessionId}/progress", progressRoute, async (c, { orgId, sessionId }, userId) => {
    return c.json(await meetingActionProgress(meetingDeps(), userId, orgId, sessionId), 200);
  });

  workspace.post("/meetings/{sessionId}/summary", summaryRoute, async (c, { orgId, sessionId }, userId) => {
    const { templateId } = c.req.valid("json");
    return c.json(await generateMeetingStructuredSummary(meetingDeps(), userId, orgId, sessionId, { templateId }), 200);
  });

  workspace.post(
    "/meetings/{sessionId}/action-items/{itemId}/send-to-project",
    sendToProjectRoute,
    async (c, { orgId, sessionId, itemId }, userId) => {
      const { projectId } = c.req.valid("json");
      return c.json(
        await sendMeetingActionItemToProject(meetingDeps(), userId, orgId, sessionId, itemId, { projectId }),
        200,
      );
    },
  );

  workspace.post("/meetings/{sessionId}/follow-up", followUpRoute, async (c, { orgId, sessionId }, userId) => {
    return c.json(await generateMeetingFollowUp(meetingDeps(), userId, orgId, sessionId, c.req.valid("json")), 200);
  });

  workspace.post("/meetings/{sessionId}/leave", leaveRoute, async (c, { orgId, sessionId }, userId) => {
    return c.json(await leaveMeetingSession(meetingDeps(), userId, orgId, sessionId), 200);
  });

  const requireOwnedSession = async (userId: string, orgId: string, sessionId: string) => {
    const session = await readMeetingSession(meetingDeps(), orgId, sessionId);
    if (!session) throw new NotFoundError("Meeting session not found");
    await requireChannelAccess(deps.db, userId, orgId, session.channelId);
    return session;
  };

  workspace.post("/meetings/{sessionId}/speak", speakRoute, async (c, { orgId, sessionId }, userId) => {
    const { text } = c.req.valid("json");

    const session = await requireOwnedSession(userId, orgId, sessionId);
    const cleaned = speakable(text, { code: " ", link: " " }).slice(0, 600);
    if (!cleaned) throw new ValidationError("Provide plain spoken text.", "meeting.speak_empty");
    const said = await speakInMeeting(meetingDeps(), session, { text: cleaned, kind: "tool" });
    if (!said.ok) {
      const msg =
        said.reason === "no_voice"
          ? "This workspace has no voice that may speak here."
          : meetingRefusalWords(said.reason);
      throw new ValidationError(msg, `meeting.speak_${said.reason}`);
    }
    return c.json({ ok: true as const, utteranceId: said.utteranceId }, 200);
  });

  workspace.post("/meetings/{sessionId}/silence", silenceRoute, async (c, { orgId, sessionId }, userId) => {
    const mDeps = meetingDeps();
    const session = await requireOwnedSession(userId, orgId, sessionId);
    await silenceMeetingAssistant(mDeps, session);
    await recordAudit(deps.db, {
      orgId,
      ...actingFor(userId),
      action: "meeting.silenced",
      target: { type: "meeting_session", id: sessionId },
      channelId: session.channelId,
    });
    const updated = (await readMeetingSession(mDeps, orgId, sessionId)) ?? session;
    return c.json(sessionRowToView(updated), 200);
  });

  workspace.post("/meetings/{sessionId}/share", shareRoute, async (c, { orgId, sessionId }, userId) => {
    const input = c.req.valid("json");

    const mDeps = meetingDeps();
    const session = await requireOwnedSession(userId, orgId, sessionId);
    const shared = await startMeetingScreenShare(mDeps, {
      session,
      source: input.source,
      artifactId: input.artifactId ?? null,
      dashboardId: input.dashboardId ?? null,
      label: input.label ?? null,
      actorUserId: userId,
      includeAudio: input.includeAudio !== false,
    });
    if (!shared.ok) {
      if (shared.reason === "not_found") throw new NotFoundError(shared.message);
      if (shared.reason === "not_allowed") throw new ForbiddenError(shared.message);
      throw new ValidationError(shared.message, `meeting.share_${shared.reason}`);
    }
    const updated = (await readMeetingSession(mDeps, orgId, sessionId)) ?? session;
    return c.json(
      { ok: true as const, shareId: shared.shareId, label: shared.label, session: sessionRowToView(updated) },
      200,
    );
  });

  workspace.delete("/meetings/{sessionId}/share", stopShareRoute, async (c, { orgId, sessionId }, userId) => {
    const mDeps = meetingDeps();
    const session = await requireOwnedSession(userId, orgId, sessionId);
    const cancelledPending = await cancelShareTurns(mDeps, session.id);
    const stopped = await stopMeetingScreenShare(mDeps, session, "ui");
    const updated = (await readMeetingSession(mDeps, orgId, sessionId)) ?? session;
    return c.json({ stopped: stopped || cancelledPending, session: sessionRowToView(updated) }, 200);
  });

  return router;
}
