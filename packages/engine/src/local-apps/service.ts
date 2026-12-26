import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { BlobStoreResolver, PubSub } from "@dougbot/adapters";
import { and, desc, type Executor, eq, inArray, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { listApps as listIntegrationApps } from "../apps/grants";
import { type ArtifactDeps, getArtifact } from "../artifacts";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { caches } from "../cache";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { publishListChanged } from "../events";
import { can, type Membership, requirePermission } from "../organizations";
import { channelReaderSql } from "../task-access";
import { syncAppCollections } from "./records";
import { appHtmlHash, validateAppManifest, versionManifest } from "./scan";
import { ensureStarterApps, isStarterAppId, STARTER_APPS } from "./starters";
import { extractArtifactPage } from "./sync";
import type {
  AppAccessEntry,
  AppCollectionView,
  AppEnvironment,
  AppInviteView,
  AppManifestV1,
  AppReleaseView,
  AppScanReport,
  AppSiteView,
  AppUserView,
} from "./types";
import {
  LOCAL_APP_HTML_MAX_BYTES,
  LOCAL_APP_ID,
  LOCAL_APPS_MAX,
  type LocalAppDocument,
  type LocalAppVersionSummary,
  type LocalAppView,
  normalizeLocalAppName,
} from "./types";

const { agents, artifacts, channelMembers, channels, localAppRemovedStarters, localApps, localAppVersions } = schema;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LocalAppsDeps {
  db: ArtifactDeps["db"];
  pubsub?: PubSub;
  artifacts?: ArtifactDeps;
}

type LocalAppRow = typeof localApps.$inferSelect;
const LOCAL_APP_ACCESS_COLS = {
  id: localApps.id,
  orgId: localApps.orgId,
  name: localApps.name,
  sample: localApps.sample,
  ownerUserId: localApps.ownerUserId,
  channelId: localApps.channelId,
  artifactId: localApps.artifactId,
  pinnedRev: localApps.pinnedRev,
  agentId: localApps.agentId,
};
type LocalAppAccessRow = Pick<
  LocalAppRow,
  "id" | "orgId" | "name" | "sample" | "ownerUserId" | "channelId" | "artifactId" | "pinnedRev" | "agentId"
>;
type VersionMetaRow = {
  appId: string;
  rev: number;
  sourceVersion: number | null;
  uses: string[];
  createdAt: Date;
};

/** Generates an OpenMausBot-compatible mini-app ID (`la_<16 base64url chars>`). */
export function newLocalAppId(): string {
  return `la_${randomBytes(12).toString("base64url")}`;
}

const UNCONFIGURED_BLOBS: BlobStoreResolver = {
  forOrg: async () => {
    throw new Error("Blob store not configured for local-apps");
  },
  forConfig: async () => {
    throw new Error("Blob store not configured for local-apps");
  },
};

function artifactDepsOf(deps: LocalAppsDeps): ArtifactDeps {
  return deps.artifacts ?? { db: deps.db, blobs: UNCONFIGURED_BLOBS, pubsub: deps.pubsub };
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function canChangeLocalApp(membership: Membership, userId: string, row: LocalAppAccessRow): boolean {
  if (can(membership, "administrator") || can(membership, "manage_channels") || can(membership, "manage_agents")) {
    return true;
  }
  if (row.sample) return can(membership, "post");
  return row.ownerUserId === userId;
}

interface VisibilityContext {
  userId: string;
  membership: Membership;
  channelsById: Map<string, { id: string; kind: string; visibility: string; archivedAt: Date | null }>;
  memberChannelIds: Set<string>;
  artifactsById: Map<string, { id: string; deletedAt: Date | null; share: string }>;
  specialChannelReadable: Map<string, boolean>;
}

function directlyVisible(row: LocalAppAccessRow, userId: string, membership: Membership) {
  return row.sample || row.ownerUserId === userId || can(membership, "administrator");
}

function canSeeRow(row: LocalAppAccessRow, ctx: VisibilityContext): boolean {
  if (directlyVisible(row, ctx.userId, ctx.membership)) return true;
  if (row.channelId) {
    const ch = ctx.channelsById.get(row.channelId);
    if (!ch || ch.archivedAt) return false;
    if (ch.kind === "channel" && ch.visibility === "public") return true;
    if (ctx.memberChannelIds.has(ch.id)) return true;
    if (ch.kind === "task" || ch.kind === "file") {
      return ctx.specialChannelReadable.get(ch.id) === true;
    }
    return false;
  }
  const art = row.artifactId ? ctx.artifactsById.get(row.artifactId) : undefined;
  return art?.share === "everyone";
}

async function buildVisibilityContext(
  deps: LocalAppsDeps,
  orgId: string,
  userId: string,
  membership: Membership,
  rows: LocalAppAccessRow[],
): Promise<VisibilityContext> {
  const channelIds = [...new Set(rows.flatMap((r) => (r.channelId ? [r.channelId] : [])))];
  const artifactIds = [...new Set(rows.flatMap((r) => (r.artifactId ? [r.artifactId] : [])))];

  const [channelRows, memberRows, artifactRows] = await Promise.all([
    channelIds.length > 0
      ? deps.db
          .select({
            id: channels.id,
            kind: channels.kind,
            visibility: channels.visibility,
            archivedAt: channels.archivedAt,
          })
          .from(channels)
          .where(and(eq(channels.orgId, orgId), inArray(channels.id, channelIds)))
      : Promise.resolve([]),
    channelIds.length > 0
      ? deps.db
          .select({ channelId: channelMembers.channelId })
          .from(channelMembers)
          .where(
            and(
              eq(channelMembers.orgId, orgId),
              eq(channelMembers.userId, userId),
              inArray(channelMembers.channelId, channelIds),
            ),
          )
      : Promise.resolve([]),
    artifactIds.length > 0
      ? deps.db
          .select({ id: artifacts.id, deletedAt: artifacts.deletedAt, share: artifacts.share })
          .from(artifacts)
          .where(and(eq(artifacts.orgId, orgId), inArray(artifacts.id, artifactIds)))
      : Promise.resolve([]),
  ]);

  const specialIds = channelRows.filter((c) => c.kind === "task" || c.kind === "file").map((c) => c.id);
  const specialChannelReadable = new Map<string, boolean>();
  for (const chId of specialIds) {
    const [res] = rowsOf<{ ok: boolean | string }>(
      await deps.db.execute(sql`select ${channelReaderSql(sql`${chId}::uuid`, sql`${userId}::text`)} as ok`),
    );
    specialChannelReadable.set(chId, res?.ok === true || String(res?.ok) === "t");
  }

  return {
    userId,
    membership,
    channelsById: new Map(channelRows.map((c) => [c.id, c])),
    memberChannelIds: new Set(memberRows.map((m) => m.channelId)),
    artifactsById: new Map(artifactRows.map((a) => [a.id, a])),
    specialChannelReadable,
  };
}

function toView(
  row: LocalAppRow,
  versions: VersionMetaRow[],
  agentNames: Map<string, string>,
  ctx: VisibilityContext,
): LocalAppView {
  const sorted = [...versions].sort((a, b) => b.rev - a.rev);
  const latestRev = sorted[0]?.rev ?? 1;
  const pinnedExists = row.pinnedRev !== null && sorted.some((v) => v.rev === row.pinnedRev);
  const activeRev = pinnedExists && row.pinnedRev !== null ? row.pinnedRev : latestRev;
  const activeVersion = sorted.find((v) => v.rev === activeRev) ?? sorted[0];
  const channel = row.channelId ? ctx.channelsById.get(row.channelId) : undefined;
  const artifact = row.artifactId ? ctx.artifactsById.get(row.artifactId) : undefined;
  const versionSummaries: LocalAppVersionSummary[] = sorted.map((v) => ({
    rev: v.rev,
    sourceVersion: v.sourceVersion,
    uses: Array.isArray(v.uses) ? v.uses : [],
    createdAt: v.createdAt.toISOString(),
  }));

  return {
    id: row.id,
    name: row.name,
    icon: row.icon ?? null,
    sample: row.sample,
    artifactId: row.artifactId ?? null,
    channelId: row.channelId ?? null,
    threadId: row.threadId ?? null,
    agentId: row.agentId ?? null,
    agentName: row.agentId ? (agentNames.get(row.agentId) ?? null) : null,
    ownerUserId: row.ownerUserId ?? null,
    latestRev,
    activeRev,
    pinnedRev: pinnedExists ? row.pinnedRev : null,
    versions: versionSummaries,
    uses: activeVersion?.uses ?? row.manifest?.uses ?? [],
    chatExists: Boolean(channel && !channel.archivedAt),
    sourceExists: Boolean(artifact && !artifact.deletedAt),
    site: null,
    canPublish: canPublishLocalApp(ctx.membership, ctx.userId, row),
    canChange: canChangeLocalApp(ctx.membership, ctx.userId, row),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function hydrateViews(
  deps: LocalAppsDeps,
  orgId: string,
  userId: string,
  membership: Membership,
  rows: LocalAppRow[],
): Promise<LocalAppView[]> {
  if (rows.length === 0) return [];
  const ctx = await buildVisibilityContext(deps, orgId, userId, membership, rows);
  const visible = rows.filter((r) => canSeeRow(r, ctx));
  if (visible.length === 0) return [];

  const appIds = visible.map((r) => r.id);
  const agentIds = [...new Set(visible.flatMap((r) => (r.agentId ? [r.agentId] : [])))];

  const [versionRows, agentRows, sites] = await Promise.all([
    deps.db
      .select({
        appId: localAppVersions.appId,
        rev: localAppVersions.rev,
        sourceVersion: localAppVersions.sourceVersion,
        uses: localAppVersions.uses,
        createdAt: localAppVersions.createdAt,
      })
      .from(localAppVersions)
      .where(and(eq(localAppVersions.orgId, orgId), inArray(localAppVersions.appId, appIds)))
      .orderBy(desc(localAppVersions.rev)),
    agentIds.length > 0
      ? deps.db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.orgId, orgId), inArray(agents.id, agentIds)))
      : Promise.resolve([]),
    readAppSites(deps.db, orgId, appIds),
  ]);

  const versionsByApp = new Map<string, VersionMetaRow[]>();
  for (const v of versionRows) {
    const list = versionsByApp.get(v.appId);
    if (list) list.push(v);
    else versionsByApp.set(v.appId, [v]);
  }
  const agentNames = new Map(agentRows.map((a) => [a.id, a.name]));

  return visible.map((row) => ({
    ...toView(row, versionsByApp.get(row.id) ?? [], agentNames, ctx),
    site: sites.get(row.id) ?? null,
  }));
}

function assertValidAppId(appId: string) {
  if (!LOCAL_APP_ID.test(appId)) {
    throw new NotFoundError("Mini-app not found", "local_app.not_found");
  }
}

/** Lists every Mini-App visible to `userId` in `orgId`, seeding starters on first visit. */
export async function listLocalApps(deps: LocalAppsDeps, userId: string, orgId: string): Promise<LocalAppView[]> {
  const membership = await requirePermission(deps.db, userId, orgId, "read");
  await ensureStarterApps(deps.db, orgId);
  const rows = await deps.db
    .select()
    .from(localApps)
    .where(eq(localApps.orgId, orgId))
    .orderBy(desc(localApps.updatedAt), desc(localApps.createdAt));
  return hydrateViews(deps, orgId, userId, membership, rows);
}

async function readAppRow(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  permission: "read" | "post",
) {
  const membership = await requirePermission(deps.db, userId, orgId, permission);
  assertValidAppId(appId);
  if (permission === "read" && isStarterAppId(appId)) {
    await ensureStarterApps(deps.db, orgId);
  }
  const [row] = await deps.db
    .select()
    .from(localApps)
    .where(and(eq(localApps.orgId, orgId), eq(localApps.id, appId)));
  if (!row) throw new NotFoundError("Mini-app not found", "local_app.not_found");
  return { membership, row };
}

async function readAppAccessRow(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  permission: "read" | "post",
) {
  const membership = await requirePermission(deps.db, userId, orgId, permission);
  assertValidAppId(appId);
  if (permission === "read" && isStarterAppId(appId)) {
    await ensureStarterApps(deps.db, orgId);
  }
  const [row] = await deps.db
    .select(LOCAL_APP_ACCESS_COLS)
    .from(localApps)
    .where(and(eq(localApps.orgId, orgId), eq(localApps.id, appId)));
  if (!row) throw new NotFoundError("Mini-app not found", "local_app.not_found");
  return { membership, row };
}

/** Permission-only callers do not need version history, manifest JSONB, author details or release metadata. */
export async function requireVisibleApp(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  permission: "read" | "post",
) {
  const { membership, row } = await readAppAccessRow(deps, userId, orgId, appId, permission);
  if (
    !directlyVisible(row, userId, membership) &&
    !canSeeRow(row, await buildVisibilityContext(deps, orgId, userId, membership, [row]))
  ) {
    throw new NotFoundError("Mini-app not found", "local_app.not_found");
  }
  return {
    membership,
    row,
    canChange: canChangeLocalApp(membership, userId, row),
    canPublish: canPublishLocalApp(membership, userId, row),
  };
}

/** Reads one Mini-App visible to `userId` in `orgId`. */
export async function getLocalApp(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
): Promise<LocalAppView> {
  const { membership, row } = await readAppRow(deps, userId, orgId, appId, "read");
  const views = await hydrateViews(deps, orgId, userId, membership, [row]);
  const view = views[0];
  if (!view) throw new NotFoundError("Mini-app not found", "local_app.not_found");
  return view;
}

/**
 * Saves an HTML artifact or HTML Live Block as a workspace Mini-App.
 * Idempotent per `(orgId, artifactId)`: returns the existing Mini-App if already saved.
 */
export async function saveLocalApp(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  input: { artifactId: string; name?: string; manifest?: AppManifestV1 },
): Promise<{ app: LocalAppView; created: boolean }> {
  await requirePermission(deps.db, userId, orgId, "post");
  if (!UUID.test(input.artifactId)) {
    throw new ValidationError("Invalid artifact id", "local_app.invalid_artifact");
  }
  const artifact = await getArtifact(artifactDepsOf(deps), { type: "person", userId }, orgId, input.artifactId);
  const extracted = extractArtifactPage(artifact.content);
  if (!extracted) {
    throw new ValidationError("Only HTML pages and HTML blocks can be saved as mini-apps", "local_app.not_html");
  }
  if (utf8Bytes(extracted.html) > LOCAL_APP_HTML_MAX_BYTES) {
    throw new ValidationError("Page HTML is too large for a mini-app", "local_app.too_large");
  }

  const { id, created } = await deps.db.transaction(async (tx) => {
    // Serialize the workspace quota and installation check. Lock the source against concurrent edits.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`local-apps:${orgId}`},0))`);
    const [source] = await tx
      .select({ version: artifacts.currentVersion })
      .from(artifacts)
      .where(and(eq(artifacts.orgId, orgId), eq(artifacts.id, artifact.id), isNull(artifacts.deletedAt)))
      .for("update");
    if (source?.version !== artifact.version)
      throw new ConflictError("The page changed. Reload and retry.", "version_conflict");
    const [existing] = await tx
      .select()
      .from(localApps)
      .where(and(eq(localApps.orgId, orgId), eq(localApps.artifactId, artifact.id)));
    if (existing) {
      return { id: existing.id, created: false };
    }

    const savedRows = await tx
      .select({ id: localApps.id })
      .from(localApps)
      .where(and(eq(localApps.orgId, orgId), eq(localApps.sample, false)));
    if (savedRows.length >= LOCAL_APPS_MAX) {
      throw new ConflictError(`Workspace limit of ${LOCAL_APPS_MAX} mini-apps reached`, "local_app.limit");
    }

    const normalizedName = normalizeLocalAppName(input.name ?? artifact.title) || "Mini-app";
    const id = newLocalAppId();
    const agentId = artifact.createdBy.type === "agent" ? artifact.createdBy.id : null;

    const manifest = validateAppManifest({
      ...input.manifest,
      version: input.manifest?.version ?? 1,
      uses: input.manifest?.uses ?? extracted.uses,
    });
    const uses = manifest.uses ?? [];
    await tx.insert(localApps).values({
      orgId,
      id,
      name: normalizedName,
      agentId,
      channelId: artifact.channelId,
      threadId: artifact.threadId,
      artifactId: artifact.id,
      ownerUserId: userId,
      sample: false,
      manifest,
    });
    await tx.insert(localAppVersions).values({
      orgId,
      appId: id,
      rev: 1,
      html: extracted.html,
      sourceVersion: artifact.version,
      uses,
      manifest,
      htmlSha256: appHtmlHash(extracted.html),
    });
    await syncAppCollections(tx, orgId, id, "draft", manifest);
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: "local_app.saved",
      target: { type: "local_app", id },
      details: { name: normalizedName, artifactId: artifact.id, agentId },
    });
    return { id, created: true };
  });
  if (created) await publishListChanged(deps.pubsub, orgId, "local_apps");
  const app = await getLocalApp(deps, userId, orgId, id);
  return { app, created };
}

/** Renames a Mini-App and/or pins or unpins its active revision. */
export async function updateLocalApp(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  input: { name?: string; pinnedRev?: number | null },
): Promise<LocalAppView> {
  const { canChange } = await requireVisibleApp(deps, userId, orgId, appId, "post");
  if (!canChange) {
    throw new ForbiddenError("Only an admin or the mini-app's creator can change it");
  }

  const patch: { name?: string; pinnedRev?: number | null; updatedAt: Date } = { updatedAt: new Date() };
  if (input.name !== undefined) {
    const clean = normalizeLocalAppName(input.name);
    if (!clean) throw new ValidationError("Mini-app name cannot be empty", "local_app.name_invalid");
    patch.name = clean;
  }
  await deps.db.transaction(async (tx) => {
    await tx
      .select({ id: localApps.id })
      .from(localApps)
      .where(and(eq(localApps.orgId, orgId), eq(localApps.id, appId)))
      .for("update");
    if (input.pinnedRev !== undefined) {
      if (input.pinnedRev !== null) {
        const [ver] = await tx
          .select({ rev: localAppVersions.rev })
          .from(localAppVersions)
          .where(
            and(
              eq(localAppVersions.orgId, orgId),
              eq(localAppVersions.appId, appId),
              eq(localAppVersions.rev, input.pinnedRev),
            ),
          );
        if (!ver) throw new ValidationError("Version not found for this mini-app", "local_app.version_not_found");
      }
      patch.pinnedRev = input.pinnedRev;
    }

    await tx
      .update(localApps)
      .set(patch)
      .where(and(eq(localApps.orgId, orgId), eq(localApps.id, appId)));
  });
  await publishListChanged(deps.pubsub, orgId, "local_apps");
  return getLocalApp(deps, userId, orgId, appId);
}

/** Removes a Mini-App. Starters removed in `orgId` are tombstoned so they are never re-seeded. */
export async function removeLocalApp(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
): Promise<{ removed: true }> {
  const { row, membership, canChange } = await requireVisibleApp(deps, userId, orgId, appId, "post");
  if (!canChange) {
    throw new ForbiddenError("Only an admin or the mini-app's creator can remove it");
  }

  await deps.db.transaction(async (tx) => {
    await tx
      .select({ id: localApps.id })
      .from(localApps)
      .where(and(eq(localApps.orgId, orgId), eq(localApps.id, appId)))
      .for("update");
    if (!canPublishLocalApp(membership, userId, row) && (await readAppSites(tx, orgId, [appId])).has(appId))
      throw new ForbiddenError();
    await tx.delete(localApps).where(and(eq(localApps.orgId, orgId), eq(localApps.id, appId)));
    if (row.sample || isStarterAppId(appId)) {
      await tx
        .insert(localAppRemovedStarters)
        .values({ orgId, starterId: appId })
        .onConflictDoNothing({ target: [localAppRemovedStarters.orgId, localAppRemovedStarters.starterId] });
    }
    await recordAudit(tx, {
      orgId,
      ...actingFor(userId),
      action: "local_app.removed",
      target: { type: "local_app", id: appId },
      details: { name: row.name, sample: row.sample },
    });
  });

  caches.localAppLiveRelease.delete(`${orgId}:${appId}`);
  await publishListChanged(deps.pubsub, orgId, "local_apps");
  return { removed: true };
}

/** Restores a previously dismissed starter sample Mini-App in `orgId`. */
export async function restoreStarterLocalApp(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  starterId: string,
): Promise<LocalAppView> {
  await requirePermission(deps.db, userId, orgId, "post");
  if (!STARTER_APPS.some((s) => s.id === starterId)) {
    throw new NotFoundError("Starter mini-app not found", "local_app.not_found");
  }
  await deps.db
    .delete(localAppRemovedStarters)
    .where(and(eq(localAppRemovedStarters.orgId, orgId), eq(localAppRemovedStarters.starterId, starterId)));
  await ensureStarterApps(deps.db, orgId);
  await publishListChanged(deps.pubsub, orgId, "local_apps");
  return getLocalApp(deps, userId, orgId, starterId);
}

/** Loads the isolated HTML document + capabilities for one Mini-App (pinned/latest or explicit `rev`). */
export async function getLocalAppDocument(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  rev?: number,
): Promise<LocalAppDocument> {
  const app = await getLocalApp(deps, userId, orgId, appId);
  const targetRev = rev ?? app.activeRev;
  const [ver] = await deps.db
    .select()
    .from(localAppVersions)
    .where(
      and(eq(localAppVersions.orgId, orgId), eq(localAppVersions.appId, appId), eq(localAppVersions.rev, targetRev)),
    );
  if (!ver) throw new NotFoundError("Mini-app version not found", "local_app.version_not_found");
  const uses = Array.isArray(ver.uses) ? ver.uses : [];
  const hasConnectors = !app.sample && uses.some((u) => u !== "state");
  const hasState = !app.sample && (uses.includes("state") || uses.length === 0);
  return {
    app,
    rev: ver.rev,
    html: ver.html,
    manifest: versionManifest(ver.manifest, uses),
    securityReport: ver.securityReport as AppScanReport | null,
    uses,
    can: {
      state: hasState,
      connectors: hasConnectors,
    },
  };
}

const {
  localAppSites: sites,
  localAppReleases: releases,
  localAppUsers: users,
  localAppSessions: sessions,
  localAppAccess: access,
  localAppInvites: invites,
  localAppCollections: collections,
} = schema;
/** The public barrel also serves the existing Settings → AI apps call, which takes a database. */
export function listApps(deps: LocalAppsDeps, userId: string, orgId: string): Promise<LocalAppView[]>;
export function listApps(...args: Parameters<typeof listIntegrationApps>): ReturnType<typeof listIntegrationApps>;
export function listApps(
  deps: LocalAppsDeps | LocalAppsDeps["db"],
  userId: string,
  orgId: string,
  options?: { all?: boolean },
) {
  return "select" in deps ? listIntegrationApps(deps, userId, orgId, options) : listLocalApps(deps, userId, orgId);
}

export function canPublishLocalApp(
  membership: Membership,
  userId: string,
  row: Pick<LocalAppRow, "ownerUserId" | "sample">,
) {
  return !row.sample && (row.ownerUserId === userId || can(membership, "administrator"));
}
export async function requireAppPublisher(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  lock = false,
) {
  const membership = await requirePermission(deps.db, userId, orgId, "read");
  const query = deps.db
    .select(LOCAL_APP_ACCESS_COLS)
    .from(localApps)
    .where(and(eq(localApps.orgId, orgId), eq(localApps.id, appId)));
  const [app] = await (lock ? query.for("update") : query);
  if (!app) throw new NotFoundError("App not found", "local_app.not_found");
  if (!canPublishLocalApp(membership, userId, app))
    throw new ForbiddenError("Only the app owner or an administrator can manage releases.");
  return app;
}
export function appReleaseView({ orgId: _, ...r }: typeof releases.$inferSelect): AppReleaseView {
  return {
    ...r,
    manifest: r.manifest as AppManifestV1,
    scan: r.scan as AppScanReport,
    createdAt: r.createdAt.toISOString(),
  };
}
async function readAppSites(db: Executor, orgId: string, appIds: string[]) {
  const rows = await db
    .select({ site: sites, release: releases })
    .from(sites)
    .leftJoin(
      releases,
      and(eq(sites.orgId, releases.orgId), eq(sites.appId, releases.appId), eq(sites.currentReleaseId, releases.id)),
    )
    .where(and(eq(sites.orgId, orgId), inArray(sites.appId, appIds)));
  const out = new Map<string, AppSiteView>();
  for (const {
    site: { orgId: _, wakeups: _history, ...s },
    release,
  } of rows) {
    out.set(s.appId, {
      ...s,
      currentRelease: release ? appReleaseView(release) : null,
      publishedAt: s.publishedAt?.toISOString() ?? null,
      pausedAt: s.pausedAt?.toISOString() ?? null,
      suspendedAt: s.suspendedAt?.toISOString() ?? null,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
    });
  }
  return out;
}
export async function getAppSite(deps: LocalAppsDeps, userId: string, orgId: string, appId: string) {
  return (await getLocalApp(deps, userId, orgId, appId)).site;
}
export async function listAppReleases(deps: LocalAppsDeps, userId: string, orgId: string, appId: string) {
  await requireAppPublisher(deps, userId, orgId, appId);
  const rows = await deps.db
    .select()
    .from(releases)
    .where(and(eq(releases.orgId, orgId), eq(releases.appId, appId)))
    .orderBy(desc(releases.n));
  return rows.map(appReleaseView);
}
export async function listAppCollections(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  env?: AppEnvironment,
): Promise<AppCollectionView[]> {
  await requireAppPublisher(deps, userId, orgId, appId);
  const rows = await deps.db
    .select()
    .from(collections)
    .where(and(eq(collections.orgId, orgId), eq(collections.appId, appId), env ? eq(collections.env, env) : undefined))
    .orderBy(collections.env, collections.name);
  return rows.map(({ orgId: _, ...c }) => ({
    ...c,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  }));
}
export async function setAppSitePaused(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  paused: boolean,
) {
  await deps.db.transaction(async (db) => {
    await requireAppPublisher({ db }, userId, orgId, appId, true);
    const [row] = await db
      .update(sites)
      .set({ pausedAt: paused ? new Date() : null, updatedAt: new Date(), accessEpoch: sql`${sites.accessEpoch}+1` })
      .where(and(eq(sites.orgId, orgId), eq(sites.appId, appId)))
      .returning();
    if (!row) throw new NotFoundError();
  });
  caches.localAppLiveRelease.delete(`${orgId}:${appId}`);
  await publishListChanged(deps.pubsub, orgId, "local_apps");
  return getAppSite(deps, userId, orgId, appId);
}
export async function updateAppAccess(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  entries: AppAccessEntry[],
) {
  if (!Array.isArray(entries) || entries.length > 200) throw new ValidationError("Invalid access list");
  await deps.db.transaction(async (db) => {
    await requireAppPublisher({ db }, userId, orgId, appId, true);
    const byType = (type: AppAccessEntry["subjectType"]) => [
      ...new Set(entries.filter((e) => e.subjectType === type).map((e) => e.subjectId)),
    ];
    const userIds = byType("user"),
      roleIds = byType("role"),
      channelIds = byType("channel");
    if (
      entries.some((e) => !["role", "channel", "user"].includes(e.subjectType)) ||
      [...roleIds, ...channelIds].some((id) => !UUID.test(id))
    )
      throw new ValidationError("Invalid access subject");
    const { organizationMembers: members, orgRoles: roles } = schema;
    const people = await db
      .select({ id: members.userId })
      .from(members)
      .where(and(eq(members.orgId, orgId), inArray(members.userId, userIds)));
    const groups = await db
      .select({ id: roles.id })
      .from(roles)
      .where(and(eq(roles.orgId, orgId), inArray(roles.id, roleIds)));
    const rooms = await db
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.orgId, orgId), inArray(channels.id, channelIds)));
    if (people.length !== userIds.length || groups.length !== roleIds.length || rooms.length !== channelIds.length)
      throw new ValidationError("Unknown access subject");
    await db.delete(access).where(and(eq(access.orgId, orgId), eq(access.appId, appId)));
    if (entries.length)
      await db
        .insert(access)
        .values(
          entries.map(({ subjectType, subjectId }) => ({ orgId, appId, subjectType, subjectId, createdBy: userId })),
        )
        .onConflictDoNothing();
    await db
      .insert(sites)
      .values({ orgId, appId })
      .onConflictDoUpdate({
        target: [sites.orgId, sites.appId],
        set: { accessEpoch: sql`${sites.accessEpoch}+1`, updatedAt: new Date() },
      });
  });
  caches.localAppLiveRelease.delete(`${orgId}:${appId}`);
  await publishListChanged(deps.pubsub, orgId, "local_apps");
  return getAppSite(deps, userId, orgId, appId);
}
export async function listAppUsers(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
): Promise<AppUserView[]> {
  await requireAppPublisher(deps, userId, orgId, appId);
  const rows = await deps.db
    .select()
    .from(users)
    .where(and(eq(users.orgId, orgId), eq(users.appId, appId)))
    .orderBy(desc(users.createdAt));
  return rows.map(({ orgId: _, ...r }) => ({
    ...r,
    blockedAt: r.blockedAt?.toISOString() ?? null,
    lastSeenAt: r.lastSeenAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}
export async function createAppInvite(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  input: { email?: string; domain?: string },
): Promise<{ invite: AppInviteView; token: string }> {
  await requireAppPublisher(deps, userId, orgId, appId);
  const email = input.email?.trim().toLowerCase() || null,
    domain = input.domain?.trim().toLowerCase() || null;
  if (
    Boolean(email) === Boolean(domain) ||
    (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) ||
    (domain && (domain.length > 253 || !/^([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/.test(domain)))
  )
    throw new ValidationError("Specify one email or domain.");
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + 7 * 86400000);
  const id = randomUUID(),
    createdAt = new Date();
  await deps.db.insert(invites).values({
    id,
    orgId,
    appId,
    email,
    domain,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    invitedByUserId: userId,
    expiresAt,
    createdAt,
  });
  return {
    token,
    invite: {
      id,
      appId,
      email,
      domain,
      invitedByUserId: userId,
      acceptedAt: null,
      revokedAt: null,
      expiresAt: expiresAt.toISOString(),
      createdAt: createdAt.toISOString(),
    },
  };
}
export async function revokeAppSession(
  deps: LocalAppsDeps,
  userId: string,
  orgId: string,
  appId: string,
  sessionId: string,
) {
  await requireAppPublisher(deps, userId, orgId, appId);
  const [row] = await deps.db
    .update(sessions)
    .set({ revokedAt: new Date() })
    .where(
      and(eq(sessions.orgId, orgId), eq(sessions.appId, appId), eq(sessions.id, sessionId), isNull(sessions.revokedAt)),
    )
    .returning({ id: sessions.id });
  return { revoked: !!row };
}
