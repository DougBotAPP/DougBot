import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents";
import { organizations } from "./tenancy";

/**
 * What a CLI session was told (docs/adr/doug-0068-agent-as-cli-session.md §3): the system text it started with, sent
 * again unchanged on every turn so its cached prefix stays warm, and each `# ` section of the context as the session
 * knows it now (a hash per heading): a section whose hash differs is sent in the next turn.
 */
export interface CliSessionDelivered {
  system: string;
  sections: Record<string, string>;
}

/**
 * One conversation's long-lived CLI session for one agent (docs/adr/doug-0068-agent-as-cli-session.md §2): the
 * computer brain resumes it instead of rebuilding the conversation. `conversation`: the thread's root, or the channel
 * of a flat conversation. `state`: `live` (a process may hold it on the computer), `unloaded` (idle past
 * `CLI_UNLOAD_IDLE_MS`: the next turn resumes it from disk), `closed` (never resumed again: the computer or account
 * changed, or a person started a new session). `turns` and `reviewed_turns` pace the background review (§6). Created
 * by `EXTRA_COLUMNS` (`packages/db/src/client.ts`).
 */
export const agentCliSessions = pgTable(
  "agent_cli_sessions",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    agentId: uuid()
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    conversation: uuid().notNull(),
    brain: text().notNull(),
    sessionId: text().notNull(),
    machineId: uuid().notNull(),
    accountId: uuid(),
    state: text().$type<"live" | "unloaded" | "closed">().notNull().default("live"),
    delivered: jsonb().$type<CliSessionDelivered | null>(),
    turns: integer().notNull().default(0),
    reviewedTurns: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastTurnAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    unloadedAt: timestamp({ withTimezone: true }),
  },
  (t) => [uniqueIndex().on(t.orgId, t.agentId, t.conversation, t.brain), index().on(t.state, t.lastTurnAt)],
);
