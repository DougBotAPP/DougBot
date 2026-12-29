import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents";
import { users } from "./auth";
import { channels } from "./chat";
import { cascadeUuid, timestampNow, timestamptz, uuidV7PrimaryKey } from "./columns";
import { organizations } from "./tenancy";

/**
 * Platform blob storage in Postgres: the fallback when the deployment has
 * neither a bucket (S3_*) nor a folder on disk (FILES_DIR). Keys start with
 * `orgs/{org_id}/` or `org-logos/{org_id}/` (the row carries that org and is
 * deleted with it) or `avatars/{user_id}/` (a person's photo, shown in every
 * org they are in, so org_id is null). Content is base64 (artifacts are
 * small; big files belong in a bucket).
 */
export const blobs = pgTable(
  "blobs",
  {
    key: text().primaryKey(),
    orgId: uuid().references(() => organizations.id, { onDelete: "cascade" }),
    contentType: text().notNull(),
    size: integer().notNull(),
    content: text().notNull(),
    createdAt: timestampNow(),
  },
  (t) => [index().on(t.orgId)],
);

/**
 * `s3` = the org's own S3-compatible bucket. `google_drive` and `onedrive` stay in the type unused: no native storage
 * there is planned, those services connect through Conectores (ADR 0107).
 */
export const storageKindEnum = pgEnum("storage_kind", ["s3", "google_drive", "onedrive"]);
/**
 * `tested`: passed the probe, waiting to be switched on; `failed`: the probe
 * failed; `active`: where new files go (one per org; none = platform storage);
 * `inactive`: replaced, still read for the files written to it.
 */
export const storageStatusEnum = pgEnum("storage_status", ["tested", "failed", "active", "inactive"]);

/**
 * An organization's own storage. Rows are never edited after the probe: new
 * settings are a new row, so every stored object keeps pointing at the
 * settings it was written with. The secret is envelope-encrypted like
 * provider keys and bound to (org_id, id); only hints come back.
 */
export const storageConfigs = pgTable(
  "storage_configs",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    kind: storageKindEnum().notNull(),
    /** `s3`: `{ endpoint, region, bucket, prefix, pathStyle, accessKeyId }` (no secret). */
    options: jsonb().$type<Record<string, unknown>>().notNull(),
    secretCiphertext: text(),
    wrappedDataKey: text(),
    kekId: text(),
    accessKeyHint: text().notNull().default(""),
    secretHint: text().notNull().default(""),
    /** SHA-256 of the settings and keys, to match a save with the test that passed. */
    fingerprint: text().notNull(),
    status: storageStatusEnum().notNull(),
    lastError: text(),
    verifiedAt: timestamptz(),
    createdByUserId: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  (t) => [
    index().on(t.orgId, t.status),
    uniqueIndex("storage_configs_one_active").on(t.orgId).where(sql`${t.status} = 'active'`),
  ],
);

export const storageMigrationStatusEnum = pgEnum("storage_migration_status", ["running", "failed", "done"]);

/**
 * Copying an org's existing objects to its current storage (admin-started
 * job `storage.migrate`). Resumable: objects already at the target are
 * skipped, and `cursor` remembers how far it got.
 */
export const storageMigrations = pgTable(
  "storage_migrations",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    /** Target; null = platform storage. */
    toStorageConfigId: uuid(),
    status: storageMigrationStatusEnum().notNull().default("running"),
    copied: integer().notNull().default(0),
    total: integer().notNull().default(0),
    /** Last artifact version id copied (ids are time-ordered). */
    cursor: uuid(),
    error: text(),
    startedByUserId: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
    finishedAt: timestamptz(),
  },
  (t) => [index().on(t.orgId, t.createdAt)],
);

/**
 * Who changed what (storage settings, artifacts…) and every tool call an
 * agent made that matters (`tool.call`, from the Tool Gateway). Append-only;
 * read by admins (`listAudit`). No foreign key to agents, runs or people: the
 * record outlives them.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    /** `person`, `agent` or `system`. */
    actorType: text().notNull(),
    actorId: text(),
    /** e.g. `storage.activated`, `artifact.version_created`, `tool.call`. */
    action: text().notNull(),
    targetType: text().notNull(),
    targetId: text(),
    details: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    /** An agent's: the run it happened in. */
    runId: uuid(),
    /** An agent's: the conversation it belongs to (a routine's: where it delivers). */
    channelId: uuid(),
    /** An agent's: the person behind the run (ADR 0053); null for a routine or nobody. */
    onBehalfOfUserId: text(),
    /** A tool call's: `done`, `failed`, `refused` or `pending` (waiting for a person). Null for the rest. */
    outcome: text().$type<AuditOutcome>(),
    createdAt: timestampNow(),
    /**
     * The workspace's hash chain (docs/adr/doug-0152-auditable-ai-governance.md): its place from 1, the hash of the row
     * before it and its own (`audit-chain.ts`). Null only on rows written before the chain, until `chainBackfill`.
     * Made by `EXTRA_COLUMNS`.
     */
    seq: bigint({ mode: "number" }),
    prevHash: text(),
    hash: text(),
    /** The bulk operation it belongs to (`withAuditOperation`), folded into one line by the reader. */
    operationId: uuid(),
    /** What set the change off (`AuditCause`): a message, an approval, a routine, a run, a job, a sync or a request. */
    cause: jsonb().$type<AuditCause>(),
  },
  // The reader pages newest first by id (UUIDv7, so in time order): one index for the whole log, one per actor.
  (t) => [
    index().on(t.orgId, t.createdAt),
    index().on(t.orgId, t.id),
    index().on(t.orgId, t.actorType, t.actorId, t.id),
    uniqueIndex("audit_log_org_seq").on(t.orgId, t.seq),
    index("audit_log_operation").on(t.orgId, t.operationId),
  ],
);

export type AuditOutcome = "done" | "failed" | "refused" | "pending";

export interface AuditCause {
  type: "message" | "approval" | "routine" | "run" | "job" | "sync" | "request";
  id: string | null;
}

/**
 * A workspace's chain head signed with the server's own Ed25519 key, daily (docs/adr/doug-0152-auditable-ai-governance.md):
 * what the rows can't say about themselves, kept outside them. Made by `EXTRA_COLUMNS`.
 */
export const auditCheckpoints = pgTable(
  "audit_checkpoints",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    seq: bigint({ mode: "number" }).notNull(),
    hash: text().notNull(),
    signedAt: timestampNow(),
    /** Base64 Ed25519 signature over `checkpointMessage` (`audit-chain.ts`). */
    signature: text().notNull(),
    /** The public key's fingerprint, so a rotated key still checks the checkpoints it signed. */
    keyId: text().notNull(),
  },
  (t) => [index().on(t.orgId, t.seq)],
);

export const artifactKindEnum = pgEnum("artifact_kind", [
  "document",
  "table",
  "diff",
  "html",
  "diagram",
  "file",
  "block",
  "poll",
  "choices",
  // Live files, edited together through `live_docs` (ADR 0196).
  "spreadsheet",
  "slides",
  "canvas",
]);

/**
 * Files people and agents make (Drive): documents, tables, diffs, HTML
 * pages, diagrams, and binary files as is (`file`, ADR 0025). Visibility comes from the channel of origin (null =
 * the whole organization), widened by `share` (ADR 0157). Content lives in the blob store, one object per
 * version (`artifact_versions`).
 */
export const artifacts = pgTable(
  "artifacts",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    kind: artifactKindEnum().notNull(),
    title: text().notNull(),
    channelId: uuid(),
    threadId: uuid(),
    /** `html` is always untrusted: the app renders it only in a sandboxed iframe on another origin. */
    untrusted: boolean().notNull().default(false),
    /** Listed in the Drive and found by search. False for what lives in a conversation (ADR 0113): blocks and polls. */
    inDrive: boolean().notNull().default(true),
    /** Text for search (first part of the latest version). */
    excerpt: text().notNull().default(""),
    /**
     * Who sees it past its conversation (ADR 0157): `conversation` adds nobody, `people` adds `shareUserIds`, whoever
     * holds one of `shareRoleIds` and administrators, `everyone` the whole workspace.
     */
    share: text().$type<"conversation" | "people" | "everyone">().notNull().default("conversation"),
    shareUserIds: text().array().notNull().default(sql`'{}'::text[]`),
    shareRoleIds: uuid().array().notNull().default(sql`'{}'::uuid[]`),
    currentVersion: integer().notNull().default(1),
    /**
     * A live file's conversation (ADR 0199): a channel of kind `file` and the thread root in it, made on first use. No
     * foreign key to the root (`messages` is partitioned).
     */
    conversationChannelId: uuid().references((): AnyPgColumn => channels.id, { onDelete: "set null" }),
    conversationRootId: uuid(),
    createdByType: text().notNull(),
    createdById: text().notNull(),
    updatedByType: text().notNull(),
    updatedById: text().notNull(),
    deletedAt: timestamptz(),
    /**
     * The Drive folder it is filed in (docs/adr/doug-0036-drive-folders.md); null: the top of the Drive. Filing never
     * changes who sees it. Created by `EXTRA_COLUMNS`.
     */
    folderId: uuid().references((): AnyPgColumn => driveFolders.id, { onDelete: "set null" }),
    /**
     * A draft: past this time with no new version it goes to the trash on its own (`trashExpiredDrafts`); null: kept.
     * Created by `EXTRA_COLUMNS`.
     */
    expiresAt: timestamptz(),
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  (t) => [index().on(t.orgId, t.updatedAt), index().on(t.channelId), uniqueIndex().on(t.conversationChannelId)],
);

/**
 * A folder of the Drive (docs/adr/doug-0036-drive-folders.md): a name under a parent (null: the top), made by a person
 * or an agent. Every member and agent of the workspace sees the folders; the files in one keep their own audience.
 * Created by `EXTRA_COLUMNS`, outside the numbered migrations.
 */
export const driveFolders = pgTable(
  "drive_folders",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    parentId: uuid().references((): AnyPgColumn => driveFolders.id, { onDelete: "set null" }),
    name: text().notNull(),
    createdByType: text().$type<"agent" | "person">().notNull(),
    createdById: text().notNull(),
    createdAt: timestampNow(),
    updatedAt: timestampNow(),
  },
  (t) => [index("drive_folders_org").on(t.orgId, t.parentId)],
);

/** One saved version of an artifact: where its bytes are, who made it and why. */
export const artifactVersions = pgTable(
  "artifact_versions",
  {
    id: uuidV7PrimaryKey(),
    orgId: uuid().notNull(),
    artifactId: cascadeUuid(() => artifacts.id),
    version: integer().notNull(),
    /** The storage it was written to (null = platform). Never changes except by a migration. */
    storageConfigId: uuid(),
    blobKey: text().notNull(),
    contentType: text().notNull(),
    size: integer().notNull(),
    sha256: text().notNull(),
    /** `file` versions: the original file name (`report.pdf`). */
    fileName: text(),
    /** A picture's own size, from its header when it was stored: drawn in its proportions before it loads. */
    width: integer(),
    height: integer(),
    note: text(),
    authorType: text().notNull(),
    authorId: text().notNull(),
    runId: uuid(),
    createdAt: timestampNow(),
  },
  (t) => [unique().on(t.artifactId, t.version), index().on(t.orgId, t.storageConfigId)],
);

/**
 * A version of a delivery a person approved (docs/adr/doug-0195-delivery-kit.md): one row per version, so several
 * versions of one file can be approved and "Baixar aprovados" takes exactly those. Removed when the approval is taken
 * back, and with its file. Created by `EXTRA_COLUMNS`.
 */
export const artifactApprovals = pgTable(
  "artifact_approvals",
  {
    orgId: cascadeUuid(() => organizations.id),
    artifactId: cascadeUuid(() => artifacts.id),
    version: integer().notNull(),
    approvedByUserId: text().references(() => users.id, { onDelete: "set null" }),
    approvedAt: timestampNow(),
  },
  (t) => [
    primaryKey({ columns: [t.artifactId, t.version] }),
    index("artifact_approvals_org").on(t.orgId, t.artifactId),
  ],
);

/**
 * A one-time upload of a file from an agent's computer to the Drive
 * (`upload_file`, ADR 0025): pending until the machine pushes the bytes
 * (`PUT /api/machines/uploads/{id}`), then `done` with the artifact and
 * version it became. Expires after 10 minutes.
 */
export const artifactUploads = pgTable(
  "artifact_uploads",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    agentId: uuid().notNull(),
    runId: uuid(),
    /** The run's channel and thread: completion acts as the agent there. */
    channelId: uuid().notNull(),
    threadId: uuid(),
    /** `machine:<machine id>`. */
    computer: text().notNull(),
    /** Only this machine may complete it. */
    machineId: uuid(),
    /** Workspace-relative path on the computer. */
    path: text().notNull(),
    title: text(),
    note: text(),
    /** Set: the upload is a new version of this `file` artifact. */
    targetArtifactId: uuid(),
    /** `pending`, `storing` (bytes arrived, being saved), `done` or `failed`. */
    status: text().notNull().default("pending"),
    maxBytes: integer().notNull(),
    artifactId: uuid(),
    version: integer(),
    error: text(),
    expiresAt: timestamptz().notNull(),
    createdAt: timestampNow(),
    completedAt: timestamptz(),
  },
  (t) => [
    index().on(t.orgId, t.createdAt),
    foreignKey({ columns: [t.orgId, t.agentId], foreignColumns: [agents.orgId, agents.id] }).onDelete("cascade"),
  ],
);

/**
 * A poll's state (ADR 0113); its question and options are the artifact's content. Open until `closesAt`, or until
 * everyone in the conversation has voted; the agent that started it (`runId`) then hears the result.
 */
export const polls = pgTable(
  "polls",
  {
    artifactId: uuid()
      .primaryKey()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    orgId: cascadeUuid(() => organizations.id),
    runId: uuid().notNull(),
    closesAt: timestamptz().notNull(),
    closedAt: timestamptz(),
    createdAt: timestampNow(),
  },
  (t) => [index().on(t.orgId)],
);

/** One person's choice in a poll: a row per option they marked. */
export const pollVotes = pgTable(
  "poll_votes",
  {
    id: uuidV7PrimaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    artifactId: cascadeUuid(() => polls.artifactId),
    userId: text().notNull(),
    option: integer().notNull(),
    createdAt: timestampNow(),
  },
  (t) => [uniqueIndex("poll_votes_choice").on(t.artifactId, t.userId, t.option), index().on(t.orgId)],
);

/**
 * A choice card's answer (ADR 0124); its questions and options are the artifact's content. One answer per card, the
 * first one in: `picks` holds the option chosen for each question, in order. The person's reply message carries it
 * to the agent.
 */
export const choiceAnswers = pgTable(
  "choice_answers",
  {
    artifactId: uuid()
      .primaryKey()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    orgId: cascadeUuid(() => organizations.id),
    userId: text().notNull(),
    picks: integer().array().notNull(),
    messageId: uuid(),
    createdAt: timestampNow(),
  },
  (t) => [index().on(t.orgId)],
);

/**
 * What the people in a conversation set in a live block (ADR 0113): one state for everyone, per version of the block,
 * so all who look at it see the same and the agent reads it. `changes` says who last set each value and when, and
 * whether the server drew it (`drawn`: among how many options).
 */
export const blockStates = pgTable(
  "block_states",
  {
    artifactId: cascadeUuid(() => artifacts.id),
    version: integer().notNull(),
    orgId: cascadeUuid(() => organizations.id),
    state: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    changes: jsonb().$type<Record<string, { by: string; at: string; drawn?: number }>>().notNull().default({}),
    /** Goes up on every change: an app keeps the newest it heard (a reply and a socket event can cross). */
    rev: integer().notNull().default(0),
    updatedAt: timestampNow(),
  },
  (t) => [primaryKey({ columns: [t.artifactId, t.version] }), index().on(t.orgId)],
);
