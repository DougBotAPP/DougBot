import { type ReviewFeedFilter, reviewQueue, type VideoReviewSummary } from "@dougbot/client";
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
  const pool = reviewQueue(meId ? rows : [], meId, history);
  const filters = keys.map((key) => ({ key, count: pool[key].length }));
  const shown = query
    ? pool[filter].filter((r) =>
        matches(query, r.title, r.client, r.account?.name, r.agent?.name, r.sender?.name, r.excerpt, r.taskTitle),
      )
    : pool[filter];
  return { total: pool.all.length, filters, shown };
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
