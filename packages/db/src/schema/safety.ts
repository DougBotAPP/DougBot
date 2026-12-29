import { index, pgTable, primaryKey, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth";
import { cascadeText, cascadeUuid, timestampNow, uuidV7PrimaryKey } from "./columns";
import { organizations } from "./tenancy";

/**
 * A report of a message, person's or agent's (docs/adr/doug-0120-report-and-block.md): who reported which message and
 * why. One report per person and message. No foreign key to the partitioned `messages`. Created by `EXTRA_COLUMNS`
 * (`packages/db/src/client.ts`), not by a numbered migration.
 */
export const contentReports = pgTable(
  "content_reports",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    channelId: uuid().notNull(),
    messageId: uuid().notNull(),
    /** Who wrote the message (`person` or `agent`) and their id, as it was when reported. */
    authorType: text().notNull(),
    authorId: text(),
    reporterUserId: cascadeText(() => users.id),
    /** A word of the engine's list (`REPORT_REASONS`). */
    reason: text().notNull(),
    note: text(),
    createdAt: timestampNow(),
  },
  (t) => [uniqueIndex().on(t.orgId, t.reporterUserId, t.messageId), index().on(t.orgId, t.createdAt)],
);

/**
 * A person blocked by another in one workspace (docs/adr/doug-0120-report-and-block.md): no DM either way, and no
 * notification from them to the blocker. Created by `EXTRA_COLUMNS`.
 */
export const userBlocks = pgTable(
  "user_blocks",
  {
    orgId: cascadeUuid(() => organizations.id),
    blockerUserId: cascadeText(() => users.id),
    blockedUserId: cascadeText(() => users.id),
    createdAt: timestampNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.blockerUserId, t.blockedUserId] }), index().on(t.orgId, t.blockedUserId)],
);
