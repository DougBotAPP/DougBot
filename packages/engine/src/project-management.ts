import { type Database, type Executor, eq, type SQL, schema, sql } from "@dougbot/db";
import { caches } from "./cache";

const { organizationSettings } = schema;

/**
 * Gestão de projetos per workspace (docs/adr/doug-0228-project-management-switch.md): the clients, the board and the
 * client's Portal, on by default and turned off by whoever holds `configure`. This is the one answer to "is it on
 * here"; `portalOf` reads it, so a workspace with it off has no portal for any route, tool or pass. Off deletes nothing.
 */
export const PROJECT_MANAGEMENT_DEFAULT = true;

/** The cache key `updateOrgSettings` drops when the switch changes. */
export const projectManagementCacheKey = (orgId: string) => `${orgId}:project-management`;

/** Whether the workspace has Gestão on (cached per org and dropped on change, so the switch holds at once). */
export async function projectManagementOn(db: Executor, orgId: string): Promise<boolean> {
  return caches.orgs.getOrLoad(projectManagementCacheKey(orgId), async () => {
    const [row] = await db
      .select({ on: organizationSettings.projectManagement })
      .from(organizationSettings)
      .where(eq(organizationSettings.orgId, orgId));
    return row?.on ?? PROJECT_MANAGEMENT_DEFAULT;
  }) as Promise<boolean>;
}

/** `projectManagementOn` inside a query, for a row whose workspace is `orgId` (a column of the query). */
export const projectManagementOnSql = (orgId: unknown): SQL<boolean> =>
  sql<boolean>`not exists (
    select 1 from ${organizationSettings} pm
    where pm.org_id = ${orgId} and pm.project_management = false
  )`;

/** What an agent reads when it calls a tool of Gestão that was turned off after its turn began. */
export const PROJECT_MANAGEMENT_OFF =
  "Gestão de projetos is off in this workspace: there is no board, client or client Portal here. Say so if it matters; an administrator can turn it on in Settings.";

/**
 * After the switch changed: what each run reads about the board is dropped, and turned back on, the clients whose
 * posts were left waiting are told now (a notice that came due while off was skipped).
 */
export async function projectManagementChanged(db: Database, orgId: string, on: boolean): Promise<void> {
  caches.portalInUse.delete(`${orgId}:portal`);
  if (!on) return;
  // Loaded here: the notices build on this module.
  const { queuePortalNoticesFor } = await import("./portal-notices");
  await queuePortalNoticesFor(db, orgId).catch(() => {});
}
