import { bigint, index, pgTable, uuid } from "drizzle-orm/pg-core";
import { cascadeUuid, timestampNow, timestamptz, uuidV7PrimaryKey } from "./columns";
import { organizations } from "./tenancy";

/**
 * What a model call in flight may still use of its workspace's and agent's usage caps
 * (docs/adr/doug-0134-usage-caps.md, addendum 2026-12-18): deleted when the call ends, or ignored once expired (a worker
 * died mid-call). Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`), not by a numbered migration.
 */
export const usageCapHolds = pgTable(
  "usage_cap_holds",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    /** Null: a call of the workspace's own. No foreign key: a row lives for one call. */
    agentId: uuid(),
    nanoUsd: bigint({ mode: "number" }).notNull(),
    tokens: bigint({ mode: "number" }).notNull(),
    expiresAt: timestamptz().notNull(),
    createdAt: timestampNow(),
  },
  (t) => [index().on(t.orgId, t.expiresAt)],
);
