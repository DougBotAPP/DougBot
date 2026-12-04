import { join } from "node:path";
import {
  type ApprovalPortal,
  PORTAL_FILE_BYTES,
  type PortalCard,
  type PortalJob,
  type PortalType,
} from "@dougbot/adapters";
import { and, type Database, desc, eq, inArray, isNull, or, schema, sql } from "@dougbot/db";
import { cleanupFailedSend } from "./approval-portal";
import { publishMessageCreated } from "./events";
import { postKey } from "./file-reader";
import { insertMessage, messageView } from "./messages";
import { enqueue } from "./outbox";
import { backupCardFiles } from "./portal-card-backup";
import { isPortalVideoName, unlinkCardIfConsumed, verifyPortalPost } from "./portal-send-verify";
import { syncTaskForReviewEvent } from "./portal-task-apply";
import { rightHandId } from "./right-hand";
import type { VideoReviewDeps } from "./video-reviews";
import { onDisk, putFromDisk, reviewVersionFile } from "./video-reviews";

const {
  artifacts,
  artifactVersions,
  issues,
  portalClientSettings,
  portalJobs,
  users,
  videoReviews,
  videoReviewVersions,
} = schema;

/*
 * What follows "Aprovar" on a design piece (docs/adr/doug-0010-design-review.md §8): the approved slides go to the
 * client's approval portal by code, the same send the team's tools make (ADR 9001 §4). Each client says, on its own
 * page in the Portal, what an approval in the Revisor means for it: `portal`, the client approves it there (the
 * default), or `direct`, the team's approval is the last one, so the post is marked approved and scheduled for the
 * day its card says. Whatever happened is said in the review's conversation, in words written here.
 *
 * A cover approved for a reel never goes up as a standalone image:
 * - if the card already has a video (attached to the card or from an approved video review on the card/task), the
 *   post goes up as a `reel` with that video as media, the approved cover in the cover field, and the card's caption;
 * - if the card has no video yet, the cover is saved on the card and nothing goes to the portal as a loose image.
 */

export const AFTER_APPROVE = ["portal", "direct"] as const;
export type AfterApprove = (typeof AFTER_APPROVE)[number];
export const DESIGN_DELIVER_JOB = "design_review.deliver";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COVER_WORD = /\b(capa|cover|thumb(?:nail)?)\b/i;
const VIDEO_WORD = /\b(reel|reels|v[ií]deo|videos?)\b/i;
const PICTURE_EXT = /\.(png|jpe?g|webp)$/i;

export type DesignDelivery = {
  state: "sending" | "sent" | "scheduled" | "approved" | "failed";
  job?: string;
  item?: string | null;
  link?: string | null;
  when?: string | null;
  error?: string;
  at: string;
};

/** Whether a review's title (optionally with its card's title) explicitly names a cover/thumbnail of a reel or video. */
export function isReelCoverTitle(reviewTitle: string, cardTitle?: string | null): boolean {
  if (!COVER_WORD.test(reviewTitle)) return false;
  return VIDEO_WORD.test(reviewTitle) || (Boolean(cardTitle) && VIDEO_WORD.test(cardTitle ?? ""));
}

/** What an approval means for each client the team set; one not listed goes to the client (`portal`). */
export async function portalClientSettingsOf(db: Database, orgId: string) {
  return db
    .select({ client: portalClientSettings.client, afterApprove: portalClientSettings.afterApprove })
    .from(portalClientSettings)
    .where(eq(portalClientSettings.orgId, orgId));
}

export async function afterApproveOf(db: Database, orgId: string, client: string): Promise<AfterApprove> {
  const [row] = await db
    .select({ afterApprove: portalClientSettings.afterApprove })
    .from(portalClientSettings)
    .where(and(eq(portalClientSettings.orgId, orgId), eq(portalClientSettings.client, client)));
  return row?.afterApprove === "direct" ? "direct" : "portal";
}

export async function setAfterApprove(
  db: Database,
  orgId: string,
  client: string,
  value: AfterApprove,
  userId: string,
) {
  await db
    .insert(portalClientSettings)
    .values({ orgId, client, afterApprove: value, updatedBy: userId })
    .onConflictDoUpdate({
      target: [portalClientSettings.orgId, portalClientSettings.client],
      set: { afterApprove: value, updatedBy: userId, updatedAt: new Date() },
    });
}

/**
 * The portal's client and card a piece belongs to, from the task the agent names (`#125`): a portal task carries
 * both (ADR 9001 §11). A task of another kind, or none: only `client` when given.
 */
export async function portalPlaceOf(
  db: Database,
  orgId: string,
  input: { task?: string | number; client?: string },
): Promise<{ client: string | null; card: string | null }> {
  const number = typeof input.task === "number" ? input.task : Number(String(input.task ?? "").replace(/^#/, ""));
  if (Number.isInteger(number) && number > 0) {
    const [task] = await db
      .select({ source: issues.source })
      .from(issues)
      .where(and(eq(issues.orgId, orgId), eq(issues.number, number)));
    const source = (task?.source ?? {}) as { type?: string; client?: string; cardId?: string };
    if (source.type === "portal" && source.client) return { client: source.client, card: source.cardId ?? null };
  }
  const client = input.client?.trim().toLowerCase();
  return { client: client || null, card: null };
}

/**
 * Resolves the portal client, card id and card object linked to a review (either directly via `portal_card` or
 * through `task_id`'s portal issue source).
 */
async function resolveCardRef(
  db: Database,
  portal: ApprovalPortal | null | undefined,
  review: { orgId: string; portalClient: string | null; portalCard: string | null; taskId: string | null },
): Promise<{ client: string | null; cardId: string | null; taskId: string | null; card: PortalCard | null }> {
  let client = review.portalClient;
  let cardId = review.portalCard;
  let taskId = review.taskId;
  if (!cardId && taskId) {
    const [task] = await db
      .select({ source: issues.source })
      .from(issues)
      .where(and(eq(issues.orgId, review.orgId), eq(issues.id, taskId)));
    const source = (task?.source ?? {}) as { type?: string; client?: string; cardId?: string };
    if (source.type === "portal" && source.cardId) {
      cardId = source.cardId;
      client ??= source.client ?? null;
    }
  }
  let card: PortalCard | null = null;
  if (portal && client && cardId && typeof portal.cards === "function") {
    const cards = await portal.cards(client).catch(() => []);
    card = cards.find((c) => c.id === cardId) ?? null;
  }
  if (!taskId && card?.task) taskId = card.task;
  if (!taskId && cardId) {
    const [task] = await db
      .select({ id: issues.id })
      .from(issues)
      .where(
        and(
          eq(issues.orgId, review.orgId),
          sql`${issues.source}->>'type' = 'portal'`,
          sql`${issues.source}->>'cardId' = ${cardId}`,
        ),
      )
      .limit(1);
    if (task) taskId = task.id;
  }
  return { client, cardId, taskId, card };
}

/**
 * The caption the post's card at the portal holds: what goes up with a send that names no caption of its own (a
 * post's caption is written on its card, ADR 9001 §11). The card is the review's own, else the card of the task it
 * delivers. Best effort: a portal that doesn't answer, or a card gone, is no caption.
 */
export async function cardCaptionOf(
  db: Database,
  portal: ApprovalPortal | null | undefined,
  review: { orgId: string; portalClient: string | null; portalCard: string | null; taskId: string | null },
): Promise<string> {
  if (!portal) return "";
  const { card } = await resolveCardRef(db, portal, review);
  return (card?.caption ?? "").trim();
}

export interface CardVideoMatch {
  artifactId: string;
  name: string;
  reviewId?: string;
}

export type DesignDeliveryPlan =
  | {
      kind: "reel_with_video";
      client: string;
      cardId: string | null;
      card: PortalCard | null;
      video: CardVideoMatch;
    }
  | {
      kind: "reel_cover_no_video";
      client: string;
      cardId: string | null;
      card: PortalCard | null;
    }
  | {
      kind: "carousel" | "image";
      client: string;
      cardId: string | null;
      card: PortalCard | null;
    };

/**
 * Inspects a design review and its linked portal card/video reviews to decide how approval should deliver it:
 * - A reel cover whose card has a video -> `reel_with_video` (sends as `reel` with video + cover + card caption).
 * - A reel cover (or any design piece on a reel card) whose card has no video -> `reel_cover_no_video` (keeps cover
 *   on the card, never sends a loose image).
 * - Otherwise -> `carousel` (> 1 slide) or `image` (1 slide).
 */
export async function inspectDesignDelivery(
  deps: { db: Database; portal: ApprovalPortal | null | undefined },
  review: {
    id: string;
    orgId: string;
    title: string;
    portalClient: string | null;
    portalCard: string | null;
    taskId: string | null;
  },
  pagesCount: number,
): Promise<DesignDeliveryPlan | null> {
  const { client, cardId, taskId, card } = await resolveCardRef(deps.db, deps.portal, review);
  if (!client) return null;

  // Find video reviews linked to the same card or task.
  const matchClauses = [];
  if (cardId) matchClauses.push(eq(videoReviews.portalCard, cardId));
  if (taskId && UUID_RE.test(taskId)) matchClauses.push(eq(videoReviews.taskId, taskId));
  const relatedVideos =
    matchClauses.length > 0
      ? await deps.db
          .select({
            id: videoReviews.id,
            status: videoReviews.status,
            version: videoReviews.version,
          })
          .from(videoReviews)
          .where(
            and(
              eq(videoReviews.orgId, review.orgId),
              eq(videoReviews.medium, "video"),
              matchClauses.length === 1 ? matchClauses[0] : or(...matchClauses),
            ),
          )
          .orderBy(desc(videoReviews.decidedAt), desc(videoReviews.updatedAt))
      : [];

  // Look up current version artifacts for approved video reviews on this card/task.
  const approvedVideos = relatedVideos.filter((r) => r.status === "approved");
  const approvedVersionByReview = new Map<string, string>();
  if (approvedVideos.length > 0) {
    const vRows = await deps.db
      .select({
        reviewId: videoReviewVersions.reviewId,
        version: videoReviewVersions.version,
        artifactId: videoReviewVersions.artifactId,
      })
      .from(videoReviewVersions)
      .where(
        inArray(
          videoReviewVersions.reviewId,
          approvedVideos.map((r) => r.id),
        ),
      );
    for (const r of approvedVideos) {
      const v = vRows.find((row) => row.reviewId === r.id && row.version === r.version);
      if (v) approvedVersionByReview.set(r.id, v.artifactId);
    }
  }

  // Inspect files already attached to the card to find any video artifact (even if `card.type` was left as `image`).
  const cardFiles = Array.isArray(card?.files) ? card.files : [];
  const cardUuidIds = cardFiles.map((f) => f.id).filter((id) => UUID_RE.test(id));
  const allCandidateArtifactIds = [...new Set([...cardUuidIds, ...approvedVersionByReview.values()])].filter((id) =>
    UUID_RE.test(id),
  );

  const artifactInfo = new Map<string, { title: string; fileName: string | null; contentType: string | null }>();
  if (allCandidateArtifactIds.length > 0) {
    const rows = await deps.db
      .select({
        id: artifacts.id,
        title: artifacts.title,
        fileName: artifactVersions.fileName,
        contentType: artifactVersions.contentType,
      })
      .from(artifacts)
      .innerJoin(
        artifactVersions,
        and(eq(artifactVersions.artifactId, artifacts.id), eq(artifactVersions.version, artifacts.currentVersion)),
      )
      .where(
        and(
          eq(artifacts.orgId, review.orgId),
          inArray(artifacts.id, allCandidateArtifactIds),
          isNull(artifacts.deletedAt),
        ),
      );
    for (const row of rows) {
      artifactInfo.set(row.id, { title: row.title, fileName: row.fileName, contentType: row.contentType });
    }
  }

  const isVideoCardFile = (f: { id: string; name: string }) => {
    const info = artifactInfo.get(f.id);
    if (UUID_RE.test(f.id) && !info) return false;
    if (info?.contentType?.startsWith("video/")) return true;
    return isPortalVideoName(info?.fileName ?? f.name);
  };

  let video: CardVideoMatch | null = null;
  // Priority 1: video file attached directly on the card (preferring the newest approved video review's file if present).
  const cardVideoFiles = cardFiles.filter(isVideoCardFile);
  if (cardVideoFiles.length > 0) {
    let picked = cardVideoFiles[0] as { id: string; name: string };
    let matchedReviewId: string | undefined;
    for (const r of approvedVideos) {
      const approvedArtId = approvedVersionByReview.get(r.id);
      const hit = approvedArtId ? cardVideoFiles.find((f) => f.id === approvedArtId) : undefined;
      if (hit) {
        picked = hit;
        matchedReviewId = r.id;
        break;
      }
    }
    const info = artifactInfo.get(picked.id);
    video = {
      artifactId: picked.id,
      name: info?.fileName || picked.name || info?.title || "video.mp4",
      reviewId: matchedReviewId,
    };
  }
  // Priority 2: an approved video review on the same card/task whose artifact still exists.
  if (!video) {
    for (const r of approvedVideos) {
      const artId = approvedVersionByReview.get(r.id);
      const info = artId ? artifactInfo.get(artId) : undefined;
      if (artId && info) {
        video = {
          artifactId: artId,
          name: info.fileName || info.title || "video.mp4",
          reviewId: r.id,
        };
        break;
      }
    }
  }

  const isSingleCover =
    pagesCount === 1 &&
    (card?.type === "reel" ||
      Boolean(video) ||
      relatedVideos.length > 0 ||
      isReelCoverTitle(review.title, card?.title));

  if (isSingleCover) {
    if (video) {
      return { kind: "reel_with_video", client, cardId, card, video };
    }
    return { kind: "reel_cover_no_video", client, cardId, card };
  }

  // A reel card never auto-publishes multiple cover options as a carousel either.
  if (card?.type === "reel" && pagesCount > 1) {
    return { kind: "reel_cover_no_video", client, cardId, card };
  }

  return {
    kind: pagesCount > 1 ? "carousel" : "image",
    client,
    cardId,
    card,
  };
}

/** A video file on a portal card, by its file name. */
const VIDEO_FILE_NAME = /\.(mp4|m4v|mov|webm|mkv)$/i;
/** A single-slide design piece explicitly titled as a reel/video cover (defense in depth when no card is linked). */
const VIDEO_COVER_TITLE = /\bcapa\s+(d[eo]\s+)?(reel|v[ií]deo)\b|\b(reel|video)\s+cover\b/i;

export type DesignDeliverSkip = "video_post" | "already_sent";

type DesignReviewRef = {
  orgId: string;
  title: string;
  portalClient: string | null;
  portalCard: string | null;
  taskId: string | null;
};

async function resolveCardAndTask(db: Database, review: DesignReviewRef) {
  let client = review.portalClient;
  let cardId = review.portalCard;
  let taskId = review.taskId;
  if (!cardId && taskId) {
    const [task] = await db
      .select({ source: issues.source })
      .from(issues)
      .where(and(eq(issues.orgId, review.orgId), eq(issues.id, taskId)));
    const source = (task?.source ?? {}) as { type?: string; client?: string; cardId?: string };
    if (source.type === "portal" && source.cardId) {
      cardId = source.cardId;
      client ??= source.client ?? null;
    }
  } else if (cardId && !taskId) {
    const [task] = await db
      .select({ id: issues.id })
      .from(issues)
      .where(
        and(
          eq(issues.orgId, review.orgId),
          sql`${issues.source}->>'type' = 'portal'`,
          sql`${issues.source}->>'cardId' = ${cardId}`,
        ),
      )
      .limit(1);
    taskId = task?.id ?? null;
  }
  return { client, cardId, taskId };
}

async function relatedVideoReviews(db: Database, orgId: string, cardId: string | null, taskId: string | null) {
  const match =
    cardId && taskId
      ? or(eq(videoReviews.portalCard, cardId), eq(videoReviews.taskId, taskId))
      : cardId
        ? eq(videoReviews.portalCard, cardId)
        : taskId
          ? eq(videoReviews.taskId, taskId)
          : null;
  if (!match) return [];
  return db
    .select({
      id: videoReviews.id,
      post: videoReviews.post,
      delivery: videoReviews.delivery,
    })
    .from(videoReviews)
    .where(and(eq(videoReviews.orgId, orgId), eq(videoReviews.medium, "video"), match));
}

async function hasVideoArtifact(db: Database, orgId: string, files: readonly { id: string; name: string }[]) {
  if (files.some((f) => VIDEO_FILE_NAME.test(f.name))) return true;
  const ids = files.map((f) => f.id).filter((id) => UUID_RE.test(id));
  if (ids.length === 0) return false;
  const rows = await db
    .select({ contentType: artifactVersions.contentType, fileName: artifactVersions.fileName })
    .from(artifacts)
    .innerJoin(
      artifactVersions,
      and(eq(artifactVersions.artifactId, artifacts.id), eq(artifactVersions.version, artifacts.currentVersion)),
    )
    .where(and(eq(artifacts.orgId, orgId), inArray(artifacts.id, ids), isNull(artifacts.deletedAt)));
  return rows.some((r) => r.contentType.startsWith("video/") || VIDEO_FILE_NAME.test(r.fileName ?? ""));
}

/**
 * Why an approved design piece must NOT auto-upload to the portal as a standalone image/carousel post:
 * - `"video_post"`: it is a cover for a reel/video post (a reel card, a card with a video review or video file, or a
 *   1-slide piece titled as a reel/video cover). Uploading it alone would create an image post without the video and
 *   bind `card.item`, hiding the card on the board.
 * - `"already_sent"`: the card already went to the portal (`card.item` is set).
 */
export async function designDeliverSkipReason(
  db: Database,
  portal: ApprovalPortal | null | undefined,
  review: DesignReviewRef,
  pageCount: number,
  opts?: { strictPortal?: boolean },
): Promise<DesignDeliverSkip | null> {
  const { client, cardId, taskId } = await resolveCardAndTask(db, review);
  const videos = await relatedVideoReviews(db, review.orgId, cardId, taskId);
  if (videos.length > 0) return "video_post";

  if (portal && client && cardId) {
    const cards = opts?.strictPortal ? await portal.cards(client) : await portal.cards(client).catch(() => null);
    const card = cards?.find((c) => c.id === cardId);
    if (card) {
      // Portals that support in-place replacement via archiveItem handle re-sends on an existing post directly
      // (updating it to a new version or refusing with an explanation once the client approved).
      if (card.item && !portal.archiveItem) return "already_sent";
      if (card.type === "reel") return "video_post";
      if (await hasVideoArtifact(db, review.orgId, card.files ?? [])) return "video_post";
    }
  }

  if (pageCount === 1 && VIDEO_COVER_TITLE.test(review.title)) return "video_post";
  return null;
}

/**
 * Wires an approved 1-slide cover onto the card/task's single undelivered video review (`post.cover` + `coverOk`), so
 * Step 2 (Capa) on the task turns approved and the reel goes to the client with this cover in the cover field.
 */
export async function attachApprovedCoverToVideo(
  db: Database,
  orgId: string,
  review: DesignReviewRef,
  coverArtifactId: string,
): Promise<boolean> {
  const { cardId, taskId } = await resolveCardAndTask(db, review);
  const videos = await relatedVideoReviews(db, orgId, cardId, taskId);
  const open = videos.filter((v) => {
    const d = (v.delivery ?? null) as DesignDelivery | null;
    return !d || d.state === "failed";
  });
  if (open.length !== 1 || !open[0]) return false;
  const target = open[0];
  await db
    .update(videoReviews)
    .set({
      post: { ...(target.post ?? {}), cover: coverArtifactId, noCover: false, coverOk: true },
      updatedAt: new Date(),
    })
    .where(eq(videoReviews.id, target.id));
  return true;
}

/** Asks for the delivery of an approved design version, once per version (a second approval is refused before). */
export async function queueDesignDelivery(db: Database, orgId: string, reviewId: string, version: number) {
  await enqueue(db, { orgId, kind: DESIGN_DELIVER_JOB, payload: { reviewId, version }, maxAttempts: 6 });
}

type DeliveryDeps = Pick<VideoReviewDeps, "db" | "pubsub" | "artifacts" | "videoCopies"> & {
  portal: ApprovalPortal | null;
};

async function setDelivery(db: Database, reviewId: string, delivery: DesignDelivery | null) {
  await db.update(videoReviews).set({ delivery }).where(eq(videoReviews.id, reviewId));
}

/** A line in the review's conversation, from the workspace's assistant (written here, never by a model). */
async function say(deps: DeliveryDeps, review: typeof videoReviews.$inferSelect, body: string) {
  const author = await rightHandId(deps.db, review.orgId);
  if (!author || !deps.pubsub) return;
  const message = await insertMessage(deps.db, {
    orgId: review.orgId,
    channelId: review.channelId,
    threadId: review.threadId,
    author: { type: "agent", agentId: author, runId: null, hop: 1, stretchId: null },
    body,
    meta: { videoReview: { id: review.id, version: review.version, decision: "delivered" } },
  });
  await publishMessageCreated(deps.pubsub, messageView(message));
}

/** Reads a video artifact for the portal: produces/reuses a post copy when ffmpeg is configured, else reads the original. */
async function readVideoForPortal(deps: DeliveryDeps, orgId: string, artifactId: string): Promise<Uint8Array> {
  const file = await reviewVersionFile(deps, orgId, artifactId);
  if (!file) throw new Error(`video artifact ${artifactId} is missing`);
  const key = postKey(file.blobKey);
  if (deps.videoCopies) {
    const kept = await file.store.get(key).catch(() => null);
    if (kept && kept.body.byteLength > 0) return kept.body;
    await onDisk(file.store, file.blobKey, async (input, dir) => {
      const output = join(dir, "post.mp4");
      await deps.videoCopies?.("post", input, output);
      await putFromDisk(file.store, key, output);
    });
    const made = await file.store.get(key);
    if (made && made.body.byteLength > 0) return made.body;
  }
  if (file.size > PORTAL_FILE_BYTES) {
    throw new Error("the video is larger than the portal accepts and no post copy could be made");
  }
  const object = await file.store.get(file.blobKey);
  if (!object || object.body.byteLength === 0) throw new Error(`video artifact ${artifactId} is missing from storage`);
  return object.body;
}

/** Ensures `filesToAdd` are stored on the card without ever dropping any existing card files. */
async function keepFilesOnCard(
  db: Database,
  portal: ApprovalPortal,
  orgId: string,
  client: string,
  cardId: string | null,
  artifactIds: string[],
  by?: string,
) {
  if (!cardId || artifactIds.length === 0) return;
  if (typeof portal.cards !== "function" || typeof portal.updateCard !== "function") return;
  const card = (await portal.cards(client).catch(() => [])).find((c) => c.id === cardId);
  if (!card || !Array.isArray(card.files)) return;
  const have = new Set(card.files.map((f) => f.id));
  const missingIds = artifactIds.filter((id) => !have.has(id));
  if (missingIds.length === 0) return;
  const uuidIds = missingIds.filter((id) => UUID_RE.test(id));
  const names = new Map<string, string>();
  const EXT = /\.[a-z0-9]{2,5}$/i;
  if (uuidIds.length > 0) {
    const rows = await db
      .select({ id: artifacts.id, title: artifacts.title, fileName: artifactVersions.fileName })
      .from(artifacts)
      .leftJoin(
        artifactVersions,
        and(eq(artifactVersions.artifactId, artifacts.id), eq(artifactVersions.version, artifacts.currentVersion)),
      )
      .where(and(eq(artifacts.orgId, orgId), inArray(artifacts.id, uuidIds)));
    for (const row of rows) {
      const title = row.title.trim();
      const ext = row.fileName?.match(EXT)?.[0] ?? "";
      const name = title ? (EXT.test(title) || !ext ? title : `${title}${ext}`) : (row.fileName ?? "");
      names.set(row.id, name);
    }
  }
  const next = [...card.files, ...missingIds.map((id) => ({ id, name: names.get(id) ?? "" }))];
  await portal.updateCard(card.id, { files: next }, by);
}

/**
 * Records an approved cover artifact on any pending video review tied to the same portal card or task so that when the
 * video is approved later, it goes to the portal as a reel with this cover already attached.
 */
export async function attachCoverToPendingVideoReview(
  db: Database,
  orgId: string,
  ref: { cardId?: string | null; taskId?: string | null },
  coverArtifactId: string,
): Promise<number> {
  const clauses = [];
  if (ref.cardId) clauses.push(eq(videoReviews.portalCard, ref.cardId));
  if (ref.taskId && UUID_RE.test(ref.taskId)) clauses.push(eq(videoReviews.taskId, ref.taskId));
  if (clauses.length === 0) return 0;
  const rows = await db
    .select({ id: videoReviews.id, post: videoReviews.post })
    .from(videoReviews)
    .where(
      and(
        eq(videoReviews.orgId, orgId),
        eq(videoReviews.medium, "video"),
        isNull(videoReviews.delivery),
        clauses.length === 1 ? clauses[0] : or(...clauses),
      ),
    );
  let updated = 0;
  for (const row of rows) {
    const post = (row.post ?? {}) as NonNullable<typeof videoReviews.$inferSelect.post>;
    await db
      .update(videoReviews)
      .set({ post: { ...post, cover: coverArtifactId, coverOk: true, noCover: false } })
      .where(eq(videoReviews.id, row.id));
    updated++;
  }
  return updated;
}

/**
 * Job `design_review.deliver`: the approved version's slides go up and are sent to the portal (the same key never
 * sends twice, so a retried job finds its send); then, for a `direct` client, the post is marked approved, and a person
 * schedules it (ADR 9001, addendum 2026-11-17).
 *
 * When the approved design piece is a cover for a reel:
 * - with a video on the card: uploads as `reel` with the card's video as media, the cover in `cover`, and the card's caption;
 * - without a video on the card: keeps the cover on the card and sends nothing as a standalone image.
 *
 * No card is consumed before the post is confirmed at the portal with all expected files verified.
 */
export async function deliverDesign(deps: DeliveryDeps, reviewId: string, version: number): Promise<void> {
  const [review] = await deps.db.select().from(videoReviews).where(eq(videoReviews.id, reviewId));
  if (review?.medium !== "design" || !review.portalClient || !deps.portal) return;
  if (review.status !== "approved" || review.version !== version) return;
  const done = (review.delivery ?? null) as DesignDelivery | null;
  if (done && done.state !== "sending" && done.state !== "failed") return;
  const portal = deps.portal;
  const client = review.portalClient;
  const [v] = await deps.db
    .select()
    .from(videoReviewVersions)
    .where(and(eq(videoReviewVersions.reviewId, review.id), eq(videoReviewVersions.version, version)));
  const pages = v?.pages ?? [];
  if (pages.length === 0) return;
  const skip = await designDeliverSkipReason(deps.db, portal, review, pages.length, { strictPortal: true });
  if (skip === "already_sent") return;
  const mode = await afterApproveOf(deps.db, review.orgId, client);
  const [decider] = review.decidedBy
    ? await deps.db.select({ name: users.name }).from(users).where(eq(users.id, review.decidedBy))
    : [];

  const plan = await inspectDesignDelivery({ db: deps.db, portal }, review, pages.length);
  if (!plan) return;
  // The card already went to the portal (its reel, or this piece): never a second post for it unless the portal
  // replaces the piece in place.
  if (plan.card?.item && !portal.archiveItem) return;
  // A cover for a video post with no video ready to go with it: it waits on the video, never goes up alone.
  if (skip === "video_post" && plan.kind !== "reel_with_video") {
    if (pages.length === 1 && pages[0]) {
      await attachApprovedCoverToVideo(deps.db, review.orgId, review, pages[0].artifactId).catch(() => {});
    }
    return;
  }

  // Case (b): reel cover with no video on the card yet -> save cover on the card, NEVER send as a loose image.
  if (plan.kind === "reel_cover_no_video") {
    await keepFilesOnCard(
      deps.db,
      portal,
      review.orgId,
      client,
      plan.cardId,
      pages.map((p) => p.artifactId),
      decider?.name ?? undefined,
    ).catch(() => undefined);
    if (pages.length === 1 && pages[0]?.artifactId) {
      await attachCoverToPendingVideoReview(
        deps.db,
        review.orgId,
        { cardId: plan.cardId, taskId: review.taskId },
        pages[0].artifactId,
      ).catch(() => undefined);
    }
    if (done) await setDelivery(deps.db, review.id, null);
    await say(
      deps,
      review,
      `«${review.title}» foi aprovada e guardada no cartão. Como o cartão ainda não tem vídeo, nada foi subido ao portal como imagem solta.`,
    );
    return;
  }

  // Backup existing card files before any send touches the card (Requirement d).
  if (plan.card && Array.isArray(plan.card.files) && plan.card.files.length > 0) {
    await backupCardFiles(deps.db, review.orgId, {
      card: plan.card,
      files: plan.card.files,
      reason: "card_sent",
      by: decider?.name ?? null,
    }).catch(() => undefined);
  }

  const sentType: PortalType = plan.kind === "reel_with_video" ? "reel" : plan.kind;
  const expectedFiles = plan.kind === "reel_with_video" ? 1 : pages.length;
  const hasCover = plan.kind === "reel_with_video";

  // The send, or the one a retry already started.
  if (done?.state === "failed" && done.item) return;
  let job: PortalJob | null = done?.job ? await portal.job(done.job).catch(() => null) : null;
  if (!job || (job.state === "failed" && !job.item)) {
    // The caption the team confirmed on "Aprovar", else the card's: a post never goes up without the caption it has.
    const caption =
      review.post?.caption?.trim() || plan.card?.caption?.trim() || (await cardCaptionOf(deps.db, portal, review));

    // Identify the post an earlier version of this review went to so the portal updates it in place instead of
    // creating a duplicate post.
    const [earlier] = await deps.db
      .select({ item: portalJobs.item })
      .from(portalJobs)
      .where(
        and(
          eq(portalJobs.orgId, review.orgId),
          eq(portalJobs.state, "done"),
          sql`${portalJobs.key} like ${`review:${review.id}:v%`}`,
        ),
      )
      .orderBy(desc(portalJobs.createdAt))
      .limit(1);
    if (plan.kind === "reel_with_video") {
      // Case (a): reel cover whose card has a video -> send REEL with card's video + cover in cover field + card caption.
      const coverArtifactId = pages[0]?.artifactId as string;
      const [videoBytes, coverFile] = await Promise.all([
        readVideoForPortal(deps, review.orgId, plan.video.artifactId),
        reviewVersionFile(deps, review.orgId, coverArtifactId),
      ]);
      const coverObject = coverFile ? await coverFile.store.get(coverFile.blobKey) : null;
      if (!coverObject || coverObject.body.byteLength === 0) {
        throw new Error(`cover slide of review ${review.id} is missing`);
      }
      const videoName = isPortalVideoName(plan.video.name) ? plan.video.name : "video.mp4";
      const [coverArt] = UUID_RE.test(coverArtifactId)
        ? await deps.db
            .select({ title: artifacts.title })
            .from(artifacts)
            .where(eq(artifacts.id, coverArtifactId))
            .limit(1)
        : [];
      const coverName = coverArt?.title && PICTURE_EXT.test(coverArt.title) ? coverArt.title : "capa.png";
      const [uploadedVideo, uploadedCover] = await Promise.all([
        portal.upload(videoName, videoBytes),
        portal.upload(coverName, coverObject.body),
      ]);
      const title = plan.card?.title?.trim() || review.title;
      job = await portal.send({
        client,
        type: "reel",
        files: [uploadedVideo],
        cover: uploadedCover,
        title,
        ...(caption ? { caption } : {}),
        ...(plan.card?.editor ? { editor: plan.card.editor } : {}),
        card: plan.cardId ?? undefined,
        replaces: earlier?.item ?? undefined,
        key: `review:${review.id}:v${version}`,
        by: decider?.name ?? undefined,
      });
    } else {
      const files: string[] = [];
      for (const [i, page] of pages.entries()) {
        const file = await reviewVersionFile(deps, review.orgId, page.artifactId);
        const object = file ? await file.store.get(file.blobKey) : null;
        if (!object || object.body.byteLength === 0)
          throw new Error(`slide ${i + 1} of review ${review.id} is missing`);
        files.push(await portal.upload(`${String(i + 1).padStart(2, "0")}.png`, object.body));
      }
      job = await portal.send({
        client,
        type: plan.kind,
        files,
        title: review.title,
        ...(caption ? { caption } : {}),
        card: plan.cardId ?? undefined,
        replaces: earlier?.item ?? undefined,
        key: `review:${review.id}:v${version}`,
        by: decider?.name ?? undefined,
      });
    }
  }
  // The bridge sends in the background: read it for a while, then let the job come back.
  for (let i = 0; i < 20 && job.state === "sending"; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      job = (await portal.job(job.id)) ?? job;
    } catch {
      // Keep waiting across transient bridge read errors instead of losing the accepted job.
    }
  }
  if (job.state === "sending") {
    await setDelivery(deps.db, review.id, { state: "sending", job: job.id, at: new Date().toISOString() });
    throw new Error("the portal is still sending");
  }
  if (job.state === "failed" || !job.item) {
    await unlinkCardIfConsumed(portal, client, plan.cardId, job.item, decider?.name ?? undefined);
    const cleaned = await cleanupFailedSend(portal, client, job, decider?.name ?? undefined);
    const error =
      cleaned.job.error ??
      (cleaned.job.missing.length ? `faltou: ${cleaned.job.missing.join(", ")}` : "o portal recusou");
    await setDelivery(deps.db, review.id, {
      state: "failed",
      job: cleaned.job.id,
      item: cleaned.job.item,
      link: cleaned.job.link,
      error,
      at: new Date().toISOString(),
    });
    const leftover = cleaned.job.item
      ? ` O item ${cleaned.job.item}${cleaned.job.link ? ` (${cleaned.job.link})` : ""} ficou criado no portal; confira ou remova antes de tentar de novo.`
      : "";
    await say(deps, review, `«${review.title}» foi aprovado, mas não subiu ao portal: ${error}.${leftover}`);
    return;
  }

  // Case (c): verify the post is actually at the portal with all expected files before considering the card consumed.
  const verified = await verifyPortalPost(portal, {
    client,
    item: job.item,
    type: sentType,
    expectedFiles,
    hasCover,
  });
  if (!verified.ok) {
    await unlinkCardIfConsumed(portal, client, plan.cardId, job.item, decider?.name ?? undefined);
    await setDelivery(deps.db, review.id, {
      state: "failed",
      job: job.id,
      error: verified.reason,
      at: new Date().toISOString(),
    });
    await say(deps, review, `«${review.title}» foi aprovado, mas a conferência no portal falhou: ${verified.reason}.`);
    return;
  }

  // Keep all post files (including video + cover for reels) on the card so nothing is ever lost.
  const filesToKeep =
    plan.kind === "reel_with_video"
      ? [plan.video.artifactId, ...pages.map((p) => p.artifactId)]
      : pages.map((p) => p.artifactId);
  await keepFilesOnCard(
    deps.db,
    portal,
    review.orgId,
    client,
    plan.cardId,
    filesToKeep,
    decider?.name ?? undefined,
  ).catch(() => undefined);

  const at = new Date().toISOString();
  const link = job.link ? ` ${job.link}` : "";
  const displayTitle = plan.kind === "reel_with_video" ? plan.card?.title?.trim() || review.title : review.title;

  if (mode === "portal") {
    const sentDelivery: DesignDelivery = {
      state: "sent",
      job: job.id,
      item: job.item,
      link: job.link,
      at,
    };
    await setDelivery(deps.db, review.id, sentDelivery);
    if (plan.kind === "reel_with_video" && plan.video.reviewId) {
      await deps.db
        .update(videoReviews)
        .set({ delivery: sentDelivery })
        .where(and(eq(videoReviews.id, plan.video.reviewId), isNull(videoReviews.delivery)));
    }
    await say(deps, review, `«${displayTitle}» foi para a aprovação do cliente no portal.${link}`);
    await syncTaskForReviewEvent(
      { db: deps.db, pubsub: deps.pubsub },
      review.orgId,
      review,
      { kind: "portal_stage", stage: "approval", postStatus: "sent" },
      { details: { client, itemId: job.item } },
    ).catch(() => {});
    return;
  }
  // Direct: the team's approval is the last one, so the post turns approved. Scheduling it is the team's, by hand,
  // at the Portal: never the card's date on its own (ADR 9001, addendum 2026-11-17).
  await portal.editItem(client, job.item, { status: "approved" }, decider?.name ?? undefined);
  const approvedDelivery: DesignDelivery = {
    state: "approved",
    job: job.id,
    item: job.item,
    link: job.link,
    when: null,
    at,
  };
  await setDelivery(deps.db, review.id, approvedDelivery);
  if (plan.kind === "reel_with_video" && plan.video.reviewId) {
    await deps.db
      .update(videoReviews)
      .set({ delivery: approvedDelivery })
      .where(and(eq(videoReviews.id, plan.video.reviewId), isNull(videoReviews.delivery)));
  }
  await say(
    deps,
    review,
    `«${displayTitle}» aprovado e pronto no portal. Quando sai é a equipe que decide: agende o post na Gestão de projetos, com o dia e a hora.${link}`,
  );
  await syncTaskForReviewEvent(
    { db: deps.db, pubsub: deps.pubsub },
    review.orgId,
    review,
    { kind: "portal_stage", stage: "approved", postStatus: "approved" },
    { details: { client, itemId: job.item } },
  ).catch(() => {});
}

/** A review's delivery as stored, or null before any. */
export const deliveryOf = (row: { delivery: unknown }) => (row.delivery ?? null) as DesignDelivery | null;
