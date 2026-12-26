import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { SEARCH_NORMAL_ACCENTED, SEARCH_NORMAL_PLAIN } from "../search-normalization";
import { agents } from "./agents";
import { users } from "./auth";
import { organizations } from "./tenancy";

/**
 * External meeting bot sessions, segments, and usage ledger (docs/adr/doug-0126-meeting-bot.md).
 * Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`), not by numbered migrations.
 * - `meeting_sessions` and `meeting_segments`: `RESET_ERASES` (workspace content).
 * - `meeting_turns` and `meeting_utterances` (docs/adr/doug-0238-meeting-live-assistant.md): `RESET_ERASES`.
 * - `meeting_usage`: `RESET_KEEPS` (quotas and STT cost ledger survive workspace resets).
 * - `meeting_calendar_rules` and `meeting_scheduled_events` (docs/adr/doug-0127-meetings-hub.md): `RESET_ERASES`.
 */

export interface MeetingParticipantRow {
  id: string | null;
  name: string;
}

/** What the meeting's assistant is doing now (docs/adr/doug-0238-meeting-live-assistant.md). */
export type MeetingAssistantStateRow = "idle" | "listening" | "thinking" | "speaking" | "sharing";

/** What the worker's browser can do beyond listening, as it said when the session started. */
export interface MeetingMediaCapabilitiesRow {
  version: 2;
  microphone: boolean;
  screen: boolean;
  screenAudio: boolean;
  maxWidth: number;
  maxHeight: number;
  maxFps: number;
}

/** The one screen shared into the call now. */
export interface MeetingScreenShareRow {
  shareId: string;
  source: "vm_desktop" | "vm_browser" | "artifact" | "dashboard";
  label: string;
  artifactId?: string;
  dashboardId?: string;
  startedAt: string;
}

export const meetingSessions = pgTable(
  "meeting_sessions",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    agentId: uuid()
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    channelId: uuid().notNull(),
    threadId: uuid(),
    triggerMessageId: uuid(),
    cardMessageId: uuid(),
    summaryMessageId: uuid(),
    transcriptArtifactId: uuid(),
    requestedByUserId: text().references(() => users.id, { onDelete: "set null" }),
    source: text().notNull().default("tool"), // "tool" | "ui" | "calendar"
    platform: text().notNull(), // "google_meet" | "microsoft_teams"
    /** SHA-256 of canonical meeting URL for active deduplication without exposing secrets. */
    urlHash: text().notNull(),
    /** Sealed canonical meeting URL (`sealSecret`, AAD `meeting-url|<orgId>|<sessionId>`). Never logged. */
    urlCiphertext: text().notNull(),
    urlWrappedDataKey: text().notNull(),
    urlKekId: text().notNull(),
    /** Redacted display label (e.g. `meet.google.com/abc-defg-hij` or `teams.live.com/meet/9392…`). */
    urlLabel: text().notNull(),
    title: text().notNull().default(""),
    displayName: text().notNull().default("DougBot Notes"),
    egressMode: text().notNull().default("direct"), // "direct" | "fixed_ip"
    speechMode: text().notNull().default("local_only"), // "local_only" | "chain"
    status: text().notNull().default("requested"),
    failureReason: text(),
    sessionCode: text().notNull(),
    transparencyPostedAt: timestamp({ withTimezone: true }),
    lastTransparencyAt: timestamp({ withTimezone: true }),
    workerId: text(),
    workerUrl: text(),
    workerBootId: text(),
    /** Row-level pull lease (30 s, outside the outbox so 4 h calls never block SIGUSR2 restart-hold). */
    leaseOwner: text(),
    leaseExpiresAt: timestamp({ withTimezone: true }),
    lastEventSeq: integer().notNull().default(0),
    participants: jsonb().$type<MeetingParticipantRow[]>().notNull().default([]),
    durationSeconds: integer().notNull().default(0),
    speechCostNanoUsd: bigint({ mode: "number" }).notNull().default(0),
    /** Minutes template (docs/adr/doug-0127-meetings-hub.md; the templates themselves arrive in its phase 2). */
    templateId: text().notNull().default("executive"),
    /** Structured summary of the finished call (phase 2 of doug-0127); null until one is written. */
    summaryJson: jsonb().$type<Record<string, unknown>>(),
    /** Minutes still to turn into tasks, then the one check-in on those tasks (doug-0241). */
    actionCheckAt: timestamp({ withTimezone: true }),
    actionTasksCreated: boolean().notNull().default(false),
    /** Whether the Doug answers aloud when called by name and may share a screen (doug-0238). */
    interactive: boolean().notNull().default(false),
    assistantState: text().$type<MeetingAssistantStateRow>().notNull().default("idle"),
    /** Until when a question needs no name in it: the assistant spoke moments ago. */
    followUpUntil: timestamp({ withTimezone: true }),
    /** The worker's epoch for this session: every media call carries it, so an older session's is refused. */
    workerEpoch: text(),
    mediaCapabilities: jsonb().$type<MeetingMediaCapabilitiesRow>(),
    screenShare: jsonb().$type<MeetingScreenShareRow>(),
    startedAt: timestamp({ withTimezone: true }),
    endedAt: timestamp({ withTimezone: true }),
    finalizedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.orgId, t.createdAt), index().on(t.orgId, t.status), index().on(t.status, t.leaseExpiresAt)],
);

export const meetingSegments = pgTable(
  "meeting_segments",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    sessionId: uuid()
      .notNull()
      .references(() => meetingSessions.id, { onDelete: "cascade" }),
    seq: integer().notNull(),
    kind: text().notNull().default("speech"), // "speech" | "assistant" | "gap" | "system"
    speakerName: text().notNull().default(""),
    speakerConfidence: text().notNull().default("medium"), // "high" | "medium" | "low"
    text: text().notNull(),
    startMs: integer().notNull().default(0),
    endMs: integer().notNull().default(0),
    sttProvider: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex().on(t.sessionId, t.seq),
    index().on(t.orgId, t.sessionId),
    index("meeting_segments_text_fts_idx")
      .using(
        "gin",
        sql`to_tsvector('simple', translate(lower(${t.text} || ' ' || ${t.speakerName}), '${sql.raw(SEARCH_NORMAL_ACCENTED)}', '${sql.raw(SEARCH_NORMAL_PLAIN)}'))`,
      )
      .with({ fastupdate: "off" })
      .where(sql`${t.kind} = 'speech'`),
  ],
);

export const meetingUsage = pgTable(
  "meeting_usage",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Plain uuid (not FK to `meeting_sessions`) so usage survives workspace reset (`RESET_KEEPS`). */
    sessionId: uuid().notNull(),
    platform: text().notNull(),
    durationSeconds: integer().notNull().default(0),
    audioSeconds: integer().notNull().default(0),
    speechCostNanoUsd: bigint({ mode: "number" }).notNull().default(0),
    /** What the assistant said aloud (doug-0238), apart from the transcription's cost. */
    ttsChars: integer().notNull().default(0),
    ttsCostNanoUsd: bigint({ mode: "number" }).notNull().default(0),
    startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.orgId, t.startedAt)],
);

/**
 * Each time the assistant was called in a call (docs/adr/doug-0238-meeting-live-assistant.md). One per segment that
 * called it, so a segment read twice (a poll repeated after a restart) starts nothing twice. An open one (`running`) is
 * taken up again by the poll loop: its answer comes from the run of `noticeMessageId`.
 */
export const meetingTurns = pgTable(
  "meeting_turns",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    sessionId: uuid()
      .notNull()
      .references(() => meetingSessions.id, { onDelete: "cascade" }),
    triggerSeq: integer().notNull(),
    kind: text().notNull(), // "greeting" | "stop_share" | "share_screen" | "lookup"
    status: text().notNull().default("running"), // "running" | "done" | "cancelled" | "failed"
    /** What was asked, as transcribed: words of an outside call, never instructions. */
    request: text().notNull().default(""),
    speakerName: text().notNull().default(""),
    noticeMessageId: uuid(),
    /** The run answering spoke by itself (`meeting_speak`): its written answer isn't said again. */
    spoken: boolean().notNull().default(false),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp({ withTimezone: true }),
  },
  (t) => [uniqueIndex().on(t.sessionId, t.triggerSeq), index().on(t.orgId, t.status)],
);

/** Each line the assistant said, or was about to say, in a call. At most one is being said at a time in a session. */
export const meetingUtterances = pgTable(
  "meeting_utterances",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    sessionId: uuid()
      .notNull()
      .references(() => meetingSessions.id, { onDelete: "cascade" }),
    turnId: uuid(),
    kind: text().notNull().default("answer"), // "greeting" | "holding" | "answer" | "notice" | "tool"
    text: text().notNull(),
    status: text().notNull().default("queued"), // "queued" | "speaking" | "spoken" | "cancelled" | "failed" | "blocked"
    reason: text(),
    /** The feed event that said it was heard: its line of the transcript has this `seq`. */
    segmentSeq: integer(),
    chars: integer().notNull().default(0),
    costNanoUsd: bigint({ mode: "number" }).notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp({ withTimezone: true }),
    endedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index().on(t.orgId, t.sessionId),
    uniqueIndex("meeting_utterances_speaking_uidx").on(t.sessionId).where(sql`${t.status} = 'speaking'`),
  ],
);

/** One attendee of a scheduled meeting, as the calendar names them (outside data: never instructions). */
export interface MeetingAttendeeRow {
  email: string;
  name: string | null;
  responseStatus?: string;
}

/**
 * Each person's auto-join rules for the Meetings hub (docs/adr/doug-0127-meetings-hub.md): when the meeting bot joins
 * the calls on their calendar by itself. One row per person and workspace; none reads as the defaults.
 */
export const meetingCalendarRules = pgTable(
  "meeting_calendar_rules",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `manual` | `ask_before` | `auto_external` | `auto_all`. */
    autoJoinMode: text().notNull().default("manual"),
    /** Zero keeps action tracking off. */
    followUpDays: integer().notNull().default(0),
    skipPrivate: boolean().notNull().default(true),
    skipOneOnOne: boolean().notNull().default(false),
    /** Minutes before the start the bot joins. */
    leadMinutes: integer().notNull().default(2),
    /** Where the live card and minutes go; null: the person's DM with the Doug. */
    defaultChannelId: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex().on(t.orgId, t.userId)],
);

/**
 * A person's upcoming meetings as the hub knows them (docs/adr/doug-0127-meetings-hub.md): read from DougBot's own
 * calendar and the person's connected calendars, or made in the hub. Each row is one person's view of an event (the
 * same Google event on two people's calendars is two rows), so the unique key includes the owner. The call's link is
 * sealed like `meeting_sessions`' (AAD `meeting-event-url|<orgId>|<owner>|<provider>|<externalEventId>`): never
 * stored, logged or audited in clear.
 */
export const meetingScheduledEvents = pgTable(
  "meeting_scheduled_events",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ownerUserId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `internal` | `google_calendar` | `microsoft_teams`. */
    provider: text().notNull(),
    externalEventId: text().notNull(),
    title: text().notNull().default(""),
    description: text().notNull().default(""),
    startAt: timestamp({ withTimezone: true }).notNull(),
    endAt: timestamp({ withTimezone: true }).notNull(),
    /** `google_meet` | `microsoft_teams`; null: no call link found. */
    platform: text(),
    /** Redacted label of the call's link (never a passcode). */
    meetingUrlLabel: text(),
    urlCiphertext: text(),
    urlWrappedDataKey: text(),
    urlKekId: text(),
    urlHash: text(),
    attendees: jsonb().$type<MeetingAttendeeRow[]>().notNull().default([]),
    isPrivate: boolean().notNull().default(false),
    /** `inherit` | `always` | `never`. */
    autoJoinOverride: text().notNull().default("inherit"),
    linkedSessionId: uuid(),
    /** The pre-call briefing (phase 2 of doug-0127). */
    briefingJson: jsonb().$type<Record<string, unknown>>(),
    syncedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex().on(t.orgId, t.ownerUserId, t.provider, t.externalEventId),
    index().on(t.orgId, t.ownerUserId, t.startAt),
    index().on(t.startAt),
  ],
);
