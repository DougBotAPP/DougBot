import type { ApprovalPortal, ApprovalPortals, PortalProvider } from "@dougbot/adapters";
import { asc, type Database, eq, schema, sql } from "@dougbot/db";
import { withoutFinance } from "./approval-portal-private";
import { PROJECT_MANAGEMENT_DEFAULT, projectManagementOn } from "./project-management";

const { instancePortalBridge, issues, organizations, portalCards, portalClients } = schema;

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
  return {
    forOrg: async (orgId) => (bridge && (await bridged(orgId)) ? bridge : deps.own(orgId)),
    embedded: async (orgId) => !(await bridged(orgId)),
    embeddedByOrg: async (orgIds) => {
      const holder = await bridgedTo();
      return new Map(orgIds.map((id) => [id, id !== holder]));
    },
    // A workspace that made no client, card or task has nothing to put in step: the pass would read its board for
    // nothing, every twenty seconds. A bridge's clients aren't in this database to be asked, so it is always read.
    inUse: async () => {
      const holder = await bridgedTo();
      const rows = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(
          sql`exists (select 1 from ${portalClients} where ${portalClients.orgId} = ${organizations.id})
            or exists (select 1 from ${portalCards} where ${portalCards.orgId} = ${organizations.id})
            or exists (select 1 from ${issues} where ${issues.orgId} = ${organizations.id} and ${issues.source}->>'type' = 'portal')
            or ${organizations.id} = ${holder}`,
        )
        .orderBy(asc(organizations.createdAt));
      return rows.map((row) => row.id);
    },
  };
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

/**
 * Portal badges for GET /me. The membership query already read the switch. An entry means the
 * workspace has a portal, its value says whether it is embedded. Access still goes through portalOf.
 */
export async function membershipPortals(
  db: Database,
  source: PortalProvider | null | undefined,
  memberships: readonly { orgId: string; projectManagement?: boolean }[],
  singleEmbedded = false,
) {
  const found = new Map<string, boolean>();
  if (!source) return found;
  const enabled = memberships.filter((m) => m.projectManagement ?? PROJECT_MANAGEMENT_DEFAULT);
  if (!enabled.length) return found;
  if (!perWorkspace(source)) {
    const owner = await portalWorkspace(db);
    if (owner && enabled.some((m) => m.orgId === owner)) found.set(owner, singleEmbedded);
    return found;
  }
  if (source.embeddedByOrg) return source.embeddedByOrg(enabled.map((m) => m.orgId));
  await Promise.all(
    enabled.map(async ({ orgId }) => {
      if (await source.forOrg(orgId)) found.set(orgId, await source.embedded(orgId));
    }),
  );
  return found;
}

/** The workspaces whose cards and tasks the worker's pass puts in step, each with its portal. */
export async function portalsToStep(
  db: Database,
  source: PortalProvider,
): Promise<{ orgId: string; portal: ApprovalPortal }[]> {
  const orgIds = perWorkspace(source) ? await source.inUse() : [await portalWorkspace(db)];
  const found: { orgId: string; portal: ApprovalPortal }[] = [];
  for (const orgId of orgIds) {
    const portal = orgId ? await portalOf(db, source, orgId) : null;
    if (orgId && portal) found.push({ orgId, portal });
  }
  return found;
}

/** `withoutFinance` (ADR 9001 §21) over every workspace's portal: what agents and their tools read. */
export function portalsWithoutFinance(source: PortalProvider): PortalProvider {
  if (!perWorkspace(source)) return withoutFinance(source);
  return {
    forOrg: async (orgId) => {
      const portal = await source.forOrg(orgId);
      return portal && withoutFinance(portal);
    },
    embedded: (orgId) => source.embedded(orgId),
    inUse: () => source.inUse(),
  };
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
