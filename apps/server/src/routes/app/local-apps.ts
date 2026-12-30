import { connectorOAuthApps } from "@dougbot/config";
import { and, desc, eq, gt, isNull, schema } from "@dougbot/db";
import {
  type AppDbAggregateInput,
  type AppDbFilter,
  type AppManifestV1,
  type AppPrincipal,
  aggregateAppRecords,
  appHtmlHash,
  checkSlugAvailability,
  composioConnectorsOf,
  connectOverHttp,
  createAppBinding,
  createAppInvite,
  createAppRecord,
  deleteAppRecord,
  getAppRecord,
  getLocalApp,
  getLocalAppDocument,
  LOCAL_APP_NAME_MAX,
  listAppBindings,
  listAppCollections,
  listAppErrors,
  listAppRecords,
  listAppReleases,
  listAppUsers,
  listLocalApps,
  NotFoundError,
  publishAppRelease,
  recordAppError,
  removeLocalApp,
  requireAppPublisher,
  requirePermission,
  requireRoutineManager,
  restoreStarterLocalApp,
  revokeAppSession,
  rollbackAppRelease,
  runLocalAppRpc,
  saveLocalApp,
  scanApp,
  setAppSitePaused,
  unpublishApp,
  updateAppAccess,
  updateAppRecord,
  updateLocalApp,
  ValidationError,
  validateAppManifest,
  versionManifest,
  withComposio,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiError } from "../../http/errors";
import {
  type AppDeps,
  body,
  errors,
  json,
  OrgParams,
  objectBody,
  organizationRoutes,
  pathUuid,
  returns,
  scalar,
} from "./context";

/**
 * Installable Mini-Apps & Hosted DougBot Apps routes (docs/adr/doug-0133-mini-apps.md,
 * adapted from OpenMausBot Apache-2.0).
 */
const tags = ["LocalApps"];
const localAppsOff = <C extends Context>(c: C) =>
  apiError(c, 404, "local_apps.off", "Mini-apps are disabled on this server");

const { localAppAccess, localAppBindings, localAppInvites, localAppSessions, localAppSites, localAppVersions } = schema;

const AppParams = OrgParams.extend({
  appId: z
    .string()
    .regex(/^la_[A-Za-z0-9_-]{16}$/)
    .openapi({ param: { name: "appId", in: "path" } }),
});

const AppSessionParams = AppParams.extend({
  sessionId: pathUuid("sessionId"),
});

const PreviewDbParams = AppParams.extend({
  op: z.enum(["list", "get", "create", "update", "delete", "aggregate"]).openapi({ param: { name: "op", in: "path" } }),
});

const AppVisibilitySchema = z.enum(["private", "workspace", "invited", "public"]);
const AppAuthPolicySchema = z.enum(["optional", "required"]);
const AppEnvironmentSchema = z.enum(["draft", "live"]);
const AppPresetSchema = z.enum(["personal", "shared", "published", "inbox", "team"]);
const AppFieldTypeSchema = z.enum(["string", "number", "boolean", "date", "json"]);

const AppCollectionManifestSchema = z.object({
  name: scalar.text,
  preset: AppPresetSchema,
  fields: z.record(scalar.text, AppFieldTypeSchema),
  approvedWriteFields: z.array(scalar.text).optional(),
});

const AppManifestSchema = z.object({
  version: z.literal(1),
  description: scalar.optionalText,
  libs: z.array(z.enum(["three", "chart"])).optional(),
  uses: z.array(scalar.text).optional(),
  collections: z.array(AppCollectionManifestSchema).optional(),
  actions: z
    .array(
      z.object({
        name: scalar.text,
        label: scalar.optionalText,
        collection: scalar.optionalText,
      }),
    )
    .optional(),
});

const AppScanFindingSchema = z.object({
  code: scalar.text,
  severity: z.enum(["block", "warn"]),
  message: scalar.text,
  line: scalar.optionalInteger,
  excerpt: scalar.optionalText,
});

const AppScanReportSchema = z.object({
  scannerVersion: scalar.integer,
  ok: scalar.boolean,
  blocked: scalar.boolean,
  findings: z.array(AppScanFindingSchema),
  htmlSha256: scalar.text,
  scannedAt: scalar.text,
});

const AppReleaseSchema = z.object({
  id: scalar.text,
  appId: scalar.text,
  n: scalar.integer,
  rev: scalar.integer,
  htmlSha256: scalar.text,
  manifest: AppManifestSchema,
  scan: AppScanReportSchema,
  scannerVersion: scalar.integer,
  publishedByUserId: scalar.nullableText,
  createdAt: scalar.text,
});

const AppSiteSchema = z.object({
  appId: scalar.text,
  slug: scalar.nullableText,
  visibility: AppVisibilitySchema,
  authPolicy: AppAuthPolicySchema,
  allowAnonInbox: scalar.boolean,
  searchable: scalar.boolean,
  currentReleaseId: scalar.nullableText,
  currentRelease: AppReleaseSchema.nullable(),
  accessEpoch: scalar.integer,
  publishedAt: scalar.nullableText,
  pausedAt: scalar.nullableText,
  suspendedAt: scalar.nullableText,
  createdAt: scalar.text,
  updatedAt: scalar.text,
});

const LocalAppVersionSummarySchema = z.object({
  rev: scalar.integer,
  sourceVersion: scalar.nullableInteger,
  uses: z.array(scalar.text),
  createdAt: scalar.text,
});

const LocalAppSchema = z.object({
  id: scalar.text,
  name: scalar.text,
  icon: scalar.nullableText,
  sample: scalar.boolean,
  artifactId: scalar.nullableText,
  channelId: scalar.nullableText,
  threadId: scalar.nullableText,
  agentId: scalar.nullableText,
  agentName: scalar.nullableText,
  ownerUserId: scalar.nullableText,
  latestRev: scalar.integer,
  activeRev: scalar.integer,
  pinnedRev: scalar.nullableInteger,
  versions: z.array(LocalAppVersionSummarySchema),
  uses: z.array(scalar.text),
  chatExists: scalar.boolean,
  sourceExists: scalar.boolean,
  canChange: scalar.boolean,
  canPublish: scalar.boolean,
  site: AppSiteSchema.nullable(),
  createdAt: scalar.text,
  updatedAt: scalar.text,
});

const LocalAppDocumentSchema = z.object({
  app: LocalAppSchema,
  rev: scalar.integer,
  html: scalar.text,
  manifest: AppManifestSchema,
  securityReport: AppScanReportSchema.nullable(),
  uses: z.array(scalar.text),
  can: z.object({
    state: scalar.boolean,
    connectors: scalar.boolean,
  }),
});

const AppCollectionViewSchema = AppCollectionManifestSchema.extend({
  appId: scalar.text,
  env: AppEnvironmentSchema,
  approvedWriteFields: z.array(scalar.text),
  recordsCount: scalar.integer,
  bytesUsed: scalar.integer,
  createdAt: scalar.text,
  updatedAt: scalar.text,
});

const AppAccessEntrySchema = z.object({
  subjectType: z.enum(["user", "role", "channel"]),
  subjectId: z.string().min(1),
  role: z.literal("use").optional(),
});

const AppUserSchema = z.object({
  id: scalar.text,
  appId: scalar.text,
  kind: z.enum(["member", "external"]),
  memberUserId: scalar.nullableText,
  email: scalar.nullableText,
  name: scalar.nullableText,
  role: z.enum(["user", "admin"]),
  blockedAt: scalar.nullableText,
  lastSeenAt: scalar.nullableText,
  createdAt: scalar.text,
});

const AppInviteSchema = z.object({
  id: scalar.text,
  appId: scalar.text,
  email: scalar.nullableText,
  domain: scalar.nullableText,
  invitedByUserId: scalar.nullableText,
  acceptedAt: scalar.nullableText,
  revokedAt: scalar.nullableText,
  expiresAt: scalar.nullableText,
  createdAt: scalar.text,
});

const AppSessionSummarySchema = z.object({
  id: scalar.text,
  appUserId: scalar.text,
  expiresAt: scalar.text,
  createdAt: scalar.text,
});

const AppErrorSchema = z.object({
  id: scalar.text,
  appId: scalar.text,
  releaseN: scalar.nullableInteger,
  rev: scalar.integer,
  fingerprint: scalar.text,
  message: scalar.text,
  stack: scalar.nullableText,
  occurrences: scalar.integer,
  firstSeenAt: scalar.text,
  lastSeenAt: scalar.text,
});

const AppBindingSchema = z.object({
  id: scalar.text,
  appId: scalar.text,
  triggerKind: z.enum(["record_created", "agent_trigger"]),
  collection: scalar.nullableText,
  actionName: scalar.nullableText,
  routineId: scalar.nullableText,
  agentId: scalar.nullableText,
  enabled: scalar.boolean,
  lastTriggeredAt: scalar.nullableText,
  createdAt: scalar.text,
  updatedAt: scalar.text,
});

const AppDbFilterSchema = z.object({
  field: scalar.text,
  op: z.enum(["eq", "neq", "lt", "lte", "gt", "gte", "in"]),
  value: z.unknown(),
});

const RpcResponseSchema = z.union([
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.object({ code: scalar.text, message: scalar.text }) }),
]);

function rpcStatusForCode(code: string): 400 | 403 | 404 | 409 | 429 {
  switch (code) {
    case "rate_limited":
      return 429;
    case "not_found":
      return 404;
    case "not_connected":
      return 409;
    case "forbidden":
    case "tool_not_declared":
    case "tool_unavailable":
    case "agent_denied":
    case "engagement_required":
    case "sensitive_tool_refused":
      return 403;
    default:
      return 400;
  }
}

export function localAppRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);

  const localAppsDeps = () => ({
    db: deps.db,
    pubsub: deps.adapters.pubsub,
    artifacts: deps.extras?.artifacts,
  });

  workspace.get(
    "/local-apps",
    {
      summary: "List installable Mini-Apps visible in this workspace",
      responses: returns.object({ apps: z.array(LocalAppSchema) }),
    },
    async (c, { orgId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const apps = await listLocalApps(localAppsDeps(), actorId, orgId);
      return c.json({ apps }, 200);
    },
  );

  workspace.get(
    "/local-apps/slug-check",
    {
      summary: "Check availability of a hosted app slug",
      query: z.object({
        slug: z.string().max(80),
        appId: z
          .string()
          .regex(/^la_[A-Za-z0-9_-]{16}$/)
          .optional(),
      }),
      responses: returns.object({
        slug: scalar.text,
        available: scalar.boolean,
        reason: z.enum(["invalid", "taken"]).nullable(),
      }),
    },
    async (c, { orgId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { slug, appId } = c.req.valid("query");
      await requirePermission(deps.db, actorId, orgId, "read");
      const out = await checkSlugAvailability(deps.db, slug, orgId, appId);
      return c.json(out, 200);
    },
  );

  workspace.post(
    "/local-apps",
    {
      summary: "Save an HTML artifact or Live Block as a workspace Mini-App",
      body: objectBody({
        artifactId: scalar.uuid,
        name: z.string().min(1).max(LOCAL_APP_NAME_MAX).optional(),
        manifest: AppManifestSchema.optional(),
      }),
      responses: {
        200: json(z.object({ app: LocalAppSchema, created: z.literal(false) }), "Already saved"),
        201: json(z.object({ app: LocalAppSchema, created: z.literal(true) }), "Saved"),
        ...errors,
      },
    },
    async (c, { orgId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const input = c.req.valid("json");
      const result = await saveLocalApp(localAppsDeps(), actorId, orgId, input);
      if (result.created) return c.json({ app: result.app, created: true as const }, 201);
      return c.json({ app: result.app, created: false as const }, 200);
    },
  );

  workspace.get(
    "/local-apps/{appId}",
    {
      summary: "Get one Mini-App",
      params: AppParams,
      responses: returns.object({ app: LocalAppSchema }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const item = await getLocalApp(localAppsDeps(), actorId, orgId, appId);
      return c.json({ app: item }, 200);
    },
  );

  workspace.patch(
    "/local-apps/{appId}",
    {
      summary: "Rename or pin/unpin a Mini-App version",
      params: AppParams,
      body: objectBody({
        name: z.string().min(1).max(LOCAL_APP_NAME_MAX).optional(),
        pinnedRev: z.number().int().min(1).nullable().optional(),
      }),
      responses: returns.object({ app: LocalAppSchema }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const item = await updateLocalApp(localAppsDeps(), actorId, orgId, appId, c.req.valid("json"));
      return c.json({ app: item }, 200);
    },
  );

  workspace.delete(
    "/local-apps/{appId}",
    {
      summary: "Remove a Mini-App",
      params: AppParams,
      responses: returns.object({ removed: z.literal(true) }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const out = await removeLocalApp(localAppsDeps(), actorId, orgId, appId);
      return c.json(out, 200);
    },
  );

  workspace.post(
    "/local-apps/{appId}/restore",
    {
      summary: "Restore a removed starter sample Mini-App",
      params: AppParams,
      responses: returns.object({ app: LocalAppSchema }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const restored = await restoreStarterLocalApp(localAppsDeps(), actorId, orgId, appId);
      return c.json({ app: restored }, 200);
    },
  );

  workspace.get(
    "/local-apps/{appId}/document",
    {
      summary: "Load isolated HTML document and capabilities for a Mini-App",
      params: AppParams,
      query: z.object({ rev: z.coerce.number().int().min(1).optional() }),
      responses: returns.object({ document: LocalAppDocumentSchema }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { rev } = c.req.valid("query");
      const document = await getLocalAppDocument(localAppsDeps(), actorId, orgId, appId, rev);
      c.header("Cache-Control", "private, no-store");
      return c.json({ document }, 200);
    },
  );

  workspace.post(
    "/local-apps/{appId}/scan",
    {
      summary: "Run security preflight scan on a Mini-App revision",
      params: AppParams,
      body: body(
        z
          .object({
            rev: z.number().int().min(1).optional(),
            visibility: AppVisibilitySchema.optional(),
            manifest: AppManifestSchema.optional(),
          })
          .optional(),
      ),
      responses: returns.object({ report: AppScanReportSchema, rev: scalar.integer }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const input = c.req.valid("json") ?? {};
      const appRow = await requireAppPublisher(localAppsDeps(), actorId, orgId, appId);
      const targetRev = input.rev ?? appRow.pinnedRev;
      const [ver] = await deps.db
        .select()
        .from(localAppVersions)
        .where(
          and(
            eq(localAppVersions.orgId, orgId),
            eq(localAppVersions.appId, appId),
            targetRev == null ? undefined : eq(localAppVersions.rev, targetRev),
          ),
        )
        .orderBy(desc(localAppVersions.rev))
        .limit(1);
      if (!ver) throw new NotFoundError("Version not found", "local_app.version_not_found");
      const [site] = await deps.db
        .select({ visibility: localAppSites.visibility })
        .from(localAppSites)
        .where(and(eq(localAppSites.orgId, orgId), eq(localAppSites.appId, appId)));
      const base = versionManifest(ver.manifest, ver.uses);
      const manifest = validateAppManifest(
        input.manifest ? { ...input.manifest, uses: input.manifest.uses ?? base.uses } : base,
      );
      const report = scanApp(
        ver.html,
        manifest,
        input.visibility ?? site?.visibility ?? "private",
        new Date().toISOString(),
      );
      return c.json({ report, rev: ver.rev }, 200);
    },
  );

  workspace.post(
    "/local-apps/{appId}/publish",
    {
      summary: "Publish a scanned Mini-App revision as a live hosted release",
      params: AppParams,
      body: objectBody({
        rev: z.number().int().min(1),
        htmlSha256: z.string().regex(/^[0-9a-f]{64}$/i),
        slug: z.string().min(1).max(80).optional(),
        visibility: AppVisibilitySchema.optional(),
        authPolicy: AppAuthPolicySchema.optional(),
        allowAnonInbox: scalar.optionalBoolean,
        searchable: scalar.optionalBoolean,
        manifest: AppManifestSchema.optional(),
        acknowledgeWarnings: scalar.optionalBoolean,
      }),
      responses: returns.object({ release: AppReleaseSchema, app: LocalAppSchema }),
    },
    async (c, { orgId, appId }, userId) => {
      if (!deps.config.LOCAL_APPS || !deps.config.APPS_HOSTING) return localAppsOff(c);
      const input = c.req.valid("json");
      await requireAppPublisher(localAppsDeps(), userId, orgId, appId);
      const [ver] = await deps.db
        .select({ rev: localAppVersions.rev, html: localAppVersions.html, htmlSha256: localAppVersions.htmlSha256 })
        .from(localAppVersions)
        .where(
          and(
            eq(localAppVersions.orgId, orgId),
            eq(localAppVersions.appId, appId),
            eq(localAppVersions.rev, input.rev),
          ),
        );
      if (!ver) throw new NotFoundError("Version not found", "local_app.version_not_found");
      const actualSha = ver.htmlSha256 ?? appHtmlHash(ver.html);
      if (actualSha.toLowerCase() !== input.htmlSha256.toLowerCase()) {
        return apiError(c, 409, "local_app.hash_mismatch", "App revision HTML does not match scanned htmlSha256");
      }
      const release = await publishAppRelease(localAppsDeps(), userId, orgId, appId, {
        rev: input.rev,
        htmlSha256: input.htmlSha256,
        slug: input.slug,
        visibility: input.visibility,
        authPolicy: input.authPolicy,
        allowAnonInbox: input.allowAnonInbox,
        searchable: input.searchable,
        manifest: input.manifest as AppManifestV1 | undefined,
        acknowledgeWarnings: input.acknowledgeWarnings,
      });
      const updatedApp = await getLocalApp(localAppsDeps(), userId, orgId, appId);
      return c.json({ release, app: updatedApp }, 200);
    },
  );

  workspace.post(
    "/local-apps/{appId}/unpublish",
    {
      summary: "Take a published Mini-App offline",
      params: AppParams,
      responses: returns.object({ unpublished: z.literal(true) }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      await unpublishApp(localAppsDeps(), actorId, orgId, appId);
      return c.json({ unpublished: true as const }, 200);
    },
  );

  workspace.post(
    "/local-apps/{appId}/rollback",
    {
      summary: "Roll back a published Mini-App to an earlier release",
      params: AppParams,
      body: objectBody({
        releaseN: z.number().int().min(1),
        acknowledgeWarnings: scalar.optionalBoolean,
      }),
      responses: returns.object({ release: AppReleaseSchema }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS || !deps.config.APPS_HOSTING) return localAppsOff(c);
      const { releaseN, acknowledgeWarnings } = c.req.valid("json");
      const release = await rollbackAppRelease(
        localAppsDeps(),
        actorId,
        orgId,
        appId,
        releaseN,
        acknowledgeWarnings ?? false,
      );
      return c.json({ release }, 200);
    },
  );

  workspace.get(
    "/local-apps/{appId}/releases",
    {
      summary: "List release history for a Mini-App",
      params: AppParams,
      responses: returns.object({ releases: z.array(AppReleaseSchema) }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const releases = await listAppReleases(localAppsDeps(), actorId, orgId, appId);
      return c.json({ releases }, 200);
    },
  );

  workspace.get(
    "/local-apps/{appId}/access",
    {
      summary: "List fine-grained workspace access entries for a Mini-App",
      params: AppParams,
      responses: returns.object({ entries: z.array(AppAccessEntrySchema) }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      await requireAppPublisher(localAppsDeps(), actorId, orgId, appId);
      const rows = await deps.db
        .select({
          subjectType: localAppAccess.subjectType,
          subjectId: localAppAccess.subjectId,
          role: localAppAccess.role,
        })
        .from(localAppAccess)
        .where(and(eq(localAppAccess.orgId, orgId), eq(localAppAccess.appId, appId)));
      return c.json({ entries: rows }, 200);
    },
  );

  workspace.patch(
    "/local-apps/{appId}/access",
    {
      summary: "Replace fine-grained workspace access entries for a Mini-App",
      params: AppParams,
      body: objectBody({ entries: z.array(AppAccessEntrySchema).max(200) }),
      responses: returns.object({ site: AppSiteSchema.nullable() }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { entries } = c.req.valid("json");
      const site = await updateAppAccess(localAppsDeps(), actorId, orgId, appId, entries);
      return c.json({ site }, 200);
    },
  );

  workspace.patch(
    "/local-apps/{appId}/pause",
    {
      summary: "Pause or resume a published Mini-App site",
      params: AppParams,
      body: objectBody({ paused: scalar.boolean }),
      responses: returns.object({ site: AppSiteSchema.nullable() }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { paused } = c.req.valid("json");
      const site = await setAppSitePaused(localAppsDeps(), actorId, orgId, appId, paused);
      return c.json({ site }, 200);
    },
  );

  workspace.get(
    "/local-apps/{appId}/collections",
    {
      summary: "List declared database collections for a Mini-App",
      params: AppParams,
      query: z.object({ env: AppEnvironmentSchema.optional() }),
      responses: returns.object({ collections: z.array(AppCollectionViewSchema) }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { env } = c.req.valid("query");
      const collections = await listAppCollections(localAppsDeps(), actorId, orgId, appId, env);
      return c.json({ collections }, 200);
    },
  );

  workspace.post(
    "/local-apps/{appId}/preview/db/{op}",
    {
      summary: "Run a database operation against a Mini-App's draft preview or inspector",
      params: PreviewDbParams,
      body: objectBody({
        collection: z.string().min(1).max(64),
        env: AppEnvironmentSchema.optional(),
        id: scalar.optionalText,
        data: z.record(scalar.text, z.unknown()).optional(),
        ifVersion: z.number().int().min(1).optional(),
        filters: z.array(AppDbFilterSchema).optional(),
        sort: z
          .object({
            field: scalar.text,
            direction: z.enum(["asc", "desc"]).optional(),
          })
          .optional(),
        cursor: z.string().nullable().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        aggregate: z
          .object({
            op: z.enum(["count", "sum", "avg", "min", "max"]),
            field: scalar.optionalText,
            groupBy: scalar.optionalText,
            filters: z.array(AppDbFilterSchema).optional(),
          })
          .optional(),
      }),
      responses: returns.object({ ok: z.literal(true), result: z.unknown() }),
    },
    async (c, { orgId, appId, op }) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const input = c.req.valid("json");
      const user = c.get("user");
      const env = input.env ?? "draft";
      const appView = await getLocalApp(localAppsDeps(), user.id, orgId, appId);
      if (env === "live") {
        await requireAppPublisher(localAppsDeps(), user.id, orgId, appId);
      }
      const principal: AppPrincipal = {
        kind: "member",
        appUserId: user.id,
        memberUserId: user.id,
        email: user.email,
        name: user.name,
        role: appView.canPublish ? "admin" : "user",
        team: true,
      };
      const recordCtx = { orgId, appId, env, collection: input.collection, principal };
      let result: unknown;
      switch (op) {
        case "list":
          result = await listAppRecords(localAppsDeps(), recordCtx, {
            filters: input.filters as AppDbFilter[] | undefined,
            sort: input.sort,
            cursor: input.cursor,
            limit: input.limit,
          });
          break;
        case "get":
          if (!input.id) throw new ValidationError("id is required", "local_app.invalid_record");
          result = await getAppRecord(localAppsDeps(), recordCtx, input.id);
          break;
        case "create":
          if (!input.data) throw new ValidationError("data is required", "local_app.invalid_record");
          result = await createAppRecord(localAppsDeps(), recordCtx, input.data);
          break;
        case "update":
          if (!input.id || !input.data || input.ifVersion === undefined) {
            throw new ValidationError("id, data, and ifVersion are required", "local_app.invalid_record");
          }
          result = await updateAppRecord(localAppsDeps(), recordCtx, input.id, input.data, input.ifVersion);
          break;
        case "delete":
          if (!input.id) throw new ValidationError("id is required", "local_app.invalid_record");
          result = await deleteAppRecord(localAppsDeps(), recordCtx, input.id, input.ifVersion);
          break;
        case "aggregate":
          if (!input.aggregate) throw new ValidationError("aggregate spec is required", "local_app.invalid_record");
          result = await aggregateAppRecords(localAppsDeps(), recordCtx, {
            ...(input.aggregate as AppDbAggregateInput),
            filters: (input.aggregate.filters ?? input.filters) as AppDbFilter[] | undefined,
          });
          break;
      }
      return c.json({ ok: true as const, result }, 200);
    },
  );

  workspace.get(
    "/local-apps/{appId}/users",
    {
      summary: "List app users, pending invites, and active sessions for a Mini-App",
      params: AppParams,
      responses: returns.object({
        users: z.array(AppUserSchema),
        invites: z.array(AppInviteSchema),
        sessions: z.array(AppSessionSummarySchema),
      }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const users = await listAppUsers(localAppsDeps(), actorId, orgId, appId);
      const [inviteRows, sessionRows] = await Promise.all([
        deps.db
          .select()
          .from(localAppInvites)
          .where(and(eq(localAppInvites.orgId, orgId), eq(localAppInvites.appId, appId)))
          .orderBy(desc(localAppInvites.createdAt))
          .limit(200),
        deps.db
          .select({
            id: localAppSessions.id,
            appUserId: localAppSessions.appUserId,
            expiresAt: localAppSessions.expiresAt,
            createdAt: localAppSessions.createdAt,
          })
          .from(localAppSessions)
          .innerJoin(
            localAppSites,
            and(
              eq(localAppSites.orgId, localAppSessions.orgId),
              eq(localAppSites.appId, localAppSessions.appId),
              eq(localAppSites.accessEpoch, localAppSessions.accessEpoch),
            ),
          )
          .where(
            and(
              eq(localAppSessions.orgId, orgId),
              eq(localAppSessions.appId, appId),
              isNull(localAppSessions.revokedAt),
              gt(localAppSessions.expiresAt, new Date()),
            ),
          )
          .orderBy(desc(localAppSessions.createdAt))
          .limit(200),
      ]);
      return c.json(
        {
          users,
          invites: inviteRows.map(({ orgId: _, tokenHash: _hash, ...inv }) => ({
            ...inv,
            acceptedAt: inv.acceptedAt?.toISOString() ?? null,
            revokedAt: inv.revokedAt?.toISOString() ?? null,
            expiresAt: inv.expiresAt?.toISOString() ?? null,
            createdAt: inv.createdAt.toISOString(),
          })),
          sessions: sessionRows.map((s) => ({
            id: s.id,
            appUserId: s.appUserId,
            expiresAt: s.expiresAt.toISOString(),
            createdAt: s.createdAt.toISOString(),
          })),
        },
        200,
      );
    },
  );

  workspace.post(
    "/local-apps/{appId}/invites",
    {
      summary: "Invite an external email or domain to a Mini-App",
      params: AppParams,
      body: objectBody({
        email: z.string().max(254).optional(),
        domain: z.string().max(253).optional(),
      }),
      responses: returns.created(z.object({ invite: AppInviteSchema, token: scalar.text })),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const out = await createAppInvite(localAppsDeps(), actorId, orgId, appId, c.req.valid("json"));
      return c.json(out, 201);
    },
  );

  workspace.delete(
    "/local-apps/{appId}/sessions/{sessionId}",
    {
      summary: "Revoke an active hosted app session",
      params: AppSessionParams,
      responses: returns.object({ revoked: scalar.boolean }),
    },
    async (c, { orgId, appId, sessionId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const out = await revokeAppSession(localAppsDeps(), actorId, orgId, appId, sessionId);
      return c.json(out, 200);
    },
  );

  workspace.get(
    "/local-apps/{appId}/errors",
    {
      summary: "List redacted runtime errors recorded for a Mini-App",
      params: AppParams,
      responses: returns.object({ errors: z.array(AppErrorSchema) }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const list = await listAppErrors(localAppsDeps(), actorId, orgId, appId);
      return c.json({ errors: list }, 200);
    },
  );

  workspace.post(
    "/local-apps/{appId}/errors",
    {
      summary: "Record a runtime error from workspace preview",
      params: AppParams,
      body: objectBody({
        rev: z.number().int().min(1).optional(),
        message: z.string().min(1).max(2048),
        stack: z.string().max(8192).nullable().optional(),
      }),
      responses: returns.object({ recorded: z.literal(true) }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const input = c.req.valid("json");
      const appView = await getLocalApp(localAppsDeps(), actorId, orgId, appId);
      await recordAppError(localAppsDeps(), orgId, appId, {
        rev: input.rev ?? appView.activeRev,
        message: input.message,
        stack: input.stack ?? null,
      });
      return c.json({ recorded: true as const }, 200);
    },
  );

  workspace.get(
    "/local-apps/{appId}/bindings",
    {
      summary: "List event-to-routine bindings for a Mini-App",
      params: AppParams,
      responses: returns.object({ bindings: z.array(AppBindingSchema) }),
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const bindings = await listAppBindings(localAppsDeps(), actorId, orgId, appId);
      return c.json({ bindings }, 200);
    },
  );

  workspace.put(
    "/local-apps/{appId}/bindings",
    {
      summary: "Create or toggle an event-to-routine binding for a Mini-App",
      params: AppParams,
      body: body(
        z.union([
          z.object({
            id: scalar.uuid,
            enabled: scalar.boolean,
          }),
          z.object({
            triggerKind: z.enum(["record_created", "agent_trigger"]),
            collection: z.string().max(64).optional(),
            actionName: z.string().max(64).optional(),
            routineId: scalar.uuid,
          }),
        ]),
      ),
      responses: returns.object({ binding: AppBindingSchema }),
    },
    async (c, { orgId, appId }, userId) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const input = c.req.valid("json");
      if ("id" in input) {
        await requireAppPublisher(localAppsDeps(), userId, orgId, appId);
        const bindingKey = and(
          eq(localAppBindings.orgId, orgId),
          eq(localAppBindings.appId, appId),
          eq(localAppBindings.id, input.id),
        );
        if (input.enabled) {
          const [binding] = await deps.db
            .select({ agentId: localAppBindings.agentId })
            .from(localAppBindings)
            .where(bindingKey);
          if (!binding?.agentId) throw new NotFoundError("Binding not found", "local_app.binding_not_found");
          await requireRoutineManager(deps.db, userId, orgId, binding.agentId);
        }
        const [updated] = await deps.db
          .update(localAppBindings)
          .set({ enabled: input.enabled, updatedAt: new Date() })
          .where(bindingKey)
          .returning();
        if (!updated) throw new NotFoundError("Binding not found", "local_app.binding_not_found");
        const { orgId: _, ...rest } = updated;
        return c.json(
          {
            binding: {
              ...rest,
              lastTriggeredAt: rest.lastTriggeredAt?.toISOString() ?? null,
              createdAt: rest.createdAt.toISOString(),
              updatedAt: rest.updatedAt.toISOString(),
            },
          },
          200,
        );
      }
      const binding = await createAppBinding(localAppsDeps(), userId, orgId, appId, input);
      return c.json({ binding }, 200);
    },
  );

  workspace.post(
    "/local-apps/{appId}/rpc",
    {
      summary: "Execute a server-gated RPC call from a Mini-App iframe",
      params: AppParams,
      body: objectBody({
        method: z.string().min(1).max(120),
        params: z.record(scalar.text, z.unknown()).optional(),
        engaged: scalar.optionalBoolean,
      }),
      responses: {
        200: json(RpcResponseSchema),
        400: json(RpcResponseSchema, "Invalid request"),
        401: errors[401],
        403: json(RpcResponseSchema, "Refused"),
        404: json(RpcResponseSchema, "Not found"),
        409: json(RpcResponseSchema, "Not connected"),
        429: json(RpcResponseSchema, "Rate limited"),
      },
    },
    async (c, { orgId, appId }, actorId) => {
      if (!deps.config.LOCAL_APPS) {
        return c.json(
          { ok: false as const, error: { code: "not_found", message: "Mini-apps are disabled on this server" } },
          404,
        );
      }
      const req = c.req.valid("json");
      const composio = composioConnectorsOf(deps.adapters.mail);
      const out = await runLocalAppRpc(
        {
          db: deps.db,
          keyWrappers: [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers],
          oauthApps: connectorOAuthApps(deps.config),
          publicUrl: deps.config.PUBLIC_URL,
          http: deps.extras?.http,
          resolveHost: deps.extras?.resolveHost,
          connect: withComposio(deps.extras?.mcpConnect ?? connectOverHttp, composio),
          composio,
          rateLimiter: deps.adapters.rateLimiter,
          artifacts: deps.extras?.artifacts,
          monthlyCaps: { x: deps.config.CONNECTOR_X_CALLS_PER_MONTH },
        },
        actorId,
        orgId,
        appId,
        req,
      );
      if (out.ok) return c.json(out, 200);
      return c.json(out, rpcStatusForCode(out.error.code));
    },
  );

  return app;
}
