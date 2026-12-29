import { index, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth";
import { cascadeUuid, timestampNow, timestamptz } from "./columns";
import { organizations } from "./tenancy";

/**
 * `/reportabug`'s invitations (docs/adr/doug-0064-report-a-bug.md, addendum "by invitation"): a link the operator hands
 * one person, spent the first time a signed-in person opens it, which makes them a member of the bug reports'
 * workspace for good. Only the token's hash is kept. Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`), not by a
 * numbered migration.
 */
export const bugReportInvites = pgTable(
  "bug_report_invites",
  {
    id: uuid().primaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    /** SHA-256 of the link's token, hex. */
    tokenHash: text().notNull().unique(),
    /** Whom the operator meant it for, in their own words. */
    label: text(),
    createdAt: timestampNow(),
    usedAt: timestamptz(),
    usedByUserId: text().references(() => users.id, { onDelete: "set null" }),
    revokedAt: timestamptz(),
    /** When the person who used it last opened `/reportabug` (at most every five minutes). */
    lastSeenAt: timestamptz(),
  },
  (t) => [index().on(t.orgId)],
);
