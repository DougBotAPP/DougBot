import { bigint, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations } from "./tenancy";

/**
 * Site checks sent to the server's provider (docs/adr/doug-0221-captcha-on-chosen-sites.md), one per run. The month's
 * spending is the sum of `costNanoUsd`, so a row holds its price from before the provider is asked. Never a token, a
 * site key or a page's address: only the site. Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`).
 */
export const captchaTries = pgTable(
  "captcha_tries",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** No foreign keys: history. */
    agentId: uuid().notNull(),
    runId: uuid().notNull(),
    kind: text().$type<"turnstile" | "recaptcha_v2">().notNull(),
    site: text().notNull(),
    /** `held` until it ends; `unknown`: the provider may have charged, so the price stays held. */
    status: text().$type<"held" | "solved" | "failed" | "canceled" | "unknown">().notNull().default("held"),
    /** The most it may cost while held, then what it did cost. */
    costNanoUsd: bigint({ mode: "number" }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    uniqueIndex("captcha_tries_org_run").on(t.orgId, t.runId),
    index("captcha_tries_org_created").on(t.orgId, t.createdAt),
  ],
);
