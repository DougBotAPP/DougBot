import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth";
import { organizations } from "./tenancy";

/** A stretch of an earlier session a reopened one carries on: its messages are in the new one's context again. */
export interface SessionSpan {
  from: string;
  until: string;
}

/**
 * A conversation's sessions (docs/adr/doug-0056-conversation-sessions.md): "Nova sessão" (the pencil) puts a boundary
 * in a conversation, and an agent's run there reads only what came after it, plus what a reopened session carries
 * (`spans`); its memory, skills and the workspace's context stay. A session runs from its `started_at` to the next
 * one's. `held_run_ids`: the runs at work when it started, which keep going in the session before. Created by
 * `EXTRA_COLUMNS` (`packages/db/src/client.ts`).
 */
export const conversationSessions = pgTable(
  "conversation_sessions",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    channelId: uuid().notNull(),
    startedBy: text().references(() => users.id, { onDelete: "set null" }),
    startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** The session this one reopened, if any. */
    continuesId: uuid(),
    spans: jsonb().$type<SessionSpan[]>().notNull().default([]),
    heldRunIds: jsonb().$type<string[]>().notNull().default([]),
  },
  (t) => [index().on(t.orgId, t.channelId, t.startedAt)],
);
