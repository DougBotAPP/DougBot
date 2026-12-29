import { isDeepStrictEqual } from "node:util";
import { and, type Database, eq, isNull, schema } from "@dougbot/db";
import { VIDEO_ANALYZER_VERSION } from "../../adapters/src/video-analysis";
import { storedFileOfArtifact } from "./artifacts";
import { requireChannelAccess } from "./channels";
import { line } from "./editor-delivery";
import { ConflictError, NotFoundError, ValidationError } from "./errors";
import { can, requireChangePermission } from "./organizations";
import { answerRounds } from "./review-rounds";
import { checkVideoEdit } from "./video-check";
import { checkedScenes, scenesOf } from "./video-review-scenes";
import {
  cleanReviewBrief,
  cleanReviewText,
  onDisk,
  queueReviewLight,
  requireVideoReview,
  type VideoReviewDeps,
} from "./video-reviews";

const { artifacts, channels, videoReviews: reviews, videoReviewVersions: versions } = schema;

interface StudioReviewInput {
  production?: { id: string; revision: number };
  artifactId: string;
  title: string;
  client: string;
  brief: string;
  note: string;
  scenes: schema.ReviewScene[];
  reviewId?: string;
  version?: number;
  priorScenes?: schema.ReviewScene[];
  /** Zero-based positions whose source and edit the renderer verified are identical. */
  unchanged?: number[];
}

// Studio cuts use 30 fps. Allow a frame of rounding when the same shot moves along the timeline.
const FRAME_MS = Math.ceil(1000 / 30);

function scenesForRender(input: StudioReviewInput, previous: schema.ReviewScene[]) {
  const scenes = checkedScenes(
    { scenes: null, timeline: null, qa: null },
    { durationMs: input.scenes.at(-1)?.endMs ?? 0, scenes: input.scenes, previous: [] },
  );
  // Only an approval read from the locked version can cross to the new cut. A changed earlier scene may
  // shift both endpoints, so compare lengths at the same position, including positions missing from the new cut.
  for (const scene of scenes) scene.approved = false;
  for (const [index, before] of previous.entries()) {
    if (!before.approved) continue;
    const after = scenes[index];
    if (
      !after ||
      !input.unchanged?.includes(index) ||
      Math.abs(after.endMs - after.startMs - (before.endMs - before.startMs)) > FRAME_MS
    ) {
      throw new ConflictError("An approved scene would change", "video_review.approved_scene");
    }
    after.label = before.label;
    after.approved = true;
  }
  return scenes;
}

async function previousCut(db: Database, orgId: string, userId: string, input: StudioReviewInput) {
  if (input.reviewId === undefined) return null;
  const review = await requireVideoReview(db, userId, orgId, input.reviewId, true);
  if (review.senderUserId !== userId || review.agentId)
    throw new ValidationError("Only the sender can replace this video", "video_review.not_yours");
  if (review.medium !== "video") throw new ValidationError("Only videos have scenes", "video_review.not_video");
  if (input.version !== review.version)
    throw new ConflictError("This version is out of date", "video_review.stale_version");
  if (review.delivery || review.final || Object.keys(review.portalVersions).length)
    throw new ConflictError("This video went to the client", "editor_delivery.with_client");
  if (review.status !== "in_review" && review.status !== "changes")
    throw new ConflictError("This review is closed", "video_review.not_open");
  const [cut] = await db
    .select({ scenes: versions.scenes, qa: versions.qa, timeline: versions.timeline })
    .from(versions)
    .where(and(eq(versions.orgId, orgId), eq(versions.reviewId, review.id), eq(versions.version, review.version)))
    .for("update");
  if (!cut) throw new NotFoundError("No such version");
  const scenes = scenesOf(cut);
  if (!isDeepStrictEqual(input.priorScenes, scenes))
    throw new ConflictError("The scenes changed during rendering", "video_review.stale_scenes");
  return { review, scenes };
}

/** A job retried after commit gets its own receipt even if the team has already decided or moved on. */
async function submitted(db: Database, orgId: string, userId: string, input: StudioReviewInput) {
  const [row] = await db
    .select({
      reviewId: reviews.id,
      version: versions.version,
      sender: reviews.senderUserId,
      editedBy: versions.editedBy,
    })
    .from(versions)
    .innerJoin(reviews, eq(reviews.id, versions.reviewId))
    .where(and(eq(reviews.orgId, orgId), eq(versions.orgId, orgId), eq(versions.artifactId, input.artifactId)))
    .limit(1);
  if (!row) return null;
  const same =
    input.reviewId === undefined
      ? row.version === 1
      : row.reviewId === input.reviewId && row.version > 1 && input.version === row.version - 1;
  if (!same || row.sender !== userId || row.editedBy !== userId)
    throw new ConflictError("This render is already in review", "video_review.stale_version");
  return { reviewId: row.reviewId, version: row.version };
}

/** Measure before taking locks. As for any person's upload, findings are advisory. */
async function inspectRender(
  deps: VideoReviewDeps,
  orgId: string,
  file: Awaited<ReturnType<typeof storedFileOfArtifact>>,
) {
  const store = await deps.artifacts.blobs.forConfig(orgId, file.storageConfigId);
  const measure = deps.videoMeasurer;
  if (!measure) {
    const start = store.getRange ? await store.getRange(file.blobKey, 0, 0) : await store.get(file.blobKey);
    if (!start?.body.length) throw new NotFoundError("The stored file is missing");
    return null;
  }
  const result = await onDisk(store, file.blobKey, async (path) => checkVideoEdit({ measure: await measure(path) }));
  return { ...result, referenceId: null, analyzerVersion: VIDEO_ANALYZER_VERSION, checkedAt: new Date().toISOString() };
}

/** A studio render lives in Drive. Its review follows the person's review flow, without a task or client delivery. */
export async function submitStudioReview(
  deps: VideoReviewDeps,
  orgId: string,
  userId: string,
  input: StudioReviewInput,
): Promise<{ reviewId: string; version: number }> {
  const { artifactId } = input;
  const file = await storedFileOfArtifact(deps.artifacts, { type: "person", userId }, orgId, artifactId);
  if (!file.size || !/\.(mp4|m4v|mov|webm|mkv)$/i.test(file.name))
    throw new ValidationError("A rendered video is required", "video_review.not_video");
  const prior = await submitted(deps.db, orgId, userId, input);
  if (prior) return prior;
  const qa = await inspectRender(deps, orgId, file);
  const note = cleanReviewText(input.note);
  const saved = await deps.db.transaction(async (tx) => {
    await requireChangePermission(tx, userId, orgId, "upload_files");
    // A long QA pass may finish after the author stopped the render.
    if (input.production) {
      const p = schema.videoProductions;
      const [active] = await tx
        .select({ revision: p.revision })
        .from(p)
        .where(and(eq(p.orgId, orgId), eq(p.userId, userId), eq(p.id, input.production.id)))
        .for("update");
      if (active?.revision !== input.production.revision)
        throw new ConflictError("This production changed during review.");
    }
    // Serialize even the first submission, when no review row exists. Never attach a replacement or trashed file.
    const [render] = await tx
      .select({ channelId: artifacts.channelId })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.orgId, orgId),
          eq(artifacts.id, artifactId),
          eq(artifacts.inDrive, true),
          eq(artifacts.createdByType, "person"),
          eq(artifacts.createdById, userId),
          eq(artifacts.currentVersion, file.version),
          isNull(artifacts.deletedAt),
        ),
      )
      .for("update");
    if (!render) throw new NotFoundError("Render not found");
    const duplicate = await submitted(tx, orgId, userId, input);
    if (duplicate) return { receipt: duplicate };
    const before = await previousCut(tx, orgId, userId, input);
    const scenes = scenesForRender(input, before?.scenes ?? []);
    let channelId = before?.review.channelId ?? render.channelId;
    if (!channelId) {
      // Every workspace has #general, including one with no agents or tasks.
      const [general] = await tx
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.orgId, orgId), eq(channels.kind, "channel"), eq(channels.name, "general")));
      if (!general) throw new NotFoundError("No review conversation", "video_review.no_conversation");
      channelId = general.id;
    }
    const { membership } = await requireChannelAccess(tx, userId, orgId, channelId);
    const version = (before?.review.version ?? 0) + 1;
    const metadata = {
      title: (input.title.trim() || before?.review.title || file.name).slice(0, 200),
      client: input.client.trim().slice(0, 80),
      brief: cleanReviewBrief(input.brief),
      version,
    };
    const [review] = before
      ? await tx
          .update(reviews)
          .set({ ...metadata, status: "in_review", updatedAt: new Date(), decidedAt: null, decidedBy: null })
          .where(and(eq(reviews.orgId, orgId), eq(reviews.id, before.review.id)))
          .returning()
      : await tx
          .insert(reviews)
          .values({ orgId, channelId, senderUserId: userId, ...metadata })
          .returning();
    if (!review) throw new Error("Review not saved");
    const reviewId = review.id;
    const [cut] = await tx
      .insert(versions)
      .values({ orgId, reviewId, version, artifactId, editedBy: userId, note, scenes, qa })
      .returning({ id: versions.id });
    if (!cut) throw new Error("Version not saved");
    if (before) await answerRounds(tx, reviewId, version);
    await queueReviewLight({ ...deps, db: tx }, orgId, cut.id);
    return { receipt: { reviewId, version }, announce: can(membership, "post") ? review : null };
  });
  if (saved.announce) {
    const body = `Enviei a V${saved.announce.version} de «${saved.announce.title}» para revisão.${note ? `\n\n${note}` : ""}`;
    await line(deps, saved.announce, { userId }, body, "sent");
  }
  return saved.receipt;
}
