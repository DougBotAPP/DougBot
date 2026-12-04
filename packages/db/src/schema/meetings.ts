import { bigint, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents";
import { users } from "./auth";
import { organizations } from "./tenancy";

/**
 * External meeting bot sessions, segments, and usage ledger (docs/adr/doug-0126-meeting-bot.md).
 * Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`), not by numbered migrations.
 * - `meeting_sessions` and `meeting_segments`: `RESET_ERASES` (workspace content).
 * - `meeting_usage`: `RESET_KEEPS` (quotas and STT cost ledger survive workspace resets).
 */

export interface MeetingParticipantRow {
  id: string | null;
  name: string;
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
    kind: text().notNull().default("speech"), // "speech" | "gap" | "system"
    speakerName: text().notNull().default(""),
    speakerConfidence: text().notNull().default("medium"), // "high" | "medium" | "low"
    text: text().notNull(),
    startMs: integer().notNull().default(0),
    endMs: integer().notNull().default(0),
    sttProvider: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex().on(t.sessionId, t.seq), index().on(t.orgId, t.sessionId)],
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
    startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.orgId, t.startedAt)],
);
