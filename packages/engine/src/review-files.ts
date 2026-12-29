import { and, type Database, type Executor, eq, inArray, isNull, schema, sql } from "@dougbot/db";
import { whereVersions } from "./artifact-version";
import { type AuditEntry, recordAuditBatch } from "./audit";
import { isTransaction } from "./audit-chain";
import { groupBy } from "./groups";

const { artifacts, artifactVersions, videoReviews, videoReviewVersions } = schema;

/** Why a review left "Para ver" on its own: every file of its latest version was trashed or deleted. */
export const REVIEW_ARCHIVED_FILES_REMOVED = "files_removed";

/**
 * The artifact ids a review's latest version depends on to show anything (docs/adr/doug-0010-design-review.md):
 * a design version's slides (or its editable page when edited by hand, with no slides), and a video version's file.
 */
export function versionFileIds(
  medium: string,
  version: { artifactId: string; pages: schema.DesignPage[] | null; sourceArtifactId: string | null },
): string[] {
  if (medium === "design") {
    const pages = (version.pages ?? []).map((p) => p.artifactId).filter(Boolean);
    if (pages.length > 0) return [...new Set(pages)];
    return version.sourceArtifactId ? [version.sourceArtifactId] : [version.artifactId];
  }
  return [version.artifactId];
}

/** Which of `ids` in `orgId` are still live (not in the trash and still holding their current file version). */
export async function liveArtifactIds(db: Executor, orgId: string, ids: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Set();
  // Boot can cover more files than one statement has bind parameters for.
  const match =
    unique.length < 32768
      ? inArray(artifacts.id, unique)
      : sql`${artifacts.id} in (select jsonb_array_elements_text(${JSON.stringify(unique)}::jsonb)::uuid)`;
  const rows = await db
    .select({ id: artifacts.id })
    .from(artifacts)
    .innerJoin(
      artifactVersions,
      and(eq(artifactVersions.artifactId, artifacts.id), eq(artifactVersions.version, artifacts.currentVersion)),
    )
    .where(and(eq(artifacts.orgId, orgId), match, isNull(artifacts.deletedAt)));
  return new Set(rows.map((r) => r.id));
}

type Actor = AuditEntry["actor"];

/** Reconcile only the latest version. A manual archive is never undone by restoring a file. */
async function reconcile(
  db: Executor,
  actor: Actor,
  restoring: boolean,
  change?: { orgId: string; ids: readonly string[] },
) {
  if (change && !change.ids.length) return 0;
  const touched = change && new Set(change.ids.map((id) => id.toLowerCase()));
  const eligible = restoring
    ? and(eq(videoReviews.status, "archived"), eq(videoReviews.archivedReason, REVIEW_ARCHIVED_FILES_REMOVED))
    : eq(videoReviews.status, "in_review");
  const rows = await db
    .select({
      id: videoReviews.id,
      orgId: videoReviews.orgId,
      medium: videoReviews.medium,
      version: videoReviews.version,
      artifactId: videoReviewVersions.artifactId,
      pages: videoReviewVersions.pages,
      sourceArtifactId: videoReviewVersions.sourceArtifactId,
    })
    .from(videoReviews)
    .innerJoin(
      videoReviewVersions,
      and(
        eq(videoReviewVersions.orgId, videoReviews.orgId),
        eq(videoReviewVersions.reviewId, videoReviews.id),
        eq(videoReviewVersions.version, videoReviews.version),
      ),
    )
    .where(and(eligible, change && eq(videoReviews.orgId, change.orgId)));

  const candidates = rows.flatMap((r) => {
    const files = versionFileIds(r.medium, r).map((id) => id.toLowerCase());
    return !touched || files.some((id) => touched.has(id))
      ? [{ orgId: r.orgId, id: r.id, version: r.version, files }]
      : [];
  });
  let count = 0;
  for (const [orgId, list] of groupBy(candidates, (r) => r.orgId)) {
    const live = await liveArtifactIds(
      db,
      orgId,
      list.flatMap((r) => r.files),
    );
    const refs = list
      .filter((r) => r.files.some((id) => live.has(id)) === restoring)
      .map((r) => ({ artifactId: r.id, version: r.version }));
    if (!refs.length) continue;
    const write = async (tx: Executor) => {
      const moved = await tx
        .update(videoReviews)
        .set({
          status: restoring ? "in_review" : "archived",
          archivedReason: restoring ? null : REVIEW_ARCHIVED_FILES_REMOVED,
          updatedAt: new Date(),
        })
        // A replacement may have arrived after we read its predecessor's files.
        .where(and(eligible, whereVersions(videoReviews, orgId, refs)))
        .returning({
          id: videoReviews.id,
          title: videoReviews.title,
          channelId: videoReviews.channelId,
          version: videoReviews.version,
        });
      await recordAuditBatch(
        tx,
        orgId,
        moved.map((r) => ({
          actor,
          action: restoring ? "video_review.restored" : "video_review.archived",
          target: { type: "video_review", id: r.id },
          channelId: r.channelId,
          details: {
            title: r.title,
            reason: restoring ? "files_restored" : REVIEW_ARCHIVED_FILES_REMOVED,
            version: r.version,
          },
        })),
      );
      return moved.length;
    };
    count += await (isTransaction(db) ? write(db) : db.transaction(write));
  }
  return count;
}

export const archiveReviewsForRemovedArtifacts = (tx: Executor, orgId: string, ids: readonly string[], actor: Actor) =>
  reconcile(tx, actor, false, { orgId, ids });

export const reopenReviewsForRestoredArtifacts = (tx: Executor, orgId: string, ids: readonly string[], actor: Actor) =>
  reconcile(tx, actor, true, { orgId, ids });

/** At boot, repair open reviews missing all their files, one transaction per affected workspace. */
export const archiveReviewsWithRemovedFiles = (db: Database) => reconcile(db, { type: "system", id: null }, false);
