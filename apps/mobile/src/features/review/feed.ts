import type { ReviewFeedFilter, VideoReviewSummary } from "@dougbot/client";
import { fold } from "../search/logic";
import { designCoverUrl } from "./design-logic";

const reviewHaystacks = new WeakMap<VideoReviewSummary, { joined: string; fields: string[] }>();

function reviewSearchEntry(r: VideoReviewSummary): { joined: string; fields: string[] } {
  const cached = reviewHaystacks.get(r);
  if (cached) return cached;
  const raw = [r.title, r.client, r.account?.name, r.agent?.name, r.sender?.name, r.excerpt, r.taskTitle];
  const fields: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const value = raw[i];
    if (value) fields.push(fold(value));
  }
  const entry = { joined: fields.join("\0"), fields };
  reviewHaystacks.set(r, entry);
  return entry;
}

function matchesReview(r: VideoReviewSummary, needle: string, hasNull: boolean): boolean {
  const entry = reviewSearchEntry(r);
  if (!hasNull) return entry.joined.includes(needle);
  for (let i = 0; i < entry.fields.length; i++) {
    if ((entry.fields[i] as string).includes(needle)) return true;
  }
  return false;
}

/** Keep counts for the whole queue while searching. Never offer approval before we know who sent the work. */
export function reviewFeed(
  rows: VideoReviewSummary[],
  meId: string,
  filter: ReviewFeedFilter,
  history: boolean,
  query: string,
) {
  if (!meId) {
    const filters: { key: ReviewFeedFilter; count: number }[] = history
      ? [
          { key: "all", count: 0 },
          { key: "approved", count: 0 },
          { key: "changes", count: 0 },
          { key: "dismissed", count: 0 },
        ]
      : [
          { key: "all", count: 0 },
          { key: "video", count: 0 },
          { key: "design", count: 0 },
        ];
    return { total: 0, filters, shown: [] as VideoReviewSummary[] };
  }

  const needle = fold(query);
  const hasNull = needle.includes("\0");
  const shown: VideoReviewSummary[] = [];
  let total = 0;

  if (!history) {
    let video = 0;
    let design = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] as VideoReviewSummary;
      if (r.status !== "in_review" || r.sender?.id === meId || r.dismissed) continue;
      total++;
      if (r.medium === "video") video++;
      else if (r.medium === "design") design++;
      if ((filter === "all" || filter === r.medium) && (!needle || matchesReview(r, needle, hasNull))) {
        shown.push(r);
      }
    }
    return {
      total,
      filters: [
        { key: "all" as const, count: total },
        { key: "video" as const, count: video },
        { key: "design" as const, count: design },
      ],
      shown,
    };
  }

  let approved = 0;
  let changes = 0;
  let dismissed = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as VideoReviewSummary;
    const state = r.status === "in_review" && r.dismissed ? "dismissed" : r.status;
    if (state === "archived" || state === "in_review") continue;
    total++;
    if (state === "approved") approved++;
    else if (state === "changes") changes++;
    else if (state === "dismissed") dismissed++;
    if ((filter === "all" || filter === state) && (!needle || matchesReview(r, needle, hasNull))) {
      shown.push(r);
    }
  }
  return {
    total,
    filters: [
      { key: "all" as const, count: total },
      { key: "approved" as const, count: approved },
      { key: "changes" as const, count: changes },
      { key: "dismissed" as const, count: dismissed },
    ],
    shown,
  };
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
