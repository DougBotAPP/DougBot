import { and, asc, type Database, eq, inArray, isNull, ne, schema, sql } from "@dougbot/db";
import { z } from "zod";
import { ValidationError } from "./errors";

const { videoReviews: reviews } = schema;
const ACTIVE_REVIEW_STATUSES: schema.VideoReviewStatus[] = ["in_review", "changes", "approved"];
type Review = typeof reviews.$inferSelect;
type Scope = Pick<Review, "orgId" | "channelId" | "agentId">;

const Film = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine((value) => !/[\r\n\0\uD800-\uDFFF]/u.test(value)),
    part: z.number().int().min(1).max(200),
    total: z.number().int().min(1).max(200).optional(),
  })
  .strict();
export type ReviewFilm = z.infer<typeof Film>;
const { $schema: _schema, ...fields } = z.toJSONSchema(Film, { target: "draft-7" });
export const FILM_SCHEMA = {
  ...fields,
  description:
    "For separate files of one film, use the same unique episode title, agent and channel. Give each a distinct part (1-based), total if known. Use review_id for another cut of that part. For one file use chapters or timeline markers.",
};

export function reviewFilm(value: unknown): ReviewFilm | undefined {
  if (value === undefined) return;
  const parsed = Film.safeParse(value);
  if (!parsed.success || (parsed.data.total !== undefined && parsed.data.total < parsed.data.part))
    throw new ValidationError(
      "Give the film a title and part between 1 and its total (up to 200).",
      "video_review.bad_film",
    );
  return parsed.data;
}

function sameFilm(scope: Scope, title: string) {
  return and(
    eq(reviews.orgId, scope.orgId),
    eq(reviews.channelId, scope.channelId),
    scope.agentId ? eq(reviews.agentId, scope.agentId) : isNull(reviews.agentId),
    eq(reviews.medium, "video"),
    inArray(reviews.status, ACTIVE_REVIEW_STATUSES),
    sql`${reviews.film}->>'title' = ${title}`,
  );
}

/** Protect a shared position even when the editor hands off several scenes concurrently. */
export async function requireFilmSlot(db: Database, scope: Scope, film: ReviewFilm, except?: string) {
  const lock = JSON.stringify(["film", scope.orgId, scope.channelId, scope.agentId, film.title]);
  await db.execute(sql`select pg_advisory_xact_lock(hashtext(${lock}))`);
  const [taken] = await db
    .select({ id: reviews.id })
    .from(reviews)
    .where(
      and(
        sameFilm(scope, film.title),
        sql`${reviews.film}->>'part' = ${String(film.part)}`,
        except ? ne(reviews.id, except) : undefined,
      ),
    )
    .limit(1);
  if (taken)
    throw new ValidationError(
      `Part ${film.part} is already in review. Use review_id ${taken.id} for its next version.`,
      "video_review.duplicate_part",
    );
}

/** Scope siblings to the actual project, including parts older than the activity feed. */
export async function filmReviewIds(db: Database, review: Review) {
  if (review.medium !== "video" || review.status === "archived") return [];
  const group =
    review.film && review.agentId
      ? sameFilm(review, review.film.title)
      : review.taskId
        ? and(
            eq(reviews.orgId, review.orgId),
            eq(reviews.taskId, review.taskId),
            eq(reviews.medium, "video"),
            isNull(reviews.film),
            inArray(reviews.status, ACTIVE_REVIEW_STATUSES),
          )
        : undefined;
  if (!group) return [];
  const rows = await db
    .select({ id: reviews.id })
    .from(reviews)
    .where(and(group, ne(reviews.id, review.id)))
    .orderBy(asc(reviews.taskPart), asc(reviews.createdAt))
    .limit(199);
  return rows.map(({ id }) => id);
}
