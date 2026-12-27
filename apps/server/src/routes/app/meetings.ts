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
  syncUpcomingMeetings,
  updateMeetingHubRules,
  updateMeetingSettings,
  updateScheduledMeeting,
  ValidationError,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  OrgParams,
  requireSession,
  routineConnectorDeps,
  security,
  whatsappVoiceOut,
} from "./context";

/**
 * External meeting bot HTTP routes (docs/adr/doug-0126-meeting-bot.md).
 * Lets users inspect readiness, configure workspace policies (STT mode, strict fixed IP,
 * per-platform kill-switches, display name, DougBot logo virtual camera), start a call
 * directly from the UI, inspect live transcripts, and stop/leave an active call.
 * The Meetings hub (docs/adr/doug-0127-meetings-hub.md) adds each person's upcoming agenda, scheduling, auto-join
 * rules and the transcripts library; its routes are registered before `/{sessionId}` so their paths win.
 */

const SessionParams = OrgParams.extend({ sessionId: z.uuid() });

const ParticipantSchema = z.object({
  id: z.string().nullable(),
  name: z.string(),
});

const SegmentSchema = z.object({
  id: z.uuid(),
  seq: z.number().int(),
  kind: z.enum(["speech", "assistant", "gap", "system"]),
  speakerName: z.string(),
  speakerConfidence: z.enum(["high", "medium", "low"]),
  text: z.string(),
  startMs: z.number().int(),
  endMs: z.number().int(),
  sttProvider: z.string().nullable(),
  createdAt: z.string(),
});

const AssistantStateEnum = z.enum(["idle", "listening", "thinking", "speaking", "sharing"]);
const ScreenSourceEnum = z.enum(
  MEETING_SCREEN_SOURCES as [string, ...string[]] as ["vm_desktop", "vm_browser", "artifact", "dashboard"],
);

const MediaCapabilitiesSchema = z.object({
  version: z.literal(2),
  microphone: z.boolean(),
  screen: z.boolean(),
  screenAudio: z.boolean(),
  maxWidth: z.number().int(),
  maxHeight: z.number().int(),
  maxFps: z.number().int(),
});

const ScreenShareSchema = z.object({
  shareId: z.string(),
  source: ScreenSourceEnum,
  label: z.string(),
  artifactId: z.string().optional(),
  dashboardId: z.string().optional(),
  startedAt: z.string(),
});

// The structured minutes (docs/adr/doug-0127-meetings-hub.md, phase 2).
const TemplateEnum = z.enum(MEETING_SUMMARY_TEMPLATES);

const StructuredSummarySchema = z.object({
  templateId: TemplateEnum,
  generatedAt: z.string(),
  overview: z.string(),
  highlights: z.array(z.object({ label: z.string(), value: z.string() })),
  decisions: z.array(z.object({ id: z.string(), text: z.string(), quoteSeq: z.number().int().nullable() })),
  actionItems: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      ownerHint: z.string().nullable(),
      dueHint: z.string().nullable(),
      quoteSeq: z.number().int().nullable(),
      issueId: z.uuid().nullable(),
      issueNumber: z.number().int().nullable(),
    }),
  ),
  topics: z.array(z.string()),
  talkShare: z.array(
    z.object({
      speakerName: z.string(),
      segmentCount: z.number().int(),
      durationMs: z.number().int(),
      sharePct: z.number(),
    }),
  ),
});

/** A bot's call, or a meeting recorded by a person's browser. */
const PlatformEnum = z.enum(MEETING_SESSION_PLATFORMS);

const SessionSchema = z.object({
  id: z.uuid(),
  orgId: z.uuid(),
  channelId: z.uuid(),
  threadId: z.uuid().nullable(),
  cardMessageId: z.uuid().nullable(),
  transcriptArtifactId: z.uuid().nullable(),
  platform: PlatformEnum,
  urlLabel: z.string(),
  title: z.string(),
  displayName: z.string(),
  egressMode: z.enum(["direct", "fixed_ip"]),
  speechMode: z.enum(["local_only", "chain"]),
  status: z.string(),
  failureReason: z.string().nullable(),
  transparencyPostedAt: z.string().nullable(),
  lastTransparencyAt: z.string().nullable(),
  participants: z.array(ParticipantSchema),
  durationSeconds: z.number().int(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  createdAt: z.string(),
  templateId: z.enum(MEETING_SUMMARY_TEMPLATES),
  summaryJson: StructuredSummarySchema.nullable(),
  interactive: z.boolean(),
  assistantState: AssistantStateEnum,
  followUpUntil: z.string().nullable(),
  mediaCapabilities: MediaCapabilitiesSchema.nullable(),
  screenShare: ScreenShareSchema.nullable(),
  recentSegments: z.array(SegmentSchema).optional(),
});

const SettingsSchema = z.object({
  available: z.boolean(),
  workersOnline: z.number().int(),
  workersBusy: z.number().int(),
  speechMode: z.enum(["local_only", "chain"]),
  defaultSpeechMode: z.enum(["local_only", "chain"]),
  speechAvailable: z.boolean(),
  localSpeechFirst: z.boolean(),
  egressMode: z.enum(["direct", "fixed_ip"]),
  fixedIpAvailable: z.boolean(),
  platforms: z.object({
    google_meet: z.boolean(),
    microsoft_teams: z.boolean(),
  }),
  displayName: z.string(),
  useLogoCamera: z.boolean(),
  relay: z.object({ on: z.boolean(), next: z.boolean(), interactiveNext: z.boolean().optional() }).nullable(),
  interactive: z.boolean(),
  voice: z.string().nullable(),
  voiceEngine: z.enum(["local", "gpt-live", "elevenlabs", "none"]),
  voicePaidBy: z.enum(["own", "wallet", "none"]),
  hasBotAccount: z.boolean(),
  interactiveAvailable: z.boolean(),
  interactiveUnavailableReason: z.enum(["local_only", "no_v2_worker", "no_voice"]).nullable().optional(),
  canConfigure: z.boolean(),
});

const statusRoute = createRoute({
  method: "get",
  path: "/organizations/{orgId}/meetings/status",
  tags: ["Meetings"],
  security,
  request: { params: OrgParams },
  responses: { 200: json(SettingsSchema, "Meeting bot readiness and workspace settings"), ...errors },
});

const updateSettingsRoute = createRoute({
  method: "put",
  path: "/organizations/{orgId}/meetings/settings",
  tags: ["Meetings"],
  security,
  request: {
    params: OrgParams,
    body: body(
      z.object({
        speechMode: z.enum(["local_only", "chain"]).optional(),
        egressMode: z.enum(["direct", "fixed_ip"]).optional(),
        platforms: z
          .object({
            google_meet: z.boolean().optional(),
            microsoft_teams: z.boolean().optional(),
          })
          .optional(),
        displayName: z.string().min(2).max(48).optional(),
        useLogoCamera: z.boolean().optional(),
        relay: z.boolean().optional(),
        interactive: z.boolean().optional(),
        voice: z.string().min(1).max(80).nullable().optional(),
      }),
    ),
  },
  responses: { 200: json(SettingsSchema, "Updated meeting bot settings"), ...errors },
});

const listRoute = createRoute({
  method: "get",
  path: "/organizations/{orgId}/meetings",
  tags: ["Meetings"],
  security,
  request: {
    params: OrgParams,
    query: z.object({
      channelId: z.uuid().optional(),
      limit: z.coerce.number().int().min(1).max(50).optional(),
    }),
  },
  responses: {
    200: json(z.object({ sessions: z.array(SessionSchema) }), "Workspace meeting sessions"),
    ...errors,
  },
});

const joinRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/join",
  tags: ["Meetings"],
  security,
  request: {
    params: OrgParams,
    body: body(
      z.object({
        meetingUrl: z.string().min(10).max(2048),
        title: z.string().max(120).optional(),
        channelId: z.uuid().optional(),
        threadId: z.uuid().optional(),
        interactive: z.boolean().optional(),
      }),
    ),
  },
  responses: {
    200: json(z.object({ session: SessionSchema, deduplicated: z.boolean() }), "Meeting session started or attached"),
    ...errors,
  },
});

const captureRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/capture",
  tags: ["Meetings"],
  security,
  request: {
    params: OrgParams,
    body: body(
      z.object({
        title: z.string().min(1).max(120),
        channelId: z.uuid().optional(),
        threadId: z.uuid().optional(),
      }),
    ),
  },
  responses: { 200: json(SessionSchema, "A recording from this person's browser, started"), ...errors },
});

const capturePieceRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/{sessionId}/capture",
  tags: ["Meetings"],
  security,
  request: {
    params: SessionParams,
    body: body(
      z.object({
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
    ),
  },
  responses: {
    200: json(z.object({ segment: SegmentSchema.nullable() }), "The recording goes on; what the piece said, if any"),
    ...errors,
  },
});

const getRoute = createRoute({
  method: "get",
  path: "/organizations/{orgId}/meetings/{sessionId}",
  tags: ["Meetings"],
  security,
  request: {
    params: SessionParams,
    query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }),
  },
  responses: { 200: json(SessionSchema, "Meeting session state and recent segments"), ...errors },
});

const leaveRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/{sessionId}/leave",
  tags: ["Meetings"],
  security,
  request: { params: SessionParams },
  responses: { 200: json(SessionSchema, "Meeting leave requested"), ...errors },
});

const speakRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/{sessionId}/speak",
  tags: ["Meetings"],
  security,
  request: {
    params: SessionParams,
    body: body(z.object({ text: z.string().min(1).max(600) })),
  },
  responses: {
    200: json(z.object({ ok: z.literal(true), utteranceId: z.string() }), "Assistant line queued to speak"),
    ...errors,
  },
});

const silenceRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/{sessionId}/silence",
  tags: ["Meetings"],
  security,
  request: { params: SessionParams },
  responses: { 200: json(SessionSchema, "Assistant silenced in the call"), ...errors },
});

const shareRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/{sessionId}/share",
  tags: ["Meetings"],
  security,
  request: {
    params: SessionParams,
    body: body(
      z.object({
        source: ScreenSourceEnum,
        artifactId: z.uuid().optional(),
        dashboardId: z.uuid().optional(),
        label: z.string().max(120).optional(),
        includeAudio: z.boolean().optional(),
      }),
    ),
  },
  responses: {
    200: json(
      z.object({ ok: z.literal(true), shareId: z.string(), label: z.string(), session: SessionSchema }),
      "Screen sharing started in the call",
    ),
    ...errors,
  },
});

const stopShareRoute = createRoute({
  method: "delete",
  path: "/organizations/{orgId}/meetings/{sessionId}/share",
  tags: ["Meetings"],
  security,
  request: { params: SessionParams },
  responses: {
    200: json(z.object({ stopped: z.boolean(), session: SessionSchema }), "Screen sharing stopped in the call"),
    ...errors,
  },
});

// ─── Meetings hub (docs/adr/doug-0127-meetings-hub.md) ───────────────────────

const EventParams = OrgParams.extend({ eventId: z.uuid() });
const ProviderEnum = z.enum(["internal", "google_calendar", "microsoft_teams"]);
const AutoJoinModeEnum = z.enum(
  MEETING_AUTO_JOIN_MODES as unknown as ["manual", "ask_before", "auto_external", "auto_all"],
);
const OverrideEnum = z.enum(MEETING_AUTO_JOIN_OVERRIDES as unknown as ["inherit", "always", "never"]);

const AttendeeSchema = z.object({
  email: z.string(),
  name: z.string().nullable(),
  responseStatus: z.string().optional(),
});

const UpcomingSchema = z.object({
  id: z.uuid(),
  provider: ProviderEnum,
  title: z.string(),
  description: z.string(),
  startAt: z.string(),
  endAt: z.string(),
  platform: z.enum(["google_meet", "microsoft_teams"]).nullable(),
  meetingUrlLabel: z.string().nullable(),
  hasMeetingUrl: z.boolean(),
  attendees: z.array(AttendeeSchema),
  isPrivate: z.boolean(),
  autoJoinOverride: OverrideEnum,
  autoJoin: z.object({
    decision: z.enum(["join", "ask", "skip"]),
    reason: z.string(),
    willAutoJoin: z.boolean(),
  }),
  linkedSession: z.object({ id: z.uuid(), status: z.string(), urlLabel: z.string() }).nullable(),
  canEdit: z.boolean(),
  syncedAt: z.string(),
});

const ConnectionSchema = z.object({
  provider: ProviderEnum,
  connected: z.boolean(),
  syncable: z.boolean(),
  canSchedule: z.boolean(),
  accountLabel: z.string().nullable(),
  personal: z.boolean().nullable(),
});

const RulesSchema = z.object({
  autoJoinMode: AutoJoinModeEnum,
  skipPrivate: z.boolean(),
  skipOneOnOne: z.boolean(),
  followUpDays: z.number().int(),
  leadMinutes: z.number().int(),
  defaultChannelId: z.uuid().nullable(),
});

const UpcomingListSchema = z.object({
  meetings: z.array(UpcomingSchema),
  connections: z.array(ConnectionSchema),
  rules: RulesSchema,
  bridgeAvailable: z.boolean(),
  syncedAt: z.string().nullable(),
  syncErrors: z.array(z.object({ provider: ProviderEnum, message: z.string() })),
});

const LibraryItemSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  platform: PlatformEnum,
  urlLabel: z.string(),
  status: z.string(),
  failureReason: z.string().nullable(),
  channelId: z.uuid(),
  transcriptArtifactId: z.uuid().nullable(),
  durationSeconds: z.number().int(),
  participants: z.array(ParticipantSchema),
  segmentCount: z.number().int(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  createdAt: z.string(),
});

const AttendeesInput = z.array(z.string().min(3).max(320)).max(50);

const upcomingRoute = createRoute({
  method: "get",
  path: "/organizations/{orgId}/meetings/upcoming",
  tags: ["Meetings"],
  security,
  request: {
    params: OrgParams,
    query: z.object({ days: z.coerce.number().int().min(1).max(60).optional() }),
  },
  responses: { 200: json(UpcomingListSchema, "The person's upcoming meetings, calendars and rules"), ...errors },
});

const syncRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/upcoming/sync",
  tags: ["Meetings"],
  security,
  request: { params: OrgParams, body: body(z.object({ days: z.number().int().min(1).max(60).optional() })) },
  responses: { 200: json(UpcomingListSchema, "The agenda read again from the calendars"), ...errors },
});

const scheduleRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/schedule",
  tags: ["Meetings"],
  security,
  request: {
    params: OrgParams,
    body: body(
      z.object({
        title: z.string().min(1).max(200),
        description: z.string().max(4000).optional(),
        startAt: z.string().min(10).max(64),
        endAt: z.string().min(10).max(64).optional(),
        durationMinutes: z.number().int().min(5).max(1440).optional(),
        attendees: AttendeesInput.optional(),
        calendar: z.enum(["internal", "google_calendar"]),
        createMeet: z.boolean().optional(),
        meetingUrl: z.string().max(2048).nullable().optional(),
        timeZone: z.string().max(64).optional(),
      }),
    ),
  },
  responses: { 200: json(UpcomingSchema, "The meeting made and its invitations sent"), ...errors },
});

const patchUpcomingRoute = createRoute({
  method: "patch",
  path: "/organizations/{orgId}/meetings/upcoming/{eventId}",
  tags: ["Meetings"],
  security,
  request: {
    params: EventParams,
    body: body(
      z.object({
        title: z.string().min(1).max(200).optional(),
        description: z.string().max(4000).optional(),
        startAt: z.string().min(10).max(64).optional(),
        endAt: z.string().min(10).max(64).optional(),
        durationMinutes: z.number().int().min(5).max(1440).optional(),
        attendees: AttendeesInput.optional(),
      }),
    ),
  },
  responses: { 200: json(UpcomingSchema, "The meeting as changed"), ...errors },
});

const cancelUpcomingRoute = createRoute({
  method: "delete",
  path: "/organizations/{orgId}/meetings/upcoming/{eventId}",
  tags: ["Meetings"],
  security,
  request: { params: EventParams },
  responses: { 200: json(z.object({ id: z.uuid(), canceled: z.literal(true) }), "The meeting canceled"), ...errors },
});

const autoJoinRoute = createRoute({
  method: "put",
  path: "/organizations/{orgId}/meetings/upcoming/{eventId}/auto-join",
  tags: ["Meetings"],
  security,
  request: { params: EventParams, body: body(z.object({ override: OverrideEnum })) },
  responses: { 200: json(UpcomingSchema, "Whether the bot joins this meeting"), ...errors },
});

const joinUpcomingRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/upcoming/{eventId}/join",
  tags: ["Meetings"],
  security,
  request: { params: EventParams },
  responses: {
    200: json(z.object({ session: SessionSchema, deduplicated: z.boolean() }), "The bot sent into the meeting"),
    ...errors,
  },
});

const rulesRoute = createRoute({
  method: "get",
  path: "/organizations/{orgId}/meetings/hub-rules",
  tags: ["Meetings"],
  security,
  request: { params: OrgParams },
  responses: { 200: json(RulesSchema, "The person's auto-join rules"), ...errors },
});

const putRulesRoute = createRoute({
  method: "put",
  path: "/organizations/{orgId}/meetings/hub-rules",
  tags: ["Meetings"],
  security,
  request: {
    params: OrgParams,
    body: body(
      z.object({
        autoJoinMode: AutoJoinModeEnum.optional(),
        skipPrivate: z.boolean().optional(),
        skipOneOnOne: z.boolean().optional(),
        followUpDays: z.union([z.literal(0), z.literal(1), z.literal(3), z.literal(7)]).optional(),
        leadMinutes: z.number().int().min(0).max(30).optional(),
        defaultChannelId: z.uuid().nullable().optional(),
      }),
    ),
  },
  responses: { 200: json(RulesSchema, "The person's auto-join rules, saved"), ...errors },
});

const libraryRoute = createRoute({
  method: "get",
  path: "/organizations/{orgId}/meetings/library",
  tags: ["Meetings"],
  security,
  request: {
    params: OrgParams,
    query: z.object({
      q: z.string().max(200).optional(),
      platform: PlatformEnum.optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
  },
  responses: {
    200: json(
      z.object({
        sessions: z.array(LibraryItemSchema),
        totals: z.object({ meetings: z.number().int(), minutes: z.number().int() }),
      }),
      "Past and live meeting sessions the person can read",
    ),
    ...errors,
  },
});

// ─── Minutes, send to project, follow-up and briefing (doug-0127 phase 2) ─────

const ItemParams = SessionParams.extend({ itemId: z.string().min(1).max(80) });

const ProgressSchema = z.array(
  z.object({
    sessionId: z.uuid(),
    itemId: z.string(),
    title: z.string(),
    issueNumber: z.number().int(),
    status: z.enum(["todo", "in_progress", "in_review", "done", "canceled"]),
    dueDate: z.string().nullable(),
    assignees: z.array(z.object({ type: z.enum(["person", "agent"]), id: z.string() })),
  }),
);

const progressRoute = createRoute({
  method: "get",
  path: "/organizations/{orgId}/meetings/{sessionId}/progress",
  tags: ["Meetings"],
  security,
  request: { params: SessionParams },
  responses: {
    200: json(ProgressSchema, "Visible tasks from these minutes or previous related meetings during a call"),
    ...errors,
  },
});

const BriefingSchema = z.object({
  taskProgress: ProgressSchema.optional(),
  generatedAt: z.string(),
  relatedSessions: z.array(
    z.object({ id: z.uuid(), title: z.string(), endedAt: z.string().nullable(), overview: z.string() }),
  ),
  openActionItems: z.array(
    z.object({
      sessionId: z.uuid(),
      sessionTitle: z.string(),
      itemId: z.string(),
      title: z.string(),
      ownerHint: z.string().nullable(),
      dueHint: z.string().nullable(),
    }),
  ),
  recentDecisions: z.array(z.object({ sessionId: z.uuid(), sessionTitle: z.string(), text: z.string() })),
  attendeeCount: z.number().int(),
});

const briefingRoute = createRoute({
  method: "get",
  path: "/organizations/{orgId}/meetings/upcoming/{eventId}/briefing",
  tags: ["Meetings"],
  security,
  request: {
    params: EventParams,
    query: z.object({ refresh: z.enum(["true", "false", "1", "0"]).optional() }),
  },
  responses: { 200: json(BriefingSchema, "What to know before this meeting"), ...errors },
});

const summaryRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/{sessionId}/summary",
  tags: ["Meetings"],
  security,
  request: { params: SessionParams, body: body(z.object({ templateId: TemplateEnum.optional() })) },
  responses: { 200: json(SessionSchema, "The meeting with its structured minutes written"), ...errors },
});

const sendToProjectRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/{sessionId}/action-items/{itemId}/send-to-project",
  tags: ["Meetings"],
  security,
  request: { params: ItemParams, body: body(z.object({ projectId: z.uuid().nullable().optional() })) },
  responses: {
    200: json(
      z.object({ issueId: z.uuid(), issueNumber: z.number().int(), created: z.boolean(), session: SessionSchema }),
      "The task the next step became",
    ),
    ...errors,
  },
});

const followUpRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/{sessionId}/follow-up",
  tags: ["Meetings"],
  security,
  request: {
    params: SessionParams,
    body: body(z.object({ channel: z.enum(["email", "whatsapp"]), recipientHint: z.string().max(120).optional() })),
  },
  responses: {
    200: json(
      z.object({ channel: z.enum(["email", "whatsapp"]), subject: z.string().nullable(), body: z.string() }),
      "A follow-up draft to copy",
    ),
    ...errors,
  },
});

// ─── Search, questions and insights across meetings (doug-0127 phase 3) ─────────

const HistoryHitSchema = z.object({
  sessionId: z.uuid(),
  sessionTitle: z.string(),
  platform: PlatformEnum,
  endedAt: z.string().nullable(),
  seq: z.number().int(),
  startMs: z.number().int(),
  endMs: z.number().int(),
  speakerName: z.string(),
  excerpt: z.string(),
  score: z.number(),
});

const searchRoute = createRoute({
  method: "get",
  path: "/organizations/{orgId}/meetings/search",
  tags: ["Meetings"],
  security,
  request: {
    params: OrgParams,
    query: z.object({
      q: z.string().max(300).optional(),
      platform: PlatformEnum.optional(),
      speaker: z.string().max(120).optional(),
      days: z.coerce.number().int().min(1).max(3650).optional(),
      limit: z.coerce.number().int().min(1).max(50).optional(),
    }),
  },
  responses: {
    200: json(z.object({ hits: z.array(HistoryHitSchema) }), "Lines of the meetings the person reads, best first"),
    ...errors,
  },
});

const askRoute = createRoute({
  method: "post",
  path: "/organizations/{orgId}/meetings/ask",
  tags: ["Meetings"],
  security,
  request: {
    params: OrgParams,
    body: body(
      z.object({
        question: z.string().min(1).max(500),
        days: z.number().int().min(1).max(3650).optional(),
        platform: PlatformEnum.optional(),
      }),
    ),
  },
  responses: {
    200: json(
      z.object({
        answer: z.string(),
        mode: z.enum(["llm", "extractive", "empty"]),
        citations: z.array(
          z.object({
            index: z.number().int(),
            sessionId: z.uuid(),
            sessionTitle: z.string(),
            platform: PlatformEnum,
            endedAt: z.string().nullable(),
            seq: z.number().int(),
            startMs: z.number().int(),
            speakerName: z.string(),
            excerpt: z.string(),
          }),
        ),
      }),
      "An answer from the meetings the person reads, with its citations",
    ),
    ...errors,
  },
});

const insightsRoute = createRoute({
  method: "get",
  path: "/organizations/{orgId}/meetings/insights",
  tags: ["Meetings"],
  security,
  request: { params: OrgParams, query: z.object({ range: z.enum(MEETING_INSIGHT_RANGES).optional() }) },
  responses: {
    200: json(
      z.object({
        range: z.enum(MEETING_INSIGHT_RANGES),
        totals: z.object({
          sessionsCount: z.number().int(),
          totalMinutes: z.number().int(),
          meetCount: z.number().int(),
          teamsCount: z.number().int(),
          decisionsCount: z.number().int(),
          openActionItemsCount: z.number().int(),
        }),
        topTopics: z.array(z.object({ topic: z.string(), count: z.number().int() })),
        recentDecisions: z.array(
          z.object({
            sessionId: z.uuid(),
            sessionTitle: z.string(),
            endedAt: z.string().nullable(),
            id: z.string(),
            text: z.string(),
            quoteSeq: z.number().int().nullable(),
          }),
        ),
        openActionItems: z.array(
          z.object({
            sessionId: z.uuid(),
            sessionTitle: z.string(),
            endedAt: z.string().nullable(),
            itemId: z.string(),
            title: z.string(),
            ownerHint: z.string().nullable(),
            dueHint: z.string().nullable(),
            quoteSeq: z.number().int().nullable(),
          }),
        ),
        topSpeakers: z.array(
          z.object({
            speakerName: z.string(),
            durationMs: z.number().int(),
            sharePct: z.number(),
            sessionsCount: z.number().int(),
          }),
        ),
      }),
      "The meetings of the period, aggregated",
    ),
    ...errors,
  },
});

export function meetingRoutes(deps: AppDeps) {
  const router = createAppRouter(deps);
  router.use("/organizations/:orgId/meetings*", requireSession(deps.auth));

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
  router.openapi(upcomingRoute, async (c) => {
    const { orgId } = c.req.valid("param");
    const { days } = c.req.valid("query");
    return c.json(await listUpcomingMeetings(hubDeps(), c.get("user").id, orgId, { days }), 200);
  });

  router.openapi(syncRoute, async (c) => {
    const { orgId } = c.req.valid("param");
    const { days } = c.req.valid("json");
    const userId = c.get("user").id;
    const { errors: syncErrors } = await syncUpcomingMeetings(hubDeps(), userId, orgId, { days });
    const list = await listUpcomingMeetings(hubDeps(), userId, orgId, { days });
    return c.json({ ...list, syncErrors }, 200);
  });

  router.openapi(scheduleRoute, async (c) => {
    const { orgId } = c.req.valid("param");
    const input = c.req.valid("json");
    return c.json(await scheduleMeeting(hubDeps(), { ...input, orgId, userId: c.get("user").id, source: "ui" }), 200);
  });

  router.openapi(patchUpcomingRoute, async (c) => {
    const { orgId, eventId } = c.req.valid("param");
    return c.json(await updateScheduledMeeting(hubDeps(), c.get("user").id, orgId, eventId, c.req.valid("json")), 200);
  });

  router.openapi(cancelUpcomingRoute, async (c) => {
    const { orgId, eventId } = c.req.valid("param");
    return c.json(await cancelScheduledMeeting(hubDeps(), c.get("user").id, orgId, eventId), 200);
  });

  router.openapi(autoJoinRoute, async (c) => {
    const { orgId, eventId } = c.req.valid("param");
    const { override } = c.req.valid("json");
    return c.json(await setScheduledEventAutoJoin(hubDeps(), c.get("user").id, orgId, eventId, override), 200);
  });

  router.openapi(joinUpcomingRoute, async (c) => {
    const { orgId, eventId } = c.req.valid("param");
    return c.json(await joinScheduledMeeting(hubDeps(), c.get("user").id, orgId, eventId), 200);
  });

  router.openapi(briefingRoute, async (c) => {
    const { orgId, eventId } = c.req.valid("param");
    const { refresh } = c.req.valid("query");
    const fresh = refresh === "true" || refresh === "1";
    return c.json(
      await getUpcomingMeetingBriefing(meetingDeps(), c.get("user").id, orgId, eventId, { refresh: fresh }),
      200,
    );
  });

  router.openapi(searchRoute, async (c) => {
    const { orgId } = c.req.valid("param");
    const q = c.req.valid("query");
    const hits = await searchMeetingHistory(meetingDeps(), c.get("user").id, orgId, {
      query: q.q ?? "",
      platform: q.platform,
      speaker: q.speaker,
      days: q.days,
      limit: q.limit,
    });
    return c.json({ hits }, 200);
  });

  router.openapi(askRoute, async (c) => {
    const { orgId } = c.req.valid("param");
    return c.json(await askMeetingsHistory(meetingDeps(), c.get("user").id, orgId, c.req.valid("json")), 200);
  });

  router.openapi(insightsRoute, async (c) => {
    const { orgId } = c.req.valid("param");
    const { range } = c.req.valid("query");
    return c.json(await getMeetingsInsights(meetingDeps(), c.get("user").id, orgId, { range }), 200);
  });

  router.openapi(rulesRoute, async (c) =>
    c.json(await getMeetingHubRules(hubDeps(), c.get("user").id, c.req.valid("param").orgId), 200),
  );

  router.openapi(putRulesRoute, async (c) =>
    c.json(
      await updateMeetingHubRules(hubDeps(), c.get("user").id, c.req.valid("param").orgId, c.req.valid("json")),
      200,
    ),
  );

  router.openapi(libraryRoute, async (c) => {
    const { orgId } = c.req.valid("param");
    return c.json(await listMeetingLibrary(hubDeps(), c.get("user").id, orgId, c.req.valid("query")), 200);
  });

  router.openapi(statusRoute, async (c) =>
    c.json(await meetingSettingsView(meetingDeps(), c.get("user").id, c.req.valid("param").orgId), 200),
  );

  router.openapi(updateSettingsRoute, async (c) =>
    c.json(
      await updateMeetingSettings(meetingDeps(), c.get("user").id, c.req.valid("param").orgId, c.req.valid("json")),
      200,
    ),
  );

  router.openapi(listRoute, async (c) => {
    const { orgId } = c.req.valid("param");
    const q = c.req.valid("query");
    const sessions = await listMeetingSessions(meetingDeps(), c.get("user").id, orgId, {
      channelId: q.channelId,
      limit: q.limit,
    });
    return c.json({ sessions }, 200);
  });

  router.openapi(joinRoute, async (c) => {
    const { orgId } = c.req.valid("param");
    const input = c.req.valid("json");
    const result = await startMeetingSession(meetingDeps(), {
      orgId,
      userId: c.get("user").id,
      meetingUrl: input.meetingUrl,
      title: input.title ?? null,
      channelId: input.channelId ?? null,
      threadId: input.threadId ?? null,
      source: "ui",
      ...(input.interactive !== undefined ? { interactive: input.interactive } : {}),
    });
    return c.json(result, 200);
  });

  router.openapi(captureRoute, async (c) => {
    const { orgId } = c.req.valid("param");
    return c.json(
      await startCapturedMeeting(meetingDeps(), { orgId, userId: c.get("user").id, ...c.req.valid("json") }),
      200,
    );
  });

  router.openapi(capturePieceRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    const { elapsedMs, piece } = c.req.valid("json");
    const audioBuf = piece ? Buffer.from(piece.audio, "base64") : undefined;
    return c.json(
      await keepCapturedMeeting(meetingDeps(), c.get("user").id, orgId, sessionId, {
        elapsedMs,
        piece:
          piece && audioBuf
            ? { ...piece, audio: new Uint8Array(audioBuf.buffer, audioBuf.byteOffset, audioBuf.byteLength) }
            : undefined,
      }),
      200,
    );
  });

  router.openapi(getRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    const { limit } = c.req.valid("query");
    return c.json(await getMeetingSessionView(meetingDeps(), c.get("user").id, orgId, sessionId, limit ?? 30), 200);
  });

  router.openapi(progressRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    return c.json(await meetingActionProgress(meetingDeps(), c.get("user").id, orgId, sessionId), 200);
  });

  router.openapi(summaryRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    const { templateId } = c.req.valid("json");
    return c.json(
      await generateMeetingStructuredSummary(meetingDeps(), c.get("user").id, orgId, sessionId, { templateId }),
      200,
    );
  });

  router.openapi(sendToProjectRoute, async (c) => {
    const { orgId, sessionId, itemId } = c.req.valid("param");
    const { projectId } = c.req.valid("json");
    return c.json(
      await sendMeetingActionItemToProject(meetingDeps(), c.get("user").id, orgId, sessionId, itemId, { projectId }),
      200,
    );
  });

  router.openapi(followUpRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    return c.json(
      await generateMeetingFollowUp(meetingDeps(), c.get("user").id, orgId, sessionId, c.req.valid("json")),
      200,
    );
  });

  router.openapi(leaveRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    return c.json(await leaveMeetingSession(meetingDeps(), c.get("user").id, orgId, sessionId), 200);
  });

  const requireOwnedSession = async (userId: string, orgId: string, sessionId: string) => {
    const session = await readMeetingSession(meetingDeps(), orgId, sessionId);
    if (!session) throw new NotFoundError("Meeting session not found");
    await requireChannelAccess(deps.db, userId, orgId, session.channelId);
    return session;
  };

  router.openapi(speakRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    const { text } = c.req.valid("json");
    const userId = c.get("user").id;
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

  router.openapi(silenceRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    const userId = c.get("user").id;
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

  router.openapi(shareRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    const input = c.req.valid("json");
    const userId = c.get("user").id;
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

  router.openapi(stopShareRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    const userId = c.get("user").id;
    const mDeps = meetingDeps();
    const session = await requireOwnedSession(userId, orgId, sessionId);
    const cancelledPending = await cancelShareTurns(mDeps, session.id);
    const stopped = await stopMeetingScreenShare(mDeps, session, "ui");
    const updated = (await readMeetingSession(mDeps, orgId, sessionId)) ?? session;
    return c.json({ stopped: stopped || cancelledPending, session: sessionRowToView(updated) }, 200);
  });

  return router;
}
