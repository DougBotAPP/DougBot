import {
  getMeetingSessionView,
  leaveMeetingSession,
  listMeetingSessions,
  type MeetingDeps,
  meetingSettingsView,
  startMeetingSession,
  updateMeetingSettings,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";

/**
 * External meeting bot HTTP routes (docs/adr/doug-0126-meeting-bot.md).
 * Lets users inspect readiness, configure workspace policies (STT mode, strict fixed IP,
 * per-platform kill-switches, display name, DougBot logo virtual camera), start a call
 * directly from the UI, inspect live transcripts, and stop/leave an active call.
 */

const SessionParams = OrgParams.extend({ sessionId: z.uuid() });

const ParticipantSchema = z.object({
  id: z.string().nullable(),
  name: z.string(),
});

const SegmentSchema = z.object({
  id: z.uuid(),
  seq: z.number().int(),
  kind: z.enum(["speech", "gap", "system"]),
  speakerName: z.string(),
  speakerConfidence: z.enum(["high", "medium", "low"]),
  text: z.string(),
  startMs: z.number().int(),
  endMs: z.number().int(),
  sttProvider: z.string().nullable(),
  createdAt: z.string(),
});

const SessionSchema = z.object({
  id: z.uuid(),
  orgId: z.uuid(),
  channelId: z.uuid(),
  threadId: z.uuid().nullable(),
  cardMessageId: z.uuid().nullable(),
  transcriptArtifactId: z.uuid().nullable(),
  platform: z.enum(["google_meet", "microsoft_teams"]),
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
      }),
    ),
  },
  responses: {
    200: json(z.object({ session: SessionSchema, deduplicated: z.boolean() }), "Meeting session started or attached"),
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

export function meetingRoutes(deps: AppDeps) {
  const router = createAppRouter(deps);
  router.use("/organizations/:orgId/meetings*", requireSession(deps.auth));

  const meetingDeps = (): MeetingDeps =>
    deps.extras?.meetings ?? {
      db: deps.db,
      bridge: deps.adapters.meeting ?? null,
      pubsub: deps.adapters.pubsub,
      keyWrapper: deps.adapters.keyWrapper,
      keyWrappers: [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers],
      speech: deps.extras?.speech ?? null,
      artifacts: deps.extras?.artifacts ?? null,
      fixedIpAvailable: Boolean(deps.adapters.zimMedia?.proxy),
      maxDurationMin: deps.config.MEETING_MAX_DURATION_MIN,
      lobbyTimeoutSec: deps.config.MEETING_LOBBY_TIMEOUT_SEC,
      log: deps.log,
    };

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
    });
    return c.json(result, 200);
  });

  router.openapi(getRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    const { limit } = c.req.valid("query");
    return c.json(await getMeetingSessionView(meetingDeps(), c.get("user").id, orgId, sessionId, limit ?? 30), 200);
  });

  router.openapi(leaveRoute, async (c) => {
    const { orgId, sessionId } = c.req.valid("param");
    return c.json(await leaveMeetingSession(meetingDeps(), c.get("user").id, orgId, sessionId), 200);
  });

  return router;
}
