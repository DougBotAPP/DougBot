import type { ApprovalPortal, ApprovalPortals, PortalProvider } from "@dougbot/adapters";
import { and, asc, type Database, eq, inArray, schema, sql } from "@dougbot/db";
import { withoutFinance } from "./approval-portal-private";
import { projectManagementOn, projectManagementOnSql } from "./project-management";

const { instancePortalBridge, issues, organizationSettings, organizations, portalCards, portalClients } = schema;

/** Portals whose `inUse()` already enforces `projectManagementOnSql`, so `portalsToStep` skips N per-org lookups. */
const inUseFiltersProjectManagement = new WeakSet<ApprovalPortals>();

const perWorkspace = (source: PortalProvider): source is ApprovalPortals => "forOrg" in source;

/**
 * The workspace a single portal belongs to: the one that already has the portal's tasks, else the installation's
 * first. Its clients, cards and posts are that one operation's, so no other workspace ever reads them.
 */
export async function portalWorkspace(db: Database): Promise<string | null> {
  const [has] = await db
    .select({ orgId: issues.orgId })
    .from(issues)
    .where(sql`${issues.source}->>'type' = 'portal'`)
    .orderBy(asc(issues.createdAt))
    .limit(1);
  if (has) return has.orgId;
  const [first] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .orderBy(asc(organizations.createdAt))
    .limit(1);
  return first?.id ?? null;
}

/**
 * The workspace the installation's bridge belongs to. Written down the first time it is asked: every other workspace
 * makes tasks from its own portal from then on, so reading it from them again could name another business.
 */
export async function bridgeWorkspace(db: Database): Promise<string | null> {
  const known = bridges.get(db);
  if (known) return known;
  const read = async () =>
    (
      await db
        .select({ orgId: instancePortalBridge.workspaceId })
        .from(instancePortalBridge)
        .where(eq(instancePortalBridge.id, 1))
    )[0]?.orgId ?? null;
  let orgId = await read();
  if (!orgId) {
    const owner = await portalWorkspace(db);
    if (!owner) return null;
    await db.insert(instancePortalBridge).values({ id: 1, workspaceId: owner }).onConflictDoNothing();
    orgId = await read();
  }
  if (orgId) bridges.set(db, orgId);
  return orgId;
}
const bridges = new WeakMap<Database, string>();

/**
 * Every workspace's portal (docs/adr/doug-0214-every-workspace-has-gestao.md): the bridge for the one workspace it
 * belongs to, and the portal in this server's own database for each of the others.
 */
export function createWorkspacePortals(deps: {
  db: Database;
  bridge?: ApprovalPortal | null;
  /** The workspace's own portal, in this server's database (`createEmbeddedApprovalPortal`). */
  own: (orgId: string) => ApprovalPortal;
}): ApprovalPortals {
  const { db, bridge } = deps;
  const bridgedTo = async () => (bridge ? await bridgeWorkspace(db) : null);
  const bridged = async (orgId: string) => (await bridgedTo()) === orgId;
  const portals: ApprovalPortals = {
    forOrg: async (orgId) => (bridge && (await bridged(orgId)) ? bridge : deps.own(orgId)),
    embedded: async (orgId) => !(await bridged(orgId)),
    // A workspace that made no client, card or task (or whose Gestão is off) has nothing to put in step: the pass
    // would read its board for nothing, every twenty seconds. A bridge's clients aren't in this database to be asked,
    // so it is always read while Gestão is on.
    inUse: async () => {
      const holder = await bridgedTo();
      const rows = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(
          and(
            projectManagementOnSql(organizations.id),
            sql`(exists (select 1 from ${portalClients} where ${portalClients.orgId} = ${organizations.id})
              or exists (select 1 from ${portalCards} where ${portalCards.orgId} = ${organizations.id})
              or exists (select 1 from ${issues} where ${issues.orgId} = ${organizations.id} and ${issues.source}->>'type' = 'portal')
              or ${organizations.id} = ${holder})`,
          ),
        )
        .orderBy(asc(organizations.createdAt));
      return rows.map((row) => row.id);
    },
  };
  inUseFiltersProjectManagement.add(portals);
  return portals;
}

/**
 * The workspace's portal; null: it has none, or its Gestão is off (docs/adr/doug-0228-project-management-switch.md). A
 * module's single portal is `portalWorkspace`'s alone, and the bridge stays its workspace's while that one is off.
 */
export async function portalOf(
  db: Database,
  source: PortalProvider | null | undefined,
  orgId: string,
): Promise<ApprovalPortal | null> {
  if (!source || !(await projectManagementOn(db, orgId))) return null;
  if (perWorkspace(source)) return source.forOrg(orgId);
  return (await portalWorkspace(db)) === orgId ? source : null;
}

/** The workspaces whose cards and tasks the worker's pass puts in step, each with its portal. */
export async function portalsToStep(
  db: Database,
  source: PortalProvider,
): Promise<{ orgId: string; portal: ApprovalPortal }[]> {
  if (!perWorkspace(source)) {
    const orgId = await portalWorkspace(db);
    if (!orgId) return [];
    const portal = await portalOf(db, source, orgId);
    return portal ? [{ orgId, portal }] : [];
  }
  let orgIds = await source.inUse();
  if (orgIds.length === 0) return [];
  if (!inUseFiltersProjectManagement.has(source)) {
    const off = await db
      .select({ orgId: organizationSettings.orgId })
      .from(organizationSettings)
      .where(and(inArray(organizationSettings.orgId, orgIds), eq(organizationSettings.projectManagement, false)));
    if (off.length > 0) {
      const offSet = new Set(off.map((r) => r.orgId));
      orgIds = orgIds.filter((id) => !offSet.has(id));
    }
  }
  const found: { orgId: string; portal: ApprovalPortal }[] = [];
  for (const orgId of orgIds) {
    const portal = await source.forOrg(orgId);
    if (portal) found.push({ orgId, portal });
  }
  return found;
}

/** `withoutFinance` (ADR 9001 §21) over every workspace's portal: what agents and their tools read. */
export function portalsWithoutFinance(source: PortalProvider): PortalProvider {
  if (!perWorkspace(source)) return withoutFinance(source);
  const wrapped: ApprovalPortals = {
    forOrg: async (orgId) => {
      const portal = await source.forOrg(orgId);
      return portal && withoutFinance(portal);
    },
    embedded: (orgId) => source.embedded(orgId),
    inUse: () => source.inUse(),
  };
  if (inUseFiltersProjectManagement.has(source)) inUseFiltersProjectManagement.add(wrapped);
  return wrapped;
}

/**
 * Whether the workspace's portal is this server's own, with its clients and their links; false while its Gestão is off. `single` answers for a
 * module's one portal (`Adapters.approvalPortalEmbedded`).
 */
export async function portalEmbeddedOf(
  db: Database,
  source: PortalProvider | null | undefined,
  orgId: string,
  single = false,
): Promise<boolean> {
  if (!source || !(await projectManagementOn(db, orgId))) return false;
  if (perWorkspace(source)) return source.embedded(orgId);
  return single && (await portalWorkspace(db)) === orgId;
}
