import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const tunnelRelayInstallations = pgTable(
  "tunnel_relay_installations",
  {
    id: uuid().primaryKey(),
    secretHash: text().notNull(),
    alias: text().unique(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    reservedAt: timestamp({ withTimezone: true }),
    suspendedAt: timestamp({ withTimezone: true }),
    tunnelId: uuid(),
    lastConnectedAt: timestamp({ withTimezone: true }),
    checkedAt: timestamp({ withTimezone: true }),
    busyUntil: timestamp({ withTimezone: true }),
    deleting: boolean().notNull().default(false),
  },
  (t) => [index("tunnel_relay_installations_created_idx").on(t.createdAt)],
);

export const instanceTunnel = pgTable(
  "instance_tunnel",
  {
    id: integer().primaryKey().default(1),
    relayUrl: text().notNull(),
    instanceId: uuid().notNull(),
    secret: text().notNull(),
    publicUrl: text(),
    alias: text(),
    tunnelToken: text(),
    active: boolean().notNull().default(false),
    localFallback: boolean().notNull().default(true),
  },
  (table) => [check("instance_tunnel_one_row", sql`${table.id} = 1`)],
);
