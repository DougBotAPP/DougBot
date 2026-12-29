import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BlobStore,
  type FileBackup,
  firstWords,
  type ImagePreview,
  type LightCopy,
  type PortalProvider,
  type PubSub,
  type SpeechEngine,
  StorageError,
  speechEnginesFor,
  VIDEO_ANALYZER_VERSION,
  type VideoCopies,
  type VideoEvidenceDrawer,
  type VideoEvidenceSheet,
  type VideoMeasurer,
} from "@dougbot/adapters";
import { and, asc, type Database, desc, eq, inArray, isNull, ne, type SQL, schema, sql } from "@dougbot/db";
import { portalOf } from "./approval-portal-source";
import { type ArtifactActor, type ArtifactDeps, storedFileOfArtifact } from "./artifacts";
import { recordAudit } from "./audit";
import { rangePart } from "./byte-range";
import { requireChannelAccess } from "./channels";
import { deliverNotice, publishDelivery } from "./delivery";
import type { PageMeasurer } from "./design-check";
import {
  afterApproveOf,
  attachApprovedCoverToVideo,
  attachCoverToPendingVideoReview,
  cardCaptionOf,
  designDeliverSkipReason,
  inspectDesignDelivery,
} from "./design-delivery";
import { decidePersonVideo, POST_CAPTION_CHARS } from "./editor-delivery";
import { ConflictError, NotFoundError, ValidationError } from "./errors";
import { lightKey } from "./file-reader";
import { postPersonMessage } from "./messages";
import { getMembership, requireActiveMembership } from "./organizations";
import { enqueue } from "./outbox";
import { type ReviewCardLink, resolveReviewCard } from "./portal-card-links";
import { syncTaskForReviewEvent } from "./portal-task-apply";
import { liveArtifactIds } from "./review-files";
import { FILM_SCHEMA, filmReviewIds, type ReviewFilm, requireFilmSlot, reviewFilm } from "./review-film";
import { approvedOnCard, madeByPeople } from "./review-gate";
import { latestRounds, type ReviewRoundView, roundsOf, seeRounds } from "./review-rounds";
import { ACTIVE_RUN_STATUSES } from "./run-inbox";
import { replyThreadOf } from "./runs";
import { readRefusal } from "./standing";
import { taskOfThread } from "./task-conversation";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "./tools/types";
import { untrustedBlock } from "./untrusted";
import {
  buildReferenceBlueprint,
  CAMERA_STYLE_WORDS,
  checkVideoEdit,
  incompleteMeasureGaps,
  REFERENCE_BLUEPRINT_VERSION,
  type ReferenceBlueprint,
  type VideoCheckFinding,
  type VideoCheckResult,
  videoTimecode,
} from "./video-check";
import {
  type CaptionAlert,
  CHAPTERS_SCHEMA,
  captionAlertsOf,
  chaptersForReview,
  checkedScenes,
  checkedUntil,
  type ReviewScenesInput,
  scenesOf,
} from "./video-review-scenes";
import { VIDEO_TEMPLATES } from "./video-templates";
import {
  parseVideoTimeline,
  SET_REVIEW_TIMELINE_TOOL,
  TIMELINE_JSON_SCHEMA,
  type VideoTimelineProject,
} from "./video-timeline";
import type { WhatsAppDeps } from "./whatsapp/accounts";
import { personCardPlace } from "./works";

export { reviewSceneListSchema, reviewScenesSchema } from "./video-review-scenes";

const {
  agents,
  artifacts,
  artifactVersions,
  channelMembers,
  channels,
  users,
  videoReferenceBlueprints,
  videoReviewNotes,
  videoReviews,
  videoReviewVersions,
} = schema;
type VideoReviewStatus = schema.VideoReviewStatus;

/**
 * Video review (docs/adr/doug-0007-video-review.md): an agent sends a video it made for the team's review with
 * `send_for_review`; people play it, pin notes to a second of a version (typed or said), then approve it or ask for
 * changes. The decision goes back to the agent as a message from the person who decided, in the conversation the video
 * came from, with every note of that version: the agent makes the next version and sends it with the same review.
 * The apps read a review again every few seconds while it is open: no realtime event of its own.
 */

export const SEND_FOR_REVIEW_TOOL = "send_for_review";
export const SET_REVIEW_BRIEF_TOOL = "set_review_brief";
/** The design piece's tool (`design-reviews.ts`), named here for the decision's words. */
export const DESIGN_TOOL_NAME = "send_design_for_review";
/** The most a brief says. */
export const REVIEW_BRIEF_CHARS = 6000;
/** The most links a review shows. */
export const REVIEW_LINKS = 8;

/** A video file, by the name it was stored with: what a phone's browser plays. */
const VIDEO_NAME = /\.(mp4|m4v|mov|webm)$/i;
/** The most a note says, typed or transcribed. */
export const REVIEW_NOTE_CHARS = 4000;
/** The longest voice note: a few sentences about one moment. */
export const REVIEW_VOICE_BYTES = 25 * 1024 * 1024;
/** The most files and links one note carries. */
export const REVIEW_NOTE_ATTACHMENTS = 8;
/** The most slides a design piece has: a carousel holds 20, a sales deck (doug-0010) runs to 40 or more. */
export const DESIGN_PAGES = 60;

export interface VideoReviewDeps {
  db: Database;
  pubsub: PubSub;
  artifacts: ArtifactDeps;
  /** Speech-to-text engines (ADR 0100), for voice notes; none: voice notes are refused. */
  engines: () => SpeechEngine[];
  /** The app's address, for the review's link the agent posts. */
  publicUrl: string;
  /** Makes a version's light copy for phones (ffmpeg on the server); absent: the apps play the original. */
  lightCopy?: LightCopy | null;
  /** Makes a design slide's light preview (WebP/JPEG via ffmpeg); absent: the apps receive the original. */
  imagePreview?: ImagePreview | null;
  /** The approval portal, where an approved design piece goes (doug-0010 §8); absent: the agent delivers it. */
  portal?: PortalProvider | null;
  /** Copies made from a file on disk (a master of up to 2 GB): the light one and the post's (doug-0012). */
  videoCopies?: VideoCopies | null;
  /** Where an editor's approved final gets its second copy (doug-0012); absent: the workspace's storage only. */
  backup?: FileBackup | null;
  /** The workspace's WhatsApp numbers, where a person is told of the changes asked of them (doug-0012 §11). */
  whatsapp?: Pick<WhatsAppDeps, "db" | "gateway" | "metaGateway" | "keyWrappers"> | null;
  /** Measures a design piece's page before review (the server's browser, doug-0010 addendum 2026-12-09); absent: unchecked. */
  pageMeasurer?: PageMeasurer | null;
  /**
   * Measures a video in code (ffmpeg on the server, doug-0007 addendum 2026-12-15): a reference read as a blueprint,
   * an edit checked before it goes to review; absent: neither tool is offered and edits go unchecked.
   */
  videoMeasurer?: VideoMeasurer | null;
  /** Draws a measured reference's pictures again without measuring it; absent: it is measured again for them. */
  videoEvidence?: VideoEvidenceDrawer | null;
}

/** The job that makes a version's light copy, in the background after it arrives. */
export const REVIEW_LIGHT_JOB = "video_review.light";
/** The largest original read whole for the player when no `Range` comes (an editor's master past it redirects). */
const LIGHT_SOURCE_BYTES = 600 * 1024 * 1024;
/**
 * The largest original read whole, in one request to the store, for its light copy: a bucket's single read has 15 s,
 * which a file of a few hundred MB from a storage server outlasts ("aborted"). Past this the copy is made from disk,
 * the file streamed to it.
 */
const WHOLE_READ_BYTES = 32 * 1024 * 1024;
/** A light copy that failed is tried again when its review is opened, at most this often. */
const LIGHT_RETRY_MS = 6 * 60 * 60_000;

export interface VideoReviewVersionView {
  version: number;
  artifactId: string;
  note: string;
  /** Its light copy is ready: the apps play it unless the person asks for the original (HD). */
  light: boolean;
  /** A design version's slides (picture files), in order; [] for a video or a page edited by hand. */
  pages: string[];
  /** 1-based slide numbers in `pages` whose file was trashed or removed from storage. */
  missingPages: number[];
  /** A design version has an editable page (`…/versions/{version}/source`). */
  source: boolean;
  /** Who made this version in the editor; null: the agent sent it. */
  editedBy: { id: string; name: string } | null;
  /** The version's edit was kept as a timeline (`…/versions/{version}/timeline`, `video-timeline.ts`). */
  hasTimeline: boolean;
  scenes?: schema.ReviewScene[];
  captionAlerts?: CaptionAlert[];
  checkedUntilMs?: number;
  createdAt: string;
}

/** What a note is about, as the reviewer tagged it: a video's kinds, then a design piece's (`layout`, `image`, `type`). */
export const REVIEW_NOTE_KINDS = [
  "cut",
  "text",
  "motion",
  "sound",
  "color",
  "broll",
  "other",
  "layout",
  "image",
  "type",
] as const;
export type ReviewNoteKind = (typeof REVIEW_NOTE_KINDS)[number];
const KIND_WORDS: Record<ReviewNoteKind, string> = {
  cut: "Corte/ritmo",
  text: "Texto/legenda",
  motion: "Movimento",
  sound: "Som/trilha",
  color: "Cor",
  broll: "Cards/B-roll",
  other: "Outro",
  layout: "Layout",
  image: "Imagem",
  type: "Tipografia",
};

export interface VideoReviewNoteView {
  id: string;
  version: number;
  atMs: number | null;
  endMs: number | null;
  /** The slide of a design piece, from 1; null: a video, or the whole piece. */
  page: number | null;
  kind: ReviewNoteKind | null;
  x: number | null;
  y: number | null;
  areaWidth: number | null;
  areaHeight: number | null;
  body: string;
  attachments: schema.VideoReviewAttachment[];
  voice: boolean;
  author: { id: string; name: string } | null;
  /** The client wrote it at the approval portal (doug-0012 §12): `author` is their name, with no id. */
  fromClient: boolean;
  sent: boolean;
  createdAt: string;
}

export interface VideoReviewSummary {
  film?: ReviewFilm;
  /** A short preview of the caption, version note or brief. */
  excerpt?: string;
  /** A video's post cover when one was chosen. */
  poster?: string | null;
  /** In the personal list only, for the current version. */
  dismissed?: boolean;
  id: string;
  /** A `video`, or a `design` piece (docs/adr/doug-0010-design-review.md). */
  medium: schema.ReviewMedium;
  title: string;
  client: string;
  status: VideoReviewStatus;
  /** Why a review was archived automatically (`files_removed`), or null. */
  archivedReason: string | null;
  version: number;
  artifactId: string | null;
  /** A design piece's first slide, from its newest version that has pictures: what lists and cards show. */
  cover: string | null;
  /** Which version `cover` belongs to (so clients can request its slide 1 preview); null for videos or no pictures. */
  coverVersion: number | null;
  /** How many slides `coverVersion` has: the apps show a design piece as the post it becomes, one slide after another. */
  pageCount: number;
  /**
   * Whose post it is, as the apps draw it: the Gestão client's name and Instagram handle when the piece is for one,
   * else the client the agent named (no handle); null: nobody named.
   */
  account: { name: string; handle: string | null } | null;
  agent: { id: string; name: string; handle: string } | null;
  /** A person of the team who sent it from a task (docs/adr/doug-0012-editor-delivery.md); null: an agent did. */
  sender: { id: string; name: string } | null;
  /** The task it delivers, when sent from one. */
  taskId: string | null;
  /** That task's number and title, and this video's number among its videos (doug-0012 §13). */
  taskNumber: number | null;
  taskTitle: string | null;
  taskPart: number | null;
  /** A person's review: the newest round of changes asked of them, with when they saw and answered it. */
  round: ReviewRoundView | null;
  channelId: string;
  threadId: string | null;
  openNotes: number;
  updatedAt: string;
  createdAt: string;
}

export interface VideoReviewView extends VideoReviewSummary {
  filmParts?: VideoReviewSummary[];
  /**
   * A design piece's client at the approval portal, and what an approval means for it (doug-0010 §8). `caption`: what
   * goes up with the post, the one confirmed on approval or else its card's; known only before it went up.
   */
  portal: { client: string; afterApprove: "portal" | "direct"; caption?: string } | null;
  /** What happened at the portal after the approval; null: nothing yet. */
  delivery: Record<string, unknown> | null;
  /** A person's video: its post's cover and caption, each approved or not (doug-0012). */
  post: schema.ReviewPost;
  /** The approved original kept as the final, and its backup; null: not yet. */
  final: Record<string, unknown> | null;
  /** The task it delivers, and where its post stands at the portal (the card's stage); null: not from a task. */
  task: { id: string; number: number; title: string; stage: string | null } | null;
  /** Every round of changes asked of the person who sent it: the log (doug-0012 §10). */
  rounds: ReviewRoundView[];
  brief: string;
  links: schema.VideoReviewLink[];
  versions: VideoReviewVersionView[];
  notes: VideoReviewNoteView[];
  decidedBy: { id: string; name: string } | null;
  decidedAt: string | null;
}

export const reviewPath = (orgId: string, reviewId: string) => `/org/${orgId}/review/${reviewId}`;

/** Where a portal task's post stands, as the last pass saw its card (ADR 9001 §11); null: not a portal task. */
export function portalStageOfTask(source: unknown): string | null {
  const s = (source ?? {}) as { type?: string; synced?: { card?: { stage?: unknown } } };
  return s.type === "portal" && typeof s.synced?.card?.stage === "string" ? s.synced.card.stage : null;
}

/**
 * Where a person's video stands with the client: its own post's column, kept by the portal's tick
 * (`syncEditorStages`); until the first read, the task's card's, when that card is this video's (a task may have
 * several videos, each its own post: doug-0012 §13).
 */
export function clientStageOf(
  review: { delivery: Record<string, unknown> | null; portalCard: string | null },
  taskSource: unknown,
): string | null {
  const stage = review.delivery?.stage;
  if (typeof stage === "string") return stage;
  const card = (taskSource as { cardId?: unknown } | null)?.cardId;
  return review.portalCard && review.portalCard === card ? portalStageOfTask(taskSource) : null;
}

/** `83.4 s` → `1:23`; a note about the whole video has no time. */
export function timecode(ms: number | null): string {
  if (ms === null) return "geral";
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const two = (n: number) => String(n).padStart(2, "0");
  // Tenths too: an editor lands a fix within a frame or two of where the reviewer paused.
  const tenth = Math.floor((Math.max(0, ms) % 1000) / 100);
  return h > 0 ? `${h}:${two(m % 60)}:${two(s % 60)}.${tenth}` : `${m}:${two(s % 60)}.${tenth}`;
}

interface ReviewSpot {
  /** Position of a pin or centre of an area, in fractions of the frame. */
  x?: number | null;
  y?: number | null;
  areaWidth?: number | null;
  areaHeight?: number | null;
}

/** Describe the actual edges for an area. Older players can still show its centre as a pin. */
function spot({ x, y, areaWidth, areaHeight }: ReviewSpot, on = "na tela"): string {
  if (x == null || y == null) return "";
  if (areaWidth && areaHeight) {
    const pct = (n: number) => `${Math.round(n * 1000) / 10}%`;
    const span = (mid: number, size: number) => `${pct(mid - size / 2)} a ${pct(mid + size / 2)}`;
    return ` [área ${on}: ${span(x, areaWidth)} da esquerda, ${span(y, areaHeight)} do topo]`;
  }
  return ` [${on}: ${Math.round(x * 100)}% da largura, ${Math.round(y * 100)}% da altura]`;
}

/** `0:06.4` or `0:06.4–0:09.1`, as the agent reads where a note is; on a design piece `lâmina 2`. */
function where(atMs: number | null, endMs: number | null, page: number | null = null): string {
  if (page !== null) return `lâmina ${page}`;
  return endMs !== null && atMs !== null ? `${timecode(atMs)}–${timecode(endMs)}` : timecode(atMs);
}

const cleanText = (text: string) => text.replace(/\r\n?/g, "\n").trim().slice(0, REVIEW_NOTE_CHARS);

/** Links a reviewer can open: http(s) only, a short label each, at most `REVIEW_LINKS`. */
export function cleanLinks(links: unknown): schema.VideoReviewLink[] {
  if (!Array.isArray(links)) return [];
  const out: schema.VideoReviewLink[] = [];
  for (const link of links) {
    if (!link || typeof link !== "object") continue;
    const { label, url } = link as Record<string, unknown>;
    if (typeof url !== "string") continue;
    let parsed: URL;
    try {
      parsed = new URL(url.trim());
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
    const name = typeof label === "string" && label.trim() ? label.trim().slice(0, 60) : parsed.hostname;
    out.push({ label: name, url: parsed.toString() });
    if (out.length >= REVIEW_LINKS) break;
  }
  return out;
}

/** What a file is, by its name: the agent reads "imagem" or "vídeo", the page draws a thumbnail. */
function mediaOf(name: string): "image" | "video" | "audio" | "other" {
  if (/\.(jpe?g|png|webp|gif|heic|heif|avif|bmp|tiff?)$/i.test(name)) return "image";
  if (/\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(name)) return "video";
  if (/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(name)) return "audio";
  return "other";
}

/**
 * A note's attachments as stored: files must be files of the review's conversation (the page uploads them there, so
 * the agent reaches them with `import_file`), links http(s) only.
 */
async function cleanAttachments(
  db: Database,
  orgId: string,
  channelId: string,
  raw: unknown,
): Promise<schema.VideoReviewAttachment[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ValidationError("attachments must be a list", "video_review.bad_attachment");
  if (raw.length > REVIEW_NOTE_ATTACHMENTS) {
    throw new ValidationError(`At most ${REVIEW_NOTE_ATTACHMENTS} attachments a note`, "video_review.bad_attachment");
  }
  const ids = raw
    .map((a) => (a && typeof a === "object" ? (a as Record<string, unknown>).artifactId : undefined))
    .filter((id): id is string => typeof id === "string");
  const found = ids.length
    ? await db
        .select({ id: artifacts.id, title: artifacts.title, channelId: artifacts.channelId, kind: artifacts.kind })
        .from(artifacts)
        .where(and(eq(artifacts.orgId, orgId), inArray(artifacts.id, ids), isNull(artifacts.deletedAt)))
    : [];
  const out: schema.VideoReviewAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    if (typeof a.artifactId === "string") {
      const file = found.find((f) => f.id === a.artifactId);
      if (!file || file.channelId !== channelId || file.kind !== "file") {
        throw new ValidationError("That file is not in this video's conversation", "video_review.bad_attachment");
      }
      if (out.some((o) => o.type === "file" && o.artifactId === file.id)) continue;
      const name = (typeof a.name === "string" && a.name.trim() ? a.name.trim() : file.title).slice(0, 200);
      out.push({ type: "file", artifactId: file.id, name, media: mediaOf(name) });
    } else if (typeof a.url === "string") {
      const [link] = cleanLinks([{ url: a.url, label: typeof a.label === "string" ? a.label : "" }]);
      if (!link) throw new ValidationError("A link must start with http:// or https://", "video_review.bad_attachment");
      if (out.some((o) => o.type === "link" && o.url === link.url)) continue;
      out.push({ type: "link", url: link.url, label: link.label.slice(0, 120) });
    }
  }
  return out;
}

const cleanBrief = (text: string) => text.replace(/\r\n?/g, "\n").trim().slice(0, REVIEW_BRIEF_CHARS);

// ---------- the agent's side ----------

export interface SendForReviewInput {
  film?: unknown;
  chapters?: unknown;
  artifactId: string;
  title?: string;
  client?: string;
  note?: string;
  /** A review it sent before: this is its next version. */
  reviewId?: string;
  /** What was asked, and whether there was direction; kept when a next version leaves it out. */
  brief?: string;
  links?: unknown;
  /** The group the review lives in, by name; absent: this conversation (`reviewPlace`). */
  channel?: string;
  /** The version's edit as a multi-track timeline (`parseVideoTimeline`); absent: none kept. */
  timeline?: unknown;
  /** The Gestão card the video is for, by its id or its link (docs/adr/doug-0162-manual-client-approval-upload.md). */
  card?: string;
  /** The Gestão task it is for (`#125`), which gives its card. */
  task?: string;
  /** The portal's client id, when there is no card. */
  portalClient?: string;
  /** The reference video the edit follows (`analyze_reference_video`'s id); absent: the review's, else this conversation's. */
  referenceId?: string;
  /** The house template it follows (`VIDEO_TEMPLATES`), whose camera it is checked against when there is no reference. */
  templateId?: string;
}

/** Where a run works: the conversation, its thread, and the run that can be stopped. */
type RunPlace = Pick<
  ToolContext,
  "orgId" | "agentId" | "runId" | "channelId" | "threadRootId" | "triggerMessageId" | "replyInThread" | "signal"
>;

const agentActor = (ctx: RunPlace): ArtifactActor => ({
  type: "agent",
  agentId: ctx.agentId,
  channelId: ctx.channelId,
  threadId: replyThreadOf(ctx),
  runId: ctx.runId,
});

/** A video of the Drive the agent sees from this conversation, by its stored name. */
async function videoFileFor(deps: Pick<VideoReviewDeps, "artifacts">, ctx: RunPlace, artifactId: string) {
  const file = await storedFileOfArtifact(deps.artifacts, agentActor(ctx), ctx.orgId, artifactId);
  if (!VIDEO_NAME.test(file.name)) {
    throw new ValidationError(`${file.name} is not a video (.mp4, .mov, .m4v or .webm)`, "video_review.not_video");
  }
  return file;
}

/**
 * The agent sends a video for review, or the next version of one it sent. The file must be a video the agent sees
 * from this conversation (a file it uploaded here, or one of the Drive). Where this server measures videos, the edit
 * is checked first (`checkVideoEdit`, doug-0007 addendum 2026-12-15): one with something to fix is refused with every
 * fix and its time, and nothing is written. A file a person uploaded (a human editor's cut) is checked and goes in
 * whatever the check found, its findings shown to the team (doug-0019 addendum 2026-12-18).
 */
export async function sendForReview(
  deps: VideoReviewDeps,
  ctx: RunPlace,
  input: SendForReviewInput,
): Promise<{ review: VideoReviewSummary; link: string; created: boolean; qa: VideoCheckResult | null }> {
  const film = reviewFilm(input.film);
  const file = await videoFileFor(deps, ctx, input.artifactId);
  const note = cleanText(input.note ?? "");
  // Checked before anything is written: a bad timeline sends nothing.
  const timeline = input.timeline !== undefined ? parseVideoTimeline(input.timeline) : null;
  // A person's own cut (a human editor's upload) is checked for the team to read, never refused: the automatic check
  // holds an agent's renders, and a person's edit is the team's own decision (doug-0019 addendum 2026-12-18).
  const personMade = (await madeByPeople(deps.db, ctx.orgId, [input.artifactId])).length > 0;
  const qa = deps.videoMeasurer
    ? await checkBeforeReview(deps, deps.videoMeasurer, ctx, file, input, timeline, { advisory: personMade })
    : null;
  const qaRow = qa ? qaRecord(qa.result, qa.reference) : null;
  const scenes = chaptersForReview(input.chapters, qaRow, timeline);
  const now = new Date();
  const created = !input.reviewId;
  // Its Gestão card, so the approved version is saved on it (never uploaded to the client on its own, doug-0162).
  const link = await resolveReviewCard(deps.db, ctx.orgId, ctx, {
    card: input.card,
    task: input.task,
    portalClient: input.portalClient,
  });
  let versionId: string | null = null;
  const reviewId = await deps.db.transaction(async (tx) => {
    if (input.reviewId) {
      const [review] = await tx
        .select()
        .from(videoReviews)
        .where(and(eq(videoReviews.orgId, ctx.orgId), eq(videoReviews.id, input.reviewId)))
        .for("update");
      if (!review) throw new NotFoundError("No such review");
      if (review.agentId !== ctx.agentId) {
        throw new ValidationError("This review is another agent's video", "video_review.not_yours");
      }
      if (review.medium !== "video")
        throw new ValidationError("Send a new design version with send_design_for_review.", "video_review.not_video");
      const slot = film ?? review.film;
      if (slot) await requireFilmSlot(tx as unknown as Database, review, slot, review.id);
      const version = review.version + 1;
      const [added] = await tx
        .insert(videoReviewVersions)
        .values({
          orgId: ctx.orgId,
          reviewId: review.id,
          version,
          artifactId: input.artifactId,
          note,
          timeline,
          qa: qaRow,
          scenes,
        })
        .returning({ id: videoReviewVersions.id });
      versionId = added?.id ?? null;
      await tx
        .update(videoReviews)
        .set({
          version,
          status: "in_review",
          archivedReason: null,
          decidedBy: null,
          decidedAt: null,
          updatedAt: now,
          ...(input.title?.trim() ? { title: input.title.trim().slice(0, 200) } : {}),
          ...(input.brief?.trim() ? { brief: cleanBrief(input.brief) } : {}),
          ...(input.links !== undefined && cleanLinks(input.links).length > 0
            ? { links: cleanLinks(input.links) }
            : {}),
          ...cardBackfill(review, link),
          ...(film ? { film } : {}),
          // The reference this version was checked against becomes the review's; none keeps the one it had.
          ...(qa?.reference ? { referenceId: qa.reference.id } : {}),
        })
        .where(eq(videoReviews.id, review.id));
      return review.id;
    }
    const title = input.title?.trim().slice(0, 200) || file.name;
    const place = await reviewPlace(tx as unknown as Database, ctx, input.channel);
    if (film)
      await requireFilmSlot(tx as unknown as Database, { ...place, orgId: ctx.orgId, agentId: ctx.agentId }, film);
    const [row] = await tx
      .insert(videoReviews)
      .values({
        orgId: ctx.orgId,
        agentId: ctx.agentId,
        ...place,
        film,
        title,
        client: input.client?.trim().slice(0, 80) ?? "",
        brief: cleanBrief(input.brief ?? ""),
        links: cleanLinks(input.links),
        portalClient: link?.portalClient ?? null,
        portalCard: link?.portalCard ?? null,
        taskId: link?.taskId ?? null,
        referenceId: qa?.reference?.id ?? null,
      })
      .returning({ id: videoReviews.id });
    if (!row) throw new Error("video review not inserted");
    const [added] = await tx
      .insert(videoReviewVersions)
      .values({
        orgId: ctx.orgId,
        reviewId: row.id,
        version: 1,
        artifactId: input.artifactId,
        note,
        timeline,
        qa: qaRow,
        scenes,
      })
      .returning({ id: videoReviewVersions.id });
    versionId = added?.id ?? null;
    return row.id;
  });
  if (versionId) await queueLight(deps, ctx.orgId, versionId);
  const [reviewRow] = await deps.db.select().from(videoReviews).where(eq(videoReviews.id, reviewId));
  if (qa && reviewRow) {
    await recordAudit(deps.db, {
      orgId: ctx.orgId,
      actor: { type: "agent", id: ctx.agentId },
      action: "video_review.sent",
      target: { type: "video_review", id: reviewRow.id },
      channelId: reviewRow.channelId,
      runId: ctx.runId,
      details: {
        title: reviewRow.title,
        version: reviewRow.version,
        qa: {
          checked: qa.result.checked,
          passed: qa.result.passed,
          score: qa.result.score,
          referenceId: qa.reference?.id ?? null,
          looks: qa.result.findings.filter((f) => f.level === "look").map((f) => f.code),
        },
      },
    });
  }
  if (reviewRow) {
    await syncTaskForReviewEvent(
      { db: deps.db, pubsub: deps.pubsub },
      ctx.orgId,
      reviewRow,
      { kind: "team_review", reviewStatus: "in_review" },
      {
        actor: { type: "agent", agentId: ctx.agentId, channelId: ctx.channelId, runId: ctx.runId },
        auditActor: { type: "agent", id: ctx.agentId },
        details: { version: reviewRow.version, medium: "video" },
      },
    ).catch(() => {});
  }
  const [review] = await summaries(deps.db, ctx.orgId, [reviewId]);
  if (!review) throw new Error("video review not found after send");
  return {
    review,
    link: deps.publicUrl.replace(/\/+$/, "") + reviewPath(ctx.orgId, review.id),
    created,
    qa: qa?.result ?? null,
  };
}

/**
 * What a new version adds of its card when the review had none (docs/adr/doug-0162): a review sent before its card was
 * named takes it now, and one already on a card keeps it.
 */
export function cardBackfill(
  review: { portalClient: string | null; portalCard: string | null; taskId: string | null },
  link: ReviewCardLink | null,
): Partial<Pick<typeof videoReviews.$inferInsert, "portalClient" | "portalCard" | "taskId">> {
  if (!link) return {};
  return {
    ...(!review.portalClient && link.portalClient ? { portalClient: link.portalClient } : {}),
    ...(!review.portalCard && link.portalCard ? { portalCard: link.portalCard } : {}),
    ...(!review.taskId && link.taskId ? { taskId: link.taskId } : {}),
  };
}

const toolText = (value: unknown) => (typeof value === "string" ? value : "");

/**
 * Where a new review lives: who reads that conversation reviews it (§2). The run's own conversation by default; a
 * group the agent names (`channel`, e.g. the client's), at its top level. A conversation no person is in (two agents
 * talking) would hide the review from everyone: refused, saying to name the group.
 */
export async function reviewPlace(
  db: Database,
  ctx: Pick<ToolContext, "orgId" | "agentId" | "channelId" | "threadRootId" | "triggerMessageId">,
  channelName: string | undefined,
): Promise<{ channelId: string; threadId: string | null }> {
  const name = channelName?.trim().replace(/^#/, "").toLowerCase();
  if (name) {
    const [found] = await db
      .select({ id: channels.id, visibility: channels.visibility })
      .from(channels)
      .where(
        and(
          eq(channels.orgId, ctx.orgId),
          eq(channels.name, name),
          eq(channels.kind, "channel"),
          isNull(channels.archivedAt),
        ),
      );
    const member = found
      ? await db
          .select({ id: channelMembers.channelId })
          .from(channelMembers)
          .where(and(eq(channelMembers.channelId, found.id), eq(channelMembers.agentId, ctx.agentId)))
      : [];
    // Never reveal a private group the agent isn't in.
    if (!found || (found.visibility !== "public" && member.length === 0)) {
      throw new ValidationError(`No group #${name} you are in`, "video_review.no_channel");
    }
    return {
      channelId: found.id,
      threadId: found.id === ctx.channelId ? (await personCardPlace(db, ctx)).threadId : null,
    };
  }
  const [here] = await db
    .select({ kind: channels.kind, visibility: channels.visibility })
    .from(channels)
    .where(and(eq(channels.orgId, ctx.orgId), eq(channels.id, ctx.channelId)));
  const people = await db
    .select({ userId: channelMembers.userId })
    .from(channelMembers)
    .where(and(eq(channelMembers.channelId, ctx.channelId), sql`${channelMembers.userId} is not null`))
    .limit(1);
  const seen = (here?.kind === "channel" && here.visibility === "public") || people.length > 0;
  if (!seen) {
    throw new ValidationError(
      "No person is in this conversation, so nobody would see the review: pass `channel`, the group where the team reviews it (the client's group, e.g. acme-hq)",
      "video_review.nobody_here",
    );
  }
  return personCardPlace(db, ctx);
}

/** The `card` field both review tools take (docs/adr/doug-0162-manual-client-approval-upload.md). */
export const REVIEW_CARD_SCHEMA = {
  type: "string",
  maxLength: 300,
  description:
    "The Gestão card this piece is for: its id (`c-…` or a UUID) or the card's link a person pasted. Once approved, the piece goes onto that card (its files, cover and caption), never to the client's approval portal on its own. Left out: the task of this conversation, else the one card linked in the message you answer.",
} as const;

/** The `task` field both review tools take. */
export const REVIEW_TASK_SCHEMA = {
  type: "string",
  maxLength: 12,
  description:
    "The Gestão de projetos task this piece is for (e.g. `#125`): it links the review to that task's card, so the approved piece is saved on the card. Nothing goes to the client's approval portal on its own: a person uploads it.",
} as const;

/** The `portal_client` field both review tools take. */
export const REVIEW_PORTAL_CLIENT_SCHEMA = {
  type: "string",
  maxLength: 60,
  description: "The client's id at the approval portal (e.g. `acme`), when the piece has no card or task.",
} as const;

/** The `channel` field both review tools take. */
export const REVIEW_CHANNEL_SCHEMA = {
  type: "string",
  maxLength: 100,
  description:
    "The group where the team reviews it, by name (e.g. `acme-hq`, the client's group): the review, its card and the decision live there. Leave it out to keep it in this conversation. Required when you work in a conversation with no person in it (with another agent).",
} as const;

function sendTool(deps: VideoReviewDeps): ToolDefinition {
  return {
    name: SEND_FOR_REVIEW_TOOL,
    description:
      "Send a video you edited for the team's review: they play it, pin notes to seconds of it and approve it or ask for changes; the answer comes back to this conversation as a message with every note and its timecode. `artifact_id` is the video uploaded to this conversation or the Drive (a file on your computer goes up first with `upload_file`; keep the review copy under 50 MB: H.264, 1080 wide or less, the bitrate that fits). For the next version of a video already in review (after changes were asked), pass its `review_id`: never open a second review for the same video. `note` says in one or two lines what it is or what changed. " +
      (deps.videoMeasurer
        ? `The edit is checked first, against the reference bound here (or its template's camera): one with something to fix is not sent, and the answer lists every fix with its time (\`${CHECK_VIDEO_EDIT_TOOL}\` runs the same check before). `
        : "") +
      "Then post the link this answers with to the people who review, in your reply.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        artifact_id: { type: "string", minLength: 36, maxLength: 36 },
        title: { type: "string", maxLength: 200, description: "What the video is, as the team would call it." },
        client: { type: "string", maxLength: 80, description: "The client it is for (e.g. Aurora)." },
        note: { type: "string", maxLength: 2000 },
        review_id: { type: "string", minLength: 36, maxLength: 36 },
        film: FILM_SCHEMA,
        chapters: CHAPTERS_SCHEMA,
        brief: BRIEF_SCHEMA,
        links: LINKS_SCHEMA,
        channel: REVIEW_CHANNEL_SCHEMA,
        card: REVIEW_CARD_SCHEMA,
        task: REVIEW_TASK_SCHEMA,
        portal_client: REVIEW_PORTAL_CLIENT_SCHEMA,
        timeline: {
          ...TIMELINE_JSON_SCHEMA,
          description:
            "Optional: the edit of this version as a multi-track timeline (tracks, clips in ms, speed ramps, camera, effects, transitions, markers), shown to the reviewers beside the video. For a film, supply named chapter markers at narrative boundaries starting at 0. Set or correct it later with `set_review_timeline`.",
        },
        reference_id: REFERENCE_SCHEMA,
        template_id: templateSchema(),
      },
      required: ["artifact_id"],
      additionalProperties: false,
    },
    describe: (input) => ({ title: `Send "${toolText(input.title) || "a video"}" for review` }),
    async execute(input, ctx): Promise<ToolOutput> {
      try {
        const sent = await sendForReview(deps, ctx, {
          artifactId: toolText(input.artifact_id),
          title: toolText(input.title) || undefined,
          client: toolText(input.client) || undefined,
          note: toolText(input.note) || undefined,
          reviewId: toolText(input.review_id) || undefined,
          brief: toolText(input.brief) || undefined,
          film: input.film,
          chapters: input.chapters,
          links: input.links,
          channel: toolText(input.channel) || undefined,
          timeline: input.timeline,
          card: toolText(input.card) || undefined,
          task: toolText(input.task) || undefined,
          portalClient: toolText(input.portal_client) || undefined,
          referenceId: toolText(input.reference_id) || undefined,
          templateId: toolText(input.template_id) || undefined,
        });
        // A person's cut goes in with whatever the check found (`advisory`): its fixes are for the team to read.
        const looks = sent.qa?.findings.filter((f) => f.level === "look" || f.level === "fix") ?? [];
        return {
          content: [
            `${sent.created ? "In review" : `Version ${sent.review.version} in review`}: "${sent.review.title}" ` +
              `(review_id ${sent.review.id}). Link: ${sent.link}`,
            sent.qa ? `Check: ${sent.qa.summary}${sent.qa.checked ? ` Score ${sent.qa.score}/100.` : ""}` : null,
            ...looks.map(findingLine),
          ]
            .filter(Boolean)
            .join("\n"),
          data: {
            reviewId: sent.review.id,
            version: sent.review.version,
            ...(sent.qa ? { qa: { checked: sent.qa.checked, passed: sent.qa.passed, score: sent.qa.score } } : {}),
          },
        };
      } catch (error) {
        if (error instanceof ValidationError || error instanceof NotFoundError) {
          return { content: `Not sent for review: ${error.message}`, isError: true };
        }
        throw error;
      }
    },
  };
}

/** The agent sets or corrects the brief and links of a video it sent, without a new version. */
export async function setReviewBrief(
  deps: Pick<VideoReviewDeps, "db">,
  ctx: Pick<ToolContext, "orgId" | "agentId">,
  input: { reviewId: string; brief?: string; links?: unknown; film?: unknown },
): Promise<VideoReviewSummary> {
  const review = await deps.db.transaction(async (tx) => {
    // Match sendForReview's lock order when a new cut and a regroup happen at the same time.
    const [review] = await tx
      .select()
      .from(videoReviews)
      .where(and(eq(videoReviews.orgId, ctx.orgId), eq(videoReviews.id, input.reviewId)))
      .for("update");
    if (!review) throw new NotFoundError("No such review");
    if (review.agentId !== ctx.agentId) {
      throw new ValidationError("This review is another agent's video", "video_review.not_yours");
    }
    const film = reviewFilm(input.film);
    if (film && review.medium !== "video")
      throw new ValidationError("Only a video belongs in a film", "video_review.bad_film");
    if (film) await requireFilmSlot(tx as unknown as Database, review, film, review.id);
    await tx
      .update(videoReviews)
      .set({
        ...(film ? { film } : {}),
        ...(input.brief !== undefined ? { brief: cleanBrief(input.brief) } : {}),
        ...(input.links !== undefined ? { links: cleanLinks(input.links) } : {}),
      })
      .where(eq(videoReviews.id, review.id));
    return review;
  });
  const [summary] = await summaries(deps.db, ctx.orgId, [review.id]);
  if (!summary) throw new NotFoundError("No such review");
  return summary;
}

const BRIEF_SCHEMA = {
  type: "string",
  maxLength: REVIEW_BRIEF_CHARS,
  description:
    "What was asked of you, shown to the reviewer under the video: the request in the asker's words (who asked, where), the direction given (style, length, format, references) or, when there was none, say so and what you decided from (e.g. 'No direction: same look as the approved reel 1').",
} as const;
const LINKS_SCHEMA = {
  type: "array",
  maxItems: REVIEW_LINKS,
  description:
    "Where the work comes from and goes, as buttons under the video: the task (Asana), the footage (Frame.io), the delivery folder once it exists.",
  items: {
    type: "object",
    properties: {
      label: { type: "string", maxLength: 60, description: "e.g. 'Asana task', 'Footage (Frame.io)'." },
      url: { type: "string", maxLength: 2000 },
    },
    required: ["url"],
    additionalProperties: false,
  },
} as const;

function briefTool(deps: VideoReviewDeps): ToolDefinition {
  return {
    name: SET_REVIEW_BRIEF_TOOL,
    description:
      "Set or correct what the reviewer reads under a video you sent for review: the brief (what was asked and whether there was direction) and the links (task, footage, delivery). Use film to assemble existing reviews into their episode in order without re-uploading. Each field you pass replaces the old one; leave one out to keep it.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        review_id: { type: "string", minLength: 36, maxLength: 36 },
        film: FILM_SCHEMA,
        brief: BRIEF_SCHEMA,
        links: LINKS_SCHEMA,
      },
      required: ["review_id"],
      additionalProperties: false,
    },
    describe: () => ({ title: "Update a review's brief" }),
    async execute(input, ctx): Promise<ToolOutput> {
      try {
        const review = await setReviewBrief(deps, ctx, {
          reviewId: toolText(input.review_id),
          brief: typeof input.brief === "string" ? input.brief : undefined,
          film: input.film,
          links: input.links,
        });
        return { content: `Brief updated on "${review.title}" (review_id ${review.id}).` };
      } catch (error) {
        if (error instanceof ValidationError || error instanceof NotFoundError) {
          return { content: `Not updated: ${error.message}`, isError: true };
        }
        throw error;
      }
    },
  };
}

/** The version a timeline is kept on, in a review of this workspace. */
async function versionRow(db: Database, orgId: string, reviewId: string, version: number) {
  if (!Number.isInteger(version) || version < 1)
    throw new ValidationError("No such version", "video_review.bad_version");
  const [row] = await db
    .select({ id: videoReviewVersions.id, timeline: videoReviewVersions.timeline })
    .from(videoReviewVersions)
    .where(
      and(
        eq(videoReviewVersions.orgId, orgId),
        eq(videoReviewVersions.reviewId, reviewId),
        eq(videoReviewVersions.version, version),
      ),
    );
  if (!row) throw new ValidationError("No such version", "video_review.bad_version");
  return row;
}

/** The agent keeps (or replaces) the timeline of a version of a video it sent; the newest one by default. */
export async function setReviewTimeline(
  deps: Pick<VideoReviewDeps, "db">,
  ctx: Pick<ToolContext, "orgId" | "agentId">,
  input: { reviewId: string; version?: number; timeline: unknown },
): Promise<{ reviewId: string; version: number; clips: number; tracks: number }> {
  const [review] = await deps.db
    .select()
    .from(videoReviews)
    .where(and(eq(videoReviews.orgId, ctx.orgId), eq(videoReviews.id, input.reviewId)));
  if (!review) throw new NotFoundError("No such review");
  if (review.agentId !== ctx.agentId) {
    throw new ValidationError("This review is another agent's video", "video_review.not_yours");
  }
  const parsed = parseVideoTimeline(input.timeline);
  const version = input.version ?? review.version;
  const row = await versionRow(deps.db, ctx.orgId, review.id, version);
  await deps.db.update(videoReviewVersions).set({ timeline: parsed }).where(eq(videoReviewVersions.id, row.id));
  return { reviewId: review.id, version, clips: parsed.clips.length, tracks: parsed.tracks.length };
}

/** A version's timeline, for whoever sees the review; null: none was kept. */
export async function getReviewTimeline(
  deps: Pick<VideoReviewDeps, "db">,
  userId: string,
  orgId: string,
  reviewId: string,
  version: number,
): Promise<VideoTimelineProject | null> {
  const review = await requireReview(deps.db, userId, orgId, reviewId);
  const row = await versionRow(deps.db, orgId, review.id, version);
  return (row.timeline as VideoTimelineProject | null) ?? null;
}

/** A person of the workspace corrects a version's timeline (the editor's save). */
export async function updateReviewTimeline(
  deps: Pick<VideoReviewDeps, "db">,
  userId: string,
  orgId: string,
  reviewId: string,
  version: number,
  timeline: unknown,
): Promise<VideoTimelineProject> {
  const review = await requireReview(deps.db, userId, orgId, reviewId);
  const parsed = parseVideoTimeline(timeline);
  const row = await versionRow(deps.db, orgId, review.id, version);
  await deps.db.update(videoReviewVersions).set({ timeline: parsed }).where(eq(videoReviewVersions.id, row.id));
  return parsed;
}

function timelineTool(deps: VideoReviewDeps): ToolDefinition {
  return {
    name: SET_REVIEW_TIMELINE_TOOL,
    description:
      "Keep the edit of a video you sent for review as a multi-track timeline, shown to the reviewers beside the player: tracks (video, motion, text, fx, audio, sfx, music), clips in milliseconds with their speed ramps, camera moves, effects, transitions, lettering and sound levels, and markers for cuts, hooks and beats. Replaces the version's timeline; `version` defaults to the newest.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        review_id: { type: "string", minLength: 36, maxLength: 36 },
        version: { type: "integer", minimum: 1 },
        timeline: TIMELINE_JSON_SCHEMA,
      },
      required: ["review_id", "timeline"],
      additionalProperties: false,
    },
    describe: () => ({ title: "Keep a review's timeline" }),
    async execute(input, ctx): Promise<ToolOutput> {
      try {
        const kept = await setReviewTimeline(deps, ctx, {
          reviewId: toolText(input.review_id),
          version: typeof input.version === "number" ? input.version : undefined,
          timeline: input.timeline,
        });
        return {
          content: `Timeline kept on version ${kept.version} (review_id ${kept.reviewId}): ${kept.tracks} tracks, ${kept.clips} clips.`,
          data: kept,
        };
      } catch (error) {
        if (error instanceof ValidationError || error instanceof NotFoundError) {
          return { content: `Timeline not kept: ${error.message}`, isError: true };
        }
        throw error;
      }
    },
  };
}

export const FIND_REVIEWS_TOOL = "find_reviews";
/** The most pieces `find_reviews` answers with, and how many of the newest it looks among. */
export const FIND_REVIEWS_SHOWN = 10;
const FIND_REVIEWS_AMONG = 1000;

/** Lower case without accents, for matching a person's words to a title ("Painéis" finds "paineis"). */
const folded = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();

const REVIEW_STATUS_WORDS: Record<VideoReviewStatus, string> = {
  in_review: "waiting for the team's decision",
  changes: "changes asked",
  approved: "approved",
  archived: "archived",
};

/**
 * The workspace's pieces in Review (videos and design pieces) whose title, client or task match every word of
 * `query`, newest first, each with its link: the link in a reply is drawn as the piece's card in every app, so an
 * agent asked for a video sends it again without the portal or a guess (docs/adr/doug-0007-video-review.md, addendum
 * 2026-12-06). Archived pieces only when asked for.
 */
export async function findReviews(
  deps: Pick<VideoReviewDeps, "db" | "publicUrl">,
  orgId: string,
  input: { query?: string; status?: VideoReviewStatus; limit?: number },
): Promise<{ total: number; reviews: (VideoReviewSummary & { link: string })[] }> {
  const words = folded(input.query ?? "")
    .split(/[^\p{L}\p{N}-]+/u)
    .map((w) => w.replace(/^#/, ""))
    .filter((w) => w.length > 0);
  const all = await summaries(deps.db, orgId, undefined, FIND_REVIEWS_AMONG);
  const found = all.filter((r) => {
    if (input.status ? r.status !== input.status : r.status === "archived") return false;
    if (words.length === 0) return true;
    const hay = folded(
      [
        r.id,
        r.title,
        r.film?.title ?? "",
        r.client,
        r.taskTitle ?? "",
        r.taskNumber ? `#${r.taskNumber} ${r.taskNumber}` : "",
      ].join(" "),
    );
    return words.every((w) => hay.includes(w));
  });
  const base = deps.publicUrl.replace(/\/+$/, "");
  const shown = Math.min(Math.max(input.limit ?? FIND_REVIEWS_SHOWN, 1), FIND_REVIEWS_SHOWN);
  return {
    total: found.length,
    reviews: found.slice(0, shown).map((r) => ({ ...r, link: base + reviewPath(orgId, r.id) })),
  };
}

const reviewLine = (r: VideoReviewSummary & { link: string }) =>
  `- ${r.medium === "design" ? "design piece" : "video"} "${r.title}"` +
  (r.film ? `, film "${r.film.title}" part ${r.film.part}` : "") +
  (r.client ? ` for ${r.client}` : "") +
  `, V${r.version}, ${REVIEW_STATUS_WORDS[r.status]}` +
  (r.taskNumber ? `, task #${r.taskNumber}${r.taskTitle ? ` "${r.taskTitle}"` : ""}` : "") +
  (r.agent ? `, by @${r.agent.handle}` : r.sender ? `, by ${r.sender.name}` : "") +
  ` (review_id ${r.id}): ${r.link}`;

function findTool(deps: VideoReviewDeps): ToolDefinition {
  return {
    name: FIND_REVIEWS_TOOL,
    description:
      "Find videos and design pieces of the team's Review (what was sent with `send_for_review` or `send_design_for_review`, by any agent or person), newest first, each with its link. Whenever someone asks for a piece (to see it again, review it, its link, how it stands), find it here and put its link in your reply, one per line: every app draws the link as that piece's card, with its player and its approve button. Never answer that you can't open the portal for it, never send a file or a portal address in its place, and never build a link yourself. `query`: words of its title, client or task (e.g. 'Fontes v2', 'Aurora reel', '#12'); none: the newest.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 200 },
        status: {
          enum: ["in_review", "changes", "approved", "archived"],
          description: "Only pieces in this state. Archived ones show only when asked for here.",
        },
        limit: { type: "integer", minimum: 1, maximum: FIND_REVIEWS_SHOWN },
      },
      additionalProperties: false,
    },
    describe: (input) => ({
      title: toolText(input.query) ? `Find "${toolText(input.query)}" in Review` : "Find pieces in Review",
    }),
    async execute(input, ctx): Promise<ToolOutput> {
      const status = toolText(input.status) as VideoReviewStatus;
      const query = toolText(input.query).trim();
      const { total, reviews } = await findReviews(deps, ctx.orgId, {
        query,
        status: status in REVIEW_STATUS_WORDS ? status : undefined,
        limit: typeof input.limit === "number" ? input.limit : undefined,
      });
      if (total === 0) {
        return {
          content: query
            ? `Nothing in Review matches "${query}". Try fewer or other words (a client, a word of the title), or no query for the newest.`
            : "Nothing in Review yet.",
          data: { reviews: [] },
        };
      }
      return {
        content:
          `${total} ${total === 1 ? "piece" : "pieces"} in Review${query ? ` match "${query}"` : ""}` +
          (total > reviews.length ? ` (the newest ${reviews.length} shown; more words narrow it)` : "") +
          ":\n" +
          reviews.map(reviewLine).join("\n") +
          "\nPut the link of each piece asked for in your reply, on a line of its own: it shows as the piece's card.",
        data: { reviews: reviews.map((r) => ({ reviewId: r.id, link: r.link })) },
      };
    },
  };
}

export const READ_REVIEW_TOOL = "read_review";
/** The most notes `read_review` lists, newest versions first. */
const READ_REVIEW_NOTES = 200;

/**
 * One piece of the Review with every note on it, version by version: where (a slide or a time, and the spot on the
 * picture), what about, who wrote it, and whether it already went to the agent with a decision. The agent that made it
 * reads what people asked without anyone pasting the notes into the conversation.
 */
function readTool(deps: VideoReviewDeps): ToolDefinition {
  return {
    name: READ_REVIEW_TOOL,
    description:
      "Read one piece of the team's Review (a video or a design piece) with every note people left on it, version by version: the slide or time, the spot on the picture, the kind, who wrote it, whether it was already sent to you with a decision, and files or links handed over with it. Includes scenes and approvals for the requested or latest video version. Read it before making a new version. `review_id`: from `find_reviews`, a review card or a decision you got.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        review_id: { type: "string", minLength: 36, maxLength: 36 },
        version: { type: "integer", minimum: 1, description: "Only this version's notes. None: every version." },
      },
      required: ["review_id"],
      additionalProperties: false,
    },
    describe: () => ({ title: "Read a piece in Review" }),
    async execute(input, ctx): Promise<ToolOutput> {
      const id = toolText(input.review_id);
      const [summary] = /^[0-9a-f-]{36}$/i.test(id) ? await summaries(deps.db, ctx.orgId, [id]) : [];
      if (!summary) return { content: `No piece in Review has the id ${id}. Find it with \`${FIND_REVIEWS_TOOL}\`.` };
      const version = typeof input.version === "number" ? input.version : null;
      const notes = await deps.db
        .select({
          version: videoReviewNotes.version,
          atMs: videoReviewNotes.atMs,
          endMs: videoReviewNotes.endMs,
          page: videoReviewNotes.page,
          kind: videoReviewNotes.kind,
          x: videoReviewNotes.x,
          y: videoReviewNotes.y,
          areaWidth: videoReviewNotes.areaWidth,
          areaHeight: videoReviewNotes.areaHeight,
          body: videoReviewNotes.body,
          attachments: videoReviewNotes.attachments,
          author: users.name,
          authorName: videoReviewNotes.authorName,
          sentAt: videoReviewNotes.sentAt,
        })
        .from(videoReviewNotes)
        .leftJoin(users, eq(users.id, videoReviewNotes.authorUserId))
        .where(
          and(
            eq(videoReviewNotes.orgId, ctx.orgId),
            eq(videoReviewNotes.reviewId, summary.id),
            version !== null ? eq(videoReviewNotes.version, version) : undefined,
          ),
        )
        .orderBy(
          desc(videoReviewNotes.version),
          sql`${videoReviewNotes.page} asc nulls first`,
          sql`${videoReviewNotes.atMs} asc nulls first`,
          asc(videoReviewNotes.createdAt),
        )
        .limit(READ_REVIEW_NOTES);
      const link = deps.publicUrl.replace(/\/+$/, "") + reviewPath(ctx.orgId, summary.id);
      const cutVersion = version ?? summary.version;
      const [cut] =
        summary.medium === "video"
          ? await deps.db
              .select({
                artifactId: videoReviewVersions.artifactId,
                scenes: videoReviewVersions.scenes,
                timeline: videoReviewVersions.timeline,
                qa: videoReviewVersions.qa,
              })
              .from(videoReviewVersions)
              .where(
                and(
                  eq(videoReviewVersions.orgId, ctx.orgId),
                  eq(videoReviewVersions.reviewId, summary.id),
                  eq(videoReviewVersions.version, cutVersion),
                ),
              )
          : [];
      const scenes = cut ? scenesOf(cut) : [];
      const head = [
        reviewLine({ ...summary, link }),
        cut && summary.agent?.id === ctx.agentId && summary.status === "approved" && summary.version === cutVersion
          ? `Approved video V${cutVersion}. If requested as a style reference use analyze_reference_video with artifact_id ${cut.artifactId}.`
          : "",
        scenes.length
          ? untrustedBlock(
              `V${cutVersion} scenes in milliseconds`,
              scenes
                .map(
                  (s) => `[${s.startMs},${s.endMs}) ${s.approved ? "approved" : "pending"} ${JSON.stringify(s.label)}`,
                )
                .join("\n"),
              40000,
            )
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      if (notes.length === 0)
        return {
          content: `${head}\nNo notes on it${version !== null ? ` in V${version}` : ""}.`,
          data: { reviewId: summary.id, notes: 0 },
        };
      const lines = notes.map((n) => {
        const place = n.page === null && n.atMs === null ? "the whole piece" : where(n.atMs, n.endMs, n.page);
        const files = (n.attachments ?? []).map((a) =>
          a.type === "file" ? `file "${a.name}" (artifact ${a.artifactId})` : `link ${a.label}: ${a.url}`,
        );
        return (
          `- V${n.version}, ${place}${spot(n, n.page === null ? "na tela" : "na lâmina")}${n.kind ? ` (${n.kind})` : ""}, by ${n.author ?? n.authorName ?? "someone"}` +
          `${n.sentAt ? ", sent with a decision" : ", not sent yet"}: ${n.body}` +
          (files.length ? `\n  with ${files.join("; ")}` : "")
        );
      });
      return {
        content: `${head}\n${untrustedBlock(`notes on "${summary.title}"`, lines.join("\n"))}`,
        data: { reviewId: summary.id, notes: notes.length },
      };
    },
  };
}

/**
 * `send_for_review`, `set_review_brief` and `set_review_timeline`, for agents in a run (a routine's background run
 * sends nothing), and `find_reviews` and `read_review` for any run.
 */
export const ARCHIVE_REVIEW_TOOL = "archive_review";
/** Why a review was archived when the agent that sent it did so, as a person asked. */
export const REVIEW_ARCHIVED_BY_AGENT = "by_agent";

/**
 * Archives a piece of the Review that this agent sent, as a person asked: it leaves the Review's lists and takes no
 * new version, its files stay in the Drive, and the audit says who. Only the agent's own pieces, never another's.
 */
export async function archiveReviewByAgent(
  deps: Pick<VideoReviewDeps, "db">,
  ctx: { orgId: string; agentId: string; runId?: string | null },
  reviewId: string,
): Promise<{ title: string; already: boolean }> {
  const [review] = await deps.db
    .select({
      id: videoReviews.id,
      title: videoReviews.title,
      agentId: videoReviews.agentId,
      status: videoReviews.status,
      channelId: videoReviews.channelId,
      version: videoReviews.version,
    })
    .from(videoReviews)
    .where(and(eq(videoReviews.orgId, ctx.orgId), eq(videoReviews.id, reviewId)));
  if (!review) throw new NotFoundError("No piece in Review has that id");
  if (review.agentId !== ctx.agentId) {
    throw new ValidationError("This piece was sent by someone else", "video_review.not_yours");
  }
  if (review.status === "archived") return { title: review.title, already: true };
  const updated = await deps.db
    .update(videoReviews)
    .set({ status: "archived", archivedReason: REVIEW_ARCHIVED_BY_AGENT, updatedAt: new Date() })
    .where(and(eq(videoReviews.id, review.id), ne(videoReviews.status, "archived")))
    .returning({ id: videoReviews.id });
  if (updated.length === 0) return { title: review.title, already: true };
  await recordAudit(deps.db, {
    orgId: ctx.orgId,
    actor: { type: "agent", id: ctx.agentId },
    action: "video_review.archived",
    target: { type: "video_review", id: review.id },
    channelId: review.channelId,
    ...(ctx.runId ? { runId: ctx.runId } : {}),
    details: { title: review.title, reason: REVIEW_ARCHIVED_BY_AGENT, version: review.version },
  });
  return { title: review.title, already: false };
}

/** `archive_review`: the agent cleans its own pieces out of the Review when a person asks, with that person's yes. */
function archiveTool(deps: VideoReviewDeps): ToolDefinition {
  return {
    name: ARCHIVE_REVIEW_TOOL,
    description:
      "Archive a piece of the team's Review that you sent yourself (with `send_for_review` or `send_design_for_review`), when a person asks to remove, delete or clean it up: it leaves the Review's lists and takes no new version; its files stay in the Drive. A person approves it first. Only your own pieces: another's stays, tell the person who sent it. `review_id`: from `find_reviews`.",
    scope: "",
    sensitive: true,
    inputSchema: {
      type: "object",
      properties: { review_id: { type: "string", minLength: 36, maxLength: 36 } },
      required: ["review_id"],
      additionalProperties: false,
    },
    describe: () => ({ title: "Archive a piece in Review" }),
    async execute(input, ctx): Promise<ToolOutput> {
      const id = toolText(input.review_id);
      if (!/^[0-9a-f-]{36}$/i.test(id)) {
        return {
          content: `No piece in Review has the id ${id}. Find it with \`${FIND_REVIEWS_TOOL}\`.`,
          isError: true,
        };
      }
      try {
        const done = await archiveReviewByAgent(deps, ctx, id);
        return {
          content: done.already
            ? `"${done.title}" was already archived.`
            : `Archived "${done.title}": it left the Review; its files stay in the Drive.`,
        };
      } catch (err) {
        if (err instanceof NotFoundError) {
          return {
            content: `No piece in Review has the id ${id}. Find it with \`${FIND_REVIEWS_TOOL}\`.`,
            isError: true,
          };
        }
        if (err instanceof ValidationError) {
          return {
            content: "That piece was sent by someone else: only who sent it archives it. Tell the person so.",
            isError: true,
          };
        }
        throw err;
      }
    },
  };
}

// ---------- a reference video, and the edit checked before review ----------

/*
 * docs/adr/doug-0007-video-review.md, addendum 2026-12-15. A reference video a person gives is measured once in code
 * (`analyze_reference_video`) and kept as a blueprint, bound where the work is: this conversation and its thread, the
 * task, the review. An edit is measured the same way and checked against it (`check_video_edit`), and again by
 * `send_for_review`, which refuses one with something to fix before anything is written. Only numbers decide: cuts,
 * shot lengths, the camera's scale changes, flashes, stills, captions and loudness.
 */

export const ANALYZE_REFERENCE_VIDEO_TOOL = "analyze_reference_video";
export const CHECK_VIDEO_EDIT_TOOL = "check_video_edit";

/** A reference kept for this workspace: its row and what it asks of an edit. */
export interface BoundReference {
  id: string;
  artifactId: string;
  blueprint: ReferenceBlueprint;
  /** How it was found: named by the call or the timeline, bound to the review, or measured in this conversation. */
  via: "named" | "review" | "conversation";
}

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A kept blueprint of this version AND analyzer version, the only one read: an older or mixed one is measured again. */
const currentBlueprint = () =>
  and(
    eq(videoReferenceBlueprints.analyzerVersion, VIDEO_ANALYZER_VERSION),
    sql`jsonb_typeof(${videoReferenceBlueprints.blueprint}->'version') = 'number'`,
    sql`${videoReferenceBlueprints.blueprint}->>'version' = ${String(REFERENCE_BLUEPRINT_VERSION)}`,
    sql`jsonb_typeof(${videoReferenceBlueprints.blueprint}->'analyzerVersion') = 'string'`,
    sql`${videoReferenceBlueprints.blueprint}->>'analyzerVersion' = ${VIDEO_ANALYZER_VERSION}`,
  );

/** The newest reference that answers `where`, of this workspace, measured and of this blueprint's version. */
async function newestReference(
  db: Database,
  orgId: string,
  where: SQL | undefined,
  via: BoundReference["via"],
): Promise<BoundReference | null> {
  const [row] = await db
    .select({
      id: videoReferenceBlueprints.id,
      artifactId: videoReferenceBlueprints.artifactId,
      blueprint: videoReferenceBlueprints.blueprint,
    })
    .from(videoReferenceBlueprints)
    .where(
      and(
        eq(videoReferenceBlueprints.orgId, orgId),
        ne(videoReferenceBlueprints.coverage, "unavailable"),
        currentBlueprint(),
        where,
      ),
    )
    .orderBy(desc(videoReferenceBlueprints.updatedAt))
    .limit(1);
  return row
    ? { id: row.id, artifactId: row.artifactId, blueprint: row.blueprint as unknown as ReferenceBlueprint, via }
    : null;
}

/**
 * The reference an edit follows: the one named (by the call, else by its timeline), else the newest bound to its
 * review, else the review's own, else the newest measured in this thread, then in this conversation. One only measured
 * nearby may be another piece's: a template the call names (`nearby: false`) is held to instead. None: the edit's
 * template, or a talking head's camera.
 */
export async function resolveVideoReference(
  db: Database,
  ctx: Pick<ToolContext, "orgId" | "channelId" | "threadRootId" | "triggerMessageId" | "replyInThread">,
  input: { referenceId?: string | null; reviewId?: string | null; nearby?: boolean },
): Promise<BoundReference | null> {
  const named = input.referenceId?.trim();
  if (named) {
    const found = UUID_TEXT.test(named)
      ? await newestReference(db, ctx.orgId, eq(videoReferenceBlueprints.id, named), "named")
      : null;
    if (!found) {
      throw new ValidationError(
        `No reference video has the id ${named} here: measure it with \`${ANALYZE_REFERENCE_VIDEO_TOOL}\` and use the reference_id it answers`,
        "video_review.no_reference",
      );
    }
    return found;
  }
  const reviewId = input.reviewId && UUID_TEXT.test(input.reviewId) ? input.reviewId : null;
  if (reviewId) {
    const forReview = await newestReference(db, ctx.orgId, eq(videoReferenceBlueprints.reviewId, reviewId), "review");
    if (forReview) return forReview;
    const [review] = await db
      .select({ referenceId: videoReviews.referenceId })
      .from(videoReviews)
      .where(and(eq(videoReviews.orgId, ctx.orgId), eq(videoReviews.id, reviewId)));
    const kept = review?.referenceId
      ? await newestReference(db, ctx.orgId, eq(videoReferenceBlueprints.id, review.referenceId), "review")
      : null;
    if (kept) return kept;
  }
  if (input.nearby === false) return null;
  const thread = replyThreadOf(ctx);
  if (thread) {
    const here = await newestReference(
      db,
      ctx.orgId,
      and(eq(videoReferenceBlueprints.channelId, ctx.channelId), eq(videoReferenceBlueprints.threadId, thread)),
      "conversation",
    );
    if (here) return here;
  }
  return newestReference(db, ctx.orgId, eq(videoReferenceBlueprints.channelId, ctx.channelId), "conversation");
}

/** A house template by its id, or none; an id that isn't one is refused, naming the ones there are. */
function templateIdOf(id: string | null | undefined): string | null {
  const wanted = id?.trim();
  if (!wanted) return null;
  if (!VIDEO_TEMPLATES.some((t) => t.id === wanted)) {
    throw new ValidationError(
      `No video template "${wanted}": use one of ${VIDEO_TEMPLATES.map((t) => t.id).join(", ")}`,
      "video_review.no_template",
    );
  }
  return wanted;
}

const sheetImages = (sheets: VideoEvidenceSheet[]) =>
  sheets.map((sheet) => ({ mediaType: sheet.mimeType, data: Buffer.from(sheet.bytes).toString("base64") }));

/** The pictures, as the model is told what they are. */
function sheetsLine(sheets: VideoEvidenceSheet[]): string {
  if (sheets.length === 0) return "No pictures could be drawn of it here.";
  const cuts = sheets.filter((s) => s.kind === "cuts").length;
  const strips = sheets.filter((s) => s.kind === "strip").length;
  const overview = sheets.some((s) => s.kind === "overview");
  return [
    cuts
      ? `${cuts === 1 ? "The first picture shows" : `The first ${cuts} pictures show`} the frame before, at and after each cut and camera change (time on each frame)`
      : null,
    strips
      ? `${strips} native-FPS frame-by-frame strip(s) (8 consecutive frames around key cuts, ramps, motion blur and lettering entries)`
      : null,
    overview ? "the last one, frames spread over the whole video" : null,
  ]
    .filter(Boolean)
    .join("; ")
    .concat(". Look at them before you edit.");
}

const findingTime = (f: VideoCheckFinding) =>
  f.atMs === undefined
    ? "whole video"
    : f.endMs !== undefined && f.endMs > f.atMs
      ? `${videoTimecode(f.atMs)}–${videoTimecode(f.endMs)}`
      : videoTimecode(f.atMs);

const findingLine = (f: VideoCheckFinding) =>
  `- ${findingTime(f)} ${f.code}: ${f.message} ${f.level === "fix" ? "Fix" : "Check"}: ${f.fixHint}`;

/** What the edit was held to, in a line. */
function againstLine(result: VideoCheckResult, reference: BoundReference | null): string {
  const camera = CAMERA_STYLE_WORDS[result.policy.mode];
  if (reference) {
    const found =
      reference.via === "named" ? "named" : reference.via === "review" ? "bound to the review" : "measured here";
    return `the reference video ${found} (reference_id ${reference.id}), ${camera}`;
  }
  if (result.policy.source === "template") return `its template's camera, ${camera}`;
  if (result.policy.source === "timeline") return `the camera its timeline names, ${camera}`;
  return `a talking head's camera, ${camera} (no reference bound here)`;
}

/** What was read of the edit, in a line. */
function measuredLine(result: VideoCheckResult): string {
  const m = result.measured;
  return [
    videoTimecode(m.durationMs),
    m.width && m.height ? `${m.width}×${m.height}` : null,
    m.fps ? `${m.fps} fps` : null,
    `${m.cuts} cut${m.cuts === 1 ? "" : "s"}`,
    m.medianShotMs !== null ? `shots around ${(m.medianShotMs / 1000).toFixed(1)} s` : null,
    `${m.scaleChanges} scale change${m.scaleChanges === 1 ? "" : "s"}`,
    m.integratedLufs !== null ? `${m.integratedLufs.toFixed(1)} LUFS` : null,
    m.truePeakDbtp !== null ? `true peak ${m.truePeakDbtp.toFixed(1)} dBTP` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** A version's QA as kept on it (`video_review_versions.qa`): the whole result and the reference it was held to. */
function qaRecord(result: VideoCheckResult, reference: BoundReference | null): Record<string, unknown> {
  return {
    ...result,
    referenceId: reference?.id ?? null,
    analyzerVersion: VIDEO_ANALYZER_VERSION,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * The check `send_for_review` makes before writing anything: the edit measured on this server's disk and held to its
 * reference. One with something to fix is refused with every fix, its time and what to do; one that couldn't be
 * measured here (`checked: false`) goes through, unchecked.
 */
async function checkBeforeReview(
  deps: VideoReviewDeps,
  measurer: VideoMeasurer,
  ctx: RunPlace,
  file: { storageConfigId: string | null; blobKey: string },
  input: SendForReviewInput,
  timeline: VideoTimelineProject | null,
  opts: { advisory?: boolean } = {},
): Promise<{ result: VideoCheckResult; reference: BoundReference | null }> {
  const templateId = templateIdOf(input.templateId);
  const reference = await resolveVideoReference(deps.db, ctx, {
    referenceId: input.referenceId ?? timeline?.referenceId,
    reviewId: input.reviewId,
    nearby: !templateId,
  });
  const store = await deps.artifacts.blobs.forConfig(ctx.orgId, file.storageConfigId);
  const { result, gaps, incomplete } = await onDisk(store, file.blobKey, async (path) => {
    const measure = await measurer(path, { signal: ctx.signal });
    return {
      gaps: measure.gaps,
      incomplete: incompleteMeasureGaps(measure).length > 0,
      result: checkVideoEdit({
        measure,
        reference: reference?.blueprint ?? null,
        templateId,
        timeline,
      }),
    };
  });
  const missingToolOnly = gaps.length > 0 && gaps.every((g) => g === "no_ffmpeg" || g === "no_ffprobe");
  if (opts.advisory) return { result, reference };
  if ((!result.checked && !missingToolOnly) || incomplete) {
    throw new ValidationError(
      `the edit couldn't be verified before sending (${gaps.join(", ") || "measurement failed"}). Run \`${CHECK_VIDEO_EDIT_TOOL}\` and send it again.`,
      "video_review.qa_failed",
    );
  }
  if (result.checked && !result.passed) {
    const fixes = result.findings.filter((f) => f.level === "fix");
    throw new ValidationError(
      [
        `the edit isn't ready for review. Checked against ${againstLine(result, reference)}: ${fixes.length} thing${fixes.length === 1 ? "" : "s"} to fix (score ${result.score}/100).`,
        ...fixes.map(findingLine),
        fixes.some((f) => f.code === "low_caption_contrast" || f.code === "caption_unsafe_zone")
          ? "Compare the flagged frames with active text layers. If there are no words, report the artifact id, code and exact times to the reviewer as a possible false alarm. Do not invent subtitles or repeatedly submit identical bytes."
          : null,
        `Fix every one, render again, upload the new file and send that. \`${CHECK_VIDEO_EDIT_TOOL}\` checks a render and shows its frames before you send it.`,
        reference?.via === "conversation"
          ? "If that reference is another piece's, not this one's, name this one's (`reference_id`) or the template it follows (`template_id`)."
          : null,
      ]
        .filter(Boolean)
        .join("\n"),
      "video_review.qa_failed",
    );
  }
  return { result, reference };
}

export interface AnalyzeReferenceInput {
  artifactId: string;
  /** A review of this agent's it is the reference of. */
  reviewId?: string;
  /** The task it is for (`#125`). */
  task?: string;
  /** The Gestão card it is for, by its id or link. */
  card?: string;
}

export interface AnalyzedReference {
  reference: BoundReference;
  /** Read from an earlier measure of the same bytes, never measured again. */
  cached: boolean;
  evidence: VideoEvidenceSheet[];
  /** Where it is bound. */
  place: { channelId: string; threadId: string | null; taskId: string | null; reviewId: string | null };
}

/** Where a reference is bound: this conversation and its thread, the task and the review it is for. */
async function referencePlace(db: Database, ctx: RunPlace, input: AnalyzeReferenceInput) {
  let reviewId: string | null = null;
  let taskId: string | null = null;
  if (input.reviewId) {
    const [review] = UUID_TEXT.test(input.reviewId)
      ? await db
          .select({ id: videoReviews.id, agentId: videoReviews.agentId, taskId: videoReviews.taskId })
          .from(videoReviews)
          .where(and(eq(videoReviews.orgId, ctx.orgId), eq(videoReviews.id, input.reviewId)))
      : [];
    if (!review) throw new NotFoundError("No such review");
    if (review.agentId !== ctx.agentId) {
      throw new ValidationError("This review is another agent's video", "video_review.not_yours");
    }
    reviewId = review.id;
    taskId = review.taskId;
  }
  const number = Number(String(input.task ?? "").replace(/^#/, ""));
  if (input.task?.trim()) {
    const [task] =
      Number.isInteger(number) && number > 0
        ? await db
            .select({ id: schema.issues.id })
            .from(schema.issues)
            .where(and(eq(schema.issues.orgId, ctx.orgId), eq(schema.issues.number, number)))
        : [];
    if (!task) throw new ValidationError(`No task ${input.task.trim()} in this workspace`, "video_review.no_task");
    taskId = task.id;
  }
  if (!taskId && input.card)
    taskId = (await resolveReviewCard(db, ctx.orgId, ctx, { card: input.card }))?.taskId ?? null;
  const threadId = replyThreadOf(ctx);
  if (!taskId && threadId) taskId = (await taskOfThread(db, ctx.orgId, threadId))?.id ?? null;
  return { channelId: ctx.channelId, threadId, taskId, reviewId };
}

const boundAt = (
  column:
    | typeof videoReferenceBlueprints.channelId
    | typeof videoReferenceBlueprints.threadId
    | typeof videoReferenceBlueprints.taskId
    | typeof videoReferenceBlueprints.reviewId,
  value: string | null,
) => (value === null ? isNull(column) : eq(column, value));

const fileSha256 = async (path: string) => {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return hasher.digest("hex");
};

/**
 * Measures a reference video once and keeps it where the work is. The same bytes already measured by this analyzer in
 * this workspace are read from their blueprint, never measured again; their pictures are drawn again all the same, so
 * the agent always sees the reference. A reference analyzed again in the same place is the same row, brought up to date.
 */
export async function analyzeReferenceVideo(
  deps: VideoReviewDeps,
  ctx: RunPlace,
  input: AnalyzeReferenceInput,
): Promise<AnalyzedReference> {
  const measurer = deps.videoMeasurer;
  if (!measurer) {
    throw new ValidationError("This server can't measure videos (no ffmpeg here)", "video_review.no_measurer");
  }
  const file = await videoFileFor(deps, ctx, input.artifactId);
  const place = await referencePlace(deps.db, ctx, input);
  const store = await deps.artifacts.blobs.forConfig(ctx.orgId, file.storageConfigId);
  const read = await onDisk(store, file.blobKey, async (path) => {
    const sha256 = file.sha256 || (await fileSha256(path));
    const [kept] = await deps.db
      .select({ blueprint: videoReferenceBlueprints.blueprint, coverage: videoReferenceBlueprints.coverage })
      .from(videoReferenceBlueprints)
      .where(
        and(
          eq(videoReferenceBlueprints.orgId, ctx.orgId),
          eq(videoReferenceBlueprints.sha256, sha256),
          eq(videoReferenceBlueprints.analyzerVersion, VIDEO_ANALYZER_VERSION),
          ne(videoReferenceBlueprints.coverage, "unavailable"),
          currentBlueprint(),
        ),
      )
      .orderBy(desc(videoReferenceBlueprints.updatedAt))
      .limit(1);
    const keptBlueprint = kept?.blueprint as unknown as ReferenceBlueprint | undefined;
    if (kept && keptBlueprint && keptBlueprint.coverage !== "unavailable" && keptBlueprint.durationMs > 0) {
      const evidence =
        deps.videoEvidence && keptBlueprint.marks
          ? await deps.videoEvidence(path, keptBlueprint.marks, { signal: ctx.signal })
          : ((await measurer(path, { evidence: true, deep: Boolean(keptBlueprint.marks?.deep), signal: ctx.signal }))
              .evidence ?? []);
      return { sha256, blueprint: keptBlueprint, coverage: kept.coverage, evidence, cached: true };
    }
    const measure = await measurer(path, { evidence: true, deep: true, signal: ctx.signal });
    const refGaps = incompleteMeasureGaps(measure);
    if (measure.coverage === "unavailable" || refGaps.length > 0 || !measure.picture || measure.picture.frames === 0) {
      throw new ValidationError(
        measure.gaps.includes("unreadable")
          ? `${file.name} can't be read as a video: it is damaged, empty or in a format ffmpeg doesn't know`
          : `${file.name} couldn't be measured completely here (${[...new Set([...measure.gaps, ...refGaps])].join(", ") || "no_frames"})`,
        "video_review.unmeasured",
      );
    }
    const blueprint = buildReferenceBlueprint(measure);
    return { sha256, blueprint, coverage: measure.coverage, evidence: measure.evidence ?? [], cached: false };
  });
  const row = {
    artifactVersion: file.version,
    sha256: read.sha256,
    analyzerVersion: VIDEO_ANALYZER_VERSION,
    coverage: read.coverage,
    blueprint: read.blueprint as unknown as Record<string, unknown>,
    updatedAt: new Date(),
  };
  const [same] = await deps.db
    .select({ id: videoReferenceBlueprints.id })
    .from(videoReferenceBlueprints)
    .where(
      and(
        eq(videoReferenceBlueprints.orgId, ctx.orgId),
        eq(videoReferenceBlueprints.artifactId, input.artifactId),
        boundAt(videoReferenceBlueprints.channelId, place.channelId),
        boundAt(videoReferenceBlueprints.threadId, place.threadId),
        boundAt(videoReferenceBlueprints.taskId, place.taskId),
        boundAt(videoReferenceBlueprints.reviewId, place.reviewId),
      ),
    )
    .limit(1);
  let id = same?.id ?? null;
  if (id) await deps.db.update(videoReferenceBlueprints).set(row).where(eq(videoReferenceBlueprints.id, id));
  else {
    const [made] = await deps.db
      .insert(videoReferenceBlueprints)
      .values({ orgId: ctx.orgId, artifactId: input.artifactId, ...place, ...row })
      .returning({ id: videoReferenceBlueprints.id });
    id = made?.id ?? null;
  }
  if (!id) throw new Error("reference not kept");
  return {
    reference: {
      id,
      artifactId: input.artifactId,
      blueprint: read.blueprint,
      via: place.reviewId ? "review" : "conversation",
    },
    cached: read.cached,
    evidence: read.evidence,
    place,
  };
}

const REFERENCE_SCHEMA = {
  type: "string",
  minLength: 36,
  maxLength: 36,
  description: `The reference video the edit follows: the reference_id \`${ANALYZE_REFERENCE_VIDEO_TOOL}\` answered. Left out: the one bound to the review, else the newest measured in this conversation.`,
} as const;

/**
 * Built when a tool is offered, never as this module loads: `video-templates` reaches this module again through
 * `artifacts`, so its templates may not be there yet.
 */
const templateSchema = () => ({
  type: "string",
  enum: VIDEO_TEMPLATES.map((t) => t.id),
  description:
    "The house template the edit follows, whose camera it is held to when no reference applies. Named here, it is held to instead of a reference only measured in this conversation (one you name, or bound to the review, still comes first). Left out: the timeline's, else a talking head's.",
});

/** `analyze_reference_video`: a reference measured once, its rules and its frames shown to the agent. */
function analyzeTool(deps: VideoReviewDeps): ToolDefinition {
  return {
    name: ANALYZE_REFERENCE_VIDEO_TOOL,
    description:
      "Measure a reference video a person gave (the style the edit must follow) in code: its cuts and shot lengths, whether the camera holds its framing or punches in (how often, how far, with how much room between), flashes, captions and loudness. Answers the rules an edit following it keeps, a reference_id, and pictures of the frames around each cut and an overview. Run it before editing whenever there is a reference, and look at the pictures: `check_video_edit` and `send_for_review` then hold the edit to it on their own in this conversation. `artifact_id`: the reference uploaded here or in the Drive.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        artifact_id: { type: "string", minLength: 36, maxLength: 36 },
        review_id: {
          type: "string",
          minLength: 36,
          maxLength: 36,
          description: "A review you sent that this is the reference of: its next versions are held to it.",
        },
        task: REVIEW_TASK_SCHEMA,
        card: REVIEW_CARD_SCHEMA,
      },
      required: ["artifact_id"],
      additionalProperties: false,
    },
    describe: () => ({ title: "Measure a reference video" }),
    async execute(input, ctx): Promise<ToolOutput> {
      try {
        const done = await analyzeReferenceVideo(deps, ctx, {
          artifactId: toolText(input.artifact_id),
          reviewId: toolText(input.review_id) || undefined,
          task: toolText(input.task) || undefined,
          card: toolText(input.card) || undefined,
        });
        const b = done.reference.blueprint;
        const where = [
          "this conversation",
          done.place.taskId ? "its task" : null,
          done.place.reviewId ? "the review" : null,
        ].filter(Boolean);
        return {
          content: [
            `${b.summary}${done.cached ? " (read from an earlier measure of the same file)" : ""}`,
            b.coverage === "partial" ? "Only part of it could be measured: hold its rules loosely." : null,
            `reference_id ${done.reference.id}, kept for ${where.join(", ")}: \`${CHECK_VIDEO_EDIT_TOOL}\` and \`${SEND_FOR_REVIEW_TOOL}\` hold the edit to it here without being told.`,
            "Rules for the edit:",
            ...b.rules.map((r) => `- ${r}`),
            b.frameByFrame
              ? "Deep study: load built-in knowledge `video-frame-craft` and use `estudar-referencia`'s `vtools.py deep` if you need full per-frame JSONL or full-resolution stills."
              : null,
            sheetsLine(done.evidence),
          ]
            .filter(Boolean)
            .join("\n"),
          images: sheetImages(done.evidence),
          data: { referenceId: done.reference.id, cached: done.cached, blueprint: b },
        };
      } catch (error) {
        if (error instanceof ValidationError || error instanceof NotFoundError) {
          return { content: `Not measured: ${error.message}`, isError: true };
        }
        throw error;
      }
    },
  };
}

export interface CheckEditInput {
  artifactId: string;
  referenceId?: string;
  templateId?: string;
  timeline?: unknown;
  /** The review it is the next version of: its reference first. */
  reviewId?: string;
}

/** An edit measured on this server and checked against its reference (or template) and its timeline, with pictures. */
export async function checkReviewEdit(
  deps: VideoReviewDeps,
  ctx: RunPlace,
  input: CheckEditInput,
): Promise<{ result: VideoCheckResult; reference: BoundReference | null; evidence: VideoEvidenceSheet[] }> {
  const measurer = deps.videoMeasurer;
  if (!measurer) {
    throw new ValidationError("This server can't measure videos (no ffmpeg here)", "video_review.no_measurer");
  }
  const file = await videoFileFor(deps, ctx, input.artifactId);
  const timeline = input.timeline !== undefined ? parseVideoTimeline(input.timeline) : null;
  const templateId = templateIdOf(input.templateId);
  const reference = await resolveVideoReference(deps.db, ctx, {
    referenceId: input.referenceId ?? timeline?.referenceId,
    reviewId: input.reviewId,
    nearby: !templateId,
  });
  const store = await deps.artifacts.blobs.forConfig(ctx.orgId, file.storageConfigId);
  return onDisk(store, file.blobKey, async (path) => {
    const measure = await measurer(path, { evidence: true, signal: ctx.signal });
    const result = checkVideoEdit({ measure, reference: reference?.blueprint ?? null, templateId, timeline });
    return { result, reference, evidence: measure.evidence ?? [] };
  });
}

/** `check_video_edit`: the render checked as `send_for_review` will check it, every finding with its time, and its frames. */
function checkTool(deps: VideoReviewDeps): ToolDefinition {
  return {
    name: CHECK_VIDEO_EDIT_TOOL,
    description:
      "Check a rendered edit in code before sending it for review, exactly as `send_for_review` will: measured against the reference bound here (or its template's camera): cuts and flashes, shots too short, a B-roll used twice, punch-ins past the style's rate, scale or spacing, the zoom bouncing in and out, a talking head held too long, freezes, captions hard to read or out of the safe zone, loudness and peaks, and the timeline against the render. Answers ready or not, every finding with its time and what to do, what was measured, and pictures of the frames around each cut. Fix every `fix` finding, render again and check again: `send_for_review` refuses an edit with one.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        artifact_id: { type: "string", minLength: 36, maxLength: 36 },
        reference_id: REFERENCE_SCHEMA,
        template_id: templateSchema(),
        review_id: {
          type: "string",
          minLength: 36,
          maxLength: 36,
          description: "The review this render is the next version of: held to that review's reference.",
        },
        timeline: {
          ...TIMELINE_JSON_SCHEMA,
          description:
            "Optional: the edit's timeline as you will send it. Checked against the render (its length) and read for what you meant (kinetic beats, camera reasons, held frames).",
        },
      },
      required: ["artifact_id"],
      additionalProperties: false,
    },
    describe: () => ({ title: "Check an edit before review" }),
    async execute(input, ctx): Promise<ToolOutput> {
      try {
        const { result, reference, evidence } = await checkReviewEdit(deps, ctx, {
          artifactId: toolText(input.artifact_id),
          referenceId: toolText(input.reference_id) || undefined,
          templateId: toolText(input.template_id) || undefined,
          reviewId: toolText(input.review_id) || undefined,
          timeline: input.timeline,
        });
        const fixes = result.findings.filter((f) => f.level === "fix");
        const looks = result.findings.filter((f) => f.level === "look");
        return {
          content: [
            result.checked ? `${result.summary} Score ${result.score}/100.` : result.summary,
            `Held to ${againstLine(result, reference)}.`,
            `Measured: ${measuredLine(result)}.`,
            fixes.length ? "To fix before sending:" : null,
            ...fixes.map(findingLine),
            looks.length ? "Worth a look:" : null,
            ...looks.map(findingLine),
            sheetsLine(evidence),
          ]
            .filter(Boolean)
            .join("\n"),
          images: sheetImages(evidence),
          data: {
            checked: result.checked,
            passed: result.passed,
            score: result.score,
            referenceId: reference?.id ?? null,
            findings: result.findings,
            measured: result.measured,
          },
        };
      } catch (error) {
        if (error instanceof ValidationError || error instanceof NotFoundError) {
          return { content: `Not checked: ${error.message}`, isError: true };
        }
        throw error;
      }
    },
  };
}

export function createVideoReviewToolSource(deps: VideoReviewDeps | null): ToolSource {
  return {
    name: "video-review",
    async tools(ctx) {
      if (!deps || !ctx.runId) return [];
      // Measuring a reference and checking an edit only read: any run has them, where this server measures videos.
      const measured = deps.videoMeasurer ? [analyzeTool(deps), checkTool(deps)] : [];
      if (ctx.background) return [findTool(deps), readTool(deps), ...measured];
      return [
        sendTool(deps),
        briefTool(deps),
        timelineTool(deps),
        findTool(deps),
        readTool(deps),
        archiveTool(deps),
        ...measured,
      ];
    },
  };
}

// ---------- reading ----------

async function summaries(
  db: Database,
  orgId: string,
  ids?: string[],
  newest = 200,
  viewer?: string,
): Promise<VideoReviewSummary[]> {
  const rows = await db
    .select({
      review: videoReviews,
      ...(viewer
        ? {
            dismissed: sql<boolean>`exists (
              select 1 from ${schema.videoReviewDismissals} d
              where d.org_id = ${orgId} and d.user_id = ${viewer}
              and d.review_id = ${videoReviews.id} and d.version = ${videoReviews.version}
            )`,
          }
        : {}),
      agentName: agents.name,
      agentHandle: agents.handle,
      senderName: users.name,
      taskNumber: schema.issues.number,
      taskTitle: schema.issues.title,
    })
    .from(videoReviews)
    .leftJoin(agents, eq(agents.id, videoReviews.agentId))
    .leftJoin(users, eq(users.id, videoReviews.senderUserId))
    .leftJoin(schema.issues, eq(schema.issues.id, videoReviews.taskId))
    .where(and(eq(videoReviews.orgId, orgId), ids ? inArray(videoReviews.id, ids) : undefined))
    .orderBy(desc(videoReviews.updatedAt))
    .limit(ids ? ids.length : newest);
  if (rows.length === 0) return [];
  const reviewIds = rows.map((r) => r.review.id);
  const versions = await db
    .select({
      reviewId: videoReviewVersions.reviewId,
      version: videoReviewVersions.version,
      artifactId: videoReviewVersions.artifactId,
      note: sql<string>`left(${videoReviewVersions.note}, 240)`,
      pages: videoReviewVersions.pages,
    })
    .from(videoReviewVersions)
    .where(inArray(videoReviewVersions.reviewId, reviewIds));
  const coverEntryOf = (reviewId: string) =>
    versions
      .filter((v) => v.reviewId === reviewId && (v.pages ?? []).length > 0)
      .sort((a, b) => b.version - a.version)[0];
  // The Gestão client a piece is for, by the id the board calls it (`portalClient`): its name and Instagram handle.
  const portalIds = [
    ...new Set(rows.flatMap((r) => (r.review.portalClient ? [r.review.portalClient.toLowerCase()] : []))),
  ];
  const profiles = portalIds.length
    ? await db
        .select({
          client: schema.portalClients.client,
          name: schema.portalClients.name,
          handle: schema.portalClients.handle,
        })
        .from(schema.portalClients)
        .where(
          and(eq(schema.portalClients.orgId, orgId), inArray(sql`lower(${schema.portalClients.client})`, portalIds)),
        )
    : [];
  const accountOf = (review: typeof videoReviews.$inferSelect) => {
    const id = review.portalClient?.toLowerCase();
    const profile = id ? profiles.find((p) => p.client.toLowerCase() === id) : undefined;
    const handle = profile?.handle?.trim().replace(/^@+/, "") || null;
    const name = profile?.name.trim() || review.client.trim();
    return name || handle ? { name, handle } : null;
  };
  const open = await db
    .select({ reviewId: videoReviewNotes.reviewId, version: videoReviewNotes.version })
    .from(videoReviewNotes)
    .where(and(inArray(videoReviewNotes.reviewId, reviewIds), isNull(videoReviewNotes.sentAt)));
  const rounds = await latestRounds(
    db,
    rows.filter((r) => r.review.senderUserId).map((r) => r.review.id),
  );
  return rows.map(({ review, agentName, agentHandle, senderName, taskNumber, taskTitle, dismissed }) => {
    const current = versions.find((v) => v.reviewId === review.id && v.version === review.version);
    const excerpt = review.post?.caption?.trim() || current?.note?.trim() || review.brief.trim();
    const coverEntry = review.medium === "design" ? coverEntryOf(review.id) : undefined;
    return {
      id: review.id,
      medium: review.medium === "design" ? "design" : "video",
      ...(review.film ? { film: review.film } : {}),
      title: review.title,
      client: review.client,
      status: review.status,
      archivedReason: review.archivedReason ?? null,
      version: review.version,
      artifactId: current?.artifactId ?? null,
      ...(viewer
        ? {
            dismissed: Boolean(dismissed),
            excerpt: excerpt.replace(/\s+/g, " ").slice(0, 240),
            poster: review.medium === "video" && !review.post?.noCover ? (review.post?.cover ?? null) : null,
          }
        : {}),
      cover: coverEntry?.pages?.[0]?.artifactId ?? null,
      coverVersion: coverEntry?.version ?? null,
      pageCount: coverEntry?.pages?.length ?? 0,
      account: accountOf(review),
      agent: review.agentId && agentName ? { id: review.agentId, name: agentName, handle: agentHandle ?? "" } : null,
      sender: review.senderUserId ? { id: review.senderUserId, name: senderName ?? "" } : null,
      taskId: review.taskId,
      taskNumber: review.taskId ? (taskNumber ?? null) : null,
      taskTitle: review.taskId ? (taskTitle ?? null) : null,
      taskPart: review.taskId ? (review.taskPart ?? 1) : null,
      round: rounds.get(review.id) ?? null,
      channelId: review.channelId,
      threadId: review.threadId,
      openNotes: open.filter((n) => n.reviewId === review.id && n.version === review.version).length,
      updatedAt: review.updatedAt.toISOString(),
      createdAt: review.createdAt.toISOString(),
    };
  });
}

/**
 * Whether this person sees the workspace's reviews: every member does, whatever conversation a piece came from, a DM
 * included (docs/adr/doug-0014-review-for-everyone.md). A blocked account or a suspended workspace sees none.
 */
async function sees(db: Database, userId: string, orgId: string) {
  const membership = await getMembership(db, userId, orgId);
  return membership !== null && readRefusal(membership.standing) === null;
}

/** The reviews this person may see (every one of the workspace, for a member), newest first. */
export async function listVideoReviews(
  deps: Pick<VideoReviewDeps, "db">,
  userId: string,
  orgId: string,
): Promise<VideoReviewSummary[]> {
  if (!(await sees(deps.db, userId, orgId))) return [];
  return summaries(deps.db, orgId, undefined, undefined, userId);
}

/** A per-person preference. Never archive work, notify its author or touch the shared review's order. */
export async function dismissVideoReview(
  deps: Pick<VideoReviewDeps, "db">,
  userId: string,
  orgId: string,
  reviewId: string,
  input: { version: number; dismissed: boolean },
) {
  const review = await requireReview(deps.db, userId, orgId, reviewId);
  if (review.version !== input.version || review.status !== "in_review") {
    throw new ConflictError("This version is no longer waiting", "video_review.not_open");
  }
  const table = schema.videoReviewDismissals;
  if (input.dismissed) {
    await deps.db.insert(table).values({ orgId, userId, reviewId, version: input.version }).onConflictDoNothing();
  } else {
    await deps.db
      .delete(table)
      .where(
        and(
          eq(table.orgId, orgId),
          eq(table.userId, userId),
          eq(table.reviewId, reviewId),
          eq(table.version, input.version),
        ),
      );
  }
}

async function requireReview(db: Database, userId: string, orgId: string, reviewId: string, lock = false) {
  const query = db
    .select()
    .from(videoReviews)
    .where(and(eq(videoReviews.orgId, orgId), eq(videoReviews.id, reviewId)));
  const [review] = await (lock ? query.for("update") : query);
  if (!review || !(await sees(db, userId, orgId))) throw new NotFoundError("No such review");
  return review;
}

/** Serialize with decisions, new versions and edits to the timeline used for the initial split. */
export async function updateReviewScenes(
  deps: Pick<VideoReviewDeps, "db">,
  userId: string,
  orgId: string,
  reviewId: string,
  version: number,
  input: ReviewScenesInput,
): Promise<schema.ReviewScene[]> {
  return deps.db.transaction(async (tx) => {
    const review = await requireReview(tx, userId, orgId, reviewId, true);
    if (review.medium !== "video") throw new ValidationError("Only videos have scenes", "video_review.not_video");
    if (review.version !== version)
      throw new ConflictError("This version is out of date", "video_review.stale_version");
    if (review.status !== "in_review")
      throw new ConflictError("This version is no longer waiting", "video_review.not_open");
    const [row] = await tx
      .select()
      .from(videoReviewVersions)
      .where(
        and(
          eq(videoReviewVersions.orgId, orgId),
          eq(videoReviewVersions.reviewId, reviewId),
          eq(videoReviewVersions.version, version),
        ),
      )
      .for("update");
    if (!row) throw new NotFoundError("No such version");
    const scenes = checkedScenes(row, input);
    await tx.update(videoReviewVersions).set({ scenes }).where(eq(videoReviewVersions.id, row.id));
    return scenes;
  });
}

/**
 * Where this person's decision is said: the review's conversation, as them. One who doesn't read it (a DM between a
 * teammate and the agent, a private channel) still decides there, since the agent's work and files live there: the
 * workspace membership stands in for the conversation's (doug-0014).
 */
async function decisionPlace(db: Database, userId: string, orgId: string, channelId: string) {
  try {
    await requireChannelAccess(db, userId, orgId, channelId);
    return undefined;
  } catch (error) {
    if (!(error instanceof NotFoundError) && (error as { name?: string }).name !== "ForbiddenError") throw error;
  }
  const membership = await requireActiveMembership(db, userId, orgId);
  const [channel] = await db
    .select()
    .from(channels)
    .where(and(eq(channels.orgId, orgId), eq(channels.id, channelId)));
  if (!channel || channel.archivedAt) {
    throw new ValidationError("The conversation this piece came from was archived", "video_review.no_conversation");
  }
  return { channel, membership, workspace: membership };
}

export async function getVideoReview(
  deps: Pick<VideoReviewDeps, "db" | "lightCopy" | "portal">,
  userId: string,
  orgId: string,
  reviewId: string,
): Promise<VideoReviewView> {
  const review = await requireReview(deps.db, userId, orgId, reviewId);
  // The person the changes are for opened them: the log keeps the first time (doug-0012 §10).
  if (review.senderUserId === userId) await seeRounds(deps.db, review.id, userId);
  const [summary] = await summaries(deps.db, orgId, [review.id]);
  if (!summary) throw new NotFoundError("No such review");
  const versions = await deps.db
    .select()
    .from(videoReviewVersions)
    .where(eq(videoReviewVersions.reviewId, review.id))
    .orderBy(asc(videoReviewVersions.version));
  // A version sent before light copies existed gets one the first time it's opened.
  if (review.medium !== "design") {
    for (const v of versions) if (v.lightState === "") await queueLight(deps, orgId, v.id);
    // One that failed (the storage or the server was down) is tried again, so a phone isn't left on the original.
    for (const v of versions) if (v.lightState === "failed") await retryLight(deps, orgId, v.id);
  }
  const livePages =
    review.medium === "design"
      ? await liveArtifactIds(
          deps.db,
          orgId,
          versions.flatMap((v) => (v.pages ?? []).map((p) => p.artifactId)),
        )
      : null;
  const editorIds = [...new Set(versions.flatMap((v) => (v.editedBy ? [v.editedBy] : [])))];
  const editors = editorIds.length
    ? await deps.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, editorIds))
    : [];
  const notes = await deps.db
    .select({ note: videoReviewNotes, authorName: users.name })
    .from(videoReviewNotes)
    .leftJoin(users, eq(users.id, videoReviewNotes.authorUserId))
    .where(eq(videoReviewNotes.reviewId, review.id))
    .orderBy(
      asc(videoReviewNotes.version),
      sql`${videoReviewNotes.page} asc nulls first`,
      sql`${videoReviewNotes.atMs} asc nulls first`,
      asc(videoReviewNotes.createdAt),
    );
  const [decider] = review.decidedBy
    ? await deps.db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, review.decidedBy))
    : [];
  const portalSetting = review.portalClient
    ? await deps.db
        .select({ afterApprove: schema.portalClientSettings.afterApprove })
        .from(schema.portalClientSettings)
        .where(
          and(
            eq(schema.portalClientSettings.orgId, orgId),
            eq(schema.portalClientSettings.client, review.portalClient),
          ),
        )
    : [];
  const [task] = review.taskId
    ? await deps.db
        .select({
          id: schema.issues.id,
          number: schema.issues.number,
          title: schema.issues.title,
          source: schema.issues.source,
        })
        .from(schema.issues)
        .where(and(eq(schema.issues.orgId, orgId), eq(schema.issues.id, review.taskId)))
    : [];
  const otherIds = await filmReviewIds(deps.db, review);
  return {
    ...summary,
    ...(otherIds.length ? { filmParts: await summaries(deps.db, orgId, otherIds) } : {}),
    post: review.post ?? {},
    final: review.final ?? null,
    task: task
      ? {
          id: task.id,
          number: task.number,
          title: task.title,
          stage: clientStageOf(review, task.source),
        }
      : null,
    rounds: review.senderUserId ? await roundsOf(deps.db, review.id) : [],
    // On a Gestão card: the Review screen lets people confirm the caption that goes onto the card with the piece.
    portal: review.portalClient
      ? {
          client: review.portalClient,
          afterApprove: portalSetting[0]?.afterApprove === "direct" ? "direct" : "portal",
          // The caption that goes up with it, while it can still be changed: read from the card only then.
          ...(review.status !== "approved" || !review.delivery
            ? {
                caption:
                  review.post?.caption ||
                  (await cardCaptionOf(deps.db, await portalOf(deps.db, deps.portal, orgId), review)),
              }
            : {}),
        }
      : null,
    delivery: review.delivery ?? null,
    brief: review.brief,
    links: review.links ?? [],
    versions: versions.map((v) => {
      const pageIds = (v.pages ?? []).map((p) => p.artifactId);
      const missingPages = livePages ? pageIds.flatMap((id, idx) => (livePages.has(id) ? [] : [idx + 1])) : [];
      return {
        version: v.version,
        artifactId: v.artifactId,
        note: v.note,
        light: v.lightState === "ready",
        pages: pageIds,
        missingPages,
        source: v.sourceArtifactId !== null,
        editedBy: v.editedBy ? (editors.find((e) => e.id === v.editedBy) ?? { id: v.editedBy, name: "" }) : null,
        hasTimeline: Boolean(v.timeline),
        ...(review.medium === "video"
          ? { scenes: scenesOf(v), captionAlerts: captionAlertsOf(v.qa), checkedUntilMs: checkedUntil(v.qa) }
          : {}),
        createdAt: v.createdAt.toISOString(),
      };
    }),
    notes: notes.map(({ note, authorName }) => ({
      id: note.id,
      version: note.version,
      atMs: note.atMs,
      endMs: note.endMs,
      page: note.page,
      kind: (note.kind as ReviewNoteKind | null) ?? null,
      x: note.x,
      y: note.y,
      areaWidth: note.areaWidth,
      areaHeight: note.areaHeight,
      body: note.body,
      attachments: note.attachments ?? [],
      voice: note.voice,
      author: note.authorUserId
        ? { id: note.authorUserId, name: authorName ?? "" }
        : note.authorName
          ? { id: "", name: note.authorName }
          : null,
      fromClient: note.fromClient,
      sent: note.sentAt !== null,
      createdAt: note.createdAt.toISOString(),
    })),
    decidedBy: decider ?? null,
    decidedAt: review.decidedAt?.toISOString() ?? null,
  };
}

// ---------- notes ----------

export interface ReviewNoteInput extends ReviewSpot {
  version: number;
  atMs: number | null;
  /** Where the stretch ends; only with `atMs`, and after it. */
  endMs?: number | null;
  /** A design piece's slide, from 1; null or absent: the whole piece. Only on a design piece. */
  page?: number | null;
  kind?: ReviewNoteKind | null;
  /** Files of the review's conversation (`{ artifactId, name }`) and links (`{ url, label }`). */
  attachments?: unknown;
  body: string;
}

async function writeNote(
  deps: Pick<VideoReviewDeps, "db" | "pubsub">,
  userId: string,
  orgId: string,
  reviewId: string,
  input: ReviewNoteInput & { voice: boolean },
): Promise<VideoReviewNoteView> {
  const review = await requireReview(deps.db, userId, orgId, reviewId);
  const attachments = await cleanAttachments(deps.db, orgId, review.channelId, input.attachments);
  const body = cleanText(input.body);
  // A dropped photo or a B-roll link says enough on its own.
  if (!body && attachments.length === 0) throw new ValidationError("The note is empty", "video_review.empty_note");
  if (!Number.isInteger(input.version) || input.version < 1 || input.version > review.version) {
    throw new ValidationError("No such version", "video_review.bad_version");
  }
  const design = review.medium === "design";
  const page = design && typeof input.page === "number" ? input.page : null;
  if (page !== null) {
    const [v] = await deps.db
      .select({ pages: videoReviewVersions.pages })
      .from(videoReviewVersions)
      .where(and(eq(videoReviewVersions.reviewId, review.id), eq(videoReviewVersions.version, input.version)));
    // A page edited by hand has no pictures: the apps count its slides, up to the most a piece has.
    const most = (v?.pages ?? []).length || DESIGN_PAGES;
    if (!Number.isInteger(page) || page < 1 || page > most) {
      throw new ValidationError("No such slide", "video_review.bad_page");
    }
  }
  // A design piece has no time: a note is on a slide, or about the whole piece.
  const atMs = design || input.atMs === null ? null : Math.max(0, Math.round(input.atMs));
  const end = input.endMs === null || input.endMs === undefined ? null : Math.round(input.endMs);
  if (end !== null && (atMs === null || end <= atMs)) {
    throw new ValidationError("A stretch ends after it starts", "video_review.bad_range");
  }
  const kind = input.kind ?? null;
  const frac = (v: number | null | undefined) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null;
  const x = frac(input.x);
  const y = x === null ? null : frac(input.y);
  const { areaWidth, areaHeight } = input;
  if (areaWidth != null || areaHeight != null) {
    // At an edge, allow the rounding error of a centre and a size read back from Postgres REAL.
    const fits = (mid: number | null, size?: number | null) =>
      mid !== null && size != null && size > 0 && size <= 1 && size / 2 <= Math.min(mid, 1 - mid) + 1e-7;
    if (atMs === null || !fits(x, areaWidth) || !fits(y, areaHeight)) {
      throw new ValidationError("Select an area inside the video frame", "video_review.bad_area");
    }
  }
  if (kind !== null && !REVIEW_NOTE_KINDS.includes(kind)) {
    throw new ValidationError("No such kind of note", "video_review.bad_kind");
  }
  const [row] = await deps.db
    .insert(videoReviewNotes)
    .values({
      orgId,
      reviewId: review.id,
      version: input.version,
      atMs,
      endMs: design ? null : end,
      page,
      kind,
      x: y === null ? null : x,
      y,
      areaWidth,
      areaHeight,
      body,
      attachments,
      voice: input.voice,
      authorUserId: userId,
    })
    .returning();
  if (!row) throw new Error("note not inserted");
  await deps.db.update(videoReviews).set({ updatedAt: new Date() }).where(eq(videoReviews.id, review.id));
  const [author] = await deps.db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, userId));
  return {
    id: row.id,
    version: row.version,
    atMs: row.atMs,
    endMs: row.endMs,
    page: row.page,
    kind: (row.kind as ReviewNoteKind | null) ?? null,
    x: row.x,
    y: row.y,
    areaWidth: row.areaWidth,
    areaHeight: row.areaHeight,
    body: row.body,
    attachments: row.attachments ?? [],
    voice: row.voice,
    author: author ?? null,
    fromClient: false,
    sent: false,
    createdAt: row.createdAt.toISOString(),
  };
}

export const addReviewNote = (
  deps: Pick<VideoReviewDeps, "db" | "pubsub">,
  userId: string,
  orgId: string,
  reviewId: string,
  input: ReviewNoteInput,
) => writeNote(deps, userId, orgId, reviewId, { ...input, voice: false });

/** A note said aloud: transcribed now, kept as its words (the recording itself is not kept). */
export async function addVoiceReviewNote(
  deps: Pick<VideoReviewDeps, "db" | "pubsub" | "engines">,
  userId: string,
  orgId: string,
  reviewId: string,
  input: Omit<ReviewNoteInput, "body"> & {
    audio: Uint8Array;
    contentType: string;
    language: string | null;
  },
): Promise<VideoReviewNoteView> {
  await requireReview(deps.db, userId, orgId, reviewId);
  const engines = await speechEnginesFor(deps.engines(), orgId);
  if (engines.length === 0) {
    throw new ValidationError("This server has no speech-to-text set up: type the note", "video_review.no_speech");
  }
  if (input.audio.byteLength === 0) throw new ValidationError("The recording is empty", "video_review.empty_note");
  if (input.audio.byteLength > REVIEW_VOICE_BYTES) {
    throw new ValidationError("The recording is too long for one note", "video_review.too_large");
  }
  const words = await firstWords(
    engines,
    {
      audio: input.audio,
      contentType: input.contentType.replace(/^video\//, "audio/") || "audio/mp4",
      language: input.language,
      terms: [],
      orgId,
    },
    20_000,
  );
  const text = words?.text?.trim();
  if (!text) throw new ValidationError("Nothing could be made out in the recording", "video_review.no_words");
  return writeNote(deps, userId, orgId, reviewId, {
    version: input.version,
    atMs: input.atMs,
    endMs: input.endMs ?? null,
    page: input.page ?? null,
    kind: input.kind ?? null,
    x: input.x ?? null,
    y: input.y ?? null,
    areaWidth: input.areaWidth,
    areaHeight: input.areaHeight,
    attachments: input.attachments,
    body: text,
    voice: true,
  });
}

/** Its author takes back a note not yet sent. */
export async function deleteReviewNote(
  deps: Pick<VideoReviewDeps, "db" | "pubsub">,
  userId: string,
  orgId: string,
  reviewId: string,
  noteId: string,
): Promise<void> {
  const review = await requireReview(deps.db, userId, orgId, reviewId);
  const [note] = await deps.db
    .select()
    .from(videoReviewNotes)
    .where(and(eq(videoReviewNotes.reviewId, review.id), eq(videoReviewNotes.id, noteId)));
  if (!note) throw new NotFoundError("No such note");
  if (note.authorUserId !== userId)
    throw new ValidationError("Only who wrote a note removes it", "video_review.not_author");
  if (note.sentAt) throw new ConflictError("This note was already sent to the agent", "video_review.sent");
  await deps.db.delete(videoReviewNotes).where(eq(videoReviewNotes.id, note.id));
}

// ---------- the decision ----------

export type ReviewDecision = "approve" | "changes";

const MEDIA_WORDS = { image: "imagem", video: "vídeo", audio: "áudio", other: "arquivo" } as const;

/** A design version as the agent reads it in a decision: its editable page, and who edited it by hand. */
export interface DesignDecisionFacts {
  /** The version's editable page (an HTML file of the conversation); null: pictures only. */
  sourceArtifactId: string | null;
  /** A person made this version in the editor: the agent renders its slides from the page before delivering. */
  editedBy: string | null;
  /**
   * The portal's client, when the piece is on a Gestão card: an approval saves the slides (and the caption) on the
   * card (`savedOnCard`), or, for a version with no pictures (made by hand), the agent exports them and attaches them
   * to the card. Nothing goes to the client's approval portal on its own (`delivered` is always false): a person
   * uploads it, by the card's button or asking in the chat (docs/adr/doug-0162-manual-client-approval-upload.md).
   */
  portal?: {
    client: string;
    afterApprove: "portal" | "direct";
    delivered: boolean;
    savedOnCard?: boolean;
    captionSaved?: boolean;
    waitingForVideo?: boolean;
  } | null;
  /** True when the design piece is a cover for a video/reel post and must stay on the card instead of uploading alone. */
  coverForVideo?: boolean;
}

/** What the agent reads: the decision and every note of the version, by time (on a design piece, by slide). */
export function decisionMessage(input: {
  handle: string;
  title: string;
  version: number;
  reviewId: string;
  decision: ReviewDecision;
  /** A design piece's facts; absent: a video. */
  design?: DesignDecisionFacts;
  scenes?: schema.ReviewScene[];
  notes: (ReviewSpot & {
    atMs: number | null;
    endMs?: number | null;
    page?: number | null;
    kind?: string | null;
    body: string;
    attachments?: schema.VideoReviewAttachment[];
    author: string;
  })[];
  message: string;
}): string {
  const lines: string[] = [];
  const head = `@${input.handle}`;
  const design = input.design;
  const tool = design ? DESIGN_TOOL_NAME : SEND_FOR_REVIEW_TOOL;
  if (input.decision === "approve") {
    lines.push(`${head} Aprovado: «${input.title}» V${input.version} (review_id ${input.reviewId}).`);
  } else {
    lines.push(
      `${head} Ajustes em «${input.title}» V${input.version} (review_id ${input.reviewId}). Faça a V${input.version + 1} e mande com ${tool} e esse review_id.`,
    );
    // Scene labels can contain arbitrary text and mentions. Only the approved ranges are instructions.
    const exact = (ms: number) => timecode(ms) + (ms % 100 ? String(ms % 100).padStart(2, "0") : "");
    const keep = input.scenes?.filter((s) => s.approved).map((s) => `[${exact(s.startMs)}–${exact(s.endMs)}]`);
    if (!design && keep?.length) {
      lines.push(`Preserve sem alterações os trechos já aprovados da V${input.version} ${keep.join(", ")}.`);
      if (
        input.notes.some(
          (n) =>
            n.atMs !== null &&
            input.scenes?.some(
              (s) => s.approved && n.atMs !== null && n.atMs < s.endMs && (n.endMs ?? n.atMs + 1) > s.startMs,
            ),
        )
      )
        lines.push(
          "As notas que atingem cenas aprovadas servem de contexto. Só faça alterações fora dos intervalos aprovados.",
        );
    }
  }
  const portal = design?.portal;
  if (input.decision === "approve" && portal) {
    const manual =
      "Não suba ao portal de aprovação do cliente: subir para o cliente é sempre manual, pelo botão do cartão ou quando uma pessoa pedir no chat.";
    lines.push(
      "",
      portal.savedOnCard
        ? `${portal.captionSaved ? "A peça aprovada e a legenda estão guardadas" : "A peça aprovada está guardada"} no cartão da Gestão de projetos (${portal.client})${
            design?.coverForVideo ? ", como a capa do vídeo do post" : ""
          }. ${manual}`
        : `Esta versão não tem as lâminas em imagem: exporte os PNGs do HTML e anexe ao cartão da Gestão de projetos (${portal.client}) com portal_card (action "update", add_files). ${manual}`,
    );
  } else if (input.decision === "approve" && design?.coverForVideo) {
    lines.push(
      "",
      "Capa aprovada e salva no cartão do post: ela não sobe sozinha como imagem e entra no campo de capa quando o vídeo for enviado.",
    );
  }
  if (design?.editedBy) {
    // A person moved, rewrote or swapped things by hand: that page is now the piece, not the agent's last one.
    lines.push(
      "",
      `${design.editedBy} editou a V${input.version} à mão no editor. Ela é a base daqui em diante: traga o HTML com import_file artifact_id ${design.sourceArtifactId}, ${
        input.decision === "approve"
          ? "exporte as lâminas dele e entregue a partir delas."
          : "faça os ajustes em cima dele, sem desfazer o que foi mexido."
      }`,
    );
  } else if (design?.sourceArtifactId) {
    lines.push("", `HTML desta versão: artifact_id ${design.sourceArtifactId}.`);
  }
  if (input.message.trim()) lines.push("", input.message.trim());
  // Every review teaches: the agent writes down what holds beyond this piece before it moves on.
  const piece = design ? "nesta peça" : "neste vídeo";
  const next = design ? "para as próximas peças" : "para os próximos vídeos";
  lines.push(
    "",
    input.decision === "approve"
      ? `Antes de entregar: rode a skill self-improve-skill (se você tiver) e grave na sua skill e na sua memória o que funcionou ${piece}.`
      : `Antes da próxima versão: rode a skill self-improve-skill (se você tiver) e grave na sua skill e na sua memória o que destas notas vale ${next}.`,
  );
  if (input.notes.length > 0) {
    lines.push("", "Notas:");
    for (const note of input.notes) {
      const body = note.body.replace(/\n+/g, " ").trim() || "(sem texto: veja o anexo)";
      lines.push(
        `- [${where(note.atMs, note.endMs ?? null, design ? (note.page ?? null) : null)}]${
          note.kind && note.kind in KIND_WORDS ? ` ${KIND_WORDS[note.kind as ReviewNoteKind]}:` : ""
        } ${body}${spot(note, design ? "na lâmina" : "na tela")}${note.author ? ` (${note.author})` : ""}`,
      );
      for (const a of note.attachments ?? []) {
        lines.push(
          a.type === "file"
            ? `  - Anexo (${MEDIA_WORDS[a.media]}): ${a.name} — traga com import_file artifact_id ${a.artifactId} e use neste ponto como a nota pede`
            : `  - Link: ${a.label && a.label !== a.url ? `${a.label} — ` : ""}${a.url} — baixe e use neste ponto como a nota pede`,
        );
      }
    }
  }
  return lines.join("\n");
}

/**
 * What people read of a decision (`meta.videoReview.said`): what the person wrote and the notes, without the agent's
 * instructions (ids, tools, the skill to run), which the apps show only in the technical style.
 */
export function decisionShown(input: Pick<Parameters<typeof decisionMessage>[0], "design" | "notes" | "message">) {
  const lines: string[] = [];
  const design = input.design;
  if (input.message.trim()) lines.push(input.message.trim());
  if (input.notes.length > 0) {
    if (lines.length > 0) lines.push("");
    for (const note of input.notes) {
      const body = note.body.replace(/\n+/g, " ").trim() || "(sem texto: veja o anexo)";
      const kind = note.kind && note.kind in KIND_WORDS ? ` ${KIND_WORDS[note.kind as ReviewNoteKind]}:` : "";
      lines.push(
        `- [${where(note.atMs, note.endMs ?? null, design ? (note.page ?? null) : null)}]${kind} ${body}${note.author ? ` (${note.author})` : ""}`,
      );
      for (const a of note.attachments ?? []) {
        lines.push(
          a.type === "file"
            ? `  - Anexo (${MEDIA_WORDS[a.media]}): ${a.name}`
            : `  - Link: ${a.label && a.label !== a.url ? `[${a.label}](${a.url})` : a.url}`,
        );
      }
    }
  }
  return lines.join("\n");
}

/**
 * Approves the newest version or asks for changes to it: the notes not yet sent go to the agent in one message from
 * this person, in the conversation the video came from, which starts the agent's work on it.
 */
/**
 * The decision reaches the agent that sent the piece even when its @mention woke nobody: the agent isn't a member of
 * the card's conversation, the person who decided isn't in its audience, or the thread is a mission's. Without a run
 * of that agent working there now, it gets the decision as a notice of its own (`deliverNotice`), which starts one.
 */
async function reachReviewAuthor(
  deps: Pick<VideoReviewDeps, "db" | "pubsub">,
  review: { orgId: string; agentId: string; channelId: string; threadId: string | null; id: string },
  personId: string,
  messageId: string,
  body: string,
) {
  const [working] = await deps.db
    .select({ id: schema.agentRuns.id })
    .from(schema.agentRuns)
    .where(
      and(
        eq(schema.agentRuns.orgId, review.orgId),
        eq(schema.agentRuns.agentId, review.agentId),
        eq(schema.agentRuns.channelId, review.channelId),
        inArray(schema.agentRuns.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
    .limit(1);
  if (working) return;
  const delivered = await deliverNotice(deps.db, {
    orgId: review.orgId,
    agentId: review.agentId,
    channelId: review.channelId,
    threadId: review.threadId,
    hop: 0,
    stretchId: null,
    notice: { kind: "review_decision", text: body, refs: { reviewId: review.id, messageId, personId } },
  }).catch(() => null);
  if (delivered) await publishDelivery(deps.pubsub, delivered).catch(() => {});
}

/**
 * An approved piece a person edited, whose slides this server couldn't picture (doug-0010, addendum 2026-12-22): the
 * agent that made it is asked to export them from the page and put them in the old ones' place.
 */
export async function askAgentForEditedSlides(
  deps: Pick<VideoReviewDeps, "db" | "pubsub">,
  userId: string,
  review: typeof videoReviews.$inferSelect,
  sourceArtifactId: string,
) {
  if (!review.agentId) return;
  const [agent] = await deps.db
    .select({ handle: agents.handle, archivedAt: agents.archivedAt })
    .from(agents)
    .where(and(eq(agents.orgId, review.orgId), eq(agents.id, review.agentId)));
  if (!agent || agent.archivedAt) return;
  const [editor] = await deps.db.select({ name: users.name }).from(users).where(eq(users.id, userId));
  const said = "Editei a peça aprovada. Esta versão fica no lugar da anterior.";
  const body = [
    decisionMessage({
      handle: agent.handle,
      title: review.title,
      version: review.version,
      reviewId: review.id,
      decision: "approve",
      design: {
        sourceArtifactId,
        editedBy: editor?.name ?? "",
        portal: review.portalClient
          ? {
              client: review.portalClient,
              afterApprove: await afterApproveOf(deps.db, review.orgId, review.portalClient),
              delivered: false,
              savedOnCard: false,
            }
          : null,
      },
      notes: [],
      message: "",
    }),
    "",
    "Esta versão substitui a que já estava aprovada: troque as lâminas antigas pelas novas onde elas estiverem guardadas.",
  ].join("\n");
  const place = await decisionPlace(deps.db, userId, review.orgId, review.channelId);
  const posted = await postPersonMessage(
    deps,
    userId,
    review.orgId,
    review.channelId,
    {
      body,
      threadId: review.threadId,
      meta: {
        videoReview: {
          id: review.id,
          version: review.version,
          decision: "approve",
          title: review.title,
          handle: agent.handle,
          said,
        },
      },
    },
    { place },
  );
  await reachReviewAuthor(deps, { ...review, agentId: review.agentId }, userId, posted.id, body);
}

export async function decideVideoReview(
  deps: Pick<VideoReviewDeps, "db" | "pubsub" | "portal">,
  userId: string,
  orgId: string,
  reviewId: string,
  input: { decision: ReviewDecision; message?: string; caption?: string; version?: number },
): Promise<VideoReviewSummary> {
  const review = await requireReview(deps.db, userId, orgId, reviewId);
  if (input.version !== undefined && (review.version !== input.version || review.status !== "in_review")) {
    throw new ConflictError("This version is no longer waiting", "video_review.not_open");
  }
  if (review.status === "archived") {
    throw new ConflictError("This review was archived", "video_review.not_open");
  }
  if (review.status === "approved" && input.decision === "approve") {
    throw new ConflictError("This version is already approved", "video_review.decided");
  }
  // A video a person of the team sent from a task: the decision goes back to them, no agent (doug-0012).
  if (review.senderUserId) {
    const decided = await decidePersonVideo(deps, userId, review, input);
    if (input.decision === "approve") await putApprovedOnCard(deps, orgId, review.id, userId);
    return decided;
  }
  if (!review.agentId) throw new ValidationError("The agent that made this video was removed", "video_review.no_agent");
  const [agent] = await deps.db
    .select({ handle: agents.handle, archivedAt: agents.archivedAt })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), eq(agents.id, review.agentId)));
  if (!agent || agent.archivedAt) {
    throw new ValidationError("The agent that made this video was removed", "video_review.no_agent");
  }
  const notes = await deps.db
    .select({
      id: videoReviewNotes.id,
      atMs: videoReviewNotes.atMs,
      endMs: videoReviewNotes.endMs,
      page: videoReviewNotes.page,
      kind: videoReviewNotes.kind,
      x: videoReviewNotes.x,
      y: videoReviewNotes.y,
      areaWidth: videoReviewNotes.areaWidth,
      areaHeight: videoReviewNotes.areaHeight,
      body: videoReviewNotes.body,
      attachments: videoReviewNotes.attachments,
      author: users.name,
    })
    .from(videoReviewNotes)
    .leftJoin(users, eq(users.id, videoReviewNotes.authorUserId))
    .where(
      and(
        eq(videoReviewNotes.reviewId, review.id),
        eq(videoReviewNotes.version, review.version),
        isNull(videoReviewNotes.sentAt),
      ),
    )
    .orderBy(
      sql`${videoReviewNotes.page} asc nulls first`,
      sql`${videoReviewNotes.atMs} asc nulls first`,
      asc(videoReviewNotes.createdAt),
    );
  const message = cleanText(input.message ?? "");
  let design: DesignDecisionFacts | undefined;
  let designPages: { artifactId: string }[] = [];
  let coverToAttach: { cardId: string | null; taskId: string | null; artifactId: string } | null = null;
  let approvedCaption = "";
  if (review.medium === "design") {
    const [v] = await deps.db
      .select({ source: videoReviewVersions.sourceArtifactId, editedBy: users.name })
      .from(videoReviewVersions)
      .leftJoin(users, eq(users.id, videoReviewVersions.editedBy))
      .where(and(eq(videoReviewVersions.reviewId, review.id), eq(videoReviewVersions.version, review.version)));
    const [pics] = await deps.db
      .select({ pages: videoReviewVersions.pages })
      .from(videoReviewVersions)
      .where(and(eq(videoReviewVersions.reviewId, review.id), eq(videoReviewVersions.version, review.version)));
    designPages = pics?.pages ?? [];
    const pagesCount = designPages.length;
    const portal = review.portalClient ? await portalOf(deps.db, deps.portal, orgId) : null;
    const skip = review.portalClient ? await designDeliverSkipReason(deps.db, portal, review, pagesCount) : null;
    const afterApprove = review.portalClient ? await afterApproveOf(deps.db, orgId, review.portalClient) : null;
    const plan =
      review.portalClient && portal && pagesCount > 0
        ? await inspectDesignDelivery({ db: deps.db, portal }, review, pagesCount)
        : null;
    // A cover for a video post (its card has the video or will): it goes on the card and on the video's review as its
    // cover, never anywhere on its own.
    const coverForVideo =
      skip === "video_post" || plan?.kind === "reel_cover_no_video" || plan?.kind === "reel_with_video";
    if (coverForVideo && pagesCount === 1 && designPages[0]?.artifactId) {
      coverToAttach = {
        cardId: plan?.cardId ?? review.portalCard,
        taskId: review.taskId,
        artifactId: designPages[0].artifactId,
      };
    }
    // The caption the person confirmed beside "Aprovar" goes onto the card with the piece (docs/adr/doug-0162).
    const caption =
      input.decision === "approve" && input.caption !== undefined
        ? input.caption.replace(/\r\n?/g, "\n").trim().slice(0, POST_CAPTION_CHARS)
        : "";
    approvedCaption = caption;
    design = {
      sourceArtifactId: v?.source ?? null,
      editedBy: v?.source ? (v.editedBy ?? null) : null,
      ...(coverForVideo ? { coverForVideo: true } : {}),
      // On a Gestão card: the approval saves the piece there. Nothing goes to the client's approval portal on its own.
      portal:
        review.portalClient && afterApprove && portal
          ? {
              client: review.portalClient,
              afterApprove,
              delivered: false,
              savedOnCard: pagesCount > 0,
              ...(caption && pagesCount > 0 ? { captionSaved: true } : {}),
            }
          : null,
    };
  }
  if (input.decision === "changes" && notes.length === 0 && !message) {
    throw new ValidationError("Say what to change: add a note first", "video_review.nothing_to_change");
  }
  // Before anything changes: a conversation gone refuses the decision with the review as it was.
  const place = await decisionPlace(deps.db, userId, orgId, review.channelId);
  const now = new Date();
  const [decided] = await deps.db
    .update(videoReviews)
    .set({
      status: input.decision === "approve" ? "approved" : "changes",
      decidedBy: userId,
      decidedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(videoReviews.id, review.id),
        eq(videoReviews.version, review.version),
        eq(videoReviews.status, review.status),
      ),
    )
    .returning({ id: videoReviews.id });
  if (!decided) throw new ConflictError("This version is no longer waiting", "video_review.not_open");
  // The decision has closed the version to edits. Read the final scene approvals now, even if a newer cut arrives.
  const [cut] =
    review.medium === "video" && input.decision === "changes"
      ? await deps.db
          .select({ scenes: videoReviewVersions.scenes })
          .from(videoReviewVersions)
          .where(
            and(
              eq(videoReviewVersions.orgId, orgId),
              eq(videoReviewVersions.reviewId, review.id),
              eq(videoReviewVersions.version, review.version),
            ),
          )
      : [];
  if (notes.length > 0) {
    await deps.db
      .update(videoReviewNotes)
      .set({ sentAt: now })
      .where(
        inArray(
          videoReviewNotes.id,
          notes.map((n) => n.id),
        ),
      );
  }
  await syncTaskForReviewEvent(
    { db: deps.db, pubsub: deps.pubsub },
    orgId,
    review,
    { kind: "team_review", reviewStatus: input.decision === "approve" ? "approved" : "changes" },
    {
      actor: { type: "person", userId },
      auditActor: { type: "person", id: userId },
      details: { version: review.version, decision: input.decision },
    },
  ).catch(() => {});
  const facts = {
    design,
    notes: notes.map((n) => ({
      atMs: n.atMs,
      endMs: n.endMs,
      page: n.page,
      kind: n.kind,
      x: n.x,
      y: n.y,
      areaWidth: n.areaWidth,
      areaHeight: n.areaHeight,
      body: n.body,
      attachments: n.attachments ?? [],
      author: n.author ?? "",
    })),
    message,
  };
  const decisionBody = decisionMessage({
    handle: agent.handle,
    title: review.title,
    version: review.version,
    reviewId: review.id,
    decision: input.decision,
    scenes: cut?.scenes ?? undefined,
    ...facts,
  });
  const posted = await postPersonMessage(
    deps,
    userId,
    orgId,
    review.channelId,
    {
      body: decisionBody,
      threadId: review.threadId,
      // The body is the agent's; people read the decision from here (`reviewDecisionOf` in the apps).
      meta: {
        videoReview: {
          id: review.id,
          version: review.version,
          decision: input.decision,
          title: review.title,
          handle: agent.handle,
          said: decisionShown(facts),
        },
      },
    },
    { place },
  );
  await reachReviewAuthor(deps, { ...review, agentId: review.agentId as string }, userId, posted.id, decisionBody);
  // An approved design piece is saved on its Gestão card with the caption confirmed beside "Aprovar": it never goes
  // to the client's approval portal on its own (docs/adr/doug-0162-manual-client-approval-upload.md).
  if (input.decision === "approve" && review.medium === "design" && input.caption !== undefined) {
    await deps.db
      .update(videoReviews)
      .set({
        post: {
          ...(review.post ?? {}),
          caption: approvedCaption || undefined,
          ...(approvedCaption ? { captionOk: true } : {}),
        },
      })
      .where(eq(videoReviews.id, review.id));
  }
  if (input.decision === "approve") {
    await putApprovedOnCard(deps, orgId, review.id, userId, { caption: approvedCaption || undefined });
    if (review.medium === "design" && design?.coverForVideo && designPages.length === 1 && designPages[0]) {
      await attachApprovedCoverToVideo(deps.db, orgId, review, designPages[0].artifactId).catch(() => {});
    }
    if (coverToAttach) {
      await attachCoverToPendingVideoReview(
        deps.db,
        orgId,
        { cardId: coverToAttach.cardId, taskId: coverToAttach.taskId },
        coverToAttach.artifactId,
      ).catch(() => undefined);
    }
  }
  const [summary] = await summaries(deps.db, orgId, [review.id]);
  if (!summary) throw new NotFoundError("No such review");
  return summary;
}

/** The approved version goes on its post's card at the portal (doug-0019); a failure there never undoes the approval. */
async function putApprovedOnCard(
  deps: Pick<VideoReviewDeps, "db" | "portal">,
  orgId: string,
  reviewId: string,
  userId: string,
  opts: { caption?: string } = {},
) {
  const portal = await portalOf(deps.db, deps.portal, orgId);
  await approvedOnCard(deps.db, portal, orgId, reviewId, userId, opts).catch(() => {});
}

// ---------- the light copy for phones ----------

/** Asks for a version's light copy, once: only where this server can make one. */
async function queueLight(
  deps: Pick<VideoReviewDeps, "db" | "lightCopy" | "videoCopies">,
  orgId: string,
  versionId: string,
) {
  if (!deps.lightCopy && !deps.videoCopies) return;
  const [asked] = await deps.db
    .update(videoReviewVersions)
    .set({ lightState: "pending" })
    .where(and(eq(videoReviewVersions.id, versionId), eq(videoReviewVersions.lightState, "")))
    .returning({ id: videoReviewVersions.id });
  if (asked) await enqueue(deps.db, { orgId, kind: REVIEW_LIGHT_JOB, payload: { versionId }, maxAttempts: 3 });
}

/** A failed light copy asked for again, when its last try is older than `LIGHT_RETRY_MS`. */
async function retryLight(deps: Pick<VideoReviewDeps, "db" | "lightCopy" | "videoCopies">, orgId: string, id: string) {
  if (!deps.lightCopy && !deps.videoCopies) return;
  const since = new Date(Date.now() - LIGHT_RETRY_MS);
  const [recent] = await deps.db
    .select({ id: schema.outbox.id })
    .from(schema.outbox)
    .where(
      and(
        eq(schema.outbox.kind, REVIEW_LIGHT_JOB),
        sql`${schema.outbox.payload}->>'versionId' = ${id}`,
        sql`${schema.outbox.createdAt} > ${since}`,
      ),
    )
    .limit(1);
  if (recent) return;
  await deps.db
    .update(videoReviewVersions)
    .set({ lightState: "" })
    .where(and(eq(videoReviewVersions.id, id), eq(videoReviewVersions.lightState, "failed")));
  await queueLight(deps, orgId, id);
}

/** The stored bytes of a version's video file (its newest file version). */
async function versionFile(deps: Pick<VideoReviewDeps, "db" | "artifacts">, orgId: string, artifactId: string) {
  const [row] = await deps.db
    .select({
      blobKey: artifactVersions.blobKey,
      storageConfigId: artifactVersions.storageConfigId,
      size: artifactVersions.size,
    })
    .from(artifacts)
    .innerJoin(
      artifactVersions,
      and(eq(artifactVersions.artifactId, artifacts.id), eq(artifactVersions.version, artifacts.currentVersion)),
    )
    .where(and(eq(artifacts.orgId, orgId), eq(artifacts.id, artifactId), isNull(artifacts.deletedAt)));
  if (!row) return null;
  const store = await deps.artifacts.blobs.forConfig(orgId, row.storageConfigId);
  return { ...row, store };
}

const LIGHT_SIZE_CACHE_MAX = 2048;
const lightSizesByStore = new WeakMap<BlobStore, Map<string, number>>();

function lightSizeMap(store: BlobStore): Map<string, number> {
  let map = lightSizesByStore.get(store);
  if (!map) {
    map = new Map();
    lightSizesByStore.set(store, map);
  }
  return map;
}

function rememberLightSize(store: BlobStore, key: string, size: number) {
  if (!Number.isFinite(size) || size < 0) return;
  const map = lightSizeMap(store);
  if (map.has(key)) map.delete(key);
  else if (map.size >= LIGHT_SIZE_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, size);
}

function closedRangeOf(header: string | undefined): { start: number; end: number } | null {
  if (!header || header.includes(",")) return null;
  const match = /^bytes=(\d+)-(\d+)$/.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return null;
  return { start, end };
}

async function probeBlobSize(store: BlobStore, key: string): Promise<number | null> {
  if (!store.getRange) return null;
  const probe = await store.getRange(key, 0, 0).catch(() => null);
  return probe ? probe.total : null;
}

/**
 * Job `video_review.light`: the version's light copy, kept beside its bytes. One that comes out no smaller than the
 * original isn't kept (`none`): the apps play the original.
 */
export async function makeLightCopy(
  deps: Pick<VideoReviewDeps, "db" | "artifacts" | "lightCopy" | "videoCopies">,
  versionId: string,
  options: { finalAttempt: boolean },
): Promise<void> {
  const [v] = await deps.db.select().from(videoReviewVersions).where(eq(videoReviewVersions.id, versionId));
  if (!v || v.lightState === "ready" || v.lightState === "none") return;
  const settle = (lightState: string) =>
    deps.db.update(videoReviewVersions).set({ lightState }).where(eq(videoReviewVersions.id, versionId));
  const file = await versionFile(deps, v.orgId, v.artifactId);
  // Always prefer disk-streaming `videoCopies` when configured so neither small nor 2 GB masters are buffered whole in
  // memory (doug-0012).
  const copies = deps.videoCopies;
  if (file && copies) {
    try {
      let lightSize = 0;
      await onDisk(file.store, file.blobKey, async (input, dir) => {
        const output = join(dir, "light.mp4");
        await copies("light", input, output);
        lightSize = (await stat(output)).size;
        if (lightSize === 0 || (file.size <= WHOLE_READ_BYTES && lightSize >= file.size * 0.9)) {
          lightSize = 0;
          return;
        }
        await putFromDisk(file.store, lightKey(file.blobKey), output);
      });
      if (lightSize === 0) {
        await settle("none");
        return;
      }
      rememberLightSize(file.store, lightKey(file.blobKey), lightSize);
      await settle("ready");
    } catch (error) {
      if (options.finalAttempt) await settle("failed");
      throw error;
    }
    return;
  }
  if (!file || !deps.lightCopy || file.size > WHOLE_READ_BYTES) {
    await settle("none");
    return;
  }
  try {
    const object = await file.store.get(file.blobKey);
    if (!object) {
      await settle("none");
      return;
    }
    const light = await deps.lightCopy(object.body);
    if (light.byteLength === 0 || light.byteLength >= object.body.byteLength * 0.9) {
      await settle("none");
      return;
    }
    await file.store.put(lightKey(file.blobKey), light, { contentType: "video/mp4" });
    rememberLightSize(file.store, lightKey(file.blobKey), light.byteLength);
    await settle("ready");
  } catch (error) {
    // Asked again by the job's next attempt; the last one leaves the original to be played.
    if (options.finalAttempt) await settle("failed");
    throw error;
  }
}

/**
 * A version's video for the player, after the same check as the review itself: its light copy when there is one
 * (unless `original`), else the file. A light copy that went missing (the files moved) is made again.
 *
 * Both the light copy and the original stream a `Range` directly from the store (`streamRange`, a `206`), so a player's
 * chunks and timeline scrubs never buffer the whole MP4 in server memory (doug-0012, addendum 2026-11-27). Without a
 * part to read here (no range, a store that reads only whole objects) a master too large to hold is the file's own
 * download, which streams (`redirect`).
 */
export async function reviewVideo(
  deps: Pick<VideoReviewDeps, "db" | "artifacts" | "lightCopy" | "videoCopies">,
  userId: string,
  orgId: string,
  reviewId: string,
  version: number,
  options: { original?: boolean; range?: string } = {},
): Promise<
  | { body: Uint8Array; contentType: string; light: boolean }
  | { part: { start: number; end: number }; size: number; body: Uint8Array; contentType: string; light: boolean }
  | {
      part: { start: number; end: number } | null;
      size: number;
      stream: ReadableStream<Uint8Array>;
      contentType: string;
      light: boolean;
    }
  | { bad: true; size: number }
  | { redirect: string }
> {
  const review = await requireReview(deps.db, userId, orgId, reviewId);
  const [v] = await deps.db
    .select()
    .from(videoReviewVersions)
    .where(and(eq(videoReviewVersions.reviewId, review.id), eq(videoReviewVersions.version, version)));
  if (!v) throw new NotFoundError("No such version");
  const file = await versionFile(deps, orgId, v.artifactId);
  if (!file) throw new NotFoundError("The video of this version was removed");
  if (!options.original && v.lightState === "ready") {
    const served = await serveLightCopy(file.store, lightKey(file.blobKey), options.range);
    if (served) return served;
    await deps.db.update(videoReviewVersions).set({ lightState: "" }).where(eq(videoReviewVersions.id, v.id));
    await queueLight(deps, orgId, v.id);
  }
  // The original, exactly the part the player asks for, as the store reads it: Apple's player gives up on a part
  // shorter than it asked for, and a long one is never held whole here.
  if (file.store.streamRange) {
    const asked = rangePart(options.range, file.size, Number.POSITIVE_INFINITY);
    if (asked === "bad") return { bad: true, size: file.size };
    if (asked) {
      const read = await file.store.streamRange(file.blobKey, asked.start, asked.end);
      if (read) {
        return {
          stream: read.stream,
          part: asked,
          size: read.total,
          contentType: read.contentType || "video/mp4",
          light: false,
        };
      }
    }
  }
  // Else only the part the player asks for (up to a cap), where the store reads parts (S3, the disk).
  const part = file.store.getRange ? rangePart(options.range, file.size) : null;
  if (part === "bad") return { bad: true, size: file.size };
  if (part && file.store.getRange) {
    const read = await file.store.getRange(file.blobKey, part.start, part.end).catch((error: unknown) => {
      if (error instanceof StorageError && error.code === "range_not_satisfiable") return "bad" as const;
      throw error;
    });
    if (read === "bad") return { bad: true, size: file.size };
    if (!read) throw new NotFoundError("The stored file is missing");
    return { part, size: read.total, body: read.body, contentType: read.contentType || "video/mp4", light: false };
  }
  if (file.size > LIGHT_SOURCE_BYTES) {
    return { redirect: `/api/app/organizations/${orgId}/artifacts/${v.artifactId}/file` };
  }
  const object = await file.store.get(file.blobKey);
  if (!object) throw new NotFoundError("The stored file is missing");
  return { body: object.body, contentType: object.contentType || "video/mp4", light: false };
}

/**
 * Streams a version's light copy directly from the store (206 via `streamRange` or 200 via `stream`), avoiding full
 * blob buffering on every player Range request. Returns null when the light copy is missing from the store.
 */
async function serveLightCopy(
  store: BlobStore,
  key: string,
  range: string | undefined,
): Promise<
  | { body: Uint8Array; contentType: string; light: true }
  | { part: { start: number; end: number }; size: number; body: Uint8Array; contentType: string; light: true }
  | {
      part: { start: number; end: number } | null;
      size: number;
      stream: ReadableStream<Uint8Array>;
      contentType: string;
      light: true;
    }
  | { bad: true; size: number }
  | null
> {
  const sizes = lightSizeMap(store);
  let knownSize = sizes.get(key);
  if (range && store.streamRange) {
    // Fast-path for closed ranges (e.g. `bytes=0-1`, `bytes=0-1048575`) on a cold size cache: 1 RTT, 0 probes.
    if (knownSize === undefined) {
      const closed = closedRangeOf(range);
      if (closed) {
        const read = await store.streamRange(key, closed.start, closed.end).catch((error: unknown) => {
          if (error instanceof StorageError && error.code === "range_not_satisfiable") return "bad" as const;
          return null;
        });
        if (read && read !== "bad") {
          rememberLightSize(store, key, read.total);
          return {
            stream: read.stream,
            part: { start: closed.start, end: Math.min(closed.end, read.total - 1) },
            size: read.total,
            contentType: read.contentType || "video/mp4",
            light: true,
          };
        }
      }
      const probed = await probeBlobSize(store, key);
      if (probed === null) {
        if (store.getRange) return null;
      } else {
        knownSize = probed;
        rememberLightSize(store, key, probed);
      }
    }
    if (knownSize !== undefined) {
      const asked = rangePart(range, knownSize, Number.POSITIVE_INFINITY);
      if (asked === "bad") return { bad: true, size: knownSize };
      if (asked) {
        const read = await store.streamRange(key, asked.start, asked.end).catch((error: unknown) => {
          if (error instanceof StorageError && error.code === "range_not_satisfiable") return "bad" as const;
          throw error;
        });
        if (read === "bad") return { bad: true, size: knownSize };
        if (read) {
          rememberLightSize(store, key, read.total);
          return {
            stream: read.stream,
            part: { start: asked.start, end: Math.min(asked.end, read.total - 1) },
            size: read.total,
            contentType: read.contentType || "video/mp4",
            light: true,
          };
        }
      }
    }
  }
  if (range && store.getRange) {
    if (knownSize === undefined) {
      const probed = await probeBlobSize(store, key);
      if (probed === null) return null;
      knownSize = probed;
      rememberLightSize(store, key, probed);
    }
    const part = rangePart(range, knownSize);
    if (part === "bad") return { bad: true, size: knownSize };
    if (part) {
      const read = await store.getRange(key, part.start, part.end).catch((error: unknown) => {
        if (error instanceof StorageError && error.code === "range_not_satisfiable") return "bad" as const;
        throw error;
      });
      if (read === "bad") return { bad: true, size: knownSize };
      if (!read) return null;
      rememberLightSize(store, key, read.total);
      return { part, size: read.total, body: read.body, contentType: read.contentType || "video/mp4", light: true };
    }
  }
  if (store.stream) {
    if (knownSize === undefined && store.getRange) {
      const probed = await probeBlobSize(store, key);
      if (probed === null) return null;
      knownSize = probed;
      rememberLightSize(store, key, probed);
    }
    if (knownSize !== undefined) {
      const stream = await store.stream(key).catch(() => null);
      if (!stream) return null;
      return { part: null, size: knownSize, stream, contentType: "video/mp4", light: true };
    }
  }
  const light = await store.get(key).catch(() => null);
  if (!light) return null;
  rememberLightSize(store, key, light.body.length);
  return { body: light.body, contentType: "video/mp4", light: true };
}

// ---------- files on disk ----------

/**
 * Runs `fn` with the object `key` written to a file of its own on this server's disk, as it is read (never whole in
 * memory where the store streams), then removes it.
 */
export async function onDisk<T>(store: BlobStore, key: string, fn: (path: string, dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "review-"));
  try {
    const input = join(dir, "in");
    const stream = store.stream ? await store.stream(key) : null;
    if (stream) await Bun.write(input, new Response(stream));
    else {
      const object = await store.get(key);
      if (!object) throw new NotFoundError("The stored file is missing");
      await Bun.write(input, object.body);
    }
    return await fn(input, dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Stores a file of this server's disk under `key`: as it is read where the store can, else whole. */
export async function putFromDisk(store: BlobStore, key: string, path: string) {
  if (store.putFile) {
    const hasher = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
    const size = (await stat(path)).size;
    await store.putFile(key, path, { contentType: "video/mp4", size, sha256: hasher.digest("hex") });
    return;
  }
  await store.put(key, new Uint8Array(await readFile(path)), { contentType: "video/mp4" });
}

// ---------- shared with the design piece (`design-reviews.ts`) ----------

export {
  BRIEF_SCHEMA as REVIEW_BRIEF_SCHEMA,
  cleanBrief as cleanReviewBrief,
  cleanText as cleanReviewText,
  LINKS_SCHEMA as REVIEW_LINKS_SCHEMA,
  queueLight as queueReviewLight,
  requireReview as requireVideoReview,
  spot as reviewSpot,
  summaries as reviewSummaries,
  versionFile as reviewVersionFile,
  where as reviewWhere,
};
