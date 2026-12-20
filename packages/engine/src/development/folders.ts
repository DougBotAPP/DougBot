import { and, type Database, type Executor, eq, inArray, isNull, schema } from "@dougbot/db";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors";
import { requirePermission } from "../organizations";
import { cookingConfig } from "./cooking-target";
import { lockCooking, readableRows } from "./teams";

const { cookingFolders: f, issueProjects: p, cookingQueue: q, missions: m } = schema;
const owned = (orgId: string, userId: string) => and(eq(f.orgId, orgId), eq(f.userId, userId));
export const isCatalogFolder = (id?: string | null) => /^(box|new)-[a-f0-9]{32}$/.test(id ?? "");

export async function cookingFolder(
  db: Executor,
  orgId: string,
  userId: string,
  projectId: string,
  projectName: string,
) {
  const [link] = await db
    .select({ id: f.folderId })
    .from(f)
    .where(and(owned(orgId, userId), eq(f.projectId, projectId)));
  if (link) return link.id;
  const legacy = projectName.toLowerCase();
  return isCatalogFolder(legacy) ? "" : legacy;
}

export async function cookingDirectories(db: Executor, orgId: string, userId: string) {
  const config = cookingConfig();
  if (!config || config.orgId !== orgId || config.ownerId !== userId) return { folders: [], bindings: [] };
  const bindings = await db
    .select({ folderId: f.folderId, projectId: f.projectId })
    .from(f)
    .where(owned(orgId, userId));
  const folders = [...config.legacy.map((id) => ({ id, name: id, ready: true })), ...config.catalog];
  return { folders, bindings };
}

type Binding = { projectId: string } & ({ folderId: string } | { create: true });
export async function bindCookingFolder(db: Database, orgId: string, userId: string, input: Binding) {
  await requirePermission(db, userId, orgId, "post");
  const config = cookingConfig();
  if (!config || config.orgId !== orgId || config.ownerId !== userId) throw new ForbiddenError();
  const { projectId } = input;
  const folderId = "create" in input ? `new-${projectId.replaceAll("-", "")}` : input.folderId;
  if (
    !config.legacy.includes(folderId) &&
    (!config.bridge || ("folderId" in input && !config.catalog.some((d) => d.id === folderId)))
  )
    throw new NotFoundError("Unknown folder");
  return db.transaction(async (tx) => {
    await lockCooking(tx, userId, orgId);
    const [project] = await tx
      .select({ name: p.name })
      .from(p)
      .where(and(eq(p.id, projectId), eq(p.orgId, orgId), isNull(p.archivedAt)))
      .for("share");
    if (!project) throw new NotFoundError("Project not found");
    const pending = await tx
      .select({ id: q.missionId, status: m.status, channelId: m.channelId })
      .from(q)
      .innerJoin(m, and(eq(m.id, q.missionId), eq(m.orgId, q.orgId)))
      .where(
        and(
          eq(q.orgId, orgId),
          eq(q.userId, userId),
          eq(q.projectId, projectId),
          inArray(m.status, ["proposed", "active", "paused", "awaiting_close"]),
        ),
      )
      .for("update");
    if (pending.some((row) => row.status !== "proposed") || (await readableRows(tx, userId, orgId, pending)).length)
      throw new ConflictError("Finish or remove queued missions before changing the folder");
    if (isCatalogFolder(folderId)) {
      try {
        const response = await fetch("http://localhost/prepare", {
          unix: `${config.bridge}/broker.sock`,
          method: "POST",
          redirect: "error",
          body: JSON.stringify({ id: folderId, name: project.name }),
          signal: AbortSignal.timeout(15000),
        } as RequestInit);
        if (!response.ok || !cookingConfig()?.repos.includes(folderId)) throw new Error();
      } catch {
        throw new ConflictError("The project runner could not prepare a filtered copy");
      }
    }
    // A hidden proposal stays intact. Detach only its obsolete queue association
    // so restoring the channel cannot put an old folder at the head of this queue.
    if (pending.length)
      await tx.delete(q).where(
        and(
          eq(q.orgId, orgId),
          eq(q.userId, userId),
          eq(q.projectId, projectId),
          inArray(
            q.missionId,
            pending.map((row) => row.id),
          ),
        ),
      );
    await tx
      .insert(f)
      .values({ orgId, userId, projectId, folderId })
      .onConflictDoUpdate({ target: [f.orgId, f.userId, f.projectId], set: { folderId } });
    return { projectId, folderId };
  });
}
