import { sql } from "drizzle-orm";
import { boolean, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth";
import { organizations } from "./tenancy";

/**
 * Every notice a person did not ask for, as the gatekeeper decided it (docs/adr/doug-0204-notice-gatekeeper.md): one
 * row each, to keep the limits and to measure them. `source` is the part of the server that wanted to speak,
 * `category` what the person can lower ("Menos disso"), `item_key` the thing itself ("Agora não" silences it),
 * `wanted` what the source asked for (null: it couldn't tell), `outcome` the way out (`silent`, `digest`, `now`,
 * `approval`) and `reason` why. `status`: `held` (wanted now during the quiet hours, looked at again when they end),
 * `queued` (for the day's summary), `delivered` (said), `digested` (said in a summary), `dropped` (never said, or no
 * longer true), `uncertain` (it rang and the push provider didn't confirm it), `unreached` (said where nothing could
 * reach the person: no device, the app closed). `day` is the person's own calendar day
 * when it was decided, which the daily limit counts. Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`).
 */
export const unaskedNotices = pgTable(
  "unasked_notices",
  {
    id: uuid().primaryKey().defaultRandom(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text().notNull(),
    category: text().notNull(),
    itemKey: text().notNull(),
    wanted: text(),
    outcome: text().$type<"silent" | "digest" | "now" | "approval">().notNull(),
    reason: text().notNull(),
    /** Whether saying it now rings the person's devices (and so counts against the day's interruptions). */
    rings: boolean().notNull().default(false),
    critical: boolean().notNull().default(false),
    status: text()
      .$type<"held" | "queued" | "delivered" | "digested" | "dropped" | "uncertain" | "unreached">()
      .notNull(),
    day: text().notNull(),
    /** One line for the day's summary, in the person's language as the source wrote it. */
    summary: text().notNull().default(""),
    /** The agent that speaks (where the gatekeeper asks once about the category); no foreign key, read by id. */
    agentId: uuid(),
    channelId: uuid(),
    /** The message that said it, once said: how a push's delivery finds its row. */
    messageId: uuid(),
    /**
     * The cards it carried (`artifactIds`), for "Agora não" and "Menos disso" to find it; a push's notification
     * (`notificationId`), for the person's reading, finishing or deciding it to count as their reaction; the versions of
     * the push a quiet hold kept (`pushKeys`), so the banner and the push share one verdict; how it could reach the
     * person when it rang (`reach`: `app` or `device`); a check-in's question thread (`threadId`), where an answer
     * takes it out of the summary.
     */
    refs: jsonb()
      .$type<{
        artifactIds?: string[];
        notificationId?: string;
        pushKeys?: string[];
        reach?: "app" | "device";
        threadId?: string;
      }>()
      .notNull()
      .default({}),
    validUntil: timestamp({ withTimezone: true }),
    /** `not_now` (that item only), `less` (its category to the summary), `kept` (keep telling me). */
    reaction: text(),
    reactedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index().on(t.orgId, t.userId, t.createdAt),
    index().on(t.orgId, t.userId, t.category, t.itemKey),
    index("unasked_notices_waiting").on(t.status).where(sql`${t.status} in ('held', 'queued')`),
    index().on(t.messageId),
  ],
);
