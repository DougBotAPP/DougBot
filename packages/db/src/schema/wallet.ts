import { sql } from "drizzle-orm";
import { bigint, check, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Doug Wallet (docs/adr/doug-0135-doug-wallet.md §5, §6). On the server that runs the wallet relay
 * (`WALLET_RELAY_SERVE`, dougbot.app): the installations that reach the wallet through it. On every other server: what
 * this installation got from the relay. On a server that reaches the wallet service itself: the metered calls not yet
 * sent to it. None of these is a tenant's (a charge names its wallet, which is a workspace's id or a relayed key), so
 * no `org_id`. Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`), not by a numbered migration.
 */

/** An installation registered at the wallet relay: an id and a secret, of which only the SHA-256 is kept. */
export const walletRelayInstallations = pgTable("wallet_relay_installations", {
  id: uuid()
    .primaryKey()
    .$defaultFn(() => Bun.randomUUIDv7()),
  /** SHA-256 (hex) of the installation's secret. */
  secretHash: text().notNull().unique(),
  /** Its `PUBLIC_URL`, as it last said. */
  publicUrl: text(),
  version: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  /** Last time it called the relay (moved at most once a minute). */
  lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  /** Set by the relay's operator: its requests are refused (`blocked`) from then on. */
  blockedAt: timestamp({ withTimezone: true }),
});

/** This installation's identity at the wallet relay it uses (`WALLET_RELAY_URL`): one row, made on first use. */
export const instanceWalletRelay = pgTable(
  "instance_wallet_relay",
  {
    id: integer().primaryKey().default(1),
    /** The relay these credentials are for: another one means registering again. */
    relayUrl: text().notNull(),
    instanceId: text().notNull(),
    /** Its secret at the relay, sealed with the installation's key. */
    secret: text().notNull(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("instance_wallet_relay_one_row", sql`${t.id} = 1`)],
);

/**
 * One metered call to charge (§6): written beside the call's answer, summed per wallet and service by the workers'
 * tick into one charge whose idempotency key is `batch_id`, written on its rows before it is sent.
 */
export const walletCharges = pgTable(
  "wallet_charges",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    /** The wallet service's key: a workspace's uuid, or `relayWalletKey(…)` for an installation's workspace. */
    wallet: text().notNull(),
    /** A `WALLET_SERVICES` id. */
    service: text().notNull(),
    /** What the provider charged for it, in nano-USD. */
    costNanoUsd: bigint({ mode: "number" }).notNull(),
    calls: integer().notNull().default(1),
    /** The call's own key: a retry never charges twice. */
    key: text().notNull().unique(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** The batch it was sent in (the charge's idempotency key); set before the charge is sent. */
    batchId: uuid(),
    sentAt: timestamp({ withTimezone: true }),
    /** What its batch took, in credits (the batch's whole, on every row of it). */
    credits: integer(),
    /**
     * When the wallet service refused its batch for good (a 4xx other than 404, 408 or 429): the batch is parked, never
     * sent again and never counted as owed.
     */
    failedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index("wallet_charges_unsent_index").on(t.wallet, t.service).where(sql`${t.sentAt} IS NULL`)],
);
