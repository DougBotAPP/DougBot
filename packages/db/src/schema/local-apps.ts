import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents";
import { users } from "./auth";
import { artifacts } from "./storage";
import { organizations } from "./tenancy";

/**
 * Installable Mini-Apps (docs/adr/doug-0133-mini-apps.md, adapted from OpenMausBot, Apache-2.0):
 * agent-made HTML blocks and pages kept per workspace with version snapshots, removable starters, and
 * isolated per-user app state. Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`), outside the
 * numbered migrations.
 */

export interface LocalAppManifestRow {
  description?: string;
  uses?: string[];
}

export const localApps = pgTable(
  "local_apps",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    name: text("name").notNull(),
    icon: text("icon"),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    channelId: uuid("channel_id"),
    threadId: uuid("thread_id"),
    artifactId: uuid("artifact_id").references(() => artifacts.id, { onDelete: "set null" }),
    ownerUserId: text("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    sample: boolean("sample").notNull().default(false),
    pinnedRev: integer("pinned_rev"),
    manifest: jsonb("manifest").$type<LocalAppManifestRow>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    index("local_apps_org_updated_idx").on(t.orgId, t.updatedAt),
    uniqueIndex("local_apps_org_artifact_uniq").on(t.orgId, t.artifactId).where(sql`${t.artifactId} IS NOT NULL`),
    index("local_apps_org_artifact_idx").on(t.orgId, t.artifactId),
  ],
);

export const localAppVersions = pgTable(
  "local_app_versions",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    rev: integer("rev").notNull(),
    html: text("html").notNull(),
    htmlSha256: text("html_sha256"),
    manifest: jsonb("manifest").notNull().default({}),
    securityReport: jsonb("security_report"),
    sourceVersion: integer("source_version"),
    uses: jsonb("uses").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.appId, t.rev] }),
    foreignKey({
      columns: [t.orgId, t.appId],
      foreignColumns: [localApps.orgId, localApps.id],
    }).onDelete("cascade"),
  ],
);

export const localAppRemovedStarters = pgTable(
  "local_app_removed_starters",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    starterId: text("starter_id").notNull(),
    removedAt: timestamp("removed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.starterId] })],
);

export const localAppStates = pgTable(
  "local_app_states",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.appId, t.userId, t.key] }),
    foreignKey({
      columns: [t.orgId, t.appId],
      foreignColumns: [localApps.orgId, localApps.id],
    }).onDelete("cascade"),
  ],
);

export const instanceAppSlugs = pgTable("instance_app_slugs", {
  slug: text("slug").primaryKey(),
  orgId: uuid("org_id").references(() => organizations.id, { onDelete: "set null" }),
  appId: text("app_id"),
  status: text("status").$type<"active" | "retired">().notNull().default("active"),
  claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
  retiredAt: timestamp("retired_at", { withTimezone: true }),
});
export const localAppSites = pgTable(
  "local_app_sites",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    slug: text("slug"),
    visibility: text("visibility").$type<"private" | "workspace" | "invited" | "public">().notNull().default("private"),
    authPolicy: text("auth_policy").$type<"optional" | "required">().notNull().default("optional"),
    allowAnonInbox: boolean("allow_anon_inbox").notNull().default(false),
    searchable: boolean("searchable").notNull().default(false),
    currentReleaseId: uuid("current_release_id"),
    accessEpoch: integer("access_epoch").notNull().default(1),
    wakeups: jsonb("wakeups").$type<number[]>().notNull().default([]),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.appId] }),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [localApps.orgId, localApps.id] }).onDelete("cascade"),
    uniqueIndex("local_app_sites_slug_uniq").on(t.slug).where(sql`${t.slug} is not null`),
  ],
);

export const localAppReleases = pgTable(
  "local_app_releases",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    id: uuid("id").notNull(),
    n: integer("n").notNull(),
    rev: integer("rev").notNull(),
    htmlSha256: text("html_sha256").notNull(),
    manifest: jsonb("manifest").notNull(),
    scan: jsonb("scan").notNull(),
    scannerVersion: integer("scanner_version").notNull(),
    publishedByUserId: text("published_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.appId, t.n] }),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [localApps.orgId, localApps.id] }).onDelete("cascade"),
    foreignKey({
      columns: [t.orgId, t.appId, t.rev],
      foreignColumns: [localAppVersions.orgId, localAppVersions.appId, localAppVersions.rev],
    }),
    uniqueIndex("local_app_releases_id_uniq").on(t.id),
  ],
);

export const localAppCollections = pgTable(
  "local_app_collections",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    env: text("env").$type<"draft" | "live">().notNull(),
    name: text("name").notNull(),
    preset: text("preset").$type<"personal" | "shared" | "published" | "inbox" | "team">().notNull(),
    fields: jsonb("fields")
      .$type<Record<string, "string" | "number" | "boolean" | "date" | "json">>()
      .notNull()
      .default({}),
    approvedWriteFields: jsonb("approved_write_fields").$type<string[]>().notNull().default([]),
    recordsCount: integer("records_count").notNull().default(0),
    bytesUsed: integer("bytes_used").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.appId, t.env, t.name] }),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [localApps.orgId, localApps.id] }).onDelete("cascade"),
  ],
);

export const localAppRecords = pgTable(
  "local_app_records",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    id: uuid("id").notNull(),
    env: text("env").$type<"draft" | "live">().notNull(),
    collection: text("collection").notNull(),
    ownerRef: text("owner_ref"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by"),
    updatedBy: text("updated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [localApps.orgId, localApps.id] }).onDelete("cascade"),
    foreignKey({
      columns: [t.orgId, t.appId, t.env, t.collection],
      foreignColumns: [
        localAppCollections.orgId,
        localAppCollections.appId,
        localAppCollections.env,
        localAppCollections.name,
      ],
    }).onDelete("cascade"),
    index("local_app_records_page_idx").on(t.orgId, t.appId, t.env, t.collection, t.createdAt.desc(), t.id.desc()),
    index("local_app_records_owner_page_idx").on(
      t.orgId,
      t.appId,
      t.env,
      t.collection,
      t.ownerRef,
      t.createdAt.desc(),
      t.id.desc(),
    ),
  ],
);

export const localAppAccess = pgTable(
  "local_app_access",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    subjectType: text("subject_type").$type<"user" | "role" | "channel">().notNull(),
    subjectId: text("subject_id").notNull(),
    role: text("role").$type<"use">().notNull().default("use"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.appId, t.subjectType, t.subjectId] }),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [localApps.orgId, localApps.id] }).onDelete("cascade"),
  ],
);

export const localAppUsers = pgTable(
  "local_app_users",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    id: uuid("id").notNull(),
    kind: text("kind").$type<"member" | "external">().notNull(),
    memberUserId: text("member_user_id").references(() => users.id, { onDelete: "cascade" }),
    email: text("email"),
    name: text("name"),
    role: text("role").$type<"user" | "admin">().notNull().default("user"),
    blockedAt: timestamp("blocked_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [localApps.orgId, localApps.id] }).onDelete("cascade"),
    uniqueIndex("local_app_users_member_user_id_uniq")
      .on(t.orgId, t.appId, t.memberUserId)
      .where(sql`${t.memberUserId} is not null`),
    uniqueIndex("local_app_users_email_uniq").on(t.orgId, t.appId, t.email).where(sql`${t.email} is not null`),
  ],
);

export const localAppSessions = pgTable(
  "local_app_sessions",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    id: uuid("id").notNull(),
    appUserId: uuid("app_user_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    accessEpoch: integer("access_epoch").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [localApps.orgId, localApps.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.appUserId], foreignColumns: [localAppUsers.orgId, localAppUsers.id] }).onDelete(
      "cascade",
    ),
    uniqueIndex("local_app_sessions_token_hash_uniq").on(t.tokenHash),
    index("local_app_sessions_app_created_idx").on(t.orgId, t.appId, t.createdAt).where(sql`${t.revokedAt} is null`),
  ],
);

export const localAppInvites = pgTable(
  "local_app_invites",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    id: uuid("id").notNull(),
    email: text("email"),
    domain: text("domain"),
    tokenHash: text("token_hash"),
    invitedByUserId: text("invited_by_user_id").references(() => users.id, { onDelete: "set null" }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [localApps.orgId, localApps.id] }).onDelete("cascade"),
    uniqueIndex("local_app_invites_token_hash_uniq").on(t.tokenHash).where(sql`${t.tokenHash} is not null`),
    index("local_app_invites_app_created_idx").on(t.orgId, t.appId, t.createdAt),
  ],
);

export const localAppBindings = pgTable(
  "local_app_bindings",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    id: uuid("id").notNull(),
    triggerKind: text("trigger_kind").$type<"record_created" | "agent_trigger">().notNull(),
    collection: text("collection"),
    actionName: text("action_name"),
    routineId: uuid("routine_id"),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    enabled: boolean("enabled").notNull().default(true),
    lastTriggeredAt: timestamp("last_triggered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [localApps.orgId, localApps.id] }).onDelete("cascade"),
    index("local_app_bindings_trigger_kind_idx").on(t.orgId, t.appId, t.triggerKind),
  ],
);

export const localAppErrors = pgTable(
  "local_app_errors",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    id: uuid("id").notNull(),
    releaseN: integer("release_n"),
    rev: integer("rev").notNull(),
    fingerprint: text("fingerprint").notNull(),
    message: text("message").notNull(),
    stack: text("stack"),
    occurrences: integer("occurrences").notNull().default(1),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [localApps.orgId, localApps.id] }).onDelete("cascade"),
    uniqueIndex("local_app_errors_fingerprint_uniq").on(t.orgId, t.appId, t.rev, t.fingerprint),
  ],
);
