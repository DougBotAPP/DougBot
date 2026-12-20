import { expect, test } from "bun:test";
import { type ChangeEvidence, changeReadiness } from "../src/development/evidence";
import { scheduleDevelopment } from "../src/development/scheduler";

const revision = {
  orgId: "org",
  projectId: "desk",
  missionId: "bug",
  repoId: "api",
  attemptId: "first",
  baseSha: "a".repeat(40),
  patchDigest: "b".repeat(64),
  criteriaVersion: "1",
};
const check = { revision, sequence: 1, checkId: "test", state: "finished" as const, exitCode: 0, artifactId: "report" };
const review = { revision, sequence: 2, reviewerId: "qa", decision: "approved" as const };
const evidence: ChangeEvidence = {
  revision,
  authorIds: ["author"],
  requiredChecks: ["test"],
  reviewers: ["qa", "author"],
  checks: [check],
  reviews: [review],
};

test("two simultaneous projects keep their own results even at the same revision", () => {
  const queued = ["desk", "site"].map((projectId) => ({
    ...revision,
    projectId,
    missionId: projectId,
    checkoutId: projectId,
    mode: "write" as const,
  }));
  const { selected } = scheduleDevelopment({
    capacity: 2,
    projects: queued.map((job) => ({ ...job, capacity: 1, repoIds: ["api"] })),
    running: [],
    queued,
  });
  expect(selected).toHaveLength(2);
  const desk = { ...revision, missionId: "desk" };
  const records = { ...evidence, checks: [{ ...check, revision: desk }], reviews: [{ ...review, revision: desk }] };
  expect(selected.map((job) => changeReadiness({ ...records, revision: { ...revision, ...job } }))).toEqual([
    "awaiting_owner",
    "checking",
  ]);
});
test("all revision coordinates bind evidence", () => {
  for (const key of Object.keys(revision)) {
    const next = {
      ...revision,
      [key]: key === "baseSha" ? "d".repeat(40) : key === "patchDigest" ? "c".repeat(64) : "other",
    };
    expect(changeReadiness({ ...evidence, revision: next })).toBe("checking");
    expect(changeReadiness({ ...evidence, revision: next, checks: [{ ...check, revision: next }] })).toBe(
      "needs_review",
    );
  }
});
test("a retry supersedes a green result and its review, regardless of arrival order", () => {
  const retry = { ...check, sequence: 3 };
  for (const result of [
    { ...retry, exitCode: 1 },
    { ...retry, state: "cancelled" as const },
    { ...retry, artifactId: null },
  ]) {
    expect(changeReadiness({ ...evidence, checks: [result, check] })).toBe("checks_failed");
  }
  expect(changeReadiness({ ...evidence, checks: [retry, check] })).toBe("needs_review");
  expect(changeReadiness({ ...evidence, checks: [retry, check], reviews: [{ ...review, sequence: 4 }, review] })).toBe(
    "awaiting_owner",
  );
});
test("a contributor cannot approve or clear a request for changes", () => {
  const self = { ...review, reviewerId: "author", sequence: 4 };
  expect(changeReadiness({ ...evidence, reviews: [self] })).toBe("needs_review");
  expect(
    changeReadiness({
      ...evidence,
      reviews: [self, { ...review, decision: "changes_requested", sequence: 3 }, review],
    }),
  ).toBe("changes_requested");
  expect(changeReadiness({ ...evidence, requiredChecks: [] })).toBe("invalid");
  expect(changeReadiness({ ...evidence, requiredChecks: ["test", "build"] })).toBe("checking");
  expect(changeReadiness({ ...evidence, checks: [check, check] })).toBe("invalid");
});

test("a reviewer can clear only their own objection", () => {
  const second = { ...review, reviewerId: "security", sequence: 3 };
  const first = { ...review, decision: "changes_requested" as const };
  const e = { ...evidence, reviewers: ["qa", "security"], reviews: [second, first] };
  expect(changeReadiness(e)).toBe("changes_requested");
  expect(changeReadiness({ ...e, reviews: [...e.reviews, { ...review, sequence: 4 }] })).toBe("awaiting_owner");
});
