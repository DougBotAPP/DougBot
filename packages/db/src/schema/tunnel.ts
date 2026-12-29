import { sql } from "drizzle-orm";
import { boolean, check, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { timestampNow, timestamptz } from "./columns";

export const tunnelRelayInstallations = pgTable("tunnel_relay_installations", {
  id: uuid().primaryKey(),
  secretHash: text().notNull(),
  alias: text().unique(),
  createdAt: timestampNow(),
  reservedAt: timestamptz(),
  suspendedAt: timestamptz(),
  tunnelId: uuid(),
  lastConnectedAt: timestamptz(),
  checkedAt: timestamptz(),
  busyUntil: timestamptz(),
  deleting: boolean().notNull().default(false),
});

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
