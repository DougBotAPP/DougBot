import { isUuid } from "@dougbot/adapters/machine-protocol";
import { and, type Executor, eq, gt, inArray, isNull, ne, schema } from "@dougbot/db";
import { ValidationError } from "./errors";

const { artifacts, artifactVersions } = schema;

/** Check the whole attachment list at publication, independently of the judge and the cap on proof chips. */
export async function verifyDelivery(tx: Executor, orgId: string, attachments: unknown[]) {
  const expected = new Map<string, number | undefined>();
  const unavailable = () =>
    new ValidationError("The attached file version is no longer available.", "artifact.version_not_found");
  for (const entry of attachments) {
    if (!entry || typeof entry !== "object") throw unavailable();
    if ("app" in entry && entry.app === true) continue;
    // Native Drive and Gmail saves carry only the id and title.
    const version = "version" in entry ? entry.version : undefined;
    if (!("id" in entry) || !isUuid(entry.id) || (version !== undefined && typeof version !== "number"))
      throw unavailable();
    const id = entry.id.toLowerCase();
    const prior = expected.get(id);
    if (prior !== undefined && version !== undefined && prior !== version) throw unavailable();
    expected.set(id, version ?? prior);
  }
  if (!expected.size) return;
  const rows = await tx
    .select({ id: artifacts.id, version: artifactVersions.version })
    .from(artifacts)
    .innerJoin(
      artifactVersions,
      and(
        eq(artifactVersions.orgId, artifacts.orgId),
        eq(artifactVersions.artifactId, artifacts.id),
        eq(artifactVersions.version, artifacts.currentVersion),
      ),
    )
    .where(
      and(
        eq(artifacts.orgId, orgId),
        inArray(artifacts.id, [...expected.keys()]),
        isNull(artifacts.deletedAt),
        ne(artifactVersions.blobKey, ""),
        gt(artifactVersions.size, 0),
      ),
    )
    .for("share");
  if (rows.length !== expected.size || rows.some((row) => (expected.get(row.id) ?? row.version) !== row.version))
    throw unavailable();
}
