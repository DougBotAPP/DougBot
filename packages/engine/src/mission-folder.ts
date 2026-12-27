import { and, type Executor, eq, schema } from "@dougbot/db";
import { cachesEnabled, hasOrgResource } from "./cache";
import { isAbsoluteMachinePath } from "./machine-access";

const { missions } = schema;

/**
 * The person's own project folder, held for the run of a mission that works in a copy of it
 * (docs/adr/doug-0220-local-folder-and-cli.md): the folder was allowed for the agent, so without this every turn and
 * command of the mission could write there. It goes on each request as `AgentScope.readOnlyFolders`, which the runner
 * keeps out of what the agent may write.
 */
export async function heldFolders(
  db: Executor,
  run: { orgId: string; threadRootId?: string | null },
): Promise<string[]> {
  if (!run.threadRootId) return [];
  if (cachesEnabled() && !("rollback" in db)) {
    const any = await hasOrgResource(run.orgId, "missions", async () => {
      const [row] = await db.select({ id: missions.id }).from(missions).where(eq(missions.orgId, run.orgId)).limit(1);
      return Boolean(row);
    });
    if (!any) return [];
  }
  const [mission] = await db
    .select({ repoDir: missions.repoDir })
    .from(missions)
    .where(and(eq(missions.orgId, run.orgId), eq(missions.threadRootId, run.threadRootId)))
    .limit(1);
  return mission && isAbsoluteMachinePath(mission.repoDir) ? [mission.repoDir] : [];
}

/** `heldFolders` as the part of the request's agent that says it (nothing outside such a mission). */
export async function holdingFolders(db: Executor, run: { orgId: string; threadRootId?: string | null }) {
  const readOnlyFolders = await heldFolders(db, run);
  return readOnlyFolders.length > 0 ? { readOnlyFolders } : {};
}
