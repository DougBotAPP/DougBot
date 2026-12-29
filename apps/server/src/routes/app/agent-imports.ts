import { connectorOAuthApps } from "@dougbot/config";
import {
  ARTIFACT_LIMITS,
  applyImport,
  attachmentDisposition,
  copyImportedFile,
  exportBundle,
  IMPORT_KINDS,
  IMPORT_LIMITS,
  importedSources,
  NEW_AGENT_DEFAULTS,
  NOTE_KINDS,
  readGithubImport,
  ValidationError,
} from "@dougbot/engine";
import { IMPORT_FORMATS, IMPORT_SKIP_REASONS } from "@dougbot/tokens/imports";
import { z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { apiError, errorResponse } from "../../http/errors";
import { githubAppOf } from "../github-app";
import {
  type AppDeps,
  described,
  errors,
  json,
  MULTIPART_SLACK_BYTES,
  objectBody,
  organizationRoutes,
  returns,
  routineConnectorDeps,
  scalar,
} from "./context";

const tags = ["Agents"];

const ImportedFiles = z
  .object({
    files: z.array(
      z.object({
        path: described.text("Relative to the linked folder, or the file's name."),
        text: scalar.text,
      }),
    ),
    skipped: z
      .array(scalar.text)
      .optional()
      .openapi({ description: "Files that fit the list but not the limits (200 files, 8 MB), not read." }),
  })
  .openapi("AgentImportFiles");

const Key = z.string().min(1).max(200);

/** Like the routines' schedule rule, but as other apps write it (nulls, no zone); the engine checks it. */
const BundleRule = z.object({
  freq: z.enum(["once", "hourly", "daily", "weekly", "monthly", "yearly"]),
  interval: scalar.optionalInteger,
  byWeekday: z.array(z.string().max(8)).max(14).optional(),
  byMonthDay: z.array(scalar.integer).max(31).optional(),
  byMonth: z.array(scalar.integer).max(12).optional(),
  bySetPos: z
    .union([scalar.integer, z.array(scalar.integer).max(10)])
    .nullable()
    .optional(),
  time: z.string().max(5).optional(),
  times: z.array(z.string().max(5)).max(24).optional(),
  timezone: z.string().max(64).nullable().optional(),
  start: z.string().max(10).nullable().optional(),
  until: z.string().max(10).nullable().optional(),
  count: z.number().int().nullable().optional(),
});

/**
 * `MigrationBundle` (ADR 0055). Text may be longer than our limits (the
 * import cuts it and reports `trimmed`); these caps only bound the request.
 */
const Bundle = z
  .object({
    format: z.enum(IMPORT_FORMATS),
    version: z.literal(1),
    source: z.object({
      app: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,39}$/),
      ref: z.string().min(1).max(500),
      name: z.string().max(1000),
      files: z.array(z.string().max(1000)).max(10_000),
    }),
    agents: z
      .array(
        z.object({
          key: Key,
          name: z.string().max(1000),
          handle: z.string().max(200),
          role: z.string().max(10_000),
          instructions: z.string().max(1_000_000),
          model: z.string().max(200).nullable(),
          appearance: z.object({
            color: z.string().max(40).optional(),
            eyes: z.string().max(40).optional(),
            accessory: z.string().max(40).optional(),
          }),
          skills: z.array(Key).max(IMPORT_LIMITS.skills),
        }),
      )
      .max(IMPORT_LIMITS.agents),
    skills: z.array(z.object({ key: Key, markdown: z.string().max(1_000_000) })).max(IMPORT_LIMITS.skills),
    channels: z
      .array(
        z.object({
          key: Key,
          name: z.string().max(200),
          topic: z.string().max(100_000),
          agents: z.array(z.object({ key: Key, autoReply: scalar.boolean })).max(IMPORT_LIMITS.agents),
        }),
      )
      .max(IMPORT_LIMITS.channels),
    routines: z
      .array(
        z.object({
          key: Key,
          name: z.string().max(1000),
          agent: Key,
          prompt: z.string().max(100_000),
          channel: Key.nullable(),
          trigger: z.union([
            z.object({ cron: z.string().max(200), timezone: z.string().max(64).nullable() }),
            z.object({ rule: BundleRule }),
            z.object({ at: z.string().max(40) }),
          ]),
        }),
      )
      .max(IMPORT_LIMITS.routines),
    notes: z
      .array(
        z.object({
          key: Key,
          agent: Key.nullable(),
          kind: z.enum(NOTE_KINDS),
          title: z.string().max(10_000).optional(),
          content: z.string().max(100_000),
        }),
      )
      .max(IMPORT_LIMITS.notes),
    todo: z
      .array(
        z.object({
          kind: z.enum(["connection", "app", "secret", "model", "file"]),
          label: z.string().max(500),
          url: z.string().max(2000).optional(),
          agents: z.array(Key).max(IMPORT_LIMITS.agents),
        }),
      )
      .max(1000),
    leftOut: z.array(z.object({ kind: z.string().max(40), label: z.string().max(500) })).max(100_000),
  })
  .openapi("MigrationBundle");

const ImportPlan = z
  .object({
    items: z.array(
      z.object({
        kind: z.enum(IMPORT_KINDS),
        key: scalar.text,
        label: scalar.text,
        action: z.enum(["create", "update", "unchanged", "skip"]),
        reason: z.enum(IMPORT_SKIP_REASONS).optional().openapi({
          description: "Why it is skipped; on a create or update, a note (default model, channel joined).",
        }),
        trimmed: z.array(scalar.text).optional().openapi({ description: "Fields cut to fit our limits." }),
        renamedTo: described.optionalText(
          "The @handle an agent gets when it isn't the bundle's: that one was taken, or is an id.",
        ),
        targetId: scalar.optionalText,
      }),
    ),
  })
  .openapi("ImportPlan");

const ImportedFile = z
  .object({
    status: z.enum(["created", "exists"]).openapi({
      description: "`exists`: the folder had a file with that name already, and it stays as it was.",
    }),
    artifactId: scalar.uuid,
    title: described.text("`<folder>/<path>`."),
    folder: described.text("The agent's folder in the Drive: its name."),
  })
  .openapi("ImportedFile");

const ImportedSources = z
  .object({
    sources: z.array(
      z.object({
        app: described.text("The app it came from (`openbotrun`, `openmausbot`, `dougbot`…)."),
        ref: described.text("The package or workspace in that app."),
        counts: z.object({
          agent: scalar.integer,
          skill: scalar.integer,
          channel: scalar.integer,
          routine: scalar.integer,
          note: scalar.integer,
        }),
      }),
    ),
  })
  .openapi("ImportedSources");

/**
 * Bring agents and what's around them from another app (or another
 * DougBot): the backend reads the files behind a GitHub link (only
 * github.com and raw.githubusercontent.com over HTTPS, 15 s per request);
 * the web app parses them into a bundle, plans it here and applies the
 * items picked. Admins also download this workspace as a bundle.
 */
export function agentImportRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);
  app.use(
    "/organizations/:orgId/imports",
    bodyLimit({
      maxSize: IMPORT_LIMITS.bodyBytes,
      onError: (c) => apiError(c, 413, "import.too_large", "The import is too large (max 32 MB)"),
    }),
  );
  app.use(
    "/organizations/:orgId/imports/files",
    bodyLimit({
      maxSize: ARTIFACT_LIMITS.heldFileBytes + MULTIPART_SLACK_BYTES,
      onError: (c) => {
        const maxMb = ARTIFACT_LIMITS.heldFileBytes / 1024 / 1024;
        return apiError(c, 413, "artifact.file_too_large", `The file is too large (max ${maxMb} MB)`, { maxMb });
      },
    }),
  );

  // A private repository is read with the workspace's GitHub: the GitHub App's token for it, else the GitHub
  // connection's. Tokens stay here.
  const github = {
    connectors: {
      db: deps.db,
      keyWrappers: [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers],
      oauthApps: connectorOAuthApps(deps.config),
      publicUrl: deps.config.PUBLIC_URL,
      http: deps.extras?.http,
    },
    get app() {
      return githubAppOf(deps);
    },
  };

  workspace.post(
    "/agent-imports/github",
    {
      summary: "Read the files behind a GitHub link to import (nothing is saved)",
      description:
        "A file link reads that file. A folder link reads, relative to the folder: its Markdown/JSON/YAML, `agents/` (one level of folders), `skills/` (SKILL.md and other Markdown), `cron/jobs.json` and `memory/*.md` (newest first), up to 200 files and 8 MB (4 MB per file). A private repository (github.com answers 404) is read through the workspace's GitHub for who edits any agent: the GitHub App's token for it, else the GitHub connection's, never sent to the app. `github.repo_missing` says in `connection` how the GitHub connection fared (`none`, `refused`, `ok`) and in `app` whether the GitHub App is installed on some account for the workspace.",
      body: objectBody({
        url: z
          .string()
          .max(2000)
          .refine((value) => {
            try {
              const u = new URL(value);
              return u.protocol === "https:" && ["github.com", "raw.githubusercontent.com"].includes(u.hostname);
            } catch {
              return false;
            }
          }, "Only https://github.com or https://raw.githubusercontent.com links"),
      }),
      responses: returns.ok(ImportedFiles),
    },
    async (c, { orgId }, userId) => {
      const result = await readGithubImport(
        { db: deps.db, fetch: deps.extras?.http, resolveHost: deps.extras?.resolveHost, github },
        userId,
        orgId,
        c.req.valid("json").url,
      );
      return c.json(result, 200);
    },
  );

  workspace.post(
    "/imports",
    {
      summary: "Plan (dryRun) or apply an import (admins)",
      description: `Every item comes back as create, update (made by an earlier import of this package and changed), unchanged or skip with the reason. Applying never brings chat history; routines arrive active (with their next run) and skills on for the agents that had them. One apply creates or updates at most ${IMPORT_LIMITS.perApply} items (\`import.too_many_items\`): apply a big import in chunks of \`pick\`, in the plan's order; each call is safe to repeat.`,
      body: objectBody({
        bundle: Bundle,
        dryRun: scalar.boolean,
        pick: z
          .array(z.string().max(300))
          .max(20_000)
          .optional()
          .openapi({ description: "`kind:key` of the items to apply; default every item." }),
      }),
      responses: { 200: json(ImportPlan), ...errors, 413: errorResponse("Over 32 MB") },
    },
    async (c, { orgId }, userId) => {
      const blobs = deps.extras?.artifacts?.blobs;
      if (!blobs) throw new Error("storage is not configured on this server");
      const plan = await applyImport(
        { db: deps.db, blobs, pubsub: deps.adapters.pubsub, connectors: routineConnectorDeps(deps) },
        userId,
        orgId,
        c.req.valid("json"),
        NEW_AGENT_DEFAULTS,
      );
      return c.json(plan, 200);
    },
  );

  workspace.post(
    "/imports/files",
    {
      summary: "Copy one of an imported agent's files into its folder in the Drive (admins)",
      description:
        "The file lands as `<agent's name>/<path>`, keeping the source's folders, made by the agent and seen by the whole workspace. A name the folder already has is never overwritten (`exists`). Files with keys or sign-ins are refused (`import.secret_file`). The Drive's limits apply: 50 MB a file, the workspace's storage and daily uploads (409).",
      body: {
        required: true,
        content: {
          "multipart/form-data": {
            schema: z.object({
              file: z.any().openapi({ type: "string", format: "binary", description: "The file (≤ 50 MB)." }),
              agentId: scalar.uuid,
              path: z.string().min(1).max(1000).openapi({ description: "Where it goes in the agent's folder." }),
              note: z.string().max(500).optional().openapi({ description: "For its first version." }),
            }),
          },
        },
      },
      responses: {
        200: json(ImportedFile, "Already there: it stays as it was"),
        201: json(ImportedFile, "Copied"),
        413: errorResponse("The file is too large"),
        ...errors,
      },
    },
    async (c, { orgId }, userId) => {
      const artifacts = deps.extras?.artifacts;
      if (!artifacts) throw new Error("storage is not configured on this server");
      const form = c.req.valid("form");
      if (!(form.file instanceof File)) {
        throw new ValidationError("send the file in the field file", "artifact.file_required");
      }
      // Read whole in memory: an import's file keeps 50 MB, under a conversation's 2 GB.
      if (form.file.size > ARTIFACT_LIMITS.heldFileBytes) {
        const maxMb = ARTIFACT_LIMITS.heldFileBytes / 1024 / 1024;
        throw new ValidationError(`the file is too large (max ${maxMb} MB)`, "artifact.file_too_large", { maxMb });
      }
      const copied = await copyImportedFile(artifacts, userId, orgId, {
        agentId: form.agentId,
        path: form.path,
        name: form.file.name,
        bytes: new Uint8Array(await form.file.arrayBuffer()),
        contentType: form.file.type || null,
        note: form.note ?? null,
      });
      return c.json(copied, copied.status === "created" ? 201 : 200);
    },
  );

  workspace.get(
    "/imports",
    {
      summary: "What this workspace brought from other apps (admins)",
      description:
        "One entry per source package, in the order they first came, with how many of each kind came. A channel that was here already isn't counted.",
      responses: returns.ok(ImportedSources),
    },
    async (c, { orgId }, userId) => {
      const sources = await importedSources(deps.db, userId, orgId);
      return c.json({ sources }, 200);
    },
  );

  workspace.get(
    "/export",
    {
      summary: "Download this workspace as an import bundle (admins)",
      description:
        "Agents, skills (SKILL.md), public channels with their agents, scheduled routines and the memory everyone can see. Never keys, connections, computers, runs, usage, audit or messages.",
      responses: returns.ok(Bundle),
    },
    async (c, { orgId }, userId) => {
      const bundle = await exportBundle(deps.db, userId, orgId);
      const day = new Date().toISOString().slice(0, 10);
      return c.json({ ...bundle, format: IMPORT_FORMATS[0] }, 200, {
        "content-disposition": attachmentDisposition(`dougbot-${day}.json`),
      });
    },
  );

  return app;
}
