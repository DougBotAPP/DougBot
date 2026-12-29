import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./auth";
import { cascadeUuid, timestampNow, timestamptz, uuidV7PrimaryKey } from "./columns";
import { connectorConnections } from "./connectors";
import { organizations } from "./tenancy";
import { routines } from "./work";

/**
 * A mailbox the organization connected for its agents (ADR 0038): Gmail or
 * Outlook through Composio (`via = composio`, the OAuth stays at Composio,
 * `external_account_id` is its connected account), or any IMAP/SMTP server
 * (`via = imap`, the app password is envelope-encrypted here and bound to
 * (org_id, id)). Agents get scopes on it in `agent_scopes` with
 * `connection_id = id` (`mail:read`, `mail:draft`, `mail:send`,
 * `mail:organize`, `mail:delete`).
 */
export const mailAccounts = pgTable(
  "mail_accounts",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    /** `gmail`, `outlook` or `imap`. */
    provider: text().notNull(),
    /** `composio` or `imap`. */
    via: text().notNull(),
    /** The mailbox address; for Composio, read from the account once it is active. Lowercase. */
    address: text().notNull().default(""),
    /** Shown to people ("Suporte", "Walter"). */
    label: text().notNull().default(""),
    /** `pending` (OAuth not finished), `active`, `needs_reconnect` (expired, revoked or wrong password). */
    status: text().notNull().default("pending"),
    lastError: text(),
    /** Composio: connected account id (`ca_…`). */
    externalAccountId: text(),
    /** Native Google Workspace (`via = google`): linked `connector_connections` row whose OAuth tokens sign calls. */
    connectorConnectionId: uuid().references(() => connectorConnections.id, { onDelete: "set null" }),
    /** IMAP: preset id (`icloud`, `locaweb`, `custom`…), hosts and login. */
    preset: text(),
    imapHost: text(),
    imapPort: integer(),
    smtpHost: text(),
    smtpPort: integer(),
    username: text(),
    /** IMAP: the app password, sealed. */
    secretCiphertext: text(),
    wrappedDataKey: text(),
    kekId: text(),
    /**
     * Actions turned off for this mailbox for every agent (the connect flow's
     * "O que faz"): `search`, `read`, `folders`, `draft`, `organize`, `send`,
     * `reply`, `forward`, `delete`.
     */
    offActions: text().array().notNull().default(sql`'{}'::text[]`),
    /**
     * Actions that ask a person every time in this mailbox, whatever the
     * agent's rules (`draft`, `organize`; sends and deletes always ask).
     */
    askActions: text().array().notNull().default(sql`'{}'::text[]`),
    /** IMAP: the server's name for the sent folder (SMTP doesn't keep a copy). */
    sentFolder: text(),
    /**
     * Other addresses this mailbox sends and receives as (iCloud custom
     * domains, Gmail "send as"), lowercase. A reply goes out from the one the
     * message arrived at.
     */
    aliases: text().array().notNull().default(sql`'{}'::text[]`),
    /** What new mail goes out from (`address` or one of `aliases`); null = `address`. */
    defaultFrom: text(),
    createdByUserId: text().references(() => users.id, { onDelete: "set null" }),
    /**
     * `via = agentmail`: the agent whose own mailbox this is (docs/adr/doug-0134-agent-mailbox.md); null for a
     * person's mailbox (`EXTRA_COLUMNS`).
     */
    agentId: uuid(),
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
    revokedAt: timestamptz(),
  },
  (t) => [
    index().on(t.orgId),
    uniqueIndex("mail_accounts_one_active_address")
      .on(t.orgId, t.address)
      .where(sql`${t.revokedAt} is null and ${t.address} <> ''`),
  ],
);

/**
 * What one agent may do with one mailbox beyond its scopes (checked per call
 * by the mail tools' `checkCall`). Empty arrays = no limit of that kind.
 * Sending asks a person every time unless `send_without_asking`, which only
 * counts with a non-empty `allowed_recipients`.
 */
export const mailAgentPolicies = pgTable(
  "mail_agent_policies",
  {
    orgId: uuid().notNull(),
    agentId: uuid().notNull(),
    accountId: cascadeUuid(() => mailAccounts.id),
    /** Folders it may read and move into (names as the server says them); empty = all. */
    folders: text().array().notNull().default(sql`'{}'::text[]`),
    /** It only reads mail from these addresses or `@domains`; empty = any sender. */
    senders: text().array().notNull().default(sql`'{}'::text[]`),
    /** It only reads mail from the last N days; null = no limit. */
    windowDays: integer(),
    /** It may only send to these addresses or `@domains`; empty = anyone (with approval). */
    allowedRecipients: text().array().notNull().default(sql`'{}'::text[]`),
    /** Sends per agent per mailbox per day (UTC), approved or not. */
    dailySendCap: integer().notNull().default(25),
    sendWithoutAsking: boolean().notNull().default(false),
    /**
     * The only address this agent sends from (the mailbox's or one of its
     * aliases); null = replies from the address the message arrived at, new
     * mail from the mailbox's `default_from`.
     */
    fromAddress: text(),
    updatedByUserId: text(),
    updatedAt: timestampNow(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.accountId] }), index().on(t.orgId)],
);

/** Every message an agent sent (counts the daily cap; audit). */
export const mailSends = pgTable(
  "mail_sends",
  {
    id: uuidV7PrimaryKey(),
    orgId: uuid().notNull(),
    agentId: uuid().notNull(),
    accountId: cascadeUuid(() => mailAccounts.id),
    runId: uuid(),
    /** `send`, `reply` or `forward`. */
    kind: text().notNull(),
    recipients: text().array().notNull(),
    subject: text().notNull().default(""),
    /** The provider's id of the sent message, when it gives one. */
    providerMessageId: text(),
    sentAt: timestampNow(),
  },
  (t) => [index().on(t.agentId, t.accountId, t.sentAt), index().on(t.orgId)],
);

/**
 * A routine woken by new mail (`routines.trigger_type = 'event'`,
 * `event = 'email.received'`): which mailbox and folder, the filter, and the
 * provider-side state. Composio: a trigger whose id is `external_trigger_id`
 * (the filter is pushed to Gmail as a search). IMAP: polled; `last_uid` and
 * `uid_validity` say where the last check stopped.
 */
export const mailWatches = pgTable(
  "mail_watches",
  {
    id: uuidV7PrimaryKey(),
    orgId: uuid().notNull(),
    routineId: cascadeUuid(() => routines.id),
    accountId: cascadeUuid(() => mailAccounts.id),
    folder: text().notNull().default("INBOX"),
    /** `{ from?: string[], subject?: string, text?: string }` (from: addresses or `@domains`). */
    filter: jsonb().$type<{ from?: string[]; subject?: string; text?: string }>().notNull().default({}),
    externalTriggerId: text(),
    lastUid: bigint({ mode: "number" }),
    uidValidity: bigint({ mode: "number" }),
    /** Gmail API `historyId` cursor (`via = google`, `EXTRA_COLUMNS`). */
    cursor: text(),
    /** Gmail `users.watch` expiration (`EXTRA_COLUMNS`). */
    pushExpiresAt: timestamptz(),
    lastCheckedAt: timestamptz(),
    /** `active`, `needs_reconnect` or `error`. */
    status: text().notNull().default("active"),
    lastError: text(),
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  (t) => [unique().on(t.routineId), index().on(t.accountId), index().on(t.orgId)],
);

/** Messages already handed to a watch's routine: a webhook retried or a poll overlapping never runs it twice. */
export const mailSeen = pgTable(
  "mail_seen",
  {
    orgId: uuid().notNull(),
    watchId: cascadeUuid(() => mailWatches.id),
    /** The provider's message id (Gmail/Graph id, or `uidValidity:uid` on IMAP). */
    messageKey: text().notNull(),
    seenAt: timestampNow(),
  },
  (t) => [primaryKey({ columns: [t.watchId, t.messageKey] }), index().on(t.orgId), index().on(t.seenAt)],
);

/**
 * A message of an agent's own mailbox (`mail_accounts.via = agentmail`, docs/adr/doug-0134-agent-mailbox.md): what the
 * Email Worker handed over, read once into these columns; the raw source is a blob (`raw_key`) for attachments.
 * `folder`: `inbox`, `sent`, `drafts`, `archive` or `trash`. Made at boot (`EXTRA_COLUMNS`).
 */
export const agentMailMessages = pgTable(
  "agent_mail_messages",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    accountId: cascadeUuid(() => mailAccounts.id),
    /** The Worker's delivery id (received) or ours (sent): a retried delivery is kept once. */
    deliveryId: text().notNull(),
    folder: text().notNull().default("inbox"),
    fromAddress: text(),
    fromName: text(),
    /** `[{ name?, address }]`. */
    to: jsonb().$type<{ name?: string; address: string }[]>().notNull().default([]),
    cc: jsonb().$type<{ name?: string; address: string }[]>().notNull().default([]),
    replyTo: jsonb().$type<{ name?: string; address: string }[]>().notNull().default([]),
    subject: text().notNull().default(""),
    /** The message's own date. */
    sentAt: timestamptz().notNull(),
    text: text().notNull().default(""),
    snippet: text().notNull().default(""),
    messageIdHeader: text(),
    references: text().array().notNull().default(sql`'{}'::text[]`),
    /** `[{ index, filename, contentType, size }]`. */
    attachments: jsonb()
      .$type<{ index: number; filename: string; contentType: string; size: number }[]>()
      .notNull()
      .default([]),
    /** The raw source in the platform's blob store; null for what we sent. */
    rawKey: text(),
    size: integer().notNull().default(0),
    unread: boolean().notNull().default(true),
    flagged: boolean().notNull().default(false),
    receivedAt: timestampNow(),
  },
  (t) => [
    uniqueIndex("agent_mail_messages_delivery").on(t.accountId, t.deliveryId),
    index("agent_mail_messages_box").on(t.accountId, t.folder, t.receivedAt),
    index().on(t.orgId),
  ],
);

/**
 * DougBot's mail relay (docs/adr/doug-0134-agent-mailbox.md, addendum 2026-12-11). On the server that runs it
 * (`AGENT_MAIL_RELAY_SERVE`, dougbot.app, with its own `AGENT_MAIL_DOMAIN`): the installations that give their agents
 * addresses at its domain, the workspace parts and addresses each one holds (so no two installations, nor one of the
 * relay's own workspaces, ever share one), and the messages waiting for an installation to take them. On every other
 * server: what this installation got from the relay. None of these is a tenant's: an installation's workspace is
 * `remote_org_id`, a workspace of another server, never `org_id`. Created by `EXTRA_COLUMNS`.
 */

/** An installation registered at the mail relay: an id and a secret, of which only the SHA-256 is kept. */
export const agentMailRelayInstallations = pgTable("agent_mail_relay_installations", {
  id: uuidV7PrimaryKey(),
  /** SHA-256 (hex) of the installation's secret. */
  secretHash: text().notNull().unique(),
  /** Its `PUBLIC_URL`, as it last said. */
  publicUrl: text(),
  version: text(),
  createdAt: timestampNow(),
  /** Last time it called the relay (moved at most once a minute). */
  lastSeenAt: timestampNow(),
  /** Set by the relay's operator: its requests are refused from then on and mail to its addresses bounces. */
  blockedAt: timestamptz(),
});

/** A workspace part (`acme` in `rosa.acme@…`) an installation holds for one of its workspaces. */
export const agentMailRelayWorkspaces = pgTable(
  "agent_mail_relay_workspaces",
  {
    id: uuidV7PrimaryKey(),
    installationId: cascadeUuid(() => agentMailRelayInstallations.id),
    /** The workspace's id on the installation. */
    remoteOrgId: text().notNull(),
    workspacePart: text().notNull().unique(),
    createdAt: timestampNow(),
  },
  (t) => [unique("agent_mail_relay_workspaces_org").on(t.installationId, t.remoteOrgId)],
);

/** An address an installation holds; `revokedAt` set when it let it go, and it is free again. */
export const agentMailRelayAddresses = pgTable(
  "agent_mail_relay_addresses",
  {
    id: uuidV7PrimaryKey(),
    installationId: cascadeUuid(() => agentMailRelayInstallations.id),
    remoteOrgId: text().notNull(),
    /** Lowercase. */
    address: text().notNull(),
    createdAt: timestampNow(),
    revokedAt: timestamptz(),
  },
  (t) => [
    uniqueIndex("agent_mail_relay_addresses_active").on(t.address).where(sql`${t.revokedAt} is null`),
    index("agent_mail_relay_addresses_installation").on(t.installationId, t.revokedAt),
  ],
);

/** A message the Email Worker handed over for an installation's address, waiting until the installation takes it. */
export const agentMailRelayInbox = pgTable(
  "agent_mail_relay_inbox",
  {
    id: uuidV7PrimaryKey(),
    installationId: cascadeUuid(() => agentMailRelayInstallations.id),
    address: text().notNull(),
    /** The Worker's delivery id: a retried delivery is kept once. */
    deliveryId: text().notNull(),
    /** The envelope sender, as the Worker said it. */
    fromAddress: text(),
    /** The raw message in the relay's blob store. */
    rawKey: text().notNull(),
    size: integer().notNull(),
    receivedAt: timestampNow(),
    /** When the installation said it had it: the row and its blob go at the next purge. */
    ackedAt: timestamptz(),
    /** Never taken by then: dropped. */
    expiresAt: timestamptz().notNull(),
  },
  (t) => [
    unique("agent_mail_relay_inbox_delivery").on(t.installationId, t.address, t.deliveryId),
    index("agent_mail_relay_inbox_pending").on(t.installationId, t.receivedAt).where(sql`${t.ackedAt} is null`),
    index("agent_mail_relay_inbox_expires").on(t.expiresAt),
  ],
);

/** This installation's identity at DougBot's mail relay (one row), the secret sealed with the installation's key. */
export const instanceAgentMailRelay = pgTable(
  "instance_agent_mail_relay",
  {
    id: integer().primaryKey().default(1),
    /** The relay these credentials are for: another one means registering again. */
    relayUrl: text().notNull(),
    instanceId: text().notNull(),
    secret: text().notNull(),
    /** What the relay last said: the domain addresses are at, and whether it sends mail. */
    domain: text().notNull(),
    sends: boolean().notNull().default(false),
    updatedAt: timestampNow(),
  },
  (t) => [check("instance_agent_mail_relay_one_row", sql`${t.id} = 1`)],
);
