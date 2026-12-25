import {
  MEETING_TERMINAL_STATES,
  type MeetingBridge,
  MeetingBridgeError,
  type MeetingMediaBridge,
  type MeetingSessionState,
} from "@dougbot/adapters";
import { and, eq, inArray, notInArray, schema } from "@dougbot/db";
import { publishMeetingUpdated } from "./events";
import { type MeetingDeps, sessionRowToView } from "./meetings";

const { meetingSessions, meetingTurns, meetingUtterances } = schema;

/**
 * What the assistant's voice (`meeting-speech.ts`) and screen (`meeting-screen.ts`) share about a live session
 * (docs/adr/doug-0238-meeting-live-assistant.md): whether it may use them, the credentials every media call carries,
 * and the one word the apps show of what it is doing.
 */
export type MeetingSessionRow = typeof meetingSessions.$inferSelect;

/** What stopping needs: nothing that speaks, reads files or thinks. */
export type MeetingStopDeps = Pick<
  MeetingDeps,
  "db" | "bridge" | "now" | "log" | "pubsub" | "gptLiveVoice" | "gptLiveVoiceFor"
>;

/** Why the assistant can't speak or show something, as a word the tools and the logs share. */
export type MeetingMediaRefusal =
  | "not_live"
  | "not_interactive"
  | "unsupported"
  | "paused"
  | "no_voice"
  | "blocked"
  | "cancelled"
  | "superseded"
  | "barge_in"
  | "failed";

const TERMINAL = [...MEETING_TERMINAL_STATES];

export const nowOf = (deps: Pick<MeetingDeps, "now">) => deps.now?.() ?? new Date();

export async function readMeetingSession(
  deps: Pick<MeetingDeps, "db">,
  orgId: string,
  sessionId: string,
): Promise<MeetingSessionRow | null> {
  const [row] = await deps.db
    .select()
    .from(meetingSessions)
    .where(and(eq(meetingSessions.orgId, orgId), eq(meetingSessions.id, sessionId)));
  return row ?? null;
}

/** The worker's address and what its media calls are checked against; null when this session has none. */
export interface MeetingMediaLink {
  media: MeetingMediaBridge;
  workerUrl: string;
  auth: { bootId: string; epoch: string };
}

export function mediaLinkOf(bridge: MeetingBridge | null, session: MeetingSessionRow): MeetingMediaLink | null {
  if (!bridge?.media || !session.workerUrl || !session.workerBootId || !session.workerEpoch) return null;
  return {
    media: bridge.media,
    workerUrl: session.workerUrl,
    auth: { bootId: session.workerBootId, epoch: session.workerEpoch },
  };
}

/** Why this session's `channel` can't be used now; null: it can. Never while it is leaving or only listens. */
export function mediaRefusal(
  bridge: MeetingBridge | null,
  session: MeetingSessionRow,
  channel: "microphone" | "screen",
): MeetingMediaRefusal | null {
  if (!session.interactive) return "not_interactive";
  if (session.status !== "live") return "not_live";
  if (!session.mediaCapabilities?.[channel] || !mediaLinkOf(bridge, session)) return "unsupported";
  return null;
}

/**
 * The epoch the worker is in now. It moves to a new one each time it closes its media (the call's tab reloaded, the
 * notice being posted again), and a call made after that needs it; one made before keeps being refused.
 */
export async function renewedSession(
  deps: Pick<MeetingDeps, "db" | "bridge">,
  session: MeetingSessionRow,
): Promise<MeetingSessionRow | null> {
  const link = mediaLinkOf(deps.bridge, session);
  if (!link) return null;
  const status = await link.media.mediaStatus(link.workerUrl, session.id).catch(() => null);
  if (!status?.epoch || status.epoch === session.workerEpoch) return null;
  const [row] = await deps.db
    .update(meetingSessions)
    .set({ workerEpoch: status.epoch, updatedAt: new Date() })
    .where(and(eq(meetingSessions.id, session.id), eq(meetingSessions.status, "live")))
    .returning();
  return row ?? null;
}

export const isStale = (error: unknown) => error instanceof MeetingBridgeError && error.code === "stale";
export const isBackpressure = (error: unknown) => error instanceof MeetingBridgeError && error.code === "backpressure";

/** A wait that `signal` cuts short. */
export const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done) => {
    if (signal?.aborted || ms <= 0) return done();
    const timer = setTimeout(over, ms);
    function over() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", over);
      done();
    }
    signal?.addEventListener("abort", over);
  });

export async function publishMeetingSession(deps: Pick<MeetingDeps, "pubsub">, row: MeetingSessionRow) {
  await publishMeetingUpdated(deps.pubsub, {
    channelId: row.channelId,
    threadId: row.threadId,
    session: sessionRowToView(row),
  }).catch(() => {});
}

/**
 * Writes `patch` on the session with the word for what the assistant is doing, read from what is really going on (a
 * line being said, a screen shown, a question being answered), and tells the apps. Nothing once the call is over,
 * except clearing what was left on.
 */
export async function refreshMeetingLive(
  deps: Pick<MeetingDeps, "db" | "pubsub">,
  sessionId: string,
  patch: Partial<Pick<MeetingSessionRow, "followUpUntil" | "screenShare">> = {},
): Promise<MeetingSessionRow | null> {
  const [now] = await deps.db.select().from(meetingSessions).where(eq(meetingSessions.id, sessionId));
  if (!now) return null;
  const screenShare = "screenShare" in patch ? (patch.screenShare ?? null) : now.screenShare;
  let assistantState: MeetingSessionRow["assistantState"] = "idle";
  if (now.interactive && now.status === "live") {
    const [speaking] = await deps.db
      .select({ id: meetingUtterances.id })
      .from(meetingUtterances)
      .where(and(eq(meetingUtterances.sessionId, sessionId), eq(meetingUtterances.status, "speaking")))
      .limit(1);
    const [thinking] = await deps.db
      .select({ id: meetingTurns.id })
      .from(meetingTurns)
      .where(
        and(
          eq(meetingTurns.sessionId, sessionId),
          eq(meetingTurns.status, "running"),
          inArray(meetingTurns.kind, ["lookup", "share_screen"]),
        ),
      )
      .limit(1);
    assistantState = speaking ? "speaking" : screenShare ? "sharing" : thinking ? "thinking" : "listening";
  }
  const [row] = await deps.db
    .update(meetingSessions)
    .set({ ...patch, assistantState, updatedAt: new Date() })
    .where(eq(meetingSessions.id, sessionId))
    .returning();
  if (row) await publishMeetingSession(deps, row);
  return row ?? null;
}

/** Whether the call is over, or on its way out. */
export const meetingLeaving = (status: string) =>
  status === "leaving" || MEETING_TERMINAL_STATES.has(status as MeetingSessionState);

/** A session's row condition: not over yet. */
export const notOver = notInArray(meetingSessions.status, TERMINAL);
