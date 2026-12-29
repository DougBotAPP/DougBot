import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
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
import { users } from "./auth";
import { organizations } from "./tenancy";

/**
 * Douggy Widgets (docs/adr/doug-0191-douggy-widgets.md): private, owner-scoped home widgets with a declarative spec,
 * version history, synced state, installation tokens and short-lived answers. Tables are created idempotently at
 * boot by `EXTRA_COLUMNS` in `packages/db/src/client.ts`, outside the upstream migration journal.
 */

export type HomeWidgetSpecRow = Record<string, unknown>;
export type HomeWidgetManifestRow = {
  uses: Array<{ connectorId?: string; host?: string; scope?: "read" | "read_write" }>;
  ai: boolean;
  actions: string[];
};

export const homeWidgets = pgTable(
  "home_widgets",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ownerUserId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    agentId: uuid(),
    title: text().notNull(),
    prompt: text().notNull().default(""),
    spec: jsonb().$type<HomeWidgetSpecRow>().notNull(),
    specRev: integer().notNull().default(1),
    manifest: jsonb().$type<HomeWidgetManifestRow>().notNull().default({ uses: [], ai: false, actions: [] }),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    summary: text().notNull().default(""),
    sources: text().array().notNull().default(sql`'{}'::text[]`),
    status: text().notNull().default("ok"),
    failureCode: text(),
    failureDetail: text(),
    schedule: text().notNull().default("manual"),
    alertEnabled: boolean().notNull().default(false),
    alertCondition: text().notNull().default(""),
    alertUserId: text(),
    /** `none` | `pending` | `granted` | `refused` | `revoked`. */
    permission: text().notNull().default("none"),
    permissionRev: integer().notNull().default(0),
    permissionHash: text(),
    permissionAt: timestamp({ withTimezone: true }),
    /** A widened revision waiting for "Allow"; the active spec stays until then. */
    pendingSpec: jsonb().$type<HomeWidgetSpecRow>(),
    pendingManifest: jsonb().$type<HomeWidgetManifestRow>(),
    pendingPrompt: text(),
    pendingNote: text(),
    example: boolean().notNull().default(false),
    createdByUserId: text().references(() => users.id, { onDelete: "set null" }),
    createdByRunId: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("home_widgets_org_owner_idx").on(t.orgId, t.ownerUserId, t.createdAt),
    index("home_widgets_org_updated_idx").on(t.orgId, t.updatedAt),
  ],
);

export const homeWidgetVersions = pgTable(
  "home_widget_versions",
  {
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    widgetId: uuid()
      .notNull()
      .references(() => homeWidgets.id, { onDelete: "cascade" }),
    rev: integer().notNull(),
    spec: jsonb().$type<HomeWidgetSpecRow>().notNull(),
    prompt: text().notNull().default(""),
    manifest: jsonb().$type<HomeWidgetManifestRow>().notNull().default({ uses: [], ai: false, actions: [] }),
    note: text().notNull().default(""),
    createdByUserId: text(),
    createdByRunId: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.widgetId, t.rev] }),
    index("home_widget_versions_widget_idx").on(t.widgetId, t.rev),
  ],
);

export const homeWidgetUpdates = pgTable(
  "home_widget_updates",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    widgetId: uuid()
      .notNull()
      .references(() => homeWidgets.id, { onDelete: "cascade" }),
    status: text().notNull().default("ok"),
    summary: text().notNull().default(""),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    alert: jsonb().$type<Record<string, unknown> | null>(),
    failureCode: text(),
    costNanoUsd: bigint({ mode: "number" }).notNull().default(0),
    tokens: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("home_widget_updates_widget_idx").on(t.widgetId, t.createdAt)],
);

export const homeWidgetState = pgTable("home_widget_state", {
  orgId: uuid()
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  widgetId: uuid()
    .primaryKey()
    .references(() => homeWidgets.id, { onDelete: "cascade" }),
  values: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  stateRev: bigint({ mode: "number" }).notNull().default(0),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedByInstallId: uuid(),
});

export const homeWidgetStateOps = pgTable(
  "home_widget_state_ops",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    widgetId: uuid()
      .notNull()
      .references(() => homeWidgets.id, { onDelete: "cascade" }),
    actorKey: text().notNull(),
    opId: text().notNull(),
    ops: jsonb().$type<unknown[]>().notNull().default([]),
    receivedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("home_widget_state_ops_unique").on(t.orgId, t.widgetId, t.actorKey, t.opId),
    index("home_widget_state_ops_widget_idx").on(t.orgId, t.widgetId, t.receivedAt),
    index("home_widget_state_ops_widget_only_idx").on(t.widgetId),
  ],
);

export const homeWidgetInstalls = pgTable(
  "home_widget_installs",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    widgetId: uuid()
      .notNull()
      .references(() => homeWidgets.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deviceId: text().notNull(),
    platform: text().notNull().default("web"),
    appVersion: text(),
    osVersion: text(),
    sizePref: text(),
    themePref: text(),
    tokenHash: text().notNull(),
    tokenHint: text().notNull().default(""),
    permissionRev: integer().notNull().default(0),
    lastSeenAt: timestamp({ withTimezone: true }),
    lastSnapshotAt: timestamp({ withTimezone: true }),
    removedAt: timestamp({ withTimezone: true }),
    revokedAt: timestamp({ withTimezone: true }),
    /** Deactivated on its device: keeps definition/state and pauses the routine when it was the last active one. */
    pausedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("home_widget_installs_token_hash").on(t.tokenHash),
    index("home_widget_installs_org_token_idx").on(t.orgId, t.tokenHash),
    index("home_widget_installs_widget_idx").on(t.orgId, t.widgetId),
    index("home_widget_installs_widget_only_idx").on(t.widgetId, t.createdAt),
  ],
);

export const homeWidgetRequests = pgTable(
  "home_widget_requests",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    widgetId: uuid()
      .notNull()
      .references(() => homeWidgets.id, { onDelete: "cascade" }),
    installId: uuid().references(() => homeWidgetInstalls.id, { onDelete: "set null" }),
    userId: text(),
    kind: text().notNull().default("ask"),
    actionKey: text(),
    questionHash: text(),
    requestHash: text(),
    status: text().notNull().default("done"),
    answer: text(),
    answerExpiresAt: timestamp({ withTimezone: true }),
    costNanoUsd: bigint({ mode: "number" }).notNull().default(0),
    tokens: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("home_widget_requests_widget_idx").on(t.orgId, t.widgetId, t.kind, t.createdAt),
    index("home_widget_requests_widget_kind_created_idx").on(t.widgetId, t.kind, t.createdAt),
  ],
);

export const homeWidgetRoutines = pgTable("home_widget_routines", {
  orgId: uuid()
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  widgetId: uuid()
    .primaryKey()
    .references(() => homeWidgets.id, { onDelete: "cascade" }),
  schedule: text().notNull().default("hour"),
  nextRunAt: timestamp({ withTimezone: true }),
  pausedReason: text(),
  lastRunAt: timestamp({ withTimezone: true }),
  lastStatus: text(),
  lastFailureCode: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});
