import type { PubSub } from "@dougbot/adapters";
import { and, desc, eq, rowsOf, schema, sql } from "@dougbot/db";
import { type ArtifactDeps, createArtifact, updateArtifact } from "../artifacts";
import { runAuthorityById, runPerson, UUID } from "../authority";
import { ConflictError, ForbiddenError, NotFoundError, TooManyError, ValidationError } from "../errors";
import { publishListChanged } from "../events";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import { untrustedBlock } from "../untrusted";
import {
  aggregateAppRecords,
  getAppRecord,
  listAppRecords,
  syncAppCollections,
  writeAppRecordsFromAgent,
} from "./records";
import { checkSlugAvailability } from "./releases";
import { appHtmlHash, scanApp, validateAppManifest, versionManifest } from "./scan";
import { getLocalApp, type LocalAppsDeps, requireVisibleApp, saveLocalApp } from "./service";
import { pruneRevisions } from "./sync";
import {
  type AppDbAggregateInput,
  type AppDbFilter,
  type AppEnvironment,
  type AppManifestV1,
  type AppPrincipal,
  isValidSlug,
  LOCAL_APP_HTML_MAX_BYTES,
  LOCAL_APP_ID,
  LOCAL_APP_NAME_MAX,
  normalizeAppSlug,
  normalizeLocalAppName,
} from "./types";

const { localAppBindings, localAppCollections, localAppErrors, localApps, localAppSites, localAppVersions } = schema;

/**
 * DougBot Apps SDK Manual returned by `create_app` when bootstrapping a new app draft.
 * Explains `window.doug.*`, pinned bundled libraries, manifest collections, presets, and human-only publishing.
 */
export const DOUGBOT_APPS_SDK_MANUAL = `# DougBot Apps SDK Manual

Build interactive, self-contained HTML apps (up to 2 MB) with inline CSS and JavaScript.

## Rules & Security
- Inline all CSS and JS in one HTML document. External \`<script src>\`, \`<link rel="stylesheet">\`, \`@import\`, \`eval\`, \`new Function\`, \`document.write\`, \`document.cookie\`, \`parent.location\`, password/card inputs, and hardcoded credentials are blocked.
- Pinned bundled libraries: declare \`"libs": ["three", "chart"]\` in \`manifest\` to load Three.js or Chart.js from the host (never CDN scripts), and use the globals \`THREE\` and \`Chart\` without \`import\` statements (the publish scanner blocks imports).
- Publishing is human-only: draft and iterate with \`create_app\`, \`write_app\`, \`edit_app\`, and \`read_app\`, then present the inline preview card so the user can review and click **Publish**.

## Manifest (version 1)
\`\`\`json
{
  "version": 1,
  "description": "Short summary of the app",
  "libs": ["chart"],
  "uses": ["state"],
  "collections": [
    {
      "name": "items",
      "preset": "shared",
      "fields": { "title": "string", "count": "number", "done": "boolean", "due": "date", "meta": "json" },
      "approvedWriteFields": ["title", "count"]
    }
  ],
  "actions": [
    { "name": "sync_now", "label": "Sync now", "collection": "items" }
  ]
}
\`\`\`
- Every collection accessed via \`window.doug.db.collection(name)\` must be declared in \`manifest.collections\`.
- Collection changes must be additive (never remove a collection or change an existing field type).

## Collection Presets
- \`personal\`: each signed-in user reads and writes only their own rows.
- \`shared\`: all signed-in users of the app read and write shared rows.
- \`published\`: anyone who can open the app reads; only workspace team members or bound agents (using \`approvedWriteFields\`, with no PII) write.
- \`inbox\`: visitors (or anonymous visitors when the owner enables anonymous inbox) can only create rows; workspace team reads and manages them.
- \`team\`: only workspace team members and authorized agents read and write.

## Browser SDK (\`window.doug\`)
- \`window.doug.db.collection(name)\`:
  - \`.list({ filters, sort, cursor, limit })\` -> \`{ records, nextCursor }\` (filter ops: \`eq\`, \`neq\`, \`lt\`, \`lte\`, \`gt\`, \`gte\`, \`in\`)
  - \`.get(id)\` -> record
  - \`.create(data)\` -> record (or \`{ receipt }\` for anonymous inbox)
  - \`.update(id, data, ifVersion?)\` -> updated record
  - \`.delete(id, ifVersion?)\` -> \`{ deleted: true }\`
  - \`.aggregate({ op: "count"|"sum"|"avg"|"min"|"max", field?, groupBy?, filters? })\` -> \`{ value, groups? }\`
  - \`.onChange(fn)\` -> unsubscribe function
- \`window.doug.auth\`: \`.user()\`, \`.signIn()\`, \`.signOut()\`, \`.onChange(fn)\`
- \`window.doug.route\`: \`.get()\`, \`.set(path)\`, \`.push(path)\`, \`.replace(path)\`, \`.onChange(fn)\`
- \`window.doug.download(filename, content, mimeType?)\`: safe client file download
- \`window.doug.agent\`: \`.trigger(actionName)\` (fires a declared bound routine; payloads are ignored on published apps so agents read records as untrusted data), \`.propose({ text, recordId? })\` (only where the host supports proposals)
- \`window.doug.theme\` (\`"light" | "dark"\`), \`window.doug.onTheme(fn)\`, \`window.doug.locale\`, \`window.doug.appId\``;

export interface LocalAppsToolsDeps {
  artifacts: ArtifactDeps;
  pubsub?: PubSub;
  /** Gate matching `LOCAL_APPS` config flag. Defaults to true when omitted. */
  enabled?: boolean;
}

const MAX_EDITS_PER_CALL = 50;
const SOURCE_DEFAULT_LINES = 200;
const SOURCE_MAX_LINES = 400;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function placeholderDraftHtml(name: string): string {
  const safe = escapeHtml(name);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safe}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 2rem; color: var(--ink, #151514); background: var(--raised, #fff); }
    main { max-width: 640px; margin: 0 auto; }
    h1 { margin: 0 0 0.5rem; font-size: 1.5rem; }
    p { margin: 0; color: var(--muted, #5c5c58); }
  </style>
</head>
<body>
  <main>
    <h1>${safe}</h1>
    <p>Draft initialized.</p>
  </main>
</body>
</html>`;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function refusal(message: string, code?: string): ToolOutput {
  return { content: message, isError: true, ...(code ? { data: { code } } : {}) };
}

async function guard(fn: () => Promise<ToolOutput>): Promise<ToolOutput> {
  try {
    return await fn();
  } catch (error) {
    if (
      error instanceof ValidationError ||
      error instanceof ConflictError ||
      error instanceof ForbiddenError ||
      error instanceof NotFoundError ||
      error instanceof TooManyError
    ) {
      return refusal(error.message, error.code);
    }
    throw error;
  }
}

async function requireInteractivePerson(ctx: ToolContext): Promise<string> {
  const personId = ctx.runId ? await runPerson(ctx.db, ctx.orgId, ctx.runId).catch(() => null) : null;
  if (!personId) {
    throw new ForbiddenError(
      "Only a person's interactive conversation can create or edit apps.",
      "local_app.person_required",
    );
  }
  return personId;
}

function assertAppId(raw: unknown): string {
  const appId = typeof raw === "string" ? raw.trim() : "";
  if (!LOCAL_APP_ID.test(appId)) {
    throw new ValidationError("Invalid appId. Expected an id like la_...", "local_app.invalid_id");
  }
  return appId;
}

async function syncArtifactHtml(
  appId: string,
  rev: number,
  deps: LocalAppsToolsDeps,
  ctx: ToolContext,
  artifactId: string | null,
  html: string,
  uses: string[],
  title?: string,
): Promise<{ id: string; version: number; title: string } | null> {
  if (!artifactId) return null;
  const { artifacts } = schema;
  const [file] = await ctx.db
    .select({ version: artifacts.currentVersion })
    .from(artifacts)
    .where(and(eq(artifacts.orgId, ctx.orgId), eq(artifacts.id, artifactId)));
  if (!file) return null;
  let updated: Awaited<ReturnType<typeof updateArtifact>>;
  try {
    updated = await updateArtifact(
      deps.artifacts,
      { type: "agent", agentId: ctx.agentId, channelId: ctx.channelId, threadId: ctx.threadRootId || null },
      ctx.orgId,
      artifactId,
      {
        baseVersion: file.version,
        content: { kind: "html", html, uses },
        ...(title ? { title } : {}),
      },
      { appId, rev },
    );
  } catch (error) {
    // Source artifact may have been deleted in Drive while the app stays editable.
    if (!(error instanceof NotFoundError || error instanceof ConflictError))
      console.warn("[local-apps] the app's Drive file was not updated", { orgId: ctx.orgId, artifactId, error });
    return null;
  }
  return { id: updated.id, version: updated.version, title: updated.title };
}

async function agentCanAccessApp(ctx: ToolContext, appId: string) {
  const [app] = await ctx.db
    .select()
    .from(localApps)
    .where(and(eq(localApps.orgId, ctx.orgId), eq(localApps.id, appId)));
  if (!app) throw new NotFoundError("App not found", "local_app.not_found");
  if (app.agentId === ctx.agentId) return app;
  const [binding] = await ctx.db
    .select({ id: localAppBindings.id })
    .from(localAppBindings)
    .where(
      and(
        eq(localAppBindings.orgId, ctx.orgId),
        eq(localAppBindings.appId, appId),
        eq(localAppBindings.agentId, ctx.agentId),
        eq(localAppBindings.enabled, true),
      ),
    )
    .limit(1);
  if (!binding) throw new ForbiddenError("This agent does not have access to that app.", "local_app.forbidden");
  return app;
}

const MANIFEST_SCHEMA = {
  type: "object",
  description: "App manifest v1 declaring bundled libs, uses, collections, and actions.",
  properties: {
    version: { type: "integer", enum: [1] },
    description: { type: "string" },
    libs: { type: "array", items: { type: "string", enum: ["three", "chart"] } },
    uses: { type: "array", items: { type: "string" } },
    collections: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          preset: { type: "string", enum: ["personal", "shared", "published", "inbox", "team"] },
          fields: {
            type: "object",
            additionalProperties: { type: "string", enum: ["string", "number", "boolean", "date", "json"] },
          },
          approvedWriteFields: { type: "array", items: { type: "string" } },
        },
        required: ["name", "preset", "fields"],
      },
    },
    actions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          label: { type: "string" },
          collection: { type: "string" },
        },
        required: ["name"],
      },
    },
  },
  required: ["version"],
} as const;

export function createLocalAppsToolSource(deps: LocalAppsToolsDeps): ToolSource {
  const localAppsDepsOf = (ctx: ToolContext): LocalAppsDeps => ({
    db: ctx.db,
    pubsub: deps.pubsub ?? deps.artifacts.pubsub,
    artifacts: deps.artifacts,
  });

  const createAppTool: ToolDefinition = {
    name: "create_app",
    description:
      "Create a new interactive DougBot App draft. Omit `html` to create a placeholder draft and receive the DougBot Apps SDK Manual first, or pass `html` and `manifest` to create rev 1 immediately. Publishing is human-only: present the inline preview card so the user can click Publish.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: `App display name (max ${LOCAL_APP_NAME_MAX} chars).` },
        slug: { type: "string", description: "Optional preferred URL slug (checked for availability, not published)." },
        html: { type: "string", description: "Optional complete self-contained HTML document (<= 2 MB)." },
        manifest: {
          type: "object",
          description: "Optional app manifest v1 (omitting html returns the full SDK manual & manifest spec).",
        },
        channelId: { type: "string", description: "Optional channel UUID where the app artifact is created." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    scope: "",
    execute: (input, ctx) =>
      guard(async () => {
        const personId = await requireInteractivePerson(ctx);
        const name = normalizeLocalAppName(typeof input.name === "string" ? input.name : "");
        if (!name) throw new ValidationError("App name is required.", "local_app.name_invalid");

        const channelId =
          typeof input.channelId === "string" && UUID.test(input.channelId) ? input.channelId : ctx.channelId;

        let normalizedSlug: string | undefined;
        if (input.slug !== undefined) {
          if (typeof input.slug !== "string") throw new ValidationError("Invalid slug.", "local_app.slug_invalid");
          normalizedSlug = normalizeAppSlug(input.slug);
          if (!isValidSlug(normalizedSlug)) {
            throw new ValidationError(
              "Slug must be 3-40 lowercase letters, digits, or hyphens and cannot be a reserved name.",
              "local_app.slug_invalid",
            );
          }
        }

        const hasHtml = typeof input.html === "string" && input.html.trim().length > 0;
        const html = hasHtml ? (input.html as string) : placeholderDraftHtml(name);
        if (utf8Bytes(html) > LOCAL_APP_HTML_MAX_BYTES) {
          throw new ValidationError("App HTML exceeds the 2 MB size limit.", "local_app.too_large");
        }

        const manifest: AppManifestV1 = validateAppManifest(
          input.manifest !== undefined ? input.manifest : { version: 1, uses: ["state"] },
        );
        const uses = manifest.uses ?? [];
        let scanReport = null;

        const artifact = await createArtifact(
          deps.artifacts,
          { type: "agent", agentId: ctx.agentId, channelId, threadId: ctx.threadRootId || null },
          ctx.orgId,
          {
            title: name,
            channelId,
            threadId: ctx.threadRootId || null,
            content: { kind: "html", html, uses },
          },
        );

        const { app } = await saveLocalApp(localAppsDepsOf(ctx), personId, ctx.orgId, {
          artifactId: artifact.id,
          name,
          manifest,
        });

        if (hasHtml) {
          const [saved] = await ctx.db
            .select({ html: localAppVersions.html })
            .from(localAppVersions)
            .where(
              and(
                eq(localAppVersions.orgId, ctx.orgId),
                eq(localAppVersions.appId, app.id),
                eq(localAppVersions.rev, app.latestRev),
              ),
            );
          if (!saved) throw new NotFoundError("App revision not found", "local_app.version_not_found");
          scanReport = scanApp(saved.html, manifest, "private", new Date().toISOString());
          await ctx.db
            .update(localAppVersions)
            .set({ securityReport: scanReport, htmlSha256: scanReport.htmlSha256 })
            .where(
              and(
                eq(localAppVersions.orgId, ctx.orgId),
                eq(localAppVersions.appId, app.id),
                eq(localAppVersions.rev, app.latestRev),
              ),
            );
        }

        const slugCheck = normalizedSlug
          ? await checkSlugAvailability(ctx.db, normalizedSlug, ctx.orgId, app.id)
          : null;
        const artifactRef = { id: artifact.id, version: artifact.version, title: app.name, localAppId: app.id };

        if (!hasHtml) {
          const summary = {
            appId: app.id,
            rev: app.latestRev,
            artifactId: artifact.id,
            ...(slugCheck ? { slugCheck } : {}),
          };
          return {
            content: `${JSON.stringify(summary, null, 2)}\n\n${DOUGBOT_APPS_SDK_MANUAL}`,
            data: { ...summary, artifact: artifactRef },
          };
        }

        const payload = {
          appId: app.id,
          rev: app.latestRev,
          artifactId: artifact.id,
          scanReport,
          ...(slugCheck ? { slugCheck } : {}),
          note: "Draft saved. Present the inline preview card so the user can review and click Publish.",
        };
        return {
          content: JSON.stringify(payload, null, 2),
          data: { appId: app.id, rev: app.latestRev, artifactId: artifact.id, scanReport, artifact: artifactRef },
        };
      }),
  };

  const saveDraft = async (
    ctx: ToolContext,
    personId: string,
    appId: string,
    change:
      | { html: string; manifest: unknown; baseRev?: number }
      | { edits: { find: string; replace: string }[]; baseRev: number },
  ) => {
    const { baseRev } = change;
    const { row, canChange } = await requireVisibleApp(localAppsDepsOf(ctx), personId, ctx.orgId, appId, "read");
    if (row.sample || !canChange) {
      throw new ForbiddenError("You cannot edit this app.", "local_app.forbidden");
    }

    const { nextRev, scanReport, artifactId, appName, nextHtml, uses } = await ctx.db.transaction(async (tx) => {
      const [appRow] = await tx
        .select()
        .from(localApps)
        .where(and(eq(localApps.orgId, ctx.orgId), eq(localApps.id, appId)))
        .for("update");
      if (!appRow || appRow.sample) throw new NotFoundError("App not found", "local_app.not_found");

      const latest =
        "edits" in change
          ? (
              await tx
                .select({
                  rev: localAppVersions.rev,
                  html: localAppVersions.html,
                  manifest: localAppVersions.manifest,
                  uses: localAppVersions.uses,
                })
                .from(localAppVersions)
                .where(and(eq(localAppVersions.orgId, ctx.orgId), eq(localAppVersions.appId, appId)))
                .orderBy(desc(localAppVersions.rev))
                .limit(1)
            )[0]
          : (
              await tx
                .select({
                  rev: localAppVersions.rev,
                  manifest: localAppVersions.manifest,
                  uses: localAppVersions.uses,
                })
                .from(localAppVersions)
                .where(and(eq(localAppVersions.orgId, ctx.orgId), eq(localAppVersions.appId, appId)))
                .orderBy(desc(localAppVersions.rev))
                .limit(1)
            )[0];
      const currentRev = latest?.rev ?? 0;
      if ("edits" in change && !latest)
        throw new NotFoundError("App revision not found", "local_app.version_not_found");
      if (baseRev !== undefined && currentRev !== baseRev) {
        const message =
          "edits" in change
            ? `Revision conflict: baseRev ${baseRev} does not match latest rev ${currentRev}. Draft untouched.`
            : `Version conflict: expected rev ${baseRev}, but latest is rev ${currentRev}. Read the app and retry.`;
        throw new ConflictError(message, "local_app.rev_conflict");
      }
      let html = "html" in change ? change.html : ((latest as { html?: string } | undefined)?.html ?? "");
      if ("edits" in change) {
        const { edits } = change;
        for (const [i, { find, replace }] of edits.entries()) {
          const first = html.indexOf(find);
          if (first === -1) {
            throw new ValidationError(
              `Edit #${i + 1} failed: target string not found in rev ${baseRev}. Draft untouched.`,
              "local_app.edit_not_found",
            );
          }
          if (html.indexOf(find, first + 1) !== -1) {
            throw new ValidationError(
              `Edit #${i + 1} failed: target string matched multiple locations in rev ${baseRev}. Include more surrounding context. Draft untouched.`,
              "local_app.edit_ambiguous",
            );
          }
          html = html.slice(0, first) + replace + html.slice(first + find.length);
        }

        if (!html.trim() || utf8Bytes(html) > LOCAL_APP_HTML_MAX_BYTES) {
          throw new ValidationError("Resulting HTML is empty or exceeds the 2 MB limit.", "local_app.too_large");
        }
      }
      const [site] = await tx
        .select({ visibility: localAppSites.visibility })
        .from(localAppSites)
        .where(and(eq(localAppSites.orgId, ctx.orgId), eq(localAppSites.appId, appId)));

      const priorManifest = versionManifest(latest?.manifest, latest?.uses ?? []);
      const nextManifest =
        "edits" in change
          ? priorManifest
          : validateAppManifest(change.manifest === undefined ? priorManifest : change.manifest);
      const report = scanApp(html, nextManifest, site?.visibility ?? "private", new Date().toISOString());

      if ("html" in change) await syncAppCollections(tx, ctx.orgId, appId, "draft", nextManifest);
      const rev = currentRev + 1;
      await tx.insert(localAppVersions).values({
        orgId: ctx.orgId,
        appId,
        rev,
        html,
        htmlSha256: report.htmlSha256,
        uses: nextManifest.uses ?? [],
        manifest: nextManifest,
        securityReport: report,
      });
      await tx
        .update(localApps)
        .set({ ...("html" in change ? { manifest: nextManifest } : {}), updatedAt: new Date() })
        .where(and(eq(localApps.orgId, ctx.orgId), eq(localApps.id, appId)));
      await pruneRevisions(tx, ctx.orgId, appId);

      return {
        nextRev: rev,
        scanReport: report,
        artifactId: appRow.artifactId,
        appName: appRow.name,
        nextHtml: html,
        uses: nextManifest.uses ?? [],
      };
    });

    const syncedArtifact = await syncArtifactHtml(appId, nextRev, deps, ctx, artifactId, nextHtml, uses, appName);
    await publishListChanged(deps.pubsub ?? deps.artifacts.pubsub, ctx.orgId, "local_apps");

    const result = { appId, rev: nextRev, scanReport };
    return {
      content: JSON.stringify(result, null, 2),
      data: {
        ...result,
        ...(syncedArtifact ? { artifact: { ...syncedArtifact, localAppId: appId } } : {}),
      },
    };
  };

  const writeAppTool: ToolDefinition = {
    name: "write_app",
    description:
      "Write a full new HTML revision (and optional manifest) for an existing DougBot App draft. Validates `baseRev` if supplied, syncs draft collections, and runs the security scanner.",
    inputSchema: {
      type: "object",
      properties: {
        appId: { type: "string", description: "App id (`la_...`)." },
        html: { type: "string", description: "Complete self-contained HTML document (<= 2 MB)." },
        manifest: MANIFEST_SCHEMA,
        baseRev: {
          type: "integer",
          minimum: 1,
          description: "Optional expected latest revision for conflict detection.",
        },
      },
      required: ["appId", "html"],
      additionalProperties: false,
    },
    scope: "",
    execute: (input, ctx) =>
      guard(async () => {
        const personId = await requireInteractivePerson(ctx);
        const appId = assertAppId(input.appId);
        const html = typeof input.html === "string" ? input.html : "";
        if (!html.trim()) throw new ValidationError("HTML content cannot be empty.", "local_app.not_html");
        if (utf8Bytes(html) > LOCAL_APP_HTML_MAX_BYTES) {
          throw new ValidationError("App HTML exceeds the 2 MB size limit.", "local_app.too_large");
        }
        const baseRev = input.baseRev;
        if (baseRev !== undefined && (typeof baseRev !== "number" || !Number.isInteger(baseRev) || baseRev < 1)) {
          throw new ValidationError("baseRev must be a positive integer.", "local_app.invalid_rev");
        }

        return saveDraft(ctx, personId, appId, { html, manifest: input.manifest, baseRev });
      }),
  };

  const editAppTool: ToolDefinition = {
    name: "edit_app",
    description:
      "Apply atomic exact-match find/replace edits to a DougBot App draft at `baseRev`. Refuses and leaves the draft untouched if `baseRev` is stale or any `find` string matches 0 times or more than once.",
    inputSchema: {
      type: "object",
      properties: {
        appId: { type: "string", description: "App id (`la_...`)." },
        baseRev: { type: "integer", minimum: 1, description: "Exact latest revision number being edited." },
        edits: {
          type: "array",
          minItems: 1,
          maxItems: MAX_EDITS_PER_CALL,
          items: {
            type: "object",
            properties: {
              find: { type: "string", minLength: 1, description: "Exact unique substring to locate." },
              replace: { type: "string", description: "Replacement text." },
            },
            required: ["find", "replace"],
            additionalProperties: false,
          },
        },
      },
      required: ["appId", "baseRev", "edits"],
      additionalProperties: false,
    },
    scope: "",
    execute: (input, ctx) =>
      guard(async () => {
        const personId = await requireInteractivePerson(ctx);
        const appId = assertAppId(input.appId);
        const baseRev = typeof input.baseRev === "number" ? input.baseRev : 0;
        if (!Number.isInteger(baseRev) || baseRev < 1) {
          throw new ValidationError("baseRev must be a positive integer.", "local_app.invalid_rev");
        }
        if (!Array.isArray(input.edits) || input.edits.length === 0 || input.edits.length > MAX_EDITS_PER_CALL) {
          throw new ValidationError(`Provide between 1 and ${MAX_EDITS_PER_CALL} edits.`, "local_app.invalid_edits");
        }

        const edits = input.edits.map((raw, idx) => {
          if (!raw || typeof raw !== "object") {
            throw new ValidationError(`Edit #${idx + 1} must be an object.`, "local_app.invalid_edits");
          }
          const e = raw as Record<string, unknown>;
          if (typeof e.find !== "string" || e.find.length === 0 || typeof e.replace !== "string") {
            throw new ValidationError(
              `Edit #${idx + 1} requires non-empty string 'find' and string 'replace'.`,
              "local_app.invalid_edits",
            );
          }
          return { find: e.find, replace: e.replace };
        });

        return saveDraft(ctx, personId, appId, { edits, baseRev });
      }),
  };

  const readAppTool: ToolDefinition = {
    name: "read_app",
    description:
      "Inspect a DougBot App's metadata, manifest, bounded source lines, security scan report, or redacted runtime errors.",
    inputSchema: {
      type: "object",
      properties: {
        appId: { type: "string", description: "App id (`la_...`)." },
        part: {
          type: "string",
          enum: ["summary", "source", "errors", "scan"],
          description: "Section to read (default: summary).",
        },
        lineStart: { type: "integer", minimum: 1, description: "1-based start line when part is 'source'." },
        lineEnd: { type: "integer", minimum: 1, description: "1-based inclusive end line when part is 'source'." },
      },
      required: ["appId"],
      additionalProperties: false,
    },
    scope: "",
    execute: (input, ctx) =>
      guard(async () => {
        const appId = assertAppId(input.appId);
        const part =
          input.part === "source" || input.part === "errors" || input.part === "scan" ? input.part : "summary";

        const personId = ctx.runId ? await runPerson(ctx.db, ctx.orgId, ctx.runId).catch(() => null) : null;
        let appView: Awaited<ReturnType<typeof getLocalApp>> | null = null;
        if (personId) {
          appView = await getLocalApp(localAppsDepsOf(ctx), personId, ctx.orgId, appId);
        } else {
          await agentCanAccessApp(ctx, appId);
        }

        if (part === "source") {
          const [latest] = await ctx.db
            .select({ rev: localAppVersions.rev, html: localAppVersions.html })
            .from(localAppVersions)
            .where(and(eq(localAppVersions.orgId, ctx.orgId), eq(localAppVersions.appId, appId)))
            .orderBy(desc(localAppVersions.rev))
            .limit(1);
          if (!latest) throw new NotFoundError("App version not found", "local_app.version_not_found");
          const lines = latest.html.split("\n");
          const totalLines = lines.length;
          const start =
            typeof input.lineStart === "number" && Number.isInteger(input.lineStart) && input.lineStart >= 1
              ? Math.min(input.lineStart, Math.max(totalLines, 1))
              : 1;
          const requestedEnd =
            typeof input.lineEnd === "number" && Number.isInteger(input.lineEnd) && input.lineEnd >= start
              ? input.lineEnd
              : start + SOURCE_DEFAULT_LINES - 1;
          const end = Math.min(requestedEnd, start + SOURCE_MAX_LINES - 1, totalLines);
          const numbered = lines
            .slice(start - 1, end)
            .map((line, i) => `${start + i}: ${line}`)
            .join("\n");
          return {
            content: JSON.stringify(
              {
                appId,
                rev: latest.rev,
                lineStart: start,
                lineEnd: end,
                totalLines,
                truncated: end < totalLines,
                source: numbered,
              },
              null,
              2,
            ),
          };
        }

        if (part === "errors") {
          const [[latest], rows] = await Promise.all([
            ctx.db
              .select({ rev: localAppVersions.rev })
              .from(localAppVersions)
              .where(and(eq(localAppVersions.orgId, ctx.orgId), eq(localAppVersions.appId, appId)))
              .orderBy(desc(localAppVersions.rev))
              .limit(1),
            ctx.db
              .select()
              .from(localAppErrors)
              .where(and(eq(localAppErrors.orgId, ctx.orgId), eq(localAppErrors.appId, appId)))
              .orderBy(desc(localAppErrors.lastSeenAt))
              .limit(50),
          ]);
          if (!latest) throw new NotFoundError("App version not found", "local_app.version_not_found");
          const formatted = rows.map(({ orgId: _, ...r }) => ({
            ...r,
            firstSeenAt: r.firstSeenAt.toISOString(),
            lastSeenAt: r.lastSeenAt.toISOString(),
          }));
          return {
            content: untrustedBlock(
              `local-app:${appId}/errors`,
              JSON.stringify({ appId, rev: latest.rev, errors: formatted }, null, 2),
            ),
          };
        }

        const readHtmlForRev = async (rev: number) => {
          const [row] = await ctx.db
            .select({ html: localAppVersions.html })
            .from(localAppVersions)
            .where(
              and(
                eq(localAppVersions.orgId, ctx.orgId),
                eq(localAppVersions.appId, appId),
                eq(localAppVersions.rev, rev),
              ),
            );
          return row?.html ?? "";
        };

        if (part === "scan") {
          const [[latest], siteRows] = await Promise.all([
            ctx.db
              .select({
                rev: localAppVersions.rev,
                htmlSha256: localAppVersions.htmlSha256,
                manifest: localAppVersions.manifest,
                uses: localAppVersions.uses,
                securityReport: localAppVersions.securityReport,
              })
              .from(localAppVersions)
              .where(and(eq(localAppVersions.orgId, ctx.orgId), eq(localAppVersions.appId, appId)))
              .orderBy(desc(localAppVersions.rev))
              .limit(1),
            appView
              ? Promise.resolve([])
              : ctx.db
                  .select({ visibility: localAppSites.visibility })
                  .from(localAppSites)
                  .where(and(eq(localAppSites.orgId, ctx.orgId), eq(localAppSites.appId, appId))),
          ]);
          if (!latest) throw new NotFoundError("App version not found", "local_app.version_not_found");
          const visibility = appView ? (appView.site?.visibility ?? "private") : (siteRows[0]?.visibility ?? "private");
          const manifest = versionManifest(latest.manifest, latest.uses);
          let report = latest.securityReport as ReturnType<typeof scanApp> | null;
          let htmlSha256 = latest.htmlSha256;
          if (!report || !htmlSha256) {
            const html = await readHtmlForRev(latest.rev);
            if (!report) report = scanApp(html, manifest, visibility, new Date().toISOString());
            if (!htmlSha256) htmlSha256 = appHtmlHash(html);
          }
          return {
            content: JSON.stringify(
              {
                appId,
                rev: latest.rev,
                htmlSha256,
                visibility,
                scanReport: report,
              },
              null,
              2,
            ),
          };
        }

        // Default: summary (project metadata columns only, avoiding TOAST html fetch)
        const [[latest], siteRows, cols, errCountRes] = await Promise.all([
          ctx.db
            .select({
              rev: localAppVersions.rev,
              htmlSha256: localAppVersions.htmlSha256,
              manifest: localAppVersions.manifest,
              uses: localAppVersions.uses,
              securityReport: localAppVersions.securityReport,
            })
            .from(localAppVersions)
            .where(and(eq(localAppVersions.orgId, ctx.orgId), eq(localAppVersions.appId, appId)))
            .orderBy(desc(localAppVersions.rev))
            .limit(1),
          appView
            ? Promise.resolve([])
            : ctx.db
                .select()
                .from(localAppSites)
                .where(and(eq(localAppSites.orgId, ctx.orgId), eq(localAppSites.appId, appId))),
          ctx.db
            .select()
            .from(localAppCollections)
            .where(and(eq(localAppCollections.orgId, ctx.orgId), eq(localAppCollections.appId, appId))),
          ctx.db.execute(
            sql`select count(*)::int as n from (select 1 from ${localAppErrors} where ${localAppErrors.orgId} = ${ctx.orgId}::uuid and ${localAppErrors.appId} = ${appId} limit 100) t`,
          ),
        ]);
        if (!latest) throw new NotFoundError("App version not found", "local_app.version_not_found");
        const site = siteRows[0];
        const manifest = versionManifest(latest.manifest, latest.uses);
        const htmlSha256 = latest.htmlSha256 ?? appHtmlHash(await readHtmlForRev(latest.rev));
        const errorsCount = Number(rowsOf<{ n: number }>(errCountRes)[0]?.n ?? 0);

        const summary = {
          appId,
          name: appView?.name ?? null,
          latestRev: latest.rev,
          activeRev: appView?.activeRev ?? latest.rev,
          pinnedRev: appView?.pinnedRev ?? null,
          htmlSha256,
          manifest,
          site:
            appView?.site ??
            (site
              ? {
                  slug: site.slug,
                  visibility: site.visibility,
                  authPolicy: site.authPolicy,
                  allowAnonInbox: site.allowAnonInbox,
                  searchable: site.searchable,
                  publishedAt: site.publishedAt?.toISOString() ?? null,
                  pausedAt: site.pausedAt?.toISOString() ?? null,
                }
              : null),
          collections: cols.map((c) => ({
            env: c.env,
            name: c.name,
            preset: c.preset,
            fields: c.fields,
            approvedWriteFields: c.approvedWriteFields,
            recordsCount: c.recordsCount,
            bytesUsed: c.bytesUsed,
          })),
          scanReport: latest.securityReport ?? null,
          errorsCount,
        };
        return { content: JSON.stringify(summary, null, 2) };
      }),
  };

  const queryAppDataTool: ToolDefinition = {
    name: "query_app_data",
    description:
      "Read or aggregate records in a DougBot App collection (`draft` or `live`). Results are wrapped as untrusted external data.",
    inputSchema: {
      type: "object",
      properties: {
        appId: { type: "string", description: "App id (`la_...`)." },
        collection: { type: "string", description: "Declared collection name." },
        env: { type: "string", enum: ["draft", "live"], description: "Environment (default: draft)." },
        op: { type: "string", enum: ["list", "get", "aggregate"], description: "Query operation (default: list)." },
        id: { type: "string", description: "Record UUID (required when op is 'get')." },
        filters: {
          type: "array",
          items: {
            type: "object",
            properties: {
              field: { type: "string" },
              op: { type: "string", enum: ["eq", "neq", "lt", "lte", "gt", "gte", "in"] },
              value: {},
            },
            required: ["field", "op", "value"],
          },
        },
        sort: {
          type: "object",
          properties: {
            field: { type: "string" },
            direction: { type: "string", enum: ["asc", "desc"] },
          },
          required: ["field"],
        },
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        aggregate: {
          type: "object",
          properties: {
            op: { type: "string", enum: ["count", "sum", "avg", "min", "max"] },
            field: { type: "string" },
            groupBy: { type: "string" },
            filters: { type: "array", items: { type: "object" } },
          },
          required: ["op"],
        },
      },
      required: ["appId", "collection"],
      additionalProperties: false,
    },
    scope: "",
    execute: (input, ctx) =>
      guard(async () => {
        const appId = assertAppId(input.appId);
        const collection = typeof input.collection === "string" ? input.collection.trim() : "";
        if (!collection) throw new ValidationError("Collection name is required.", "local_app.invalid_collection");
        const env: AppEnvironment = input.env === "live" ? "live" : "draft";
        const op = input.op === "get" || input.op === "aggregate" ? input.op : "list";

        const personId = ctx.runId ? await runPerson(ctx.db, ctx.orgId, ctx.runId).catch(() => null) : null;
        let principal: AppPrincipal;
        if (personId) {
          await requireVisibleApp(localAppsDepsOf(ctx), personId, ctx.orgId, appId, "read");
          principal = {
            kind: "member",
            appUserId: personId,
            memberUserId: personId,
            email: null,
            name: null,
            role: "admin",
            team: true,
          };
        } else {
          await agentCanAccessApp(ctx, appId);
          const [col] = await ctx.db
            .select({ preset: localAppCollections.preset })
            .from(localAppCollections)
            .where(
              and(
                eq(localAppCollections.orgId, ctx.orgId),
                eq(localAppCollections.appId, appId),
                eq(localAppCollections.env, env),
                eq(localAppCollections.name, collection),
              ),
            );
          if (col?.preset === "personal") {
            throw new ForbiddenError("Routines cannot read personal user collections.", "local_app.forbidden");
          }
          const auth = ctx.runId ? await runAuthorityById(ctx.db, ctx.orgId, ctx.runId).catch(() => null) : null;
          const creatorId = auth && auth.kind === "routine" ? (auth.brief?.creatorUserId ?? null) : null;
          principal = {
            kind: "member",
            appUserId: creatorId ?? ctx.agentId,
            memberUserId: creatorId ?? ctx.agentId,
            email: null,
            name: null,
            role: "admin",
            team: true,
          };
        }

        const recordCtx = { orgId: ctx.orgId, appId, env, collection, principal };
        const recordDeps = localAppsDepsOf(ctx);

        let result: unknown;
        if (op === "get") {
          const id = typeof input.id === "string" ? input.id : "";
          result = await getAppRecord(recordDeps, recordCtx, id);
        } else if (op === "aggregate") {
          const agg = (input.aggregate ?? {}) as AppDbAggregateInput;
          result = await aggregateAppRecords(recordDeps, recordCtx, {
            op: agg.op,
            field: agg.field,
            groupBy: agg.groupBy,
            filters: (agg.filters ?? input.filters) as AppDbFilter[] | undefined,
          });
        } else {
          const limit = typeof input.limit === "number" ? Math.min(Math.max(1, Math.floor(input.limit)), 100) : 50;
          result = await listAppRecords(recordDeps, recordCtx, {
            filters: input.filters as AppDbFilter[] | undefined,
            sort: input.sort as { field: string; direction?: "asc" | "desc" } | undefined,
            cursor: typeof input.cursor === "string" ? input.cursor : undefined,
            limit,
          });
        }

        return {
          content: untrustedBlock(`local-app:${appId}/${env}/${collection}`, JSON.stringify(result, null, 2)),
        };
      }),
  };

  const writeAppDataTool: ToolDefinition = {
    name: "write_app_data",
    description:
      "Create or update a record in a DougBot App collection (`draft` or `live`). On `published` collections, only `approvedWriteFields` without PII are permitted.",
    inputSchema: {
      type: "object",
      properties: {
        appId: { type: "string", description: "App id (`la_...`)." },
        collection: { type: "string", description: "Declared collection name." },
        env: { type: "string", enum: ["draft", "live"], description: "Environment (default: draft)." },
        mode: { type: "string", enum: ["create", "update"], description: "Write mode (default: create)." },
        id: { type: "string", description: "Record UUID (required when mode is 'update')." },
        ifVersion: {
          type: "integer",
          minimum: 1,
          description: "Expected record version (required when mode is 'update').",
        },
        data: { type: "object", description: "Record fields matching the collection schema." },
      },
      required: ["appId", "collection", "data"],
      additionalProperties: false,
    },
    scope: "",
    execute: (input, ctx) =>
      guard(async () => {
        const appId = assertAppId(input.appId);
        const collection = typeof input.collection === "string" ? input.collection.trim() : "";
        if (!collection) throw new ValidationError("Collection name is required.", "local_app.invalid_collection");
        const env: AppEnvironment = input.env === "live" ? "live" : "draft";
        const mode = input.mode === "update" ? "update" : "create";
        const data =
          input.data && typeof input.data === "object" && !Array.isArray(input.data)
            ? (input.data as Record<string, unknown>)
            : null;
        if (!data) throw new ValidationError("data must be a JSON object.", "local_app.invalid_record");

        const mutation =
          mode === "update"
            ? (() => {
                const id = typeof input.id === "string" ? input.id : "";
                const ifVersion = typeof input.ifVersion === "number" ? input.ifVersion : 0;
                if (!id || !Number.isInteger(ifVersion) || ifVersion < 1) {
                  throw new ValidationError(
                    "mode 'update' requires record 'id' and positive integer 'ifVersion'.",
                    "local_app.invalid_record",
                  );
                }
                return { op: "update" as const, id, data, ifVersion };
              })()
            : { op: "create" as const, data };

        const record = await writeAppRecordsFromAgent(
          localAppsDepsOf(ctx),
          { orgId: ctx.orgId, appId, env, collection, agentId: ctx.agentId },
          mutation,
        );
        return {
          content: JSON.stringify({ ok: true, env, collection, record }, null, 2),
          data: { appId, env, collection, record },
        };
      }),
  };

  // Human-only publishing in V1: intentionally NO publish_app tool.
  const allTools: ToolDefinition[] = [
    createAppTool,
    writeAppTool,
    editAppTool,
    readAppTool,
    queryAppDataTool,
    writeAppDataTool,
  ];

  return {
    name: "local-apps",
    tools: async () => (deps.enabled === false ? [] : allTools),
  };
}
