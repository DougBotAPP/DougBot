import { bigint, index, pgTable, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations } from "./tenancy";

/**
 * What a model call in flight may still use of its workspace's and agent's usage caps
 * (docs/adr/doug-0134-usage-caps.md, addendum 2026-12-18): deleted when the call ends, or ignored once expired (a worker
 * died mid-call). Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`), not by a numbered migration.
 */
export const usageCapHolds = pgTable(
  "usage_cap_holds",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Null: a call of the workspace's own. No foreign key: a row lives for one call. */
    agentId: uuid(),
    nanoUsd: bigint({ mode: "number" }).notNull(),
    tokens: bigint({ mode: "number" }).notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index().on(t.orgId, t.expiresAt),
    // Covering index for active hold sums; `INCLUDE ("agent_id", "nano_usd", "tokens")` is added in `EXTRA_COLUMNS`.
    index("usage_cap_holds_org_expires_cov_idx").on(t.orgId, t.expiresAt),
  ],
);
