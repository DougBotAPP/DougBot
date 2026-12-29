import { type CutPicture, createFfmpegPictureCut } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import {
  ARTIFACT_LIMITS,
  ARTIFACT_PAGE_MAX,
  type ArtifactDeps,
  type ArtifactView,
  addFileVersion,
  answerChoices,
  artifactDownload,
  artifactFile,
  artifactFileRange,
  artifactPicture,
  artifactsMadeByDay,
  artifactThumbnail,
  attachmentDisposition,
  BLOCK_REPLY_CHARS,
  BLOCK_STATE_KEYS,
  countByFolder,
  createArtifact,
  createFileArtifact,
  createFileArtifactsBatch,
  createFolder,
  DRAW_OPTIONS,
  deleteArtifact,
  deleteFolder,
  deriveSecret,
  drawBlock,
  exportLive,
  exportPanorama,
  FILE_BATCH_MAX,
  fileArtifacts,
  generationOfArtifact,
  getArtifact,
  getBlockState,
  getChoices,
  getPoll,
  keepBlock,
  knownTimeZone,
  listArtifactsPage,
  listArtifactVersions,
  listDeletedArtifacts,
  listFolders,
  MAX_MESSAGE_LENGTH,
  openFileConversation,
  pressBlockButton,
  purgeArtifactNow,
  replyToBlock,
  requireLiveFile,
  requireVideoReview,
  restoreArtifact,
  type SpooledFile,
  setBlockState,
  setDraft,
  setFileSharing,
  UPLOAD_BATCH_MAX,
  updateArtifact,
  updateFolder,
  ValidationError,
  votePoll,
  withPersonFacts,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { rangedResponse } from "../../http/byte-range";
import { apiError, errorResponse } from "../../http/errors";
import {
  BadUpload,
  IN_MEMORY_UPLOAD_BYTES,
  readStreamedUpload,
  readStreamedUploadBatch,
  type StreamedUpload,
  UploadTooLarge,
} from "../../http/multipart-stream";
import {
  type AppDeps,
  described,
  errors,
  isUuid,
  json,
  MULTIPART_SLACK_BYTES,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
} from "./context";

const tags = ["Drive"];
/** ffmpeg, found the first time a carousel is exported (null when this server has none). */
let cutPicture: CutPicture | null | undefined;
const Kind = z.enum([
  "document",
  "table",
  "diff",
  "html",
  "diagram",
  "file",
  "block",
  "poll",
  "choices",
  "spreadsheet",
  "slides",
  "canvas",
]);
const Author = z.object({ type: z.enum(["agent", "person"]), id: scalar.text });

/** A comma-separated list in a query string, each item read by `item` (at most 50). */
const csv = <T>(description: string, item: z.ZodType<T, string>) =>
  z
    .string()
    .max(4000)
    .optional()
    .transform((v) =>
      v
        ?.split(",")
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(item).max(50).optional())
    .openapi({ description, type: "string" });
const AuthorKey = z
  .string()
  .regex(/^(agent|person):[\w-]{1,100}$/)
  .transform((v) => {
    const [type, id] = v.split(":") as ["agent" | "person", string];
    return { type, id };
  });

/** What people send as a file's content; the document stays first (`Content` returns it as a live file's). */
const textContents = [
  z.object({ kind: z.literal("document"), markdown: scalar.text }),
  z.object({ kind: z.literal("table"), columns: z.array(scalar.text), rows: z.array(z.array(scalar.text)) }),
  z.object({ kind: z.literal("diff"), files: z.array(z.object({ path: scalar.text, patch: scalar.text })) }),
  z.object({ kind: z.literal("diagram"), mermaid: scalar.text }),
  z.object({ kind: z.literal("html"), html: scalar.text }),
] as const;

/** What people send to create or edit: never a `file` (those are uploads). */
const ContentInput = z.discriminatedUnion("kind", [...textContents]).openapi("ArtifactContentInput");

const FileContent = z
  .object({
    kind: z.literal("file"),
    name: described.text("Original file name."),
    contentType: scalar.text,
    size: described.number("Bytes."),
    sha256: scalar.text,
    text: described.optionalText("Small UTF-8 text files only (≤ 40k characters)."),
    width: described.optionalInteger("A picture's width in pixels, when known."),
    height: described.optionalInteger("A picture's height in pixels, when known."),
  })
  .openapi("ArtifactFileContent", {
    description: "An uploaded file as is: metadata only; the bytes come from the download link.",
  });

/** A live file's preview (`@dougbot/live`'s, typed there): what the apps draw on its card. */
function livePreview(what: string) {
  return z.any().openapi({ type: "object", description: `What its card draws: ${what}.` });
}

const Content = z
  .discriminatedUnion("kind", [
    // A document is a live file (ADR 0200): its card's preview, and its Markdown for the apps that show it read-only.
    z.object({
      kind: z.literal("document"),
      markdown: scalar.text,
      preview: livePreview("its first blocks, how many it has and where it came from"),
    }),
    ...textContents.slice(1),
    FileContent,
    z.object({
      kind: z.literal("block"),
      // Checked by the engine (`parseBlockSpec`); typed loosely here, since the spec's own type nests too deep for zod.
      spec: z.any().optional().openapi({
        type: "object",
        description: "The block's parts, data and formulas, drawn by the apps (ADR 0113). Either this or html.",
      }),
      html: described.optionalText(
        "The agent's own page, which runs only when a person opens it. Either this or spec.",
      ),
      subtitle: scalar.optionalText,
    }),
    z.object({
      kind: z.literal("poll"),
      question: scalar.text,
      options: z.array(scalar.text),
      multiple: scalar.boolean,
    }),
    z.object({
      kind: z.literal("choices"),
      questions: z.array(
        z.object({
          question: scalar.text,
          options: z.array(z.object({ label: scalar.text, description: scalar.optionalText })),
        }),
      ),
    }),
    // Live files (ADR 0196 §7): a small preview for cards and the Drive, never the whole document (`…/live`).
    z.object({ kind: z.literal("spreadsheet"), preview: livePreview("the top-left cells of its first sheet") }),
    z.object({ kind: z.literal("slides"), preview: livePreview("its theme, how many slides and the first one") }),
    z.object({ kind: z.literal("canvas"), preview: livePreview("its bounds and its first shapes") }),
  ])
  .openapi("ArtifactContent");

/**
 * A file upload (multipart): any type, at most 2 GB (ADR 0025). Described here, read by the route itself as it
 * arrives (`readStreamedUpload`): a plain schema, so no validator holds the whole form in memory first.
 */
const multipart = (fields: Record<string, { type: "string"; format?: string; description?: string }>) => ({
  required: true,
  content: {
    "multipart/form-data": {
      schema: {
        type: "object" as const,
        required: ["file"],
        properties: {
          file: { type: "string" as const, format: "binary", description: "The file (any type, ≤ 2 GB)." },
          ...fields,
        },
      },
    },
  },
});

const Audience = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("workspace") }),
    z.object({
      kind: z.literal("channel"),
      name: scalar.text,
      private: scalar.boolean,
      outside: z.literal(true).optional().openapi({
        description: "I don't read the channel: the file was shared with me (ADR 0157), so it can't be opened.",
      }),
    }),
    z.object({
      kind: z.literal("dm"),
      with: Author.nullable().openapi({ description: "The other participant." }),
      gone: z.literal(true).optional().openapi({
        description: "The other side is an archived agent or a person who left: the DM can't be opened.",
      }),
      between: z.array(Author).optional().openapi({
        description: "I'm not in the DM, the file was shared with me (ADR 0157): its sides, and no `with`.",
      }),
    }),
  ])
  .openapi("ArtifactAudience", { description: "Who can see the file, from the conversation it came from." });

const Sharing = z
  .object({
    mode: z.enum(["conversation", "people", "everyone"]),
    userIds: z.array(scalar.text).max(200),
    roleIds: z.array(scalar.text).max(200),
  })
  .openapi("ArtifactSharing", {
    description:
      "Who sees it on top of its conversation (ADR 0157): nobody more, the people and roles listed (and administrators), or the whole workspace. A file of the Drive itself lives with its maker: `conversation` is its maker alone (and administrators).",
  });

/** Where a live file's conversation lives (ADR 0199): the chat's routes read and post to this thread. */
const FileConversationRef = z
  .object({
    channelId: described.uuid("The conversation's own channel (kind `file`): the chat's routes."),
    rootId: described.uuid("The thread's root: replies go to it (`threadId`)."),
  })
  .openapi("FileConversationRef");

const FileConversation = FileConversationRef.extend({
  count: described.integer("Messages in it."),
  lastAt: scalar.nullableText,
  participants: z.array(Author).openapi({ description: "The first ones to write, oldest first (at most 5)." }),
  working: described.boolean("An agent's turn is live in it."),
}).openapi("FileConversation");

export const Artifact = z
  .object({
    id: scalar.uuid,
    kind: Kind,
    title: scalar.text,
    version: scalar.number,
    channelId: scalar.nullableUuid,
    threadId: scalar.nullableUuid,
    createdBy: Author,
    updatedBy: Author,
    createdAt: scalar.text,
    updatedAt: scalar.text,
    canEdit: scalar.boolean,
    untrusted: described.boolean(
      "HTML and files: never rendered on the app's origin (sandboxed iframe on another origin, or download).",
    ),
    inDrive: described.boolean("False for a block or a poll, which live in their conversation."),
    canDelete: described.boolean("I may move it to the trash (and restore it)."),
    audience: Audience,
    sharing: Sharing,
    canShare: described.boolean(
      "I may change its sharing: it lives in a conversation not everyone reads, and I read it there; or it is a file of the Drive itself, and I made it or I'm an administrator.",
    ),
    conversation: FileConversation.nullable().optional().openapi({
      description:
        "A live file's conversation (ADR 0199), once someone opened or wrote in it; null until then and for other kinds.",
    }),
    folderId: described.nullableUuid("Its Drive folder; null: the top of the Drive."),
    expiresAt: described.nullableText(
      "A draft: it goes to the trash on its own at this time unless a new version comes first.",
    ),
  })
  .openapi("Artifact");

const DriveFolder = z
  .object({
    id: scalar.uuid,
    parentId: scalar.nullableUuid,
    name: scalar.text,
    createdBy: Author,
    createdAt: scalar.text,
    updatedAt: scalar.text,
    files: described.integer("Files I see in it, not counting its folders'."),
  })
  .openapi("DriveFolder", { description: "A folder of the Drive (docs/adr/doug-0036-drive-folders.md)." });
const FolderParams = OrgParams.extend({ folderId: scalar.uuid });

export const Poll = z
  .object({
    id: scalar.text,
    closesAt: scalar.text,
    closedAt: scalar.nullableText,
    people: described.number("How many people can answer."),
    votes: z.array(z.object({ userId: scalar.text, option: scalar.number })),
  })
  .openapi("Poll");

export const BlockState = z
  .object({
    id: scalar.text,
    version: scalar.number,
    state: z.record(scalar.text, z.unknown()),
    changes: z.record(
      scalar.text,
      z.object({
        by: scalar.text,
        name: scalar.text,
        at: scalar.text,
        drawn: described.optionalNumber("Drawn by the server among this many options."),
      }),
    ),
    rev: described.number("Goes up on every change: keep the newest."),
  })
  .openapi("BlockState");

export const Choices = z
  .object({
    id: scalar.text,
    answer: z
      .object({
        userId: scalar.text,
        picks: z.array(scalar.number).openapi({
          description:
            "The option picked for each question, in order. One past the question's last option: a written answer (`others`).",
        }),
        messageId: scalar.nullableText,
        at: scalar.text,
        others: z
          .array(scalar.nullableText)
          .optional()
          .openapi({ description: "What was written for each question answered in words (null for a picked option)." }),
      })
      .nullable(),
  })
  .openapi("Choices");

/** The generation a picture or a video came from (ADR doug-0011): its id, model and how it was asked. */
const MediaGenerationFact = z
  .object({
    id: scalar.uuid,
    kind: z.enum(["image", "video"]),
    model: scalar.text,
    prompt: scalar.text,
    quality: scalar.nullableText,
    aspect: scalar.nullableText,
    seconds: scalar.nullableNumber,
    credits: scalar.number,
    agentId: scalar.nullableUuid,
    createdAt: scalar.text,
  })
  .openapi("MediaGenerationFact");

export const ArtifactDetail = Artifact.extend({
  generation: MediaGenerationFact.nullable().optional().openapi({
    description: "The media generation that made this file, when one did.",
  }),
  shownVersion: scalar.number,
  content: Content,
  versioned: described.boolean(
    "It keeps versions (a history, new versions): false for a snapshot such as a screenshot.",
  ),
}).openapi("ArtifactDetail");

const ArtifactParams = OrgParams.extend({ artifactId: scalar.uuid });
const VersionQuery = z.object({ version: z.coerce.number().int().min(1).optional() });

/**
 * What a download may be turned into: a table's CSV, a diff's patch, a document's PDF, Word or Markdown file (ADR
 * 0200), and a live file's Office file, CSV, PDF or (a canvas) JSON (ADR 0198).
 */
const FILE_FORMATS = ["csv", "patch", "pdf", "docx", "xlsx", "pptx", "json", "md"] as const;
/** What a live file downloads as when no format is asked: what other apps open (ADR 0198); a canvas, its JSON. */
const LIVE_DOWNLOAD: Partial<Record<string, "xlsx" | "pptx">> = { spreadsheet: "xlsx", slides: "pptx" };
/** What `exportLive` writes of a live file as it stands now (ADR 0198). */
const LIVE_EXPORTS = ["xlsx", "csv", "pptx", "pdf"] as const;

/**
 * The Drive: files people and agents make (documents, tables, diffs, HTML
 * pages, diagrams, uploaded files), visible like the channel they came
 * from. Content lives in the org's storage; downloads are short-lived
 * signed links.
 */
/** A download's asked name, made safe for a file system: no folders, no control characters, at most 200 long. */
function copyName(asked: string | undefined): string | null {
  const name = (asked ?? "")
    .replace(/\p{Cc}/gu, "")
    .replace(/[/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+/, "")
    .trim()
    .slice(0, 200);
  return name ? name : null;
}

export function artifactRoutes(deps: AppDeps) {
  const cursorKey = Buffer.from(deriveSecret(deps.config.DOUGBOT_SECRET, "drive-cursor"), "hex");
  const { db } = deps;
  const { app, workspace } = organizationRoutes(deps, tags);
  /**
   * An upload read as it arrives (`readStreamedUpload`): the file goes to disk, counted and hashed, so up to
   * `ARTIFACT_LIMITS.fileBytes` never sits whole in memory, and a request that states no length is held to the same
   * size. `use` gets its fields and file; the file on disk goes once it returns, stored or refused.
   */
  const withUpload = async <R>(
    c: Context,
    use: (fields: Record<string, string>, file: NonNullable<StreamedUpload<SpooledFile>["file"]>) => Promise<R>,
  ) => {
    const maxMb = ARTIFACT_LIMITS.fileBytes / 1024 / 1024;
    let upload: StreamedUpload<SpooledFile>;
    try {
      upload = await readStreamedUpload(c.req.raw, {
        maxFileBytes: ARTIFACT_LIMITS.fileBytes,
        fieldBytes: MULTIPART_SLACK_BYTES,
        inMemoryMaxBytes: IN_MEMORY_UPLOAD_BYTES,
      });
    } catch (error) {
      if (error instanceof UploadTooLarge) {
        return apiError(c, 413, "artifact.file_too_large", `The file is too large (max ${maxMb} MB)`, { maxMb });
      }
      if (error instanceof BadUpload) throw new ValidationError(error.message, "artifact.file_required");
      throw error;
    }
    try {
      if (!upload.file) throw new ValidationError("send the file in the field file", "artifact.file_required");
      return await use(upload.fields, upload.file);
    } finally {
      await upload.discard();
    }
  };
  /** A short text field of an upload, checked like the schema says. */
  const field = (fields: Record<string, string>, name: string, max: number, uuid = false) => {
    const value = fields[name];
    if (value === undefined || value === "") return undefined;
    if (value.length > max || (uuid && !isUuid(value))) {
      throw new ValidationError(`${name} is not valid`);
    }
    return value;
  };
  const artifacts = (): ArtifactDeps => {
    const a = deps.extras?.artifacts;
    if (!a) throw new Error("artifacts are not configured on this server");
    return a;
  };
  const liveDeps = () => {
    const a = deps.extras?.liveDeps;
    if (!a) throw new Error("live files are not configured on this server");
    return a;
  };
  const person = (userId: string) => ({ type: "person" as const, userId });
  /** One file with what the viewer may do with it and who can see it. */
  const withFacts = async <T extends ArtifactView>(
    userId: string,
    orgId: string,
    a: T,
    options?: { knownReadableChannelId?: string },
  ) => {
    const [out] = await withPersonFacts(db, userId, orgId, [a], options);
    if (!out) throw new Error("withPersonFacts returned nothing for one file");
    return out;
  };

  workspace.get(
    "/artifacts",
    {
      summary: "Files you can see, newest update first",
      query: z.object({
        q: z.string().max(200).optional(),
        kind: Kind.optional(),
        kinds: csv("Comma-separated kinds: any of them.", Kind),
        channelId: scalar.optionalUuid,
        channelIds: csv("Comma-separated channel or DM ids: in any of them.", scalar.uuid),
        authorType: z.enum(["agent", "person"]).optional(),
        authorId: scalar.optionalText,
        /** With `authorType`/`authorId`: made or changed by them (any version), not only made. */
        changed: z.literal("1").optional(),
        authors: csv("Comma-separated `agent:<id>` or `person:<id>`: made or last changed by any of them.", AuthorKey),
        who: z.enum(["agents", "people"]).optional().openapi({ description: "Made by an agent or by a person." }),
        folderId: z
          .union([scalar.uuid, z.literal("root")])
          .optional()
          .openapi({ description: "In this Drive folder; `root`: in no folder. Absent: anywhere." }),
        deep: z
          .literal("1")
          .optional()
          .openapi({ description: "With `folderId`: also in the folders under it (with `root`: anywhere)." }),
        drafts: z.literal("1").optional().openapi({ description: "Only drafts." }),
        sort: z.enum(["recent", "name", "kind"]).optional(),
        cursor: z
          .string()
          .max(4096)
          .regex(/^(?:\d{1,7}|v1\.[\w-]+\.[\w-]+\.[\w-]+)$/)
          .optional()
          .openapi({ description: "`nextCursor` of the page before." }),
        limit: z.coerce.number().int().min(1).max(ARTIFACT_PAGE_MAX).optional(),
      }),
      responses: returns.object({
        artifacts: z.array(Artifact),
        nextCursor: described.nullableText("Where the next page starts; null at the end."),
        counts: z
          .record(scalar.text, scalar.integer)
          .optional()
          .openapi({ description: "First page only: how many files per kind for these filters, kinds left out." }),
      }),
    },
    async (c, { orgId }, userId) => {
      const query = c.req.valid("query");
      const author = query.authorType && query.authorId ? { type: query.authorType, id: query.authorId } : undefined;
      const filters = {
        q: query.q,
        kind: query.kind,
        kinds: query.kinds,
        channelId: query.channelId,
        channelIds: query.channelIds,
        authors: query.authors,
        who: query.who,
        ...(query.changed ? { changedBy: author } : { author }),
        ...(query.folderId
          ? { folder: { id: query.folderId === "root" ? null : query.folderId, deep: query.deep === "1" } }
          : {}),
        drafts: query.drafts === "1",
      };
      const limit = query.limit ?? 100;
      const page = await listArtifactsPage(db, userId, orgId, {
        ...filters,
        sort: query.sort,
        limit,
        cursorKey,
        cursor: query.cursor,
        includeCounts: !query.cursor,
      });
      return c.json(page, 200);
    },
  );

  workspace.get(
    "/artifacts/week",
    {
      summary: "How many files you see were made on each of the last seven days, in your time zone",
      query: z.object({
        who: z.enum(["agents", "people"]).optional().openapi({ description: "Made by an agent or by a person." }),
        tz: z.string().max(64).openapi({
          description:
            "The person's IANA time zone (`America/Sao_Paulo`, `EST5EDT`, `Japan`): whose days are counted. A name Postgres knows, never an offset like `+05:30`.",
        }),
      }),
      responses: returns.object({
        days: z.array(scalar.integer).openapi({ description: "Seven counts, oldest day first and today last." }),
      }),
    },
    async (c, { orgId }, userId) => {
      const { who, tz } = c.req.valid("query");
      if (!(await knownTimeZone(db, tz)))
        throw new ValidationError("an IANA time zone name, never an offset", "artifact.time_zone");
      const days = await artifactsMadeByDay(db, person(userId), orgId, { who, timeZone: tz });
      return c.json({ days }, 200);
    },
  );

  workspace.post(
    "/artifacts",
    {
      summary: "Create a file (in the Drive, or in a channel you belong to)",
      body: objectBody({
        title: z.string().min(1).max(200),
        channelId: z.uuid().nullable().optional(),
        content: ContentInput,
      }),
      responses: returns.created(ArtifactDetail),
    },
    async (c, params, userId) => {
      const { orgId } = params;
      const created = await createArtifact(artifacts(), person(userId), orgId, c.req.valid("json"));
      return c.json(await withFacts(userId, orgId, created), 201);
    },
  );

  workspace.post(
    "/artifacts/files",
    {
      summary: "Upload a file as is (any type, ≤ 2 GB) to the Drive, or to a channel you belong to",
      body: multipart({
        title: { type: "string", description: "Default: the file name (at most 200 characters)." },
        channelId: { type: "string", format: "uuid" },
        threadId: { type: "string", format: "uuid" },
        reviewId: {
          type: "string",
          format: "uuid",
          description:
            "A note's attachment: the file goes to that review's conversation, which every member may add to (docs/adr/doug-0014-review-for-everyone.md); `channelId` and `threadId` are ignored.",
        },
      }),
      responses: { 201: json(ArtifactDetail, "Created"), 413: errorResponse("The file is too large"), ...errors },
    },
    async (c, params, userId) => {
      const { orgId } = params;
      return withUpload(c, async (fields, file) => {
        const reviewId = field(fields, "reviewId", 36, true);
        const review = reviewId ? await requireVideoReview(artifacts().db, userId, orgId, reviewId) : null;
        const created = await createFileArtifact(artifacts(), person(userId), orgId, {
          name: file.name,
          contentType: file.contentType,
          spooled: file,
          title: field(fields, "title", 200)?.trim() || file.name,
          ...(review
            ? { channelId: review.channelId, threadId: review.threadId, placed: true }
            : {
                channelId: field(fields, "channelId", 36, true) ?? null,
                threadId: field(fields, "threadId", 36, true) ?? null,
              }),
        });
        return c.json(
          await withFacts(userId, orgId, created, {
            knownReadableChannelId: !review && created.channelId ? created.channelId : undefined,
          }),
          201,
        );
      });
    },
  );

  workspace.post(
    "/artifacts/files/batch",
    {
      summary: "Upload several files at once (up to 10) to the Drive, or to a channel you belong to",
      body: multipart({
        channelId: { type: "string", format: "uuid" },
        threadId: { type: "string", format: "uuid" },
        reviewId: {
          type: "string",
          format: "uuid",
          description:
            "A note's attachments: the files go to that review's conversation, which every member may add to.",
        },
      }),
      responses: {
        201: json(z.object({ artifacts: z.array(ArtifactDetail) }), "Created"),
        413: errorResponse("The upload is too large"),
        ...errors,
      },
    },
    async (c, params, userId) => {
      const { orgId } = params;
      const maxMb = ARTIFACT_LIMITS.fileBytes / 1024 / 1024;
      let upload: Awaited<ReturnType<typeof readStreamedUploadBatch>>;
      try {
        upload = await readStreamedUploadBatch(c.req.raw, {
          maxFiles: UPLOAD_BATCH_MAX,
          maxFileBytes: ARTIFACT_LIMITS.fileBytes,
          maxTotalBytes: ARTIFACT_LIMITS.fileBytes,
          fieldBytes: MULTIPART_SLACK_BYTES,
          inMemoryMaxBytes: IN_MEMORY_UPLOAD_BYTES * 4,
        });
      } catch (error) {
        if (error instanceof UploadTooLarge) {
          return apiError(c, 413, "artifact.file_too_large", `The file is too large (max ${maxMb} MB)`, { maxMb });
        }
        if (error instanceof BadUpload) throw new ValidationError(error.message, "artifact.file_required");
        throw error;
      }
      try {
        if (upload.files.length === 0) {
          throw new ValidationError("send the files in the field file", "artifact.file_required");
        }
        const reviewId = field(upload.fields, "reviewId", 36, true);
        const review = reviewId ? await requireVideoReview(artifacts().db, userId, orgId, reviewId) : null;
        const channelId = review ? review.channelId : (field(upload.fields, "channelId", 36, true) ?? null);
        const threadId = review ? review.threadId : (field(upload.fields, "threadId", 36, true) ?? null);
        const created = await createFileArtifactsBatch(artifacts(), person(userId), orgId, {
          channelId,
          threadId,
          placed: Boolean(review),
          files: upload.files.map((file) => ({
            name: file.name,
            contentType: file.contentType,
            spooled: file,
          })),
        });
        return c.json(
          {
            artifacts: await withPersonFacts(db, userId, orgId, created, {
              knownReadableChannelId: !review && channelId ? channelId : undefined,
            }),
          },
          201,
        );
      } finally {
        await upload.discard();
      }
    },
  );

  workspace.post(
    "/artifacts/{artifactId}/files",
    {
      summary: "Upload a new version of a file (any type, ≤ 2 GB)",
      params: ArtifactParams,
      body: multipart({ note: { type: "string", description: "At most 500 characters." } }),
      responses: { 200: json(ArtifactDetail), 413: errorResponse("The file is too large"), ...errors },
    },
    async (c, { orgId, artifactId }, userId) =>
      withUpload(c, async (fields, file) => {
        const saved = await addFileVersion(artifacts(), person(userId), orgId, artifactId, {
          name: file.name,
          contentType: file.contentType,
          spooled: file,
          note: field(fields, "note", 500) ?? null,
        });
        return c.json(await withFacts(userId, orgId, saved), 200);
      }),
  );

  workspace.get(
    "/artifacts/{artifactId}",
    {
      summary: "A file at a version (default: latest), with content",
      params: ArtifactParams,
      query: VersionQuery,
      responses: returns.ok(ArtifactDetail),
    },
    async (c, { orgId, artifactId }, userId) => {
      const { version } = c.req.valid("query");

      const found = await withFacts(
        userId,
        orgId,
        await getArtifact(artifacts(), person(userId), orgId, artifactId, version),
      );
      const isGeneratedMedia =
        found.content.kind === "file" &&
        (found.content.contentType.startsWith("image/") || found.content.contentType.startsWith("video/"));
      const generation = isGeneratedMedia ? await generationOfArtifact(db, orgId, artifactId) : null;
      return c.json({ ...found, ...(generation ? { generation } : {}) }, 200);
    },
  );

  workspace.post(
    "/artifacts/{artifactId}/conversation",
    {
      summary:
        "Open a live file's conversation (made on first use): its channel and thread root, for the chat's routes",
      description:
        "Whoever reads the file reads and writes there (ADR 0199). 404 for a file you don't read or in the trash, 400 `artifact.no_conversation` for a kind without one.",
      params: ArtifactParams,
      responses: returns.ok(FileConversationRef),
    },
    async (c, { orgId, artifactId }, userId) =>
      c.json(await openFileConversation(artifacts(), userId, orgId, artifactId), 200),
  );

  workspace.get(
    "/artifacts/{artifactId}/versions",
    {
      summary: "Versions, newest first, with who made each and why",
      params: ArtifactParams,
      responses: returns.object({
        versions: z.array(
          z.object({
            version: scalar.number,
            author: Author,
            note: scalar.nullableText,
            createdAt: scalar.text,
            file: FileContent.pick({ contentType: true, size: true, width: true, height: true }).optional(),
          }),
        ),
      }),
    },
    async (c, { orgId, artifactId }, userId) => {
      const versions = await listArtifactVersions(artifacts(), person(userId), orgId, artifactId);
      return c.json({ versions }, 200);
    },
  );

  workspace.post(
    "/artifacts/{artifactId}/versions",
    {
      summary: "Save a new version (documents and tables; files: upload to …/files); a stale baseVersion is 409",
      params: ArtifactParams,
      body: objectBody({
        content: ContentInput,
        note: z.string().max(500).nullable().optional(),
        baseVersion: z.number().int().min(1),
        title: z.string().min(1).max(200).optional(),
      }),
      responses: returns.ok(ArtifactDetail),
    },
    async (c, { orgId, artifactId }, userId) => {
      const saved = await updateArtifact(artifacts(), person(userId), orgId, artifactId, c.req.valid("json"));
      return c.json(await withFacts(userId, orgId, saved), 200);
    },
  );

  workspace.get(
    "/artifacts/{artifactId}/download",
    {
      summary: "A short-lived download link (signed by the bucket, or served by us)",
      params: ArtifactParams,
      query: VersionQuery,
      responses: returns.object({ url: scalar.text, expiresAt: scalar.text }),
    },
    async (c, { orgId, artifactId }, userId) => {
      const { version } = c.req.valid("query");
      return c.json(await artifactDownload(artifacts(), userId, orgId, artifactId, version), 200);
    },
  );

  /**
   * A live file (ADR 0196) as it stands now, as an Office file, a CSV or a PDF (`exportLive`, ADR 0198): the format
   * asked, else its kind's own. Null for any other file, a canvas's own JSON and a version, which `artifactFile`
   * writes (as it does every export where the engine writes none itself). Who doesn't read the file gets "not found"
   * here too.
   */
  const liveExport = async (userId: string, orgId: string, artifactId: string, asked: string | undefined) => {
    if (asked === "patch" || asked === "docx" || asked === "json") return null;
    if (!isUuid(orgId) || !isUuid(artifactId)) return null;
    const [row] = await db
      .select({ kind: schema.artifacts.kind })
      .from(schema.artifacts)
      .where(and(eq(schema.artifacts.id, artifactId), eq(schema.artifacts.orgId, orgId)));
    const kind = row?.kind as string | undefined;
    if (kind !== "spreadsheet" && kind !== "slides" && kind !== "canvas") return null;
    const format = LIVE_EXPORTS.find((f) => f === asked) ?? LIVE_DOWNLOAD[kind];
    if (!format) return null;
    const actor = person(userId);
    await requireLiveFile(artifacts(), actor, orgId, artifactId);
    return exportLive(liveDeps(), actor, orgId, artifactId, format);
  };

  // The bytes, always as an attachment (HTML and uploaded files are never rendered on our origin). A live file
  // downloads as an Office file, a CSV or a PDF of how it stands now (ADR 0198).
  app.get("/organizations/:orgId/artifacts/:artifactId/file", async (c) => {
    const version = c.req.query("version");
    const asked = FILE_FORMATS.find((f) => f === c.req.query("format"));
    const userId = c.get("user").id;
    const orgId = c.req.param("orgId");
    const artifactId = c.req.param("artifactId");
    const exported = version ? null : await liveExport(userId, orgId, artifactId, asked);
    // The copy's name the apps chose (docs/adr/doug-0195-delivery-kit.md): only the saved copy's, never the stored file's.
    const named = copyName(c.req.query("name"));
    const headers = (contentType: string, filename: string) => ({
      "content-type": contentType,
      "content-disposition": attachmentDisposition(named ?? filename),
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      // no-transform: no proxy rewrites the bytes (Cloudflare's email obfuscation edits text/html).
      "cache-control": "private, no-store, no-transform",
      "accept-ranges": "bytes",
    });
    // An uploaded file's part (a video playing): only those bytes from the store, never the whole file each time.
    const range = c.req.header("range");
    const part =
      exported || asked
        ? null
        : await artifactFileRange(
            artifacts(),
            userId,
            orgId,
            artifactId,
            { version: version ? Number(version) : undefined },
            range,
          );
    if (part && "bad" in part) {
      return new Response(null, {
        status: 416,
        headers: { "accept-ranges": "bytes", "content-range": `bytes */${part.size}` },
      });
    }
    if (part && "stream" in part) {
      const shown = headers(part.contentType, part.filename);
      if (!part.part) {
        return new Response(part.stream, { headers: { ...shown, "content-length": String(part.size) } });
      }
      const { start, end } = part.part;
      return new Response(part.stream, {
        status: 206,
        headers: {
          ...shown,
          "content-length": String(end - start + 1),
          "content-range": `bytes ${start}-${end}/${part.size}`,
        },
      });
    }
    if (part) {
      return new Response(part.body as Uint8Array<ArrayBuffer>, {
        status: 206,
        headers: {
          ...headers(part.contentType, part.filename),
          "content-length": String(part.body.length),
          "content-range": `bytes ${part.part.start}-${part.part.start + part.body.length - 1}/${part.size}`,
        },
      });
    }
    const file =
      exported ??
      (await artifactFile(artifacts(), userId, orgId, artifactId, {
        version: version ? Number(version) : undefined,
        format: asked,
      }));
    // In parts when asked (a video starts at once and jumps without the whole file first).
    return rangedResponse(file.body, c.req.header("range"), {
      "content-type": file.contentType,
      "content-disposition": attachmentDisposition(named ?? file.filename),
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      // no-transform: no proxy rewrites the bytes (Cloudflare's email obfuscation edits text/html).
      "cache-control": "private, no-store, no-transform",
    });
  });

  // An uploaded picture's light copy (a WebP at most 640 px for a tile, 2048 px for the viewer): a version never
  // changes, so the browser keeps it. Shown in an <img>: its own type, never sniffed, never a page.
  app.get("/organizations/:orgId/artifacts/:artifactId/picture", async (c) => {
    const version = Number(c.req.query("version")) || undefined;
    // A list's thumbnail (`thumb`, a decision row's 52-point square at 3x): a picture's copy or a video's first frame,
    // the latest version, kept a while; 404 when the file has neither, and the app keeps its icon.
    // `poster`: the same at a tile's size, a video's first frame shown before it plays (the phone's tasks and chats).
    const asked = c.req.query("size");
    if (asked === "thumb" || asked === "poster") {
      const thumb = await artifactThumbnail(
        artifacts(),
        c.get("user").id,
        c.req.param("orgId"),
        c.req.param("artifactId"),
        asked === "poster" ? "tile" : "thumb",
      );
      if (!thumb) return apiError(c, 404, "artifact.no_thumbnail", "This file has no picture to show");
      return new Response(thumb.body, {
        headers: {
          "content-type": thumb.contentType,
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
          "cache-control": "private, max-age=300",
        },
      });
    }
    const size = c.req.query("size") === "view" ? "view" : "tile";
    const picture = await artifactPicture(
      artifacts(),
      c.get("user").id,
      c.req.param("orgId"),
      c.req.param("artifactId"),
      {
        version,
        size,
      },
    );
    const etag = `"${c.req.param("artifactId")}-v${picture.version}-${size}"`;
    const cacheControl = version ? "private, max-age=31536000, immutable" : "private, no-cache";
    if (c.req.header("if-none-match") === etag) {
      return new Response(null, { status: 304, headers: { etag, "cache-control": cacheControl } });
    }
    return new Response(picture.body, {
      headers: {
        "content-type": picture.contentType,
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        etag,
        "cache-control": cacheControl,
      },
    });
  });

  workspace.put(
    "/artifacts/{artifactId}/sharing",
    {
      summary:
        "Who sees a file on top of its conversation (Compartilhar); whoever reads it there may change it, a Drive file's maker and administrators",
      params: ArtifactParams,
      body: objectBody({
        mode: z.enum(["conversation", "people", "everyone"]),
        userIds: z.array(scalar.text).max(200).optional(),
        roleIds: z.array(scalar.text).max(200).optional(),
      }),
      responses: returns.ok(Artifact),
    },
    async (c, { orgId, artifactId }, userId) => {
      const saved = await setFileSharing(artifacts(), userId, orgId, artifactId, c.req.valid("json"));
      return c.json(await withFacts(userId, orgId, saved), 200);
    },
  );

  workspace.post(
    "/artifacts/{artifactId}/keep",
    {
      summary: "Keep a block in the Drive (it lives only in its conversation until then)",
      params: ArtifactParams,
      responses: returns.ok(Artifact),
    },
    async (c, { orgId, artifactId }, userId) =>
      c.json(await withFacts(userId, orgId, await keepBlock(artifacts(), userId, orgId, artifactId)), 200),
  );

  workspace.post(
    "/artifacts/{artifactId}/reply",
    {
      summary: "Send a block's answer to the agent that made it, as the person's own message",
      description: "The apps show this exact text beside the button, outside the block, before it goes.",
      params: ArtifactParams,
      body: objectBody({
        text: z.string().min(1).max(BLOCK_REPLY_CHARS),
        clientId: z.string().max(64).nullable().optional(),
        opening: z.object({ version: z.number().int().positive(), index: z.number().int().nonnegative() }).optional(),
      }),
      responses: {
        201: json(z.object({ id: scalar.text })),
        ...errors,
        429: errorResponse("Too many messages (`rate_limited`)"),
      },
    },
    async (c, { orgId, artifactId }) => {
      const user = c.get("user");
      const limit = await deps.adapters.rateLimiter.consume(`post:${user.id}`, { limit: 30, windowMs: 10_000 });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      const message = await replyToBlock(
        {
          ...artifacts(),
          pubsub: deps.adapters.pubsub,
          judge: deps.extras?.context?.judge,
        },
        user.id,
        orgId,
        artifactId,
        c.req.valid("json"),
      );
      deps.wakeWorkers?.();
      return c.json({ id: message.id }, 201);
    },
  );

  workspace.post(
    "/blocks/{artifactId}/press",
    {
      summary: "Press a live block's button away from the block (a notification's button)",
      description:
        "Runs the button as it shows now, as the person, through the same calls a tap in the block makes: its values, its draw, its message to the agent (docs/adr/doug-0021-lock-screen.md). `clientId` keeps a press that arrives twice from sending twice. A button with a server action (`act`) is refused here: it runs at `…/blocks/{artifactId}/acts/{act}`.",
      params: ArtifactParams,
      body: objectBody({
        version: z.number().int().min(1),
        key: z.string().min(1).max(64),
        clientId: z.string().max(64).nullable().optional(),
      }),
      responses: {
        200: json(z.object({ messageId: scalar.nullableText, changed: scalar.boolean })),
        ...errors,
        429: errorResponse("Too many presses (`rate_limited`)"),
      },
    },
    async (c, { orgId, artifactId }) => {
      const user = c.get("user");
      const limit = await deps.adapters.rateLimiter.consume(`post:${user.id}`, { limit: 30, windowMs: 10_000 });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      const press = await pressBlockButton(
        {
          ...artifacts(),
          pubsub: deps.adapters.pubsub,
          judge: deps.extras?.context?.judge,
        },
        user.id,
        orgId,
        artifactId,
        c.req.valid("json"),
      );
      if (press.messageId) deps.wakeWorkers?.();
      return c.json(press, 200);
    },
  );

  workspace.get(
    "/blocks/{artifactId}/state",
    {
      summary: "What a live block shows, the same for everyone in its conversation (ADR 0113)",
      params: ArtifactParams,
      query: z.object({ version: z.coerce.number().int().min(1) }),
      responses: returns.ok(BlockState),
    },
    async (c, { orgId, artifactId }, userId) => {
      const { version } = c.req.valid("query");
      return c.json(await getBlockState(artifacts(), userId, orgId, artifactId, version), 200);
    },
  );

  workspace.put(
    "/blocks/{artifactId}/state",
    {
      summary: "Set values in a live block, for everyone who sees it",
      description: "Merged into the block's state; everyone in the conversation gets `block.state`.",
      params: ArtifactParams,
      body: objectBody({
        version: z.number().int().min(1),
        values: z.record(z.string().max(64), z.unknown()).refine((v) => Object.keys(v).length <= BLOCK_STATE_KEYS),
      }),
      responses: { 200: json(BlockState), ...errors, 429: errorResponse("Too many changes (`rate_limited`)") },
    },
    async (c, { orgId, artifactId }) => {
      const user = c.get("user");
      const limit = await deps.adapters.rateLimiter.consume(`block:${user.id}`, { limit: 60, windowMs: 10_000 });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      return c.json(await setBlockState(artifacts(), user.id, orgId, artifactId, c.req.valid("json")), 200);
    },
  );

  workspace.post(
    "/blocks/{artifactId}/draw",
    {
      summary: "Draw one of the options at random for a live block, once, the same for everyone",
      params: ArtifactParams,
      body: objectBody({
        version: z.number().int().min(1),
        name: z.string().min(1).max(64),
        options: z
          .array(z.union([z.string().max(200), scalar.number]))
          .min(2)
          .max(DRAW_OPTIONS),
      }),
      responses: { 200: json(BlockState), ...errors, 429: errorResponse("Too many changes (`rate_limited`)") },
    },
    async (c, { orgId, artifactId }) => {
      const user = c.get("user");
      const limit = await deps.adapters.rateLimiter.consume(`block:${user.id}`, { limit: 60, windowMs: 10_000 });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      return c.json(await drawBlock(artifacts(), user.id, orgId, artifactId, c.req.valid("json")), 200);
    },
  );

  workspace.post(
    "/blocks/{artifactId}/panorama",
    {
      summary: "Export a block's continuous carousel as numbered slides",
      description:
        "Cuts the `panorama` part's photo as the block shows it now (offset and slide count) into slides that join, saves them in the block's conversation named in order, and writes their ids into `<name>_files` for everyone.",
      params: ArtifactParams,
      body: objectBody({ version: z.number().int().min(1), name: z.string().min(1).max(64) }),
      responses: {
        200: json(z.object({ files: z.array(z.object({ id: scalar.text, name: scalar.text })), block: BlockState })),
        ...errors,
        429: errorResponse("Too many exports (`rate_limited`)"),
      },
    },
    async (c, { orgId, artifactId }) => {
      const user = c.get("user");
      const limit = await deps.adapters.rateLimiter.consume(`panorama:${user.id}`, { limit: 6, windowMs: 60_000 });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      cutPicture ??= createFfmpegPictureCut();
      return c.json(
        await exportPanorama(artifacts(), cutPicture, user.id, orgId, artifactId, c.req.valid("json")),
        200,
      );
    },
  );

  workspace.get(
    "/polls/{artifactId}",
    {
      summary: "A vote in a conversation: who marked what, and when it closes",
      params: ArtifactParams,
      responses: returns.ok(Poll),
    },
    async (c, { orgId, artifactId }, userId) => c.json(await getPoll(artifacts(), userId, orgId, artifactId), 200),
  );

  workspace.put(
    "/polls/{artifactId}/vote",
    {
      summary: "Mark options in a vote, replacing your last choice (empty takes it back)",
      params: ArtifactParams,
      body: objectBody({ options: z.array(z.number().int().min(0)).max(8) }),
      responses: returns.ok(Poll),
    },
    async (c, { orgId, artifactId }, userId) =>
      c.json(await votePoll(artifacts(), userId, orgId, artifactId, c.req.valid("json").options), 200),
  );

  workspace.get(
    "/choices/{artifactId}",
    {
      summary: "A choice card in a conversation: its answer, once someone picked (ADR 0124)",
      params: ArtifactParams,
      responses: returns.ok(Choices),
    },
    async (c, { orgId, artifactId }, userId) => c.json(await getChoices(artifacts(), userId, orgId, artifactId), 200),
  );

  workspace.post(
    "/choices/{artifactId}/answer",
    {
      summary:
        "Answer a choice card: one option per question, or a written answer, sent to its agent as the person's own message",
      description:
        'Once: the first answer in wins (409 `choices.answered` after that). A question answered in words ("Outra resposta") takes the pick one past its last option and the text at its place in `others`.',
      params: ArtifactParams,
      body: objectBody({
        picks: z.array(z.number().int().min(0)).min(1).max(ARTIFACT_LIMITS.choiceQuestions),
        others: z
          .array(z.string().max(MAX_MESSAGE_LENGTH).nullable())
          .max(ARTIFACT_LIMITS.choiceQuestions)
          .nullable()
          .optional(),
        clientId: z.string().max(64).nullable().optional(),
      }),
      responses: {
        200: json(z.object({ choices: Choices, messageId: scalar.text })),
        ...errors,
        429: errorResponse("Too many messages (`rate_limited`)"),
      },
    },
    async (c, { orgId, artifactId }) => {
      const user = c.get("user");
      const limit = await deps.adapters.rateLimiter.consume(`post:${user.id}`, { limit: 30, windowMs: 10_000 });
      if (!limit.allowed) return apiError(c, 429, "rate_limited", "Slow down");
      const out = await answerChoices(
        {
          ...artifacts(),
          pubsub: deps.adapters.pubsub,
          judge: deps.extras?.context?.judge,
        },
        user.id,
        orgId,
        artifactId,
        c.req.valid("json"),
      );
      deps.wakeWorkers?.();
      return c.json({ choices: out.choices, messageId: out.message.id }, 200);
    },
  );

  workspace.delete(
    "/artifacts/{artifactId}",
    {
      summary:
        "Delete a file (who created it, who asked the agent, the agent's owner, or an admin). Restorable for 30 days",
      params: ArtifactParams,
      responses: returns.done,
    },
    async (c, { orgId, artifactId }, userId) => {
      await deleteArtifact(artifacts(), userId, orgId, artifactId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/artifacts/{artifactId}/restore",
    {
      summary: "Restore a deleted file (within 30 days)",
      params: ArtifactParams,
      responses: returns.ok(z.object({ id: scalar.uuid, title: scalar.text }).passthrough()),
    },
    async (c, { orgId, artifactId }, userId) =>
      c.json(await restoreArtifact(artifacts(), userId, orgId, artifactId), 200),
  );

  workspace.get(
    "/artifacts-trash",
    {
      summary: "Lixeira: files deleted in the last 30 days that I may restore",
      responses: returns.object({
        files: z.array(
          z.object({
            id: scalar.uuid,
            title: scalar.text,
            kind: scalar.text,
            channelId: scalar.nullableUuid,
            createdBy: z.object({ type: z.enum(["person", "agent"]), id: scalar.text }),
            deletedAt: scalar.text,
            purgeAt: described.text("When its contents go for good."),
          }),
        ),
      }),
    },
    async (c, { orgId }, userId) => c.json({ files: await listDeletedArtifacts(db, userId, orgId) }, 200),
  );

  workspace.delete(
    "/artifacts-trash/{artifactId}",
    {
      summary: "Delete a file in the trash for good, now (the same people who may restore it)",
      params: ArtifactParams,
      responses: returns.done,
    },
    async (c, { orgId, artifactId }, userId) => {
      await purgeArtifactNow(artifacts(), userId, orgId, artifactId);
      return c.body(null, 204);
    },
  );

  // ── Folders and drafts (docs/adr/doug-0036-drive-folders.md) ─────────────────────────────────────────────────

  workspace.get(
    "/drive-folders",
    {
      summary: "The Drive's folders, with how many files I see in each",
      responses: returns.object({
        folders: z.array(DriveFolder),
        loose: described.integer("Files I see in no folder."),
      }),
    },
    async (c, { orgId }, userId) => {
      const actor = person(userId);
      const [folders, counts] = await Promise.all([listFolders(db, actor, orgId), countByFolder(db, actor, orgId)]);
      return c.json({ folders: folders.map((f) => ({ ...f, files: counts[f.id] ?? 0 })), loose: counts[""] ?? 0 }, 200);
    },
  );

  workspace.post(
    "/drive-folders",
    {
      summary: "Make a folder (needs upload_files)",
      body: objectBody({ name: z.string().min(1).max(200), parentId: z.uuid().nullable().optional() }),
      responses: returns.created(DriveFolder.omit({ files: true })),
    },
    async (c, { orgId }, userId) =>
      c.json(await createFolder(artifacts(), person(userId), orgId, c.req.valid("json")), 201),
  );

  workspace.patch(
    "/drive-folders/{folderId}",
    {
      summary: "Rename a folder or move it under another (null: the top)",
      params: FolderParams,
      body: objectBody({ name: z.string().min(1).max(200).optional(), parentId: z.uuid().nullable().optional() }),
      responses: returns.ok(DriveFolder.omit({ files: true })),
    },
    async (c, { orgId, folderId }, userId) =>
      c.json(await updateFolder(artifacts(), person(userId), orgId, folderId, c.req.valid("json")), 200),
  );

  workspace.delete(
    "/drive-folders/{folderId}",
    {
      summary: "Remove a folder; what is in it goes up to its parent (no file is deleted)",
      params: FolderParams,
      responses: returns.ok(
        z.object({ files: scalar.integer, folders: scalar.integer }).openapi({ description: "What moved up." }),
      ),
    },
    async (c, { orgId, folderId }, userId) =>
      c.json(await deleteFolder(artifacts(), person(userId), orgId, folderId), 200),
  );

  workspace.post(
    "/drive/file",
    {
      summary: "File files in a folder (null: the top of the Drive); who sees them doesn't change",
      body: objectBody({ ids: z.array(scalar.uuid).min(1).max(FILE_BATCH_MAX), folderId: scalar.nullableUuid }),
      responses: returns.object({ artifacts: z.array(Artifact) }),
    },
    async (c, { orgId }, userId) => {
      const { ids, folderId } = c.req.valid("json");
      const moved = await fileArtifacts(artifacts(), person(userId), orgId, ids, folderId);
      return c.json({ artifacts: await withPersonFacts(db, userId, orgId, moved) }, 200);
    },
  );

  workspace.delete(
    "/artifacts/{artifactId}/draft",
    {
      summary: "Keep a draft: it no longer goes to the trash on its own",
      params: ArtifactParams,
      responses: returns.ok(Artifact),
    },
    async (c, { orgId, artifactId }, userId) =>
      c.json(
        await withFacts(userId, orgId, await setDraft(artifacts(), person(userId), orgId, artifactId, false)),
        200,
      ),
  );

  return app;
}
