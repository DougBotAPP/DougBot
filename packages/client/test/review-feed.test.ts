import { expect, test } from "bun:test";
import { array, bool, forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { reviewFeedRows, reviewQueue } from "../src/video-reviews/tabs";
import type { VideoReviewSummary } from "../src/video-reviews/types";

const video = { medium: "video", status: "in_review" } as const;
const design = { medium: "design", status: "in_review", sender: { id: "other", name: "Team" } } as const;
const hidden = { ...video, dismissed: true };
const own = { ...design, sender: { id: "me", name: "Me" } };
const changes = { ...own, status: "changes" } as const;
const approved = { ...hidden, status: "approved" } as const;
const all = [own, hidden, video, design, changes, approved, { ...video, status: "archived" }] as const;
test("the queue mixes agents and teammates, excludes my own submissions and respects the medium", () => {
  expect(reviewFeedRows(all, "me", "all", false)).toEqual([video, design]);
  expect(reviewFeedRows(all, "me", "video", false)).toEqual([video]);
  expect(reviewFeedRows(all, "me", "design", false)).toEqual([design]);
});
test("history includes my own changes and the team's answer takes precedence over a personal dismissal", () => {
  expect(reviewFeedRows(all, "me", "all", true)).toEqual([hidden, changes, approved]);
  expect(reviewFeedRows(all, "me", "dismissed", true)).toEqual([hidden]);
  expect(reviewFeedRows(all, "me", "changes", true)).toEqual([changes]);
  expect(reviewFeedRows(all, "me", "approved", true)).toEqual([approved]);
});

test("12ae69b2a3 the badge, tabs and history partition each immutable list without leaking another user's queue", () => {
  const shape = tuple(
    pick(["in_review", "approved", "changes", "archived"] as const),
    bool,
    bool,
    pick(["me", "other", null]),
  );
  forAll(array(shape, { max: 80 }), (parts) => {
    const rows = parts.map(
      ([status, dismissed, isDesign, id], i) =>
        ({
          id: String(i),
          status,
          dismissed,
          medium: isDesign ? "design" : "video",
          sender: id ? { id, name: id } : null,
        }) as VideoReviewSummary,
    );
    const changed = rows.map((r) => ({ ...r, dismissed: !r.dismissed })).reverse();
    for (const user of ["me", "other", "me"]) {
      for (const list of [rows, changed, rows]) {
        const open = reviewQueue(list, user);
        const history = reviewQueue(list, user, true);
        expect(reviewQueue(list, user)).toBe(open);
        expect(reviewQueue(list, user, true)).toBe(history);
        const pending = list.filter((r) => r.status === "in_review" && !r.dismissed && r.sender?.id !== user);
        const past = list.filter(
          (r) => r.status === "approved" || r.status === "changes" || (r.status === "in_review" && r.dismissed),
        );
        for (const key of ["all", "video", "design", "approved", "changes", "dismissed"] as const) {
          const expected = pending.filter((r) => key === "all" || r.medium === key);
          const prior = past.filter(
            (r) => key === "all" || (key === "dismissed" ? r.status === "in_review" : key === r.status),
          );
          expect(open[key]).toEqual(expected);
          expect(history[key]).toEqual(prior);
          expect(reviewFeedRows(list, user, key, false)).toEqual(expected);
          expect(reviewFeedRows(list, user, key, true)).toEqual(prior);
        }
      }
    }
  });
});

test("reusing a review snapshot does not read rows again, even when the shell and history alternate", () => {
  let reads = 0;
  const rows = Array.from(
    { length: 5000 },
    (_, i) =>
      ({
        medium: "video",
        get status() {
          reads++;
          return i % 2 === 0 ? "in_review" : "approved";
        },
      }) as VideoReviewSummary,
  );
  expect(reviewQueue(rows, "me").all).toHaveLength(2500);
  expect(reviewQueue(rows, "me", true).approved).toHaveLength(2500);
  expect(reads).toBeGreaterThanOrEqual(rows.length);
  reads = 0;
  for (let i = 0; i < 100; i++) expect(reviewQueue(rows, "me", Boolean(i % 2)).all).toHaveLength(2500);
  expect(reads).toBe(0);
});
