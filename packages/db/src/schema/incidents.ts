import { boolean, index, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents";
import { channels } from "./chat";
import { cascadeUuid, timestampNow, uuidV7PrimaryKey } from "./columns";
import { organizations } from "./tenancy";

export type TeamIncidentKind = "failed" | "stalled" | "could_not_start" | "routine_failed";
export type TeamIncidentStatus = "reported" | "retried" | "escalated" | "muted" | "resolved";

/**
 * Automatic team incident reports and recovery tracking (docs/adr/doug-0133-team-incidents.md).
 * Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`), outside the numbered migrations.
 */
export const teamIncidents = pgTable(
  "team_incidents",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    targetAgentId: cascadeUuid(() => agents.id),
    channelId: cascadeUuid(() => channels.id),
    threadRootId: uuid(),
    runId: uuid(),
    routineId: uuid(),
    routineRunId: uuid(),
    kind: text().$type<TeamIncidentKind>().notNull(),
    errorCode: text(),
    detail: text().notNull(),
    nonRetryable: boolean().notNull().default(false),
    status: text().$type<TeamIncidentStatus>().notNull().default("reported"),
    wokeRightHand: boolean().notNull().default(false),
    retryCount: integer().notNull().default(0),
    retriedRunId: uuid(),
    incidentChannelId: uuid(),
    incidentThreadId: uuid(),
    accountableUserId: text(),
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  (t) => [
    index("team_incidents_org_thread_idx").on(t.orgId, t.channelId, t.threadRootId, t.createdAt),
    index("team_incidents_org_created_idx").on(t.orgId, t.createdAt),
    index("team_incidents_org_run_idx").on(t.orgId, t.runId),
  ],
);

export type TeamIncidentRow = typeof teamIncidents.$inferSelect;
export type NewTeamIncidentRow = typeof teamIncidents.$inferInsert;
