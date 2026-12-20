import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { VideoReviewSummary } from "@dougbot/client";
import { reviewCover, reviewFeed } from "../../src/features/review/feed";

const piece = (id: string, extra: Partial<VideoReviewSummary> = {}): VideoReviewSummary => ({
  id,
  channelId: "channel",
  threadId: null,
  medium: "video",
  status: "in_review",
  version: 3,
  title: "Seu ritmo",
  client: "Orla",
  artifactId: "movie",
  cover: null,
  agent: { id: "agent", name: "Sony", handle: "sony" },
  openNotes: 0,
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-02T10:00:00Z",
  ...extra,
});
const me = { id: "me", name: "Kim" };
const design = piece("art", {
  medium: "design",
  agent: null,
  sender: { id: "editor", name: "João" },
  cover: "slide",
  coverVersion: 2,
  client: "Moa Café",
});
const rows = [
  piece("video", { excerpt: "No asfalto ou na areia" }),
  design,
  piece("mine", { sender: me }),
  piece("hidden", { dismissed: true }),
  piece("changes", { status: "changes", sender: me }),
  piece("done", { status: "approved", dismissed: true }),
  piece("old", { status: "archived" }),
];

describe("mobile review feed", () => {
  test("only work I can review waits in the feed, with counts independent of the search and selected filter", () => {
    expect(reviewFeed(rows, "", "all", false, "").shown).toEqual([]);
    const feed = reviewFeed(rows, me.id, "video", false, "ASFALTO");
    expect(feed.total).toBe(2);
    expect(feed.filters).toEqual([
      { key: "all", count: 2 },
      { key: "video", count: 1 },
      { key: "design", count: 1 },
    ]);
    expect(feed.shown.map((r) => r.id)).toEqual(["video"]);
    for (const word of ["cafe", "joao"]) expect(reviewFeed(rows, me.id, "all", false, word).shown).toEqual([design]);
    expect(reviewFeed(rows, me.id, "design", false, "sony").shown).toEqual([]);
  });

  test("the team's final decision supersedes a personal dismissal, and my own changes are still reachable", () => {
    const history = reviewFeed(rows, me.id, "all", true, "");
    expect(history.shown.map((r) => r.id)).toEqual(["hidden", "changes", "done"]);
    expect(history.filters).toEqual([
      { key: "all", count: 3 },
      { key: "approved", count: 1 },
      { key: "changes", count: 1 },
      { key: "dismissed", count: 1 },
    ]);
    expect(reviewFeed(rows, me.id, "dismissed", true, "").shown.map((r) => r.id)).toEqual(["hidden"]);
    const restored = rows.map((r) => (r.id === "hidden" ? { ...r, dismissed: false } : r));
    expect(reviewFeed(restored, me.id, "all", false, "").total).toBe(3);
  });

  test("a cover uses the member's first-slide preview or a thumbnail, never a full video", () => {
    const cover = (r: VideoReviewSummary) =>
      reviewCover(
        r,
        "org",
        (org, id, v, page, opts) => `${org}/${id}/${v}/${page}/${opts?.w}`,
        (org, id, opts) => `${org}/${id}/${opts.size}`,
      );
    expect(cover(design)).toBe("org/art/2/1/320");
    expect(cover({ ...design, cover: null })).toBe("");
    expect(cover(piece("v", { poster: "poster" }))).toBe("org/poster/thumb");
    expect(cover(piece("v"))).toBe("org/movie/thumb");
    expect(cover(piece("v", { artifactId: null }))).toBe("");
  });

  test("the tab uses the real inbox and keeps a separate way to the author filters", () => {
    const read = (file: string) => readFileSync(join(import.meta.dir, "../..", file), "utf8");
    const page = read("src/features/review/ReviewsScreen.tsx");
    expect(page).toContain("<ActivityScreen");
    expect(page).toContain("useDecisions()");
    expect(page).toContain('router.push("/review")');
    expect(read("app/(app)/review/index.tsx")).toContain("<ReviewsScreen />");
    const activity = read("src/features/activity/ActivityScreen.tsx");
    expect(activity).toContain("children: content");
    expect(activity).toContain("actions: clearAll ? [history, clearAll] : [history]");
    const icons = read("src/features/review/ReviewTabIcon.ios.tsx");
    expect(icons).toContain('"play.rectangle"');
    expect(icons).toContain('"checkmark.circle"');
  });

  test("each shortcut targets the displayed version and the same reviewer that accepts timed notes", () => {
    const read = (file: string) => readFileSync(join(import.meta.dir, "../../src/features/review", file), "utf8");
    const cards = read("ReviewCards.tsx");
    expect(cards).toContain("Alert.alert(title, w.feed.approveConfirm");
    expect(cards).toContain('decide.mutateAsync({ decision: "approve", version })');
    expect(cards).toContain("dismiss.mutateAsync({ version, dismissed })");
    expect(cards).toContain("openReview(id, version)");
    expect(read("open.ts")).toContain("?changes=");
    const decision = read("Decision.tsx");
    expect(decision).toContain("changes === String(review.version)");
    expect(decision).toContain("version: review.version");
    expect(decision).toContain("message: message.trim()");
    expect(read("ReviewScreen.tsx")).toContain("<NoteDraft");
  });
});
