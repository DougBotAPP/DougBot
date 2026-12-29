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
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./auth";
import { cascadeText, cascadeUuid, timestampNow, timestamptz, uuidV7PrimaryKey } from "./columns";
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
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    ownerUserId: cascadeText(() => users.id),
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
    permissionAt: timestamptz(),
    /** A widened revision waiting for "Allow"; the active spec stays until then. */
    pendingSpec: jsonb().$type<HomeWidgetSpecRow>(),
    pendingManifest: jsonb().$type<HomeWidgetManifestRow>(),
    pendingPrompt: text(),
    pendingNote: text(),
    example: boolean().notNull().default(false),
    createdByUserId: text().references(() => users.id, { onDelete: "set null" }),
    createdByRunId: uuid(),
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  (t) => [
    index("home_widgets_org_owner_idx").on(t.orgId, t.ownerUserId, t.createdAt),
    index("home_widgets_org_updated_idx").on(t.orgId, t.updatedAt),
  ],
);

export const homeWidgetVersions = pgTable(
  "home_widget_versions",
  {
    orgId: cascadeUuid(() => organizations.id),
    widgetId: cascadeUuid(() => homeWidgets.id),
    rev: integer().notNull(),
    spec: jsonb().$type<HomeWidgetSpecRow>().notNull(),
    prompt: text().notNull().default(""),
    manifest: jsonb().$type<HomeWidgetManifestRow>().notNull().default({ uses: [], ai: false, actions: [] }),
    note: text().notNull().default(""),
    createdByUserId: text(),
    createdByRunId: uuid(),
    createdAt: timestampNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.widgetId, t.rev] }),
    index("home_widget_versions_widget_idx").on(t.widgetId, t.rev),
  ],
);

export const homeWidgetUpdates = pgTable(
  "home_widget_updates",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    widgetId: cascadeUuid(() => homeWidgets.id),
    status: text().notNull().default("ok"),
    summary: text().notNull().default(""),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    alert: jsonb().$type<Record<string, unknown> | null>(),
    failureCode: text(),
    costNanoUsd: bigint({ mode: "number" }).notNull().default(0),
    tokens: integer().notNull().default(0),
    createdAt: timestampNow(),
  },
  (t) => [index("home_widget_updates_widget_idx").on(t.widgetId, t.createdAt)],
);

export const homeWidgetState = pgTable("home_widget_state", {
  orgId: cascadeUuid(() => organizations.id),
  widgetId: uuid()
    .primaryKey()
    .references(() => homeWidgets.id, { onDelete: "cascade" }),
  values: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  stateRev: bigint({ mode: "number" }).notNull().default(0),
  updatedAt: timestampNow(),
  updatedByInstallId: uuid(),
});

export const homeWidgetStateOps = pgTable(
  "home_widget_state_ops",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    widgetId: cascadeUuid(() => homeWidgets.id),
    actorKey: text().notNull(),
    opId: text().notNull(),
    ops: jsonb().$type<unknown[]>().notNull().default([]),
    receivedAt: timestampNow(),
  },
  (t) => [
    uniqueIndex("home_widget_state_ops_unique").on(t.orgId, t.widgetId, t.actorKey, t.opId),
    index("home_widget_state_ops_widget_idx").on(t.orgId, t.widgetId, t.receivedAt),
  ],
);

export const homeWidgetInstalls = pgTable(
  "home_widget_installs",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    widgetId: cascadeUuid(() => homeWidgets.id),
    userId: cascadeText(() => users.id),
    deviceId: text().notNull(),
    platform: text().notNull().default("web"),
    appVersion: text(),
    osVersion: text(),
    sizePref: text(),
    themePref: text(),
    tokenHash: text().notNull(),
    tokenHint: text().notNull().default(""),
    permissionRev: integer().notNull().default(0),
    lastSeenAt: timestamptz(),
    lastSnapshotAt: timestamptz(),
    removedAt: timestamptz(),
    revokedAt: timestamptz(),
    /** Deactivated on its device: keeps definition/state and pauses the routine when it was the last active one. */
    pausedAt: timestamptz(),
    createdAt: timestampNow(),
  },
  (t) => [
    uniqueIndex("home_widget_installs_token_hash").on(t.tokenHash),
    index("home_widget_installs_org_token_idx").on(t.orgId, t.tokenHash),
    index("home_widget_installs_widget_idx").on(t.orgId, t.widgetId),
  ],
);

export const homeWidgetRequests = pgTable(
  "home_widget_requests",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    widgetId: cascadeUuid(() => homeWidgets.id),
    installId: uuid().references(() => homeWidgetInstalls.id, { onDelete: "set null" }),
    userId: text(),
    kind: text().notNull().default("ask"),
    actionKey: text(),
    questionHash: text(),
    requestHash: text(),
    status: text().notNull().default("done"),
    answer: text(),
    answerExpiresAt: timestamptz(),
    costNanoUsd: bigint({ mode: "number" }).notNull().default(0),
    tokens: integer().notNull().default(0),
    createdAt: timestampNow(),
  },
  (t) => [index("home_widget_requests_widget_idx").on(t.orgId, t.widgetId, t.kind, t.createdAt)],
);

export const homeWidgetRoutines = pgTable("home_widget_routines", {
  orgId: cascadeUuid(() => organizations.id),
  widgetId: uuid()
    .primaryKey()
    .references(() => homeWidgets.id, { onDelete: "cascade" }),
  schedule: text().notNull().default("hour"),
  nextRunAt: timestamptz(),
  pausedReason: text(),
  lastRunAt: timestamptz(),
  lastStatus: text(),
  lastFailureCode: text(),
  createdAt: timestampNow(),
  updatedAt: timestampNow(),
});
