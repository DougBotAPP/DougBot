import { index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations } from "./tenancy";

/**
 * Each call of the house AI (docs/adr/doug-0042-house-ai.md): the usage row it was recorded as, and what the Zim Mídia
 * wallet took for it (`credits`, set once the wallet answered; `chargedAt` null while it hasn't). The month's sum is
 * checked against the workspace's limit; a call the wallet didn't take is charged by `settleHouseAiCharges`. Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`), not by a numbered
 * migration.
 */
export const houseAiUses = pgTable(
  "house_ai_uses",
  {
    /** The `usage_records` row of the call: also the wallet's idempotency key. */
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** No foreign key: history. */
    agentId: uuid(),
    model: text().notNull(),
    /** The call's tokens as the wallet prices them (a cache write as input), for a charge made later. */
    inputTokens: integer().notNull().default(0),
    cachedInputTokens: integer().notNull().default(0),
    outputTokens: integer().notNull().default(0),
    credits: integer().notNull().default(0),
    chargedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.orgId, t.createdAt)],
);
