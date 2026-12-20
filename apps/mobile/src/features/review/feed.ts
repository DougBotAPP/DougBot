import { type ReviewFeedFilter, reviewFeedRows, type VideoReviewSummary } from "@dougbot/client";
import { matches } from "../search/logic";
import { designCoverUrl } from "./design-logic";

/** Keep counts for the whole queue while searching. Never offer approval before we know who sent the work. */
export function reviewFeed(
  rows: VideoReviewSummary[],
  meId: string,
  filter: ReviewFeedFilter,
  history: boolean,
  query: string,
) {
  const keys: ReviewFeedFilter[] = history ? ["all", "approved", "changes", "dismissed"] : ["all", "video", "design"];
  const pool = meId ? reviewFeedRows(rows, meId, "all", history) : [];
  const filters = keys.map((key) => ({
    key,
    count: key === "all" ? pool.length : reviewFeedRows(pool, meId, key, history).length,
  }));
  const shown = (filter === "all" ? pool : reviewFeedRows(pool, meId, filter, history)).filter((r) =>
    matches(query, r.title, r.client, r.account?.name, r.agent?.name, r.sender?.name, r.excerpt, r.taskTitle),
  );
  return { total: pool.length, filters, shown };
}

/** A video's poster or small first frame, never the playable file. Slides have their own member preview route. */
export function reviewCover(
  review: VideoReviewSummary,
  orgId: string,
  pageUrl: Parameters<typeof designCoverUrl>[0],
  pictureUrl: (orgId: string, id: string, options: { size: "thumb" }) => string,
) {
  if (review.medium === "design") return designCoverUrl(pageUrl, orgId, review);
  const image = review.poster || review.artifactId;
  return image ? pictureUrl(orgId, image, { size: "thumb" }) : "";
}
