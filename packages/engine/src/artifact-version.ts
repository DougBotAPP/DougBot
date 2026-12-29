import { and, eq, inArray, type schema, sql } from "@dougbot/db";

export type VersionRef = { artifactId: string; version: number };
export const versionKey = (r: VersionRef) => `${r.artifactId.toLowerCase()}@${r.version}`;
export const validVersion = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 2_147_483_647;

/** Match exact pairs from validated UUIDs and PostgreSQL integers. Separate IN lists would also load unrelated revisions. */
export function whereVersions(
  table: typeof schema.artifactVersions | typeof schema.blockStates | typeof schema.videoReviews,
  orgId: string,
  refs: VersionRef[],
) {
  const id = "artifactId" in table ? table.artifactId : table.id;
  const first = refs[0];
  const ids = refs.map((r) => r.artifactId);
  if (first && refs.length < 32768 && refs.every((r) => r.version === first.version))
    return and(eq(table.orgId, orgId), eq(table.version, first.version), inArray(id, [...new Set(ids)]));
  const versions = refs.map((r) => r.version);
  return and(
    eq(table.orgId, orgId),
    sql`(${id},${table.version}) in
              (select * from unnest(${`{${ids.join(",")}}`}::uuid[], ${`{${versions.join(",")}}`}::int[]))`,
  );
}
