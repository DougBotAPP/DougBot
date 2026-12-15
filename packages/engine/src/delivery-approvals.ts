import { and, asc, type Database, eq, gt, inArray, isNull, or, schema, sql } from "@dougbot/db";
import { personOpensArtifact } from "./artifacts";
import { requireChannelAccess } from "./channels";
import { NotFoundError, ValidationError } from "./errors";

const { artifacts, artifactVersions, artifactApprovals, channels, users } = schema;

/*
 * Approved versions of a conversation's deliveries (docs/adr/doug-0195-delivery-kit.md): a person marks the version of
 * a file that is good, several of one file if they like, and "Baixar aprovados" takes exactly those, in the order they
 * were delivered (`approvedKit` in `packages/client/src/lib/delivery-kit.ts` names and orders them). Only uploaded and
 * generated files (`kind = file`): their stored bytes are what leaves, never a rendering of a live file. The stored
 * file is never renamed: the apps name the copy they save.
 */

/** One approval of one version. */
export interface DeliveryApproval {
  version: number;
  approvedAt: string;
  approvedBy: { id: string; name: string } | null;
}

/** An approved version, with what the apps need to name and order it. */
export interface ApprovedDeliveryRow {
  artifactId: string;
  title: string;
  kind: "file";
  version: number;
  latest: number;
  fileName: string | null;
  contentType: string | null;
  size: number;
  madeByAgent: boolean;
  deliveredAt: string;
  approvedAt: string;
  approvedBy: { id: string; name: string };
  note: string | null;
}

/** The most approved versions one conversation's kit lists. */
export const KIT_MAX_FILES = 500;

const iso = (d: Date | string) => (d instanceof Date ? d : new Date(d)).toISOString();

/** The file, readable by this person and of a kind whose versions can be approved; else not found. */
async function approvableFile(db: Database, userId: string, orgId: string, artifactId: string) {
  if (!(await personOpensArtifact(db, userId, orgId, artifactId))) throw new NotFoundError("Artifact not found");
  const [row] = await db
    .select({ kind: artifacts.kind, deletedAt: artifacts.deletedAt })
    .from(artifacts)
    .where(and(eq(artifacts.id, artifactId), eq(artifacts.orgId, orgId)));
  if (!row || row.deletedAt) throw new NotFoundError("Artifact not found");
  if (row.kind !== "file") throw new ValidationError("Only files' versions can be approved");
}

/** The approved versions of one file, oldest version first. */
export async function deliveryApprovals(
  db: Database,
  userId: string,
  orgId: string,
  artifactId: string,
): Promise<DeliveryApproval[]> {
  await approvableFile(db, userId, orgId, artifactId);
  const rows = await db
    .select({
      version: artifactApprovals.version,
      approvedAt: artifactApprovals.approvedAt,
      userId: users.id,
      name: users.name,
    })
    .from(artifactApprovals)
    .leftJoin(users, eq(users.id, artifactApprovals.approvedByUserId))
    .where(and(eq(artifactApprovals.orgId, orgId), eq(artifactApprovals.artifactId, artifactId)))
    .orderBy(asc(artifactApprovals.version));
  return rows.map((r) => ({
    version: r.version,
    approvedAt: iso(r.approvedAt),
    approvedBy: r.userId ? { id: r.userId, name: r.name ?? "" } : null,
  }));
}

/** Approve one version (again is a no-op: the first approval stands). */
export async function approveDelivery(
  db: Database,
  userId: string,
  orgId: string,
  artifactId: string,
  version: number,
): Promise<DeliveryApproval[]> {
  if (!Number.isSafeInteger(version) || version < 1) throw new ValidationError("version is not valid");
  await approvableFile(db, userId, orgId, artifactId);
  const [exists] = await db
    .select({ version: artifactVersions.version })
    .from(artifactVersions)
    .where(
      and(
        eq(artifactVersions.orgId, orgId),
        eq(artifactVersions.artifactId, artifactId),
        eq(artifactVersions.version, version),
      ),
    );
  if (!exists) throw new NotFoundError("Version not found");
  await db
    .insert(artifactApprovals)
    .values({ orgId, artifactId, version, approvedByUserId: userId })
    .onConflictDoNothing();
  return deliveryApprovals(db, userId, orgId, artifactId);
}

/** Take an approval back. */
export async function unapproveDelivery(
  db: Database,
  userId: string,
  orgId: string,
  artifactId: string,
  version: number,
): Promise<DeliveryApproval[]> {
  if (!Number.isSafeInteger(version) || version < 1) throw new ValidationError("version is not valid");
  await approvableFile(db, userId, orgId, artifactId);
  await db
    .delete(artifactApprovals)
    .where(
      and(
        eq(artifactApprovals.orgId, orgId),
        eq(artifactApprovals.artifactId, artifactId),
        eq(artifactApprovals.version, version),
      ),
    );
  return deliveryApprovals(db, userId, orgId, artifactId);
}

/**
 * A conversation's approved versions, for its kit: only someone who reads the conversation, only files that live in
 * it (not in the trash, no draft past its time), only approved versions, in the order they were delivered. The
 * conversation's name comes along for the kit's folder (null for a direct message, whose apps say "Entregas").
 */
export async function approvedDeliveries(
  db: Database,
  userId: string,
  orgId: string,
  channelId: string,
): Promise<{ conversation: string | null; items: ApprovedDeliveryRow[] }> {
  await requireChannelAccess(db, userId, orgId, channelId);
  const [channel] = await db
    .select({ name: channels.name, displayName: channels.displayName, kind: channels.kind })
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.orgId, orgId)));
  const conversation =
    channel && channel.kind !== "dm" ? (channel.displayName?.trim() || channel.name || "").trim() || null : null;
  const rows = await db
    .select({
      artifactId: artifacts.id,
      title: artifacts.title,
      version: artifactVersions.version,
      fileName: artifactVersions.fileName,
      contentType: artifactVersions.contentType,
      size: artifactVersions.size,
      authorType: artifactVersions.authorType,
      note: artifactVersions.note,
      deliveredAt: artifactVersions.createdAt,
      approvedAt: artifactApprovals.approvedAt,
      approverId: users.id,
      approverName: users.name,
    })
    .from(artifactApprovals)
    .innerJoin(artifacts, eq(artifacts.id, artifactApprovals.artifactId))
    .innerJoin(
      artifactVersions,
      and(
        eq(artifactVersions.artifactId, artifactApprovals.artifactId),
        eq(artifactVersions.version, artifactApprovals.version),
      ),
    )
    .leftJoin(users, eq(users.id, artifactApprovals.approvedByUserId))
    .where(
      and(
        eq(artifactApprovals.orgId, orgId),
        eq(artifacts.orgId, orgId),
        eq(artifacts.channelId, channelId),
        eq(artifacts.kind, "file"),
        isNull(artifacts.deletedAt),
        or(isNull(artifacts.expiresAt), gt(artifacts.expiresAt, sql`now()`)),
      ),
    )
    .orderBy(asc(artifactVersions.createdAt), asc(artifacts.id), asc(artifactVersions.version))
    .limit(KIT_MAX_FILES);
  const ids = [...new Set(rows.map((r) => r.artifactId))];
  const latest = new Map<string, number>();
  if (ids.length > 0) {
    const counts = await db
      .select({ id: artifactVersions.artifactId, latest: sql<number>`max(${artifactVersions.version})::int` })
      .from(artifactVersions)
      .where(and(eq(artifactVersions.orgId, orgId), inArray(artifactVersions.artifactId, ids)))
      .groupBy(artifactVersions.artifactId);
    for (const c of counts) latest.set(c.id, Number(c.latest));
  }
  return {
    conversation,
    items: rows.map((r) => ({
      artifactId: r.artifactId,
      title: r.title,
      kind: "file" as const,
      version: r.version,
      latest: latest.get(r.artifactId) ?? r.version,
      fileName: r.fileName,
      contentType: r.contentType,
      size: r.size,
      madeByAgent: r.authorType === "agent",
      deliveredAt: iso(r.deliveredAt),
      approvedAt: iso(r.approvedAt),
      approvedBy: { id: r.approverId ?? "", name: r.approverName ?? "" },
      note: r.note,
    })),
  };
}
