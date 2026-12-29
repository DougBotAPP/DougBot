import {
  addReviewNote,
  addVoiceReviewNote,
  DESIGN_PAGES,
  DESIGN_SOURCE_BYTES,
  decideVideoReview,
  deleteReviewNote,
  designPage,
  designPagesZip,
  designSource,
  dismissVideoReview,
  getMembership,
  getReviewTimeline,
  getVideoReview,
  listVideoReviews,
  listVideoTemplates,
  NotFoundError,
  POST_CAPTION_CHARS,
  REVIEW_NOTE_ATTACHMENTS,
  REVIEW_NOTE_CHARS,
  REVIEW_NOTE_KINDS,
  retryEditorFinal,
  reviewSceneListSchema,
  reviewScenesSchema,
  reviewVideo,
  reviewWhatsAppTargets,
  saveDesignEdit,
  sendPersonWork,
  sendPostToClient,
  setReviewPost,
  setReviewWhatsApp,
  submitEditorVideo,
  taskDelivery,
  updateReviewScenes,
  updateReviewTimeline,
  ValidationError,
  type VideoReviewDeps,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { rangedResponse } from "../../http/byte-range";
import { apiError, errorResponse } from "../../http/errors";
import {
  type AppDeps,
  body,
  described,
  errors,
  json,
  OrgParams,
  objectBody,
  organizationRoutes,
  returns,
  scalar,
} from "./context";

const tags = ["Video review"];

const NOTES = { limit: 120, windowMs: 60_000 };
const VOICE = { limit: 30, windowMs: 60_000 };
const EDITS = { limit: 20, windowMs: 60_000 };

const ReviewParams = OrgParams.extend({ reviewId: scalar.uuid });
const VersionParams = ReviewParams.extend({ version: z.coerce.number().int().min(1) });
const TIMELINE_EDITS = { limit: 60, windowMs: 60_000 };
const Timeline = z.record(scalar.text, z.unknown()).openapi("VideoTimeline", {
  description:
    "A version's edit as a multi-track timeline (`version: 1`, `fps`, `durationMs`, `tracks`, `clips`, `markers`…), checked by the engine's `parseVideoTimeline` (`video_review.bad_timeline`), at most 512 KB.",
});
const TaskParams = OrgParams.extend({ issueId: scalar.uuid });
const SENDS = { limit: 30, windowMs: 60_000 };
const NoteParams = ReviewParams.extend({ noteId: scalar.uuid });

const Who = z.object({ id: scalar.text, name: scalar.text });

const Round = z
  .object({
    id: scalar.uuid,
    version: scalar.integer,
    askedBy: scalar.text,
    fromClient: scalar.boolean,
    notes: scalar.integer,
    askedAt: scalar.text,
    notified: z.record(scalar.text, z.unknown()).nullable(),
    seenAt: scalar.nullableText,
    answeredAt: scalar.nullableText,
    answeredVersion: scalar.nullableInteger,
  })
  .openapi("ReviewRound", {
    description:
      "One round of changes asked of the person who sent the work (docs/adr/doug-0012-editor-delivery.md §10): who asked, when they were told, saw it and answered it.",
  });

const WhatsAppTarget = z
  .object({
    userId: scalar.text,
    accountId: scalar.uuid,
    accountLabel: scalar.text,
    chatId: scalar.uuid,
    chatName: scalar.text,
  })
  .openapi("ReviewWhatsAppTarget");

const Attachment = z
  .union([
    z.object({
      type: z.literal("file"),
      artifactId: scalar.uuid,
      name: scalar.text,
      media: z.enum(["image", "video", "audio", "other"]),
    }),
    z.object({ type: z.literal("link"), url: scalar.text, label: scalar.text }),
  ])
  .openapi("VideoReviewAttachment");
const AttachmentInput = z
  .array(
    z.union([
      z.object({ artifactId: scalar.uuid, name: z.string().max(200).optional() }),
      z.object({ url: z.string().max(2000), label: z.string().max(120).optional() }),
    ]),
  )
  .max(REVIEW_NOTE_ATTACHMENTS)
  .openapi({
    description:
      "Files uploaded to the review's conversation first (`POST …/artifacts/files` with its `channelId`/`threadId`), and links.",
  });

const Summary = z
  .object({
    film: z.object({ title: z.string(), part: z.number().int(), total: z.number().int().optional() }).optional(),
    id: scalar.uuid,
    medium: z.enum(["video", "design"]).openapi({ description: "A video, or a design piece (slides and its page)." }),
    title: scalar.text,
    client: scalar.text,
    status: z.enum(["in_review", "changes", "approved", "archived"]),
    excerpt: scalar.optionalText,
    poster: z.uuid().nullable().optional(),
    dismissed: scalar.optionalBoolean,
    archivedReason: described.nullableText("Why the review was archived automatically (`files_removed`), or null."),
    version: scalar.integer,
    artifactId: described.nullableUuid("The newest version's video file."),
    cover: described.nullableUuid(
      "A design piece's first slide (a picture file), from its newest version with pictures.",
    ),
    coverVersion: described.nullableInteger(
      "The version number `cover` belongs to, for requesting its slide 1 preview.",
    ),
    pageCount: described.integer("How many slides `coverVersion` has; 0 for a video."),
    account: z.object({ name: scalar.text, handle: scalar.nullableText }).nullable().openapi({
      description:
        "Whose post a piece is: the Gestão client's name and Instagram handle, else the client named; null: none.",
    }),
    agent: z.object({ id: scalar.uuid, name: scalar.text, handle: scalar.text }).nullable(),
    sender: Who.nullable().openapi({
      description:
        "A person of the team who sent it from a task (docs/adr/doug-0012-editor-delivery.md); null: an agent.",
    }),
    taskId: described.nullableUuid("The task it delivers, when sent from one."),
    taskNumber: scalar.nullableInteger,
    taskTitle: scalar.nullableText,
    taskPart: described.nullableInteger("Its number among the task's videos (a task may ask for several)."),
    round: Round.nullable().openapi({ description: "A person's review: the newest round of changes asked of them." }),
    channelId: scalar.uuid,
    threadId: scalar.nullableUuid,
    openNotes: described.integer("Notes on the newest version not yet sent to the agent."),
    updatedAt: scalar.text,
    createdAt: scalar.text,
  })
  .openapi("VideoReviewSummary");

const Note = z
  .object({
    id: scalar.uuid,
    version: scalar.integer,
    atMs: scalar.nullableInteger,
    endMs: scalar.nullableInteger,
    page: described.nullableInteger("A design piece's slide, from 1; null: the whole piece."),
    kind: z.enum(REVIEW_NOTE_KINDS).nullable(),
    x: scalar.nullableNumber,
    y: scalar.nullableNumber,
    areaWidth: scalar.nullableNumber,
    areaHeight: scalar.nullableNumber,
    body: scalar.text,
    attachments: z.array(Attachment),
    voice: scalar.boolean,
    author: Who.nullable(),
    fromClient: described.boolean("The client wrote it at the approval portal (`author.id` is empty)."),
    sent: scalar.boolean,
    createdAt: scalar.text,
  })
  .openapi("VideoReviewNote");

const Post = z
  .object({
    cover: z.uuid().nullable().optional(),
    noCover: scalar.optionalBoolean,
    coverOk: scalar.optionalBoolean,
    caption: scalar.optionalText,
    captionOk: scalar.optionalBoolean,
  })
  .openapi("ReviewPost", { description: "A person's video's post: its cover and caption, each approved or not." });

const Review = Summary.extend({
  filmParts: z.array(Summary).optional(),
  portal: z
    .object({ client: scalar.text, afterApprove: z.enum(["portal", "direct"]), caption: scalar.optionalText })
    .nullable()
    .openapi({
      description:
        "A design piece's client at the approval portal and what an approval does there. `caption`: what goes up with the post (the card's, until approved).",
    }),
  delivery: z
    .record(scalar.text, z.unknown())
    .nullable()
    .openapi({ description: "What happened at the portal after the approval (`state`, `link`, `when`, `error`)." }),
  post: Post,
  final: z
    .record(scalar.text, z.unknown())
    .nullable()
    .openapi({ description: "The approved original kept as the final and its backup (`state`, `backup.link`)." }),
  task: z
    .object({ id: scalar.uuid, number: scalar.integer, title: scalar.text, stage: scalar.nullableText })
    .nullable()
    .openapi({ description: "The task it delivers and the stage of its post at the portal." }),
  rounds: z.array(Round),
  brief: scalar.text,
  links: z.array(z.object({ label: scalar.text, url: scalar.text })),
  versions: z.array(
    z.object({
      version: scalar.integer,
      artifactId: scalar.uuid,
      note: scalar.text,
      light: described.boolean("Its light copy for phones is ready (`…/versions/{version}/video`)."),
      pages: z.array(scalar.uuid).openapi({ description: "A design version's slides, as picture files, in order." }),
      missingPages: z
        .array(scalar.integer)
        .openapi({ description: "1-based slide numbers whose file was trashed or removed." }),
      source: described.boolean("A design version's editable page (`…/versions/{version}/source`)."),
      editedBy: Who.nullable().openapi({ description: "Who made this version in the editor; null: the agent." }),
      hasTimeline: described.boolean("The version's edit was kept as a timeline (`…/versions/{version}/timeline`)."),
      scenes: reviewSceneListSchema.optional(),
      checkedUntilMs: z.number().int().positive().optional(),
      captionAlerts: z
        .array(
          z.object({
            atMs: z.number().int().min(0),
            endMs: z.number().int().positive().optional(),
            code: z.enum(["low_caption_contrast", "caption_unsafe_zone"]),
          }),
        )
        .optional(),
      createdAt: scalar.text,
    }),
  ),
  notes: z.array(Note),
  decidedBy: Who.nullable(),
  decidedAt: scalar.nullableText,
}).openapi("VideoReview");

const VideoTemplate = z
  .object({
    id: scalar.text,
    name: scalar.text,
    description: described.text("The style in one line (the same as `summary`)."),
    summary: scalar.text,
    bestFor: scalar.text,
    aspect: scalar.text,
    durationPreviewSec: scalar.number,
    previewUrl: described.text("The moving preview, served by the web app."),
    skillSlug: scalar.text,
    tags: z.array(scalar.text),
  })
  .openapi("VideoTemplate");

/**
 * Video review (docs/adr/doug-0007-video-review.md): the videos agents sent for review, notes pinned to their seconds
 * (typed, or said and transcribed) and the decision that goes back to the agent.
 */
export function videoReviewRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);
  const reviews = (): VideoReviewDeps => {
    const d = deps.extras?.videoReviews;
    if (!d) throw new NotFoundError();
    return d;
  };
  // Only the workspace's members read where each one is told.
  const requireReviewer = async (userId: string, orgId: string) => {
    if (!(await getMembership(reviews().db, userId, orgId))) throw new NotFoundError();
  };
  const allowed = async (key: string, limit: { limit: number; windowMs: number }) =>
    (await deps.adapters.rateLimiter.consume(key, limit)).allowed;

  // The house editor's styles, each with its moving preview (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md).
  workspace.get(
    "/video-templates",
    {
      summary: "The editing styles a video can be made in, each with its moving preview",
      query: z.object({ locale: z.string().max(20).optional() }),
      responses: returns.object({ templates: z.array(VideoTemplate) }),
    },
    async (c, { orgId }, userId) => {
      if (!(await getMembership(deps.db, userId, orgId))) throw new NotFoundError();
      const templates = listVideoTemplates(c.req.valid("query").locale).map((t) => ({ ...t, description: t.summary }));
      return c.json({ templates }, 200);
    },
  );

  workspace.get(
    "/video-reviews",
    {
      summary: "Every review of the workspace (every member sees them, doug-0014), newest first",
      responses: returns.object({ reviews: z.array(Summary) }),
    },
    async (c, { orgId }, userId) => c.json({ reviews: await listVideoReviews(reviews(), userId, orgId) }, 200),
  );
  // A person's work sent from Revisão itself (docs/adr/doug-0015-team-work-review.md).
  workspace.post(
    "/video-reviews",
    {
      summary:
        "Send work a person made (a video, or a design piece's slides) for the team's review, or its next version",
      description:
        "The files are uploaded first (`POST …/artifacts/files`) to the conversation the work goes to: the task's (`taskId`, its conversation from `GET …/issues/{issueId}/conversation`), or a group's (`channelId`); a next version (`reviewId`) to its review's (`reviewId` on the upload). A video for a task follows the task's delivery (doug-0012).",
      body: objectBody({
        medium: z.enum(["video", "design"]),
        files: z.array(scalar.uuid).min(1).max(DESIGN_PAGES),
        title: z.string().max(200).optional(),
        note: z.string().max(REVIEW_NOTE_CHARS).optional(),
        reviewId: scalar.optionalUuid,
        taskId: scalar.optionalUuid,
        channelId: scalar.optionalUuid,
      }),
      responses: {
        200: json(z.object({ review: Summary, toClient: scalar.boolean })),
        ...errors,
        429: errorResponse("Too many (`rate_limited`)"),
      },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`person-work:${user.id}`, SENDS))) return apiError(c, 429, "rate_limited", "Slow down");
      const { orgId } = params;
      return c.json(await sendPersonWork(reviews(), user.id, orgId, c.req.valid("json")), 200);
    },
  );

  workspace.get(
    "/video-reviews/{reviewId}",
    {
      summary: "A video in review: its versions and every note",
      params: ReviewParams,
      responses: returns.ok(Review),
    },
    async (c, { orgId, reviewId }, userId) => c.json(await getVideoReview(reviews(), userId, orgId, reviewId), 200),
  );

  // A version's video for the player: its light copy for phones (about 1 Mb/s, long side 960) while there is one, the
  // original with `?quality=original` (HD) or until the copy is made, read from the store a part at a time so even an
  // editor's master starts at once (doug-0012, addendum 2026-11-27).
  app.get("/organizations/:orgId/video-reviews/:reviewId/versions/:version/video", async (c) => {
    const version = Number(c.req.param("version"));
    if (!Number.isInteger(version) || version < 1) throw new ValidationError("Bad version", "video_review.bad_version");
    const video = await reviewVideo(
      reviews(),
      c.get("user").id,
      c.req.param("orgId"),
      c.req.param("reviewId"),
      version,
      { original: c.req.query("quality") === "original", range: c.req.header("range") },
    );
    if ("redirect" in video) return c.redirect(video.redirect, 302);
    if ("bad" in video) {
      return new Response(null, {
        status: 416,
        headers: { "accept-ranges": "bytes", "content-range": `bytes */${video.size}` },
      });
    }
    if ("stream" in video) {
      const { start, end } = video.part;
      return new Response(video.stream, {
        status: 206,
        headers: {
          "content-type": video.contentType,
          "content-length": String(end - start + 1),
          "content-range": `bytes ${start}-${end}/${video.size}`,
          "accept-ranges": "bytes",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
          "x-video-quality": "original",
          "cache-control": "private, no-store, no-transform",
        },
      });
    }
    if ("part" in video) {
      const { start } = video.part;
      return new Response(video.body as Uint8Array<ArrayBuffer>, {
        status: 206,
        headers: {
          "content-type": video.contentType,
          "content-length": String(video.body.length),
          "content-range": `bytes ${start}-${start + video.body.length - 1}/${video.size}`,
          "accept-ranges": "bytes",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
          "x-video-quality": "original",
          "cache-control": "private, no-store, no-transform",
        },
      });
    }
    return rangedResponse(video.body, c.req.header("range"), {
      "content-type": video.contentType,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      "x-video-quality": video.light ? "light" : "original",
      "cache-control": "private, no-store, no-transform",
    });
  });

  // A design version's slide, as a picture (docs/adr/doug-0010-design-review.md). Optional `?w=` serves a cached
  // light preview (WebP/JPEG snapped to fixed widths); without `?w=`, returns the original bytes for zoom/download.
  // Every slide of a design version in one `.zip` archive, in order, for download.
  app.get("/organizations/:orgId/video-reviews/:reviewId/versions/:version/pages.zip", async (c) => {
    const version = Number(c.req.param("version"));
    if (!Number.isInteger(version) || version < 1) throw new ValidationError("Bad version", "video_review.bad_version");
    const archive = await designPagesZip(
      reviews(),
      c.get("user").id,
      c.req.param("orgId"),
      c.req.param("reviewId"),
      version,
    );
    const name =
      (c.req.query("name") || "carousel")
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .replace(/[^\w.-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 80) || "carousel";
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const part = await archive.next();
        if (part.done) controller.close();
        else controller.enqueue(part.value);
      },
      async cancel() {
        await archive.return(undefined);
      },
    });
    return c.body(body, 200, {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${name}.zip"`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      "cache-control": "private, no-store",
    });
  });
  app.get("/organizations/:orgId/video-reviews/:reviewId/versions/:version/pages/:page", async (c) => {
    const version = Number(c.req.param("version"));
    const page = Number(c.req.param("page"));
    if (!Number.isInteger(version) || version < 1) throw new ValidationError("Bad version", "video_review.bad_version");
    if (!Number.isInteger(page) || page < 1) throw new ValidationError("Bad slide", "video_review.bad_page");
    const rawW = c.req.query("w");
    let width: number | undefined;
    if (rawW !== undefined && rawW !== "") {
      const parsed = Number(rawW);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new ValidationError("Bad width", "video_review.bad_width");
      }
      width = Math.round(parsed);
    }
    const picture = await designPage(
      reviews(),
      c.get("user").id,
      c.req.param("orgId"),
      c.req.param("reviewId"),
      version,
      page,
      width !== undefined ? { width } : {},
    );
    return c.body(picture.body as Uint8Array<ArrayBuffer>, 200, {
      "content-type": picture.contentType,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      "x-design-preview": picture.previewWidth ? String(picture.previewWidth) : "original",
      // A version never changes: the same address is the same picture.
      "cache-control": "private, max-age=86400, immutable",
    });
  });
  // A design version's editable page, as text: the apps run it in a sandboxed frame with no network (ADR 0019), never
  // as a page of this site.
  app.get("/organizations/:orgId/video-reviews/:reviewId/versions/:version/source", async (c) => {
    const version = Number(c.req.param("version"));
    if (!Number.isInteger(version) || version < 1) throw new ValidationError("Bad version", "video_review.bad_version");
    const html = await designSource(
      reviews(),
      c.get("user").id,
      c.req.param("orgId"),
      c.req.param("reviewId"),
      version,
    );
    return c.body(html, 200, {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
      "cache-control": "private, max-age=86400, immutable",
    });
  });
  // A version's edit as a multi-track timeline (`video-timeline.ts` in the engine): read by whoever sees the review,
  // corrected by them in the editor; the agent keeps it with `set_review_timeline`.
  workspace.get(
    "/video-reviews/{reviewId}/versions/{version}/timeline",
    {
      summary: "A version's edit as a multi-track timeline; null when none was kept",
      params: VersionParams,
      responses: returns.object({ timeline: Timeline.nullable() }),
    },
    async (c, { orgId, reviewId, version }, userId) => {
      const timeline = await getReviewTimeline(reviews(), userId, orgId, reviewId, version);
      return c.json({ timeline: timeline as Record<string, unknown> | null }, 200);
    },
  );
  workspace.put(
    "/video-reviews/{reviewId}/versions/{version}/timeline",
    {
      summary: "Replace a version's timeline",
      description: "Answers with the timeline as kept: unknown keys dropped, waveform points within 0..1.",
      params: VersionParams,
      body: objectBody({ timeline: Timeline }),
      responses: {
        200: json(z.object({ timeline: Timeline })),
        ...errors,
        429: errorResponse("Too many (`rate_limited`)"),
      },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`video-timeline:${user.id}`, TIMELINE_EDITS))) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const { orgId, reviewId, version } = params;
      const timeline = await updateReviewTimeline(
        reviews(),
        user.id,
        orgId,
        reviewId,
        version,
        c.req.valid("json").timeline,
      );
      return c.json({ timeline: timeline as Record<string, unknown> }, 200);
    },
  );
  workspace.put(
    "/video-reviews/{reviewId}/versions/{version}/scenes",
    {
      summary: "Save scenes and their approvals on the current video in review",
      description:
        "Send the scenes last read in previous (including suggestions, or [] if none). A concurrent edit returns 409. This never approves the whole video.",
      params: VersionParams,
      body: body(reviewScenesSchema),
      responses: {
        200: json(z.object({ scenes: reviewScenesSchema.shape.scenes })),
        ...errors,
        429: errorResponse("Too many (`rate_limited`)"),
      },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`video-scenes:${user.id}`, NOTES))) return apiError(c, 429, "rate_limited", "Slow down");
      const { orgId, reviewId, version } = params;
      const scenes = await updateReviewScenes(reviews(), user.id, orgId, reviewId, version, c.req.valid("json"));
      return c.json({ scenes }, 200);
    },
  );
  workspace.post(
    "/video-reviews/{reviewId}/design",
    {
      summary: "Save a design piece edited by hand as its next version (the open notes move along with it)",
      description:
        "Only on the newest version, in review or approved: 409 `video_review.stale_version` when another version arrived, `video_review.not_open` while changes are asked or once archived. An approved piece stays approved, with the edit in its place.",
      params: ReviewParams,
      body: objectBody({
        baseVersion: z.number().int().min(1).openapi({ description: "The version the editor opened." }),
        html: z.string().max(DESIGN_SOURCE_BYTES).openapi({ description: "The whole edited page." }),
        note: z.string().max(REVIEW_NOTE_CHARS).optional(),
      }),
      responses: { 200: json(Summary), ...errors, 429: errorResponse("Too many (`rate_limited`)") },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`design-edit:${user.id}`, EDITS))) return apiError(c, 429, "rate_limited", "Slow down");
      const { orgId, reviewId } = params;
      return c.json(await saveDesignEdit(reviews(), user.id, orgId, reviewId, c.req.valid("json")), 200);
    },
  );
  workspace.post(
    "/video-reviews/{reviewId}/notes",
    {
      summary: "Pin a typed note to a second of a version (`atMs` null: about the whole video)",
      params: ReviewParams,
      body: objectBody({
        version: z.number().int().min(1),
        atMs: z.number().int().min(0).nullable(),
        endMs: z.number().int().min(1).nullable().optional(),
        page: z.number().int().min(1).max(DESIGN_PAGES).nullable().optional(),
        kind: z.enum(REVIEW_NOTE_KINDS).nullable().optional(),
        x: z.number().min(0).max(1).nullable().optional(),
        y: z.number().min(0).max(1).nullable().optional(),
        areaWidth: z.number().positive().max(1).nullable().optional(),
        areaHeight: z.number().positive().max(1).nullable().optional(),
        attachments: AttachmentInput.optional(),
        body: z.string().max(REVIEW_NOTE_CHARS).openapi({ description: "May be empty when it has attachments." }),
      }),
      responses: { 200: json(Note), ...errors, 429: errorResponse("Too many (`rate_limited`)") },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`video-review-note:${user.id}`, NOTES))) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const { orgId, reviewId } = params;
      return c.json(await addReviewNote(reviews(), user.id, orgId, reviewId, c.req.valid("json")), 200);
    },
  );

  workspace.post(
    "/video-reviews/{reviewId}/notes/voice",
    {
      summary: "Pin a note said aloud: it is transcribed now and kept as its words",
      description:
        "422 `video_review.no_words` when nothing could be made out, `video_review.no_speech` on a server without speech-to-text.",
      params: ReviewParams,
      body: {
        required: true,
        content: {
          "multipart/form-data": {
            schema: z.object({
              file: z.any().openapi({ type: "string", format: "binary", description: "The recording." }),
              version: z.coerce.number().int().min(1),
              atMs: z.string().max(12).optional().openapi({ description: "Milliseconds; empty: the whole video." }),
              endMs: z.string().max(12).optional().openapi({ description: "Where a stretch ends; empty: one point." }),
              page: z.string().max(4).optional().openapi({ description: "A design piece's slide; empty: whole." }),
              kind: z.enum(REVIEW_NOTE_KINDS).optional(),
              x: z.coerce.number().min(0).max(1).optional(),
              y: z.coerce.number().min(0).max(1).optional(),
              areaWidth: z.coerce.number().positive().max(1).optional(),
              areaHeight: z.coerce.number().positive().max(1).optional(),
              attachments: z
                .string()
                .max(20_000)
                .optional()
                .openapi({ description: "The same list as a typed note's `attachments`, as JSON." }),
              language: z.string().max(8).optional(),
            }),
          },
        },
      },
      responses: {
        200: json(Note),
        ...errors,
        413: errorResponse("The recording is too large (`video_review.too_large`)"),
        429: errorResponse("Too many (`rate_limited`)"),
      },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`video-review-voice:${user.id}`, VOICE))) {
        return apiError(c, 429, "rate_limited", "Slow down");
      }
      const { orgId, reviewId } = params;
      const form = c.req.valid("form");
      const file: unknown = form.file;
      if (!(file instanceof File))
        throw new ValidationError("send the recording in the field file", "video_review.bad_type");
      const at = form.atMs?.trim() ? Number(form.atMs) : null;
      const end = form.endMs?.trim() ? Number(form.endMs) : null;
      let attachments: unknown;
      try {
        attachments = form.attachments?.trim() ? JSON.parse(form.attachments) : undefined;
      } catch {
        throw new ValidationError("attachments is not JSON", "video_review.bad_attachment");
      }
      try {
        const note = await addVoiceReviewNote(reviews(), user.id, orgId, reviewId, {
          version: form.version,
          atMs: at !== null && Number.isFinite(at) ? at : null,
          endMs: end !== null && Number.isFinite(end) ? end : null,
          page: form.page?.trim() && Number.isInteger(Number(form.page)) ? Number(form.page) : null,
          kind: form.kind ?? null,
          x: form.x,
          y: form.y,
          areaWidth: form.areaWidth,
          areaHeight: form.areaHeight,
          attachments,
          audio: new Uint8Array(await file.arrayBuffer()),
          contentType: file.type,
          language: form.language ?? null,
        });
        return c.json(note, 200);
      } catch (error) {
        if (error instanceof ValidationError && error.code === "video_review.too_large") {
          return apiError(c, 413, error.code, error.message);
        }
        throw error;
      }
    },
  );

  workspace.delete(
    "/video-reviews/{reviewId}/notes/{noteId}",
    {
      summary: "Take back one's own note, while it was not sent to the agent",
      params: NoteParams,
      responses: returns.done,
    },
    async (c, { orgId, reviewId, noteId }, userId) => {
      await deleteReviewNote(reviews(), userId, orgId, reviewId, noteId);
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/video-reviews/{reviewId}/dismissal",
    {
      summary: "Hide or restore a version in the signed-in person's review feed",
      params: ReviewParams,
      body: objectBody({ version: z.number().int().positive(), dismissed: scalar.boolean }),
      responses: returns.done,
    },
    async (c, { orgId, reviewId }, userId) => {
      await dismissVideoReview(reviews(), userId, orgId, reviewId, c.req.valid("json"));
      return c.body(null, 204);
    },
  );

  workspace.post(
    "/video-reviews/{reviewId}/decision",
    {
      summary:
        "Approve the newest version, or ask for changes: the notes go to the agent as a message from this person",
      params: ReviewParams,
      body: objectBody({
        decision: z.enum(["approve", "changes"]),
        version: z.number().int().positive().optional(),
        message: z.string().max(REVIEW_NOTE_CHARS).optional(),
        caption: z
          .string()
          .max(POST_CAPTION_CHARS)
          .optional()
          .openapi({ description: "A design piece's caption, sent to the portal with it on approval." }),
      }),
      responses: returns.ok(Summary),
    },
    async (c, { orgId, reviewId }, userId) =>
      c.json(await decideVideoReview(reviews(), userId, orgId, reviewId, c.req.valid("json")), 200),
  );

  // Where each person is told of the changes asked of them (docs/adr/doug-0012-editor-delivery.md §11).
  workspace.get(
    "/review-whatsapp",
    {
      summary: "Each person's WhatsApp conversation for the changes asked of them",
      responses: returns.object({ targets: z.array(WhatsAppTarget) }),
    },
    async (c, { orgId }, userId) => {
      await requireReviewer(userId, orgId);
      return c.json({ targets: await reviewWhatsAppTargets(reviews().db, orgId) }, 200);
    },
  );
  workspace.put(
    "/review-whatsapp/{userId}",
    {
      summary: "Set where a person is told of the changes asked of them (a conversation of a number), or none",
      description:
        "Needs `assign_work`. 400 `review.bad_whatsapp` for a conversation that isn't one of this workspace's numbers.",
      params: OrgParams.extend({ userId: z.string().min(1).max(200) }),
      body: body(z.object({ accountId: scalar.uuid, chatId: scalar.uuid }).nullable()),
      responses: returns.object({ target: WhatsAppTarget.nullable() }),
    },
    async (c, { orgId, userId }, viewerId) => {
      const target = await setReviewWhatsApp(reviews().db, viewerId, orgId, userId, c.req.valid("json"));
      return c.json({ target }, 200);
    },
  );
  // An editor's delivery from a task (docs/adr/doug-0012-editor-delivery.md).
  workspace.get(
    "/issues/{issueId}/video-delivery",
    {
      summary: "The video reviews sent from this task, one per video, in their order",
      params: TaskParams,
      responses: returns.object({ reviewId: scalar.nullableUuid, reviewIds: z.array(scalar.uuid) }),
    },
    async (c, { orgId, issueId }, userId) => c.json(await taskDelivery(reviews(), userId, orgId, issueId), 200),
  );
  workspace.post(
    "/issues/{issueId}/video-delivery",
    {
      summary:
        "Send the video edited for this task: to the team's review, or straight to the client after a change they asked for",
      description:
        "The file is uploaded to the task's conversation first (`POST …/artifacts/files` with its `channelId`/`threadId`). Without `reviewId` it is a new video of the task, with its own review; with one, that video's next version. 409 `editor_delivery.with_client` while the client has the post and asked for nothing.",
      params: TaskParams,
      body: objectBody({
        artifactId: scalar.uuid,
        note: z.string().max(REVIEW_NOTE_CHARS).optional(),
        reviewId: described.optionalUuid("The task's video this file is a new version of."),
      }),
      responses: {
        200: json(z.object({ review: Summary, toClient: scalar.boolean })),
        ...errors,
        429: errorResponse("Too many (`rate_limited`)"),
      },
    },
    async (c, params) => {
      const user = c.get("user");
      if (!(await allowed(`editor-video:${user.id}`, SENDS))) return apiError(c, 429, "rate_limited", "Slow down");
      const { orgId, issueId } = params;
      return c.json(await submitEditorVideo(reviews(), user.id, orgId, issueId, c.req.valid("json")), 200);
    },
  );
  workspace.patch(
    "/video-reviews/{reviewId}/post",
    {
      summary: "Set the post's cover and caption, and approve each (changing one takes its approval back)",
      params: ReviewParams,
      body: objectBody({
        caption: z.string().max(POST_CAPTION_CHARS).optional(),
        captionOk: scalar.optionalBoolean,
        cover: z.uuid().nullable().optional().openapi({ description: "A picture uploaded to the task." }),
        noCover: scalar.optionalBoolean,
        coverOk: scalar.optionalBoolean,
      }),
      responses: returns.ok(Post),
    },
    async (c, { orgId, reviewId }, userId) =>
      c.json(await setReviewPost(reviews(), userId, orgId, reviewId, c.req.valid("json")), 200),
  );
  workspace.post(
    "/video-reviews/{reviewId}/send",
    {
      summary: "Send the approved post to the client (or straight to scheduling, for a client set to `direct`)",
      description: "Needs `assign_work`, the video approved and the cover and caption approved.",
      params: ReviewParams,
      responses: returns.object({
        delivery: z.record(scalar.text, z.unknown()),
        afterApprove: z.enum(["portal", "direct"]),
      }),
    },
    async (c, { orgId, reviewId }, userId) => c.json(await sendPostToClient(reviews(), userId, orgId, reviewId), 200),
  );
  workspace.post(
    "/video-reviews/{reviewId}/final/retry",
    {
      summary: "Try the final's backup again, after it failed",
      params: ReviewParams,
      responses: returns.done,
    },
    async (c, { orgId, reviewId }, userId) => {
      await retryEditorFinal(reviews(), userId, orgId, reviewId);
      return c.body(null, 204);
    },
  );
  return app;
}
