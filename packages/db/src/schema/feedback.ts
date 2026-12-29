import { index, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth";
import { cascadeText, timestampNow, timestamptz, uuidV7PrimaryKey } from "./columns";
import { organizations } from "./tenancy";

/**
 * A picture or a video a person adds to their feedback (ADR 0160). Its bytes are in the platform's blob store under
 * `feedback/{id}`. Uploaded, it lasts an hour; sent with a feedback, thirty days, behind a link only the email
 * carries (`tokenHash`). It belongs to the person: a workspace (`orgId`) is only where they were when they sent it.
 */
export const feedbackFiles = pgTable(
  "feedback_files",
  {
    id: uuidV7PrimaryKey(),
    userId: cascadeText(() => users.id),
    orgId: uuid().references(() => organizations.id, { onDelete: "set null" }),
    name: text().notNull(),
    /** What its first bytes say it is, never what the upload claimed. */
    contentType: text().notNull(),
    size: integer().notNull(),
    /** SHA-256 of the link's token, set when the feedback is sent. */
    tokenHash: text().unique(),
    sentAt: timestamptz(),
    expiresAt: timestamptz().notNull(),
    createdAt: timestampNow(),
  },
  (t) => [index().on(t.userId)],
);
