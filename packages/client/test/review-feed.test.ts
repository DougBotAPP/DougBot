import { expect, test } from "bun:test";
import { reviewFeedRows } from "../src/video-reviews/tabs";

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
