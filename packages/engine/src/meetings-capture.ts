import { randomBytes, randomUUID } from "node:crypto";
import { cleanOutside, type MeetingFailureReason } from "@dougbot/adapters";
import { and, eq, gte, isNull, schema, sql } from "@dougbot/db";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { markOrgResource } from "./cache";
import { sealSecret } from "./crypto";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishMeetingSegment, publishMeetingUpdated, publishMessageCreated } from "./events";
import {
  CAPTURE_PLATFORM,
  captureOver,
  MEETING_MAX_SECONDS_PER_DAY,
  type MeetingDeps,
  type MeetingSegmentView,
  type MeetingSessionView,
  meetingPlace,
  readOrgMeetingSettings,
  sanitizeMeetingParticipantName,
  segmentRowToView,
  sessionRowToView,
  speechEnginesForMeeting,
  transcribeSequentially,
} from "./meetings";
import { insertMessage, messageView } from "./messages";
import { getMembership } from "./organizations";
import { closedRefusal, orgStanding } from "./standing";

/**
 * A meeting recorded by the browser of a person who is in it (docs/adr/doug-0126-meeting-bot.md, addendum "Recording
 * from the person's browser"): nothing joins the room, so no platform can refuse it. The app sends the sound of the
 * meeting's tab and of the microphone as short WAV pieces, each transcribed and dropped here. Audio is never stored.
 *
 * The recording holds its session's lease while it sends. When the lease runs out (stopped, or the tab is gone) the
 * meetings' pull loop writes the transcript and the minutes, as for the bot.
 */

/** How long a recording may go without a word from its tab before it is over: a restart of the server fits in it. */
export const CAPTURE_LEASE_MS = 5 * 60_000;
/** The longest piece the app may send, with room over what it cuts. */
export const CAPTURE_MAX_PIECE_MS = 30_000;
const SAMPLE_RATE = 16_000;
const WAV_HEADER_BYTES = 44;
export const CAPTURE_MAX_PIECE_BYTES = WAV_HEADER_BYTES + (CAPTURE_MAX_PIECE_MS / 1000) * SAMPLE_RATE * 2;

const LIVE = and(eq(schema.meetingSessions.platform, CAPTURE_PLATFORM), eq(schema.meetingSessions.status, "live"));

/** One recording a person at a time: the session's `url_hash` is the person's while it goes on. */
const slotOf = (userId: string) => `capture:${userId}`;

export async function startCapturedMeeting(
  deps: MeetingDeps,
  input: { orgId: string; userId: string; title: string; channelId?: string | null; threadId?: string | null },
): Promise<MeetingSessionView> {
  const [membership, standing, cfg] = await Promise.all([
    getMembership(deps.db, input.userId, input.orgId),
    orgStanding(deps.db, input.orgId),
    readOrgMeetingSettings(deps, input.orgId),
  ]);
  if (!membership) throw new ForbiddenError();
  if (closedRefusal(standing)) {
    throw new ForbiddenError("Workspace is suspended or being deleted.", "meeting.workspace_closed");
  }
  if (!cfg.speechAvailable || speechEnginesForMeeting(deps, cfg.speechMode).length === 0) {
    throw new ValidationError("Configure a speech-to-text engine in Settings › Voice first.", "meeting.no_speech");
  }
  const now = deps.now?.() ?? new Date();
  const [day] = await deps.db
    .select({ total: sql<number>`coalesce(sum(${schema.meetingSessions.durationSeconds}), 0)::int` })
    .from(schema.meetingSessions)
    .where(
      and(
        eq(schema.meetingSessions.orgId, input.orgId),
        eq(schema.meetingSessions.platform, CAPTURE_PLATFORM),
        eq(schema.meetingSessions.requestedByUserId, input.userId),
        gte(schema.meetingSessions.startedAt, new Date(now.getTime() - 24 * 3600_000)),
      ),
    );
  if (Number(day?.total ?? 0) >= MEETING_MAX_SECONDS_PER_DAY) {
    throw new ValidationError("Daily meeting duration limit reached (8 hours per day).", "meeting.daily_limit");
  }
  const sessionId = randomUUID();
  const title = cleanOutside(input.title).replace(/\s+/g, " ").trim().slice(0, 120) || "Reunião";
  const threadId = input.threadId ?? null;
  // No link to keep: the columns are the bot's, so they hold a sealed constant.
  const [{ agentId, channelId }, [user], sealed] = await Promise.all([
    meetingPlace(deps.db, input),
    deps.db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, input.userId)).limit(1),
    sealSecret(deps.keyWrapper, "browser", `meeting-url|${input.orgId}|${sessionId}`),
  ]);
  const person = sanitizeMeetingParticipantName(user?.name);

  const [row] = await deps.db.transaction(async (tx) => {
    // The newest recording of a person is the one that counts: an earlier one (a tab that closed, another window) ends
    // here, with what it has.
    await tx
      .update(schema.meetingSessions)
      .set({
        status: "leaving",
        updatedAt: now,
        urlHash: sql`'over:' || ${schema.meetingSessions.id}`,
        leaseOwner: null,
        leaseExpiresAt: now,
      })
      .where(
        and(
          eq(schema.meetingSessions.orgId, input.orgId),
          eq(schema.meetingSessions.urlHash, slotOf(input.userId)),
          isNull(schema.meetingSessions.finalizedAt),
        ),
      );
    const inserted = await tx
      .insert(schema.meetingSessions)
      .values({
        id: sessionId,
        orgId: input.orgId,
        agentId,
        channelId,
        threadId,
        requestedByUserId: input.userId,
        source: "ui",
        platform: CAPTURE_PLATFORM,
        urlHash: slotOf(input.userId),
        urlCiphertext: sealed.ciphertext,
        urlWrappedDataKey: sealed.wrappedDataKey,
        urlKekId: sealed.kekId,
        urlLabel: title,
        title,
        displayName: cfg.displayName,
        speechMode: cfg.speechMode,
        status: "live",
        sessionCode: randomBytes(3).toString("hex"),
        participants: [{ id: null, name: person }],
        leaseOwner: "capture",
        leaseExpiresAt: new Date(now.getTime() + CAPTURE_LEASE_MS),
        startedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await tx.insert(schema.meetingUsage).values({
      id: randomUUID(),
      orgId: input.orgId,
      sessionId,
      platform: CAPTURE_PLATFORM,
      startedAt: now,
      createdAt: now,
    });
    return inserted;
  });
  markOrgResource(input.orgId, "meetings");

  const card = await insertMessage(deps.db, {
    orgId: input.orgId,
    channelId,
    threadId,
    author: { type: "agent", agentId, runId: null, hop: 1, stretchId: null },
    body: `Anotando a reunião pelo navegador de ${person}`,
    meta: {
      meeting: {
        sessionId,
        platform: CAPTURE_PLATFORM,
        urlLabel: title,
        title,
        displayName: cfg.displayName,
      },
    },
  });
  const view = sessionRowToView({ ...row!, cardMessageId: card.id });
  await Promise.all([
    deps.db
      .update(schema.meetingSessions)
      .set({ cardMessageId: card.id })
      .where(eq(schema.meetingSessions.id, sessionId)),
    recordAudit(deps.db, {
      orgId: input.orgId,
      ...actingFor(input.userId),
      action: "meeting.capture_started",
      target: { type: "meeting_session", id: sessionId },
    }),
  ]);
  if (deps.pubsub) {
    await Promise.all([
      publishMessageCreated(deps.pubsub, messageView(card)),
      publishMeetingUpdated(deps.pubsub, { channelId, threadId, session: view }),
    ]);
  }
  return view;
}

export interface CapturedPiece {
  /** The piece's number in the recording: sent again after a lost answer, it is kept once. */
  seq: number;
  /** Whose sound it is: the person's microphone, or the meeting's tab. */
  from: "me" | "meeting";
  startMs: number;
  /** 16-bit mono WAV at 16 kHz. */
  audio: Uint8Array;
}

/** The sound's length, or null when it isn't the WAV the app makes. */
export function capturedWavMs(audio: Uint8Array): number | null {
  if (audio.length <= WAV_HEADER_BYTES || audio.length > CAPTURE_MAX_PIECE_BYTES) return null;
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  const tag = (at: number) => String.fromCharCode(...audio.subarray(at, at + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE" || tag(36) !== "data") return null;
  const pcm = view.getUint16(20, true) === 1 && view.getUint16(22, true) === 1 && view.getUint16(34, true) === 16;
  if (!pcm || view.getUint32(24, true) !== SAMPLE_RATE) return null;
  return Math.round(((audio.length - WAV_HEADER_BYTES) / 2 / SAMPLE_RATE) * 1000);
}

/**
 * Keeps a recording going (`elapsedMs` since it started) and writes down one piece of it, when there is one. Refuses
 * with `meeting.capture_over` once the recording ended, so the tab stops.
 */
export async function keepCapturedMeeting(
  deps: MeetingDeps,
  userId: string,
  orgId: string,
  sessionId: string,
  input: { elapsedMs: number; piece?: CapturedPiece | null },
): Promise<{ segment: MeetingSegmentView | null }> {
  const now = deps.now?.() ?? new Date();
  const mine = and(
    eq(schema.meetingSessions.orgId, orgId),
    eq(schema.meetingSessions.id, sessionId),
    eq(schema.meetingSessions.requestedByUserId, userId),
  );
  const piece = input.piece;
  const [membership, [found], standing, kept] = await Promise.all([
    getMembership(deps.db, userId, orgId),
    deps.db
      .select({
        platform: schema.meetingSessions.platform,
        status: schema.meetingSessions.status,
        startedAt: schema.meetingSessions.startedAt,
        createdAt: schema.meetingSessions.createdAt,
        participants: schema.meetingSessions.participants,
        speechMode: schema.meetingSessions.speechMode,
        channelId: schema.meetingSessions.channelId,
        threadId: schema.meetingSessions.threadId,
      })
      .from(schema.meetingSessions)
      .where(mine)
      .limit(1),
    orgStanding(deps.db, orgId),
    piece
      ? deps.db
          .select()
          .from(schema.meetingSegments)
          .where(and(eq(schema.meetingSegments.sessionId, sessionId), eq(schema.meetingSegments.seq, piece.seq)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);
  if (!membership) throw new ForbiddenError();
  if (!found || found.platform !== CAPTURE_PLATFORM) throw new NotFoundError("Meeting session not found");

  const maxMs = (deps.maxDurationMin ?? 240) * 60_000;
  const ranMs = now.getTime() - (found.startedAt ?? found.createdAt).getTime();
  if (found.status === "live" && (ranMs > maxMs || closedRefusal(standing))) {
    await deps.db
      .update(schema.meetingSessions)
      .set({
        status: "leaving",
        failureReason: "limit" satisfies MeetingFailureReason,
        updatedAt: now,
        ...captureOver(sessionId, now),
      })
      .where(and(mine, LIVE));
    throw new ConflictError("This recording is over.", "meeting.capture_over");
  }
  // Never past the time that went by here: the page's clock doesn't write the workspace's usage.
  const elapsedSec = Math.ceil(Math.min(Math.max(0, input.elapsedMs), ranMs) / 1000);
  const [session] = await deps.db
    .update(schema.meetingSessions)
    .set({
      leaseExpiresAt: new Date(now.getTime() + CAPTURE_LEASE_MS),
      durationSeconds: sql`greatest(${schema.meetingSessions.durationSeconds}, ${elapsedSec}::int)`,
      updatedAt: now,
    })
    .where(and(mine, LIVE))
    .returning({ id: schema.meetingSessions.id });
  if (!session) throw new ConflictError("This recording is over.", "meeting.capture_over");
  if (!piece) return { segment: null };

  const durationMs = capturedWavMs(piece.audio);
  if (!durationMs) throw new ValidationError("Send 16-bit mono WAV at 16 kHz.", "meeting.audio_invalid");
  if (kept) return { segment: segmentRowToView(kept) };

  const person = found.participants[0]?.name ?? "Participante";
  const heard = await transcribeSequentially(
    speechEnginesForMeeting(deps, found.speechMode === "chain" ? "chain" : "local_only"),
    { audio: piece.audio, contentType: "audio/wav", durationMs, terms: [person], orgId },
  );
  const insertSegment = !heard || Boolean(heard.text);
  const [, , segment] = await Promise.all([
    heard && heard.costNanoUsd > 0
      ? deps.db
          .update(schema.meetingSessions)
          .set({ speechCostNanoUsd: sql`${schema.meetingSessions.speechCostNanoUsd} + ${heard.costNanoUsd}` })
          .where(mine)
      : null,
    heard
      ? deps.db
          .update(schema.meetingUsage)
          .set({
            audioSeconds: sql`${schema.meetingUsage.audioSeconds} + ${Math.max(1, Math.round(durationMs / 1000))}`,
            speechCostNanoUsd: sql`${schema.meetingUsage.speechCostNanoUsd} + ${heard.costNanoUsd}`,
          })
          .where(and(eq(schema.meetingUsage.orgId, orgId), eq(schema.meetingUsage.sessionId, sessionId)))
      : null,
    insertSegment
      ? deps.db
          .insert(schema.meetingSegments)
          .values({
            id: randomUUID(),
            orgId,
            sessionId,
            seq: piece.seq,
            kind: heard ? "speech" : "gap",
            speakerName: piece.from === "me" ? person : "Participantes",
            speakerConfidence: heard ? (piece.from === "me" ? "high" : "medium") : "low",
            text: heard?.text ?? "stt_failed",
            startMs: piece.startMs,
            endMs: piece.startMs + durationMs,
            sttProvider: heard?.provider ?? null,
          })
          .onConflictDoNothing()
          .returning()
          .then((rows) => rows[0] ?? null)
      : null,
  ]);
  if (!segment) return { segment: null };
  const view = segmentRowToView(segment);
  if (deps.pubsub) {
    await publishMeetingSegment(deps.pubsub, {
      channelId: found.channelId,
      threadId: found.threadId,
      sessionId,
      segment: view,
    });
  }
  return { segment: view };
}
