import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth";
import { channels } from "./chat";
import { cascadeUuid, timestampNow, timestamptz, uuidV7PrimaryKey } from "./columns";
import { organizations } from "./tenancy";

/**
 * Integration apps (ADR 0251): a program a workspace's admin connects (a support bot relaying an external chat,
 * a form, a monitor) that posts in chosen channels as itself, never as a person, with its own token on the public API
 * and `/mcp`. Its messages are `author_type = 'app'` with `meta.app` set by the server.
 */
export const integrationApps = pgTable(
  "integration_apps",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    name: text().notNull(),
    /** One of `ROLE_COLORS`: its avatar is its initial on this color. */
    color: text().notNull().default("graphite"),
    /** sha256 of its token (`agi_…`, shown once). Null: revoked, the app can't call until a new token is made. */
    tokenHash: text().unique(),
    /** The token's last four characters, to tell which one is in use. */
    tokenHint: text(),
    tokenCreatedAt: timestamptz(),
    /** Where agents' replies in its channels are POSTed (Standard Webhooks signature). Null: it polls. */
    webhookUrl: text(),
    /** The signing secret (`whsec_…`), sealed with the workspace's key. */
    webhookSecretCiphertext: text(),
    webhookWrappedDataKey: text(),
    webhookKekId: text(),
    /** The last delivery's outcome, for the settings page. */
    webhookLastAt: timestamptz(),
    webhookLastError: text(),
    createdByUserId: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
    /** Bumped at most once a minute. */
    lastUsedAt: timestamptz(),
  },
  (t) => [index().on(t.orgId), check("integration_apps_name", sql`char_length(${t.name}) between 1 and 64`)],
);

/** The channels an app reads (agents' replies come back to it) and, with `can_post`, posts in. */
export const integrationAppChannels = pgTable(
  "integration_app_channels",
  {
    orgId: cascadeUuid(() => organizations.id),
    appId: cascadeUuid(() => integrationApps.id),
    channelId: uuid().notNull(),
    canPost: boolean().notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.channelId] }),
    foreignKey({ columns: [t.orgId, t.channelId], foreignColumns: [channels.orgId, channels.id] }).onDelete("cascade"),
    // An agent's message looks up the apps that read its channel (the webhook's outbox row).
    index().on(t.channelId),
  ],
);
