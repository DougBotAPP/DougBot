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
import { createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { apiError } from "../../http/errors";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";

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
  sessionId: z.uuid().openapi({ param: { name: "sessionId", in: "path" } }),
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
  name: z.string(),
  preset: AppPresetSchema,
  fields: z.record(z.string(), AppFieldTypeSchema),
  approvedWriteFields: z.array(z.string()).optional(),
});

const AppManifestSchema = z.object({
  version: z.literal(1),
  description: z.string().optional(),
  libs: z.array(z.enum(["three", "chart"])).optional(),
  uses: z.array(z.string()).optional(),
  collections: z.array(AppCollectionManifestSchema).optional(),
  actions: z
    .array(
      z.object({
        name: z.string(),
        label: z.string().optional(),
        collection: z.string().optional(),
      }),
    )
    .optional(),
});

const AppScanFindingSchema = z.object({
  code: z.string(),
  severity: z.enum(["block", "warn"]),
  message: z.string(),
  line: z.number().int().optional(),
  excerpt: z.string().optional(),
});

const AppScanReportSchema = z.object({
  scannerVersion: z.number().int(),
  ok: z.boolean(),
  blocked: z.boolean(),
  findings: z.array(AppScanFindingSchema),
  htmlSha256: z.string(),
  scannedAt: z.string(),
});

const AppReleaseSchema = z.object({
  id: z.string(),
  appId: z.string(),
  n: z.number().int(),
  rev: z.number().int(),
  htmlSha256: z.string(),
  manifest: AppManifestSchema,
  scan: AppScanReportSchema,
  scannerVersion: z.number().int(),
  publishedByUserId: z.string().nullable(),
  createdAt: z.string(),
});

const AppSiteSchema = z.object({
  appId: z.string(),
  slug: z.string().nullable(),
  visibility: AppVisibilitySchema,
  authPolicy: AppAuthPolicySchema,
  allowAnonInbox: z.boolean(),
  searchable: z.boolean(),
  currentReleaseId: z.string().nullable(),
  currentRelease: AppReleaseSchema.nullable(),
  accessEpoch: z.number().int(),
  publishedAt: z.string().nullable(),
  pausedAt: z.string().nullable(),
  suspendedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const LocalAppVersionSummarySchema = z.object({
  rev: z.number().int(),
  sourceVersion: z.number().int().nullable(),
  uses: z.array(z.string()),
  createdAt: z.string(),
});

const LocalAppSchema = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string().nullable(),
  sample: z.boolean(),
  artifactId: z.string().nullable(),
  channelId: z.string().nullable(),
  threadId: z.string().nullable(),
  agentId: z.string().nullable(),
  agentName: z.string().nullable(),
  ownerUserId: z.string().nullable(),
  latestRev: z.number().int(),
  activeRev: z.number().int(),
  pinnedRev: z.number().int().nullable(),
  versions: z.array(LocalAppVersionSummarySchema),
  uses: z.array(z.string()),
  chatExists: z.boolean(),
  sourceExists: z.boolean(),
  canChange: z.boolean(),
  canPublish: z.boolean(),
  site: AppSiteSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const LocalAppDocumentSchema = z.object({
  app: LocalAppSchema,
  rev: z.number().int(),
  html: z.string(),
  manifest: AppManifestSchema,
  securityReport: AppScanReportSchema.nullable(),
  uses: z.array(z.string()),
  can: z.object({
    state: z.boolean(),
    connectors: z.boolean(),
  }),
});

const AppCollectionViewSchema = AppCollectionManifestSchema.extend({
  appId: z.string(),
  env: AppEnvironmentSchema,
  approvedWriteFields: z.array(z.string()),
  recordsCount: z.number().int(),
  bytesUsed: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const AppAccessEntrySchema = z.object({
  subjectType: z.enum(["user", "role", "channel"]),
  subjectId: z.string().min(1),
  role: z.literal("use").optional(),
});

const AppUserSchema = z.object({
  id: z.string(),
  appId: z.string(),
  kind: z.enum(["member", "external"]),
  memberUserId: z.string().nullable(),
  email: z.string().nullable(),
  name: z.string().nullable(),
  role: z.enum(["user", "admin"]),
  blockedAt: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  createdAt: z.string(),
});

const AppInviteSchema = z.object({
  id: z.string(),
  appId: z.string(),
  email: z.string().nullable(),
  domain: z.string().nullable(),
  invitedByUserId: z.string().nullable(),
  acceptedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
});

const AppSessionSummarySchema = z.object({
  id: z.string(),
  appUserId: z.string(),
  expiresAt: z.string(),
  createdAt: z.string(),
});

const AppErrorSchema = z.object({
  id: z.string(),
  appId: z.string(),
  releaseN: z.number().int().nullable(),
  rev: z.number().int(),
  fingerprint: z.string(),
  message: z.string(),
  stack: z.string().nullable(),
  occurrences: z.number().int(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
});

const AppBindingSchema = z.object({
  id: z.string(),
  appId: z.string(),
  triggerKind: z.enum(["record_created", "agent_trigger"]),
  collection: z.string().nullable(),
  actionName: z.string().nullable(),
  routineId: z.string().nullable(),
  agentId: z.string().nullable(),
  enabled: z.boolean(),
  lastTriggeredAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const AppDbFilterSchema = z.object({
  field: z.string(),
  op: z.enum(["eq", "neq", "lt", "lte", "gt", "gte", "in"]),
  value: z.unknown(),
});

const RpcResponseSchema = z.union([
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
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
    case "agent_denied":
    case "engagement_required":
    case "sensitive_tool_refused":
      return 403;
    default:
      return 400;
  }
}

export function localAppRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const auth = requireSession(deps.auth);
  app.use("/organizations/*", auth);

  const localAppsDeps = () => ({
    db: deps.db,
    pubsub: deps.adapters.pubsub,
    artifacts: deps.extras?.artifacts,
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/local-apps",
      tags,
      security,
      summary: "List installable Mini-Apps visible in this workspace",
      request: { params: OrgParams },
      responses: {
        200: json(z.object({ apps: z.array(LocalAppSchema) })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId } = c.req.valid("param");
      const apps = await listLocalApps(localAppsDeps(), c.get("user").id, orgId);
      return c.json({ apps }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/local-apps/slug-check",
      tags,
      security,
      summary: "Check availability of a hosted app slug",
      request: {
        params: OrgParams,
        query: z.object({
          slug: z.string().max(80),
          appId: z
            .string()
            .regex(/^la_[A-Za-z0-9_-]{16}$/)
            .optional(),
        }),
      },
      responses: {
        200: json(
          z.object({
            slug: z.string(),
            available: z.boolean(),
            reason: z.enum(["invalid", "taken"]).nullable(),
          }),
        ),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId } = c.req.valid("param");
      const { slug, appId } = c.req.valid("query");
      await requirePermission(deps.db, c.get("user").id, orgId, "read");
      const out = await checkSlugAvailability(deps.db, slug, orgId, appId);
      return c.json(out, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/local-apps",
      tags,
      security,
      summary: "Save an HTML artifact or Live Block as a workspace Mini-App",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            artifactId: z.uuid(),
            name: z.string().min(1).max(LOCAL_APP_NAME_MAX).optional(),
            manifest: AppManifestSchema.optional(),
          }),
        ),
      },
      responses: {
        200: json(z.object({ app: LocalAppSchema, created: z.literal(false) }), "Already saved"),
        201: json(z.object({ app: LocalAppSchema, created: z.literal(true) }), "Saved"),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId } = c.req.valid("param");
      const input = c.req.valid("json");
      const result = await saveLocalApp(localAppsDeps(), c.get("user").id, orgId, input);
      if (result.created) return c.json({ app: result.app, created: true as const }, 201);
      return c.json({ app: result.app, created: false as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/local-apps/{appId}",
      tags,
      security,
      summary: "Get one Mini-App",
      request: { params: AppParams },
      responses: {
        200: json(z.object({ app: LocalAppSchema })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const item = await getLocalApp(localAppsDeps(), c.get("user").id, orgId, appId);
      return c.json({ app: item }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/local-apps/{appId}",
      tags,
      security,
      summary: "Rename or pin/unpin a Mini-App version",
      request: {
        params: AppParams,
        body: body(
          z.object({
            name: z.string().min(1).max(LOCAL_APP_NAME_MAX).optional(),
            pinnedRev: z.number().int().min(1).nullable().optional(),
          }),
        ),
      },
      responses: {
        200: json(z.object({ app: LocalAppSchema })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const item = await updateLocalApp(localAppsDeps(), c.get("user").id, orgId, appId, c.req.valid("json"));
      return c.json({ app: item }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/local-apps/{appId}",
      tags,
      security,
      summary: "Remove a Mini-App",
      request: { params: AppParams },
      responses: {
        200: json(z.object({ removed: z.literal(true) })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const out = await removeLocalApp(localAppsDeps(), c.get("user").id, orgId, appId);
      return c.json(out, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/local-apps/{appId}/restore",
      tags,
      security,
      summary: "Restore a removed starter sample Mini-App",
      request: { params: AppParams },
      responses: {
        200: json(z.object({ app: LocalAppSchema })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const restored = await restoreStarterLocalApp(localAppsDeps(), c.get("user").id, orgId, appId);
      return c.json({ app: restored }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/local-apps/{appId}/document",
      tags,
      security,
      summary: "Load isolated HTML document and capabilities for a Mini-App",
      request: {
        params: AppParams,
        query: z.object({ rev: z.coerce.number().int().min(1).optional() }),
      },
      responses: {
        200: json(z.object({ document: LocalAppDocumentSchema })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const { rev } = c.req.valid("query");
      const document = await getLocalAppDocument(localAppsDeps(), c.get("user").id, orgId, appId, rev);
      c.header("Cache-Control", "private, no-store");
      return c.json({ document }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/local-apps/{appId}/scan",
      tags,
      security,
      summary: "Run security preflight scan on a Mini-App revision",
      request: {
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
      },
      responses: {
        200: json(z.object({ report: AppScanReportSchema, rev: z.number().int() })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const input = c.req.valid("json") ?? {};
      const appRow = await requireAppPublisher(localAppsDeps(), c.get("user").id, orgId, appId);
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

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/local-apps/{appId}/publish",
      tags,
      security,
      summary: "Publish a scanned Mini-App revision as a live hosted release",
      request: {
        params: AppParams,
        body: body(
          z.object({
            rev: z.number().int().min(1),
            htmlSha256: z.string().regex(/^[0-9a-f]{64}$/i),
            slug: z.string().min(1).max(80).optional(),
            visibility: AppVisibilitySchema.optional(),
            authPolicy: AppAuthPolicySchema.optional(),
            allowAnonInbox: z.boolean().optional(),
            searchable: z.boolean().optional(),
            manifest: AppManifestSchema.optional(),
            acknowledgeWarnings: z.boolean().optional(),
          }),
        ),
      },
      responses: {
        200: json(z.object({ release: AppReleaseSchema, app: LocalAppSchema })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS || !deps.config.APPS_HOSTING) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const input = c.req.valid("json");
      const userId = c.get("user").id;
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

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/local-apps/{appId}/unpublish",
      tags,
      security,
      summary: "Take a published Mini-App offline",
      request: { params: AppParams },
      responses: {
        200: json(z.object({ unpublished: z.literal(true) })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      await unpublishApp(localAppsDeps(), c.get("user").id, orgId, appId);
      return c.json({ unpublished: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/local-apps/{appId}/rollback",
      tags,
      security,
      summary: "Roll back a published Mini-App to an earlier release",
      request: {
        params: AppParams,
        body: body(
          z.object({
            releaseN: z.number().int().min(1),
            acknowledgeWarnings: z.boolean().optional(),
          }),
        ),
      },
      responses: {
        200: json(z.object({ release: AppReleaseSchema })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS || !deps.config.APPS_HOSTING) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const { releaseN, acknowledgeWarnings } = c.req.valid("json");
      const release = await rollbackAppRelease(
        localAppsDeps(),
        c.get("user").id,
        orgId,
        appId,
        releaseN,
        acknowledgeWarnings ?? false,
      );
      return c.json({ release }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/local-apps/{appId}/releases",
      tags,
      security,
      summary: "List release history for a Mini-App",
      request: { params: AppParams },
      responses: {
        200: json(z.object({ releases: z.array(AppReleaseSchema) })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const releases = await listAppReleases(localAppsDeps(), c.get("user").id, orgId, appId);
      return c.json({ releases }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/local-apps/{appId}/access",
      tags,
      security,
      summary: "List fine-grained workspace access entries for a Mini-App",
      request: { params: AppParams },
      responses: {
        200: json(z.object({ entries: z.array(AppAccessEntrySchema) })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      await requireAppPublisher(localAppsDeps(), c.get("user").id, orgId, appId);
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

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/local-apps/{appId}/access",
      tags,
      security,
      summary: "Replace fine-grained workspace access entries for a Mini-App",
      request: {
        params: AppParams,
        body: body(z.object({ entries: z.array(AppAccessEntrySchema).max(200) })),
      },
      responses: {
        200: json(z.object({ site: AppSiteSchema.nullable() })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const { entries } = c.req.valid("json");
      const site = await updateAppAccess(localAppsDeps(), c.get("user").id, orgId, appId, entries);
      return c.json({ site }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/local-apps/{appId}/pause",
      tags,
      security,
      summary: "Pause or resume a published Mini-App site",
      request: {
        params: AppParams,
        body: body(z.object({ paused: z.boolean() })),
      },
      responses: {
        200: json(z.object({ site: AppSiteSchema.nullable() })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const { paused } = c.req.valid("json");
      const site = await setAppSitePaused(localAppsDeps(), c.get("user").id, orgId, appId, paused);
      return c.json({ site }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/local-apps/{appId}/collections",
      tags,
      security,
      summary: "List declared database collections for a Mini-App",
      request: {
        params: AppParams,
        query: z.object({ env: AppEnvironmentSchema.optional() }),
      },
      responses: {
        200: json(z.object({ collections: z.array(AppCollectionViewSchema) })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const { env } = c.req.valid("query");
      const collections = await listAppCollections(localAppsDeps(), c.get("user").id, orgId, appId, env);
      return c.json({ collections }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/local-apps/{appId}/preview/db/{op}",
      tags,
      security,
      summary: "Run a database operation against a Mini-App's draft preview or inspector",
      request: {
        params: PreviewDbParams,
        body: body(
          z.object({
            collection: z.string().min(1).max(64),
            env: AppEnvironmentSchema.optional(),
            id: z.string().optional(),
            data: z.record(z.string(), z.unknown()).optional(),
            ifVersion: z.number().int().min(1).optional(),
            filters: z.array(AppDbFilterSchema).optional(),
            sort: z
              .object({
                field: z.string(),
                direction: z.enum(["asc", "desc"]).optional(),
              })
              .optional(),
            cursor: z.string().nullable().optional(),
            limit: z.number().int().min(1).max(100).optional(),
            aggregate: z
              .object({
                op: z.enum(["count", "sum", "avg", "min", "max"]),
                field: z.string().optional(),
                groupBy: z.string().optional(),
                filters: z.array(AppDbFilterSchema).optional(),
              })
              .optional(),
          }),
        ),
      },
      responses: {
        200: json(z.object({ ok: z.literal(true), result: z.unknown() })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId, op } = c.req.valid("param");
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

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/local-apps/{appId}/users",
      tags,
      security,
      summary: "List app users, pending invites, and active sessions for a Mini-App",
      request: { params: AppParams },
      responses: {
        200: json(
          z.object({
            users: z.array(AppUserSchema),
            invites: z.array(AppInviteSchema),
            sessions: z.array(AppSessionSummarySchema),
          }),
        ),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const users = await listAppUsers(localAppsDeps(), c.get("user").id, orgId, appId);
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

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/local-apps/{appId}/invites",
      tags,
      security,
      summary: "Invite an external email or domain to a Mini-App",
      request: {
        params: AppParams,
        body: body(
          z.object({
            email: z.string().max(254).optional(),
            domain: z.string().max(253).optional(),
          }),
        ),
      },
      responses: {
        201: json(z.object({ invite: AppInviteSchema, token: z.string() }), "Created"),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const out = await createAppInvite(localAppsDeps(), c.get("user").id, orgId, appId, c.req.valid("json"));
      return c.json(out, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/local-apps/{appId}/sessions/{sessionId}",
      tags,
      security,
      summary: "Revoke an active hosted app session",
      request: { params: AppSessionParams },
      responses: {
        200: json(z.object({ revoked: z.boolean() })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId, sessionId } = c.req.valid("param");
      const out = await revokeAppSession(localAppsDeps(), c.get("user").id, orgId, appId, sessionId);
      return c.json(out, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/local-apps/{appId}/errors",
      tags,
      security,
      summary: "List redacted runtime errors recorded for a Mini-App",
      request: { params: AppParams },
      responses: {
        200: json(z.object({ errors: z.array(AppErrorSchema) })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const list = await listAppErrors(localAppsDeps(), c.get("user").id, orgId, appId);
      return c.json({ errors: list }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/local-apps/{appId}/errors",
      tags,
      security,
      summary: "Record a runtime error from workspace preview",
      request: {
        params: AppParams,
        body: body(
          z.object({
            rev: z.number().int().min(1).optional(),
            message: z.string().min(1).max(2048),
            stack: z.string().max(8192).nullable().optional(),
          }),
        ),
      },
      responses: {
        200: json(z.object({ recorded: z.literal(true) })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const input = c.req.valid("json");
      const appView = await getLocalApp(localAppsDeps(), c.get("user").id, orgId, appId);
      await recordAppError(localAppsDeps(), orgId, appId, {
        rev: input.rev ?? appView.activeRev,
        message: input.message,
        stack: input.stack ?? null,
      });
      return c.json({ recorded: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/local-apps/{appId}/bindings",
      tags,
      security,
      summary: "List event-to-routine bindings for a Mini-App",
      request: { params: AppParams },
      responses: {
        200: json(z.object({ bindings: z.array(AppBindingSchema) })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const bindings = await listAppBindings(localAppsDeps(), c.get("user").id, orgId, appId);
      return c.json({ bindings }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/organizations/{orgId}/local-apps/{appId}/bindings",
      tags,
      security,
      summary: "Create or toggle an event-to-routine binding for a Mini-App",
      request: {
        params: AppParams,
        body: body(
          z.union([
            z.object({
              id: z.uuid(),
              enabled: z.boolean(),
            }),
            z.object({
              triggerKind: z.enum(["record_created", "agent_trigger"]),
              collection: z.string().max(64).optional(),
              actionName: z.string().max(64).optional(),
              routineId: z.uuid(),
            }),
          ]),
        ),
      },
      responses: {
        200: json(z.object({ binding: AppBindingSchema })),
        ...errors,
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) return localAppsOff(c);
      const { orgId, appId } = c.req.valid("param");
      const input = c.req.valid("json");
      const userId = c.get("user").id;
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

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/local-apps/{appId}/rpc",
      tags,
      security,
      summary: "Execute a server-gated RPC call from a Mini-App iframe",
      request: {
        params: AppParams,
        body: body(
          z.object({
            method: z.string().min(1).max(120),
            params: z.record(z.string(), z.unknown()).optional(),
            engaged: z.boolean().optional(),
          }),
        ),
      },
      responses: {
        200: json(RpcResponseSchema),
        400: json(RpcResponseSchema, "Invalid request"),
        401: errors[401],
        403: json(RpcResponseSchema, "Refused"),
        404: json(RpcResponseSchema, "Not found"),
        409: json(RpcResponseSchema, "Not connected"),
        429: json(RpcResponseSchema, "Rate limited"),
      },
    }),
    async (c) => {
      if (!deps.config.LOCAL_APPS) {
        return c.json(
          { ok: false as const, error: { code: "not_found", message: "Mini-apps are disabled on this server" } },
          404,
        );
      }
      const { orgId, appId } = c.req.valid("param");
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
        },
        c.get("user").id,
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
