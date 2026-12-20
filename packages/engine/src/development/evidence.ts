import type { DevelopmentJob } from "./scheduler";

/** Server-issued scope and revision. A new attempt invalidates earlier results even on the same patch. */
export interface ChangeRevision extends Pick<DevelopmentJob, "orgId" | "projectId" | "repoId" | "missionId"> {
  attemptId: string;
  baseSha: string;
  patchDigest: string;
  criteriaVersion: string;
}

interface RecordOfChange {
  revision: ChangeRevision;
  sequence: number;
}

export interface CheckResult extends RecordOfChange {
  checkId: string;
  state: "started" | "finished" | "cancelled";
  exitCode: number | null;
  artifactId: string | null;
}

export interface CodeReview extends RecordOfChange {
  reviewerId: string;
  decision: "approved" | "changes_requested";
}

export interface ChangeEvidence {
  revision: ChangeRevision;
  authorIds: readonly string[];
  /** Required checks and independent reviewers selected by the project's policy. */
  requiredChecks: readonly string[];
  reviewers: readonly string[];
  checks: readonly CheckResult[];
  reviews: readonly CodeReview[];
}

const id = (v: string) => typeof v === "string" && v.length > 0 && v.trim() === v;
export function sameRevision(a: ChangeRevision, b: ChangeRevision) {
  return (
    a.orgId === b.orgId &&
    a.projectId === b.projectId &&
    a.repoId === b.repoId &&
    a.missionId === b.missionId &&
    a.attemptId === b.attemptId &&
    a.baseSha === b.baseSha &&
    a.patchDigest === b.patchDigest &&
    a.criteriaVersion === b.criteriaVersion
  );
}

/** Read model only. Call with authorized records in a consistent snapshot. No action is approved here. */
export function changeReadiness(input: ChangeEvidence) {
  const { revision: r, requiredChecks, authorIds, reviewers } = input;
  const ids = [
    r.orgId,
    r.projectId,
    r.repoId,
    r.missionId,
    r.attemptId,
    r.criteriaVersion,
    ...requiredChecks,
    ...authorIds,
    ...reviewers,
  ];
  if (
    !ids.every(id) ||
    !requiredChecks.length ||
    !authorIds.length ||
    !reviewers.length ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(r.baseSha) ||
    !/^[a-f0-9]{64}$/.test(r.patchDigest)
  )
    return "invalid";
  const checks = new Map<string, CheckResult>();
  const sequences = new Set<number>();
  const valid = (n: number) => {
    if (!Number.isSafeInteger(n) || n < 1 || sequences.has(n)) return false;
    sequences.add(n);
    return true;
  };
  let lastCheck = 0;
  for (const result of input.checks) {
    if (!sameRevision(result.revision, r) || !requiredChecks.includes(result.checkId)) continue;
    if (!valid(result.sequence)) return "invalid";
    if ((checks.get(result.checkId)?.sequence ?? 0) < result.sequence) checks.set(result.checkId, result);
    lastCheck = Math.max(lastCheck, result.sequence);
  }
  const latest = new Map<string, CodeReview>();
  for (const review of input.reviews) {
    if (
      !sameRevision(review.revision, r) ||
      !reviewers.includes(review.reviewerId) ||
      authorIds.includes(review.reviewerId)
    )
      continue;
    if (!valid(review.sequence)) return "invalid";
    if (review.sequence > (latest.get(review.reviewerId)?.sequence ?? 0)) latest.set(review.reviewerId, review);
  }
  const decisions = [...latest.values()];
  if (decisions.some((v) => v.decision === "changes_requested")) return "changes_requested";
  let pending = false;
  for (const key of requiredChecks) {
    const result = checks.get(key);
    if (!result || result.state === "started") {
      pending = true;
      continue;
    }
    if (result.state !== "finished" || result.exitCode !== 0 || !result.artifactId || !id(result.artifactId))
      return "checks_failed";
  }
  if (pending) return "checking";
  if (!decisions.some((v) => v.decision === "approved" && v.sequence > lastCheck)) return "needs_review";
  return "awaiting_owner";
}
