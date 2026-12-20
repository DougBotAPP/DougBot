import { expect, test } from "bun:test";
import { deliveryReadiness, type IntegrationResult } from "../src/development/delivery";
import type { ChangeEvidence } from "../src/development/evidence";

const members = ["api", "store", "mobile"].map((name) => ({
  orgId: "org",
  projectId: name,
  repoId: name,
  missionId: name,
  attemptId: "1",
  baseSha: "a".repeat(40),
  patchDigest: "b".repeat(64),
  criteriaVersion: "v1",
}));
const manifest = { orgId: "org", deliveryId: "cart", version: "1", members };
const current: ChangeEvidence[] = members.map((revision) => ({
  revision,
  authorIds: ["editor"],
  reviewers: ["auditor"],
  requiredChecks: ["unit"],
  checks: [{ revision, sequence: 1, checkId: "unit", state: "finished", exitCode: 0, artifactId: "proof" }],
  reviews: [{ revision, sequence: 2, reviewerId: "auditor", decision: "approved" }],
}));
const run: IntegrationResult = { manifest, state: "finished", sequence: 1, exitCode: 0, artifactId: "contract-tests" };
test("three projects require joint proof, even when all individual checks passed", () => {
  expect(deliveryReadiness(manifest, current, [])).toBe("integration_pending");
  const sparse = { ...run, manifest: { ...manifest, members: new Array(members.length) } };
  expect(deliveryReadiness(manifest, current, [sparse])).toBe("integration_pending");
  expect(deliveryReadiness(sparse.manifest, current, [run])).toBe("invalid");
  expect(deliveryReadiness(manifest, new Array(current.length), [run])).toBe("invalid");
  expect(deliveryReadiness(manifest, current, new Array(1))).toBe("invalid");
  expect(deliveryReadiness(manifest, [...current].reverse(), [run])).toBe("awaiting_owner");
  expect(
    deliveryReadiness(
      manifest,
      current.map((x, i) => (i ? x : { ...x, reviews: [] })),
      [run],
    ),
  ).toBe("members_pending");
});
test("a changed app or policy invalidates a combined run", () => {
  const changed = members.map((r, i) => (i === 2 ? { ...r, attemptId: "2" } : r));
  expect(deliveryReadiness({ ...manifest, members: changed }, current, [run])).toBe("stale");
  for (const old of [
    { ...manifest, members: changed },
    { ...manifest, version: "0" },
    { ...manifest, deliveryId: "other" },
  ])
    expect(deliveryReadiness(manifest, current, [{ ...run, manifest: old }])).toBe("integration_pending");
});
test("a partial, duplicated or foreign member set cannot pass", () => {
  expect(deliveryReadiness(manifest, current.slice(1), [run])).toBe("invalid");
  expect(
    deliveryReadiness(
      manifest,
      current.map((item) => current[0] ?? item),
      [run],
    ),
  ).toBe("invalid");
  expect(deliveryReadiness({ ...manifest, members: members.map((item) => members[0] ?? item) }, current, [run])).toBe(
    "invalid",
  );
  expect(deliveryReadiness({ ...manifest, orgId: "other" }, current, [run])).toBe("invalid");
});
test("latest integration run wins, regardless of event arrival order", () => {
  const next = { ...run, sequence: 2 };
  expect(deliveryReadiness(manifest, current, [next, next])).toBe("invalid");
  expect(deliveryReadiness(manifest, current, [{ ...next, state: "started" }, run])).toBe("integration_pending");
  for (const failure of [
    { ...next, state: "cancelled" as const },
    { ...next, exitCode: 1 },
    { ...next, artifactId: null },
  ])
    expect(deliveryReadiness(manifest, current, [failure, run])).toBe("integration_failed");
});
