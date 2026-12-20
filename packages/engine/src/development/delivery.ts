import { type ChangeEvidence, type ChangeRevision, changeReadiness, sameRevision } from "./evidence";

/** An immutable, server-owned manifest. Membership and policy changes issue a new version. */
export interface DevelopmentDelivery {
  orgId: string;
  deliveryId: string;
  version: string;
  members: readonly ChangeRevision[];
}

/** The integration run must test the combined tree of exactly these revisions. */
export interface IntegrationResult {
  manifest: DevelopmentDelivery;
  sequence: number;
  state: "started" | "cancelled" | "finished";
  exitCode: number | null;
  artifactId: string | null;
}

const identifier = (v: string) => typeof v === "string" && v.length > 0 && v === v.trim();

function matches(a: DevelopmentDelivery, b: DevelopmentDelivery) {
  return (
    a.orgId === b.orgId &&
    a.deliveryId === b.deliveryId &&
    a.version === b.version &&
    a.members.length === b.members.length &&
    b.members.every((r, i) => a.members[i] && sameRevision(r, a.members[i]))
  );
}

/**
 * Readiness for a coordinated owner decision, never permission to merge. The caller supplies
 * the complete authorized snapshot, including the current revision of every required mission.
 */
export function deliveryReadiness(
  manifest: DevelopmentDelivery,
  current: readonly ChangeEvidence[],
  integration: readonly IntegrationResult[],
) {
  if (
    ![manifest.orgId, manifest.deliveryId, manifest.version].every(identifier) ||
    !manifest.members.length ||
    current.length !== manifest.members.length
  )
    return "invalid";
  const members = new Map<string, ChangeEvidence>();
  for (const item of current) {
    if (!item?.revision) return "invalid";
    members.set(item.revision.missionId, item);
  }
  if (members.size !== current.length) return "invalid";
  let pending = false;
  for (const revision of manifest.members) {
    if (!revision) return "invalid";
    const item = members.get(revision.missionId);
    if (revision.orgId !== manifest.orgId || !item || item.revision.orgId !== manifest.orgId) return "invalid";
    members.delete(revision.missionId);
    if (!sameRevision(revision, item.revision)) return "stale";
    const readiness = changeReadiness(item);
    if (readiness === "invalid") return "invalid";
    if (readiness !== "awaiting_owner") pending = true;
  }
  if (pending) return "members_pending";
  let latest: IntegrationResult | undefined;
  const sequences = new Set<number>();
  for (const run of integration) {
    if (!run?.manifest) return "invalid";
    if (!matches(run.manifest, manifest)) continue;
    if (!Number.isSafeInteger(run.sequence) || run.sequence < 1 || sequences.has(run.sequence)) return "invalid";
    sequences.add(run.sequence);
    if (!latest || run.sequence > latest.sequence) latest = run;
  }
  if (!latest || latest.state === "started") return "integration_pending";
  if (latest.state !== "finished" || latest.exitCode !== 0 || !latest.artifactId || !identifier(latest.artifactId))
    return "integration_failed";
  return "awaiting_owner";
}
