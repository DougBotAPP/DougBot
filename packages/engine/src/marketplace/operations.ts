import { holdEvents, type PubSub } from "@dougbot/adapters";
import { and, type Database, eq, inArray, isNull, schema, sql } from "@dougbot/db";
import { recordAudit } from "../audit";
import { invalidateOrg } from "../cache";
import { insertContextItem } from "../context/items";
import { NotFoundError, ValidationError } from "../errors";
import { requirePermission } from "../organizations";
import { personLocale } from "../requester";
import { createRoutine } from "../routines";
import { mySidebarView, SIDEBAR_FOLDER_LIMIT, setMySidebarView } from "../sidebar-items";
import { type BuiltinOperationEntry, catalogForLocale } from "./catalog";
import { importMarketplaceBot, type MarketplaceDeps } from "./service";

/**
 * Installing an operation (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-07): every member bot is
 * imported as itself (so it keeps its curated stamp and its updates), named and handled after the project
 * (`PKMS Gerente`, `@pkms-gerente`), the others reporting to the lead. Each member gets the team's playbook pinned in
 * its memory with the real handles, its routines (paused unless the person asked to start now, and paused anyway
 * when the workspace's routine cap is reached), and the person gets a sidebar category with the project's agents.
 */

export const OPERATION_PROJECT_MAX = 40;
/**
 * The project's part of a handle: what leaves room for `-<key>` under the 32 of a handle. The longest key is 12
 * letters. If the handle is taken, `freeHandle` shortens the base for its numeric suffix.
 */
export const PROJECT_SLUG_MAX = 19;

export interface InstallOperationInput {
  /** The project's name, as people say it ("Pokemon Survivors"). */
  project: string;
  /** Start the routines now; otherwise they wait paused for the person to turn them on. */
  startNow?: boolean;
  locale?: string | null;
}

export interface InstallOperationResult {
  project: string;
  agents: { id: string; name: string; handle: string; key: string; lead: boolean }[];
  routineIds: string[];
  /** Routines left paused though the person asked to start now (the workspace's cap). */
  pausedRoutines: number;
  /** The sidebar category made for the person, or null when they already have the most categories. */
  folderId: string | null;
  connectors: string[];
}

/** `Pokémon Survivors` → `pokemon-survivors`, cut at a word where it can, never empty. */
export function projectSlug(project: string) {
  const plain = project
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (plain.length <= PROJECT_SLUG_MAX) return plain || "proj";
  const cut = plain.slice(0, PROJECT_SLUG_MAX);
  const atWord = cut.lastIndexOf("-");
  return (atWord >= 4 ? cut.slice(0, atWord) : cut).replace(/-+$/, "");
}

/** The playbook with the project and the real handles in place. */
export function operationPlaybook(
  op: BuiltinOperationEntry,
  project: string,
  members: { handle: string; title: string; role: string; lead: boolean }[],
) {
  const roster = members.map((m) => `- @${m.handle} · ${m.title}: ${m.role}`).join("\n");
  return op.playbook.replaceAll("{roster}", () => roster).replaceAll("{project}", () => project);
}

export async function installMarketplaceOperation(
  deps: MarketplaceDeps & { pubsub: PubSub },
  actorId: string,
  orgId: string,
  itemId: string,
  input: InstallOperationInput,
): Promise<InstallOperationResult> {
  const { db } = deps;
  await requirePermission(db, actorId, orgId, "create_agents");
  const locale = await personLocale(db, actorId, input.locale);
  const catalog = catalogForLocale(locale);
  const op = catalog.operations.find((o) => o.id === itemId);
  if (!op) throw new NotFoundError("Marketplace operation not found");
  const project = input.project.trim().replace(/\s+/g, " ").slice(0, OPERATION_PROJECT_MAX);
  if (!project) throw new ValidationError("Name the project", "marketplace.project_required");
  const events = holdEvents(deps.pubsub);
  const result = await db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    // Serialize the shared handle and skill namespaces and the installer's sidebar update (doug-0245).
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`marketplace-operation:${orgId}`}))`);
    if (op.guide) {
      const { agents } = schema;
      const [lead] = await tx
        .select({ stamp: agents.marketplaceSource })
        .from(agents)
        .where(
          and(
            eq(agents.orgId, orgId),
            isNull(agents.deletedAt),
            isNull(agents.archivedAt),
            sql`${agents.marketplaceSource}->>'installedByUserId' = ${actorId}`,
            sql`${agents.marketplaceSource}->'operation'->>'itemId' = ${itemId}`,
            sql`${agents.marketplaceSource}->'operation'->>'project' = ${project}`,
          ),
        )
        .limit(1);
      const receipt = lead?.stamp?.operation;
      if (receipt)
        return {
          project,
          agents: receipt.agents,
          routineIds: receipt.routineIds,
          folderId: receipt.folderId,
          pausedRoutines: 0,
          connectors: op.connectors,
        };
    }
    const installed = await installTeam(
      { ...deps, db: tx, pubsub: events.pubsub },
      actorId,
      orgId,
      op,
      project,
      catalog.locale,
      !op.guide && input.startNow === true,
    );
    if (op.guide) {
      const lead = installed.agents.find((a) => a.lead);
      if (!lead) throw new Error("Missing operation lead");
      const receipt = {
        itemId,
        project,
        agents: installed.agents,
        routineIds: installed.routineIds,
        folderId: installed.folderId,
      };
      await tx
        .update(schema.agents)
        .set({
          marketplaceSource: sql`jsonb_set(${schema.agents.marketplaceSource}, '{operation}', ${JSON.stringify(receipt)}::jsonb)`,
        })
        .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.id, lead.id)));
    }
    return installed;
  });
  invalidateOrg(orgId);
  await events.flush();
  return result;
}

async function installTeam(
  deps: MarketplaceDeps & { pubsub: PubSub },
  actorId: string,
  orgId: string,
  op: BuiltinOperationEntry,
  project: string,
  locale: string,
  startNow: boolean,
): Promise<InstallOperationResult> {
  const { db } = deps;
  const slug = projectSlug(project);

  const made: InstallOperationResult["agents"] = [];
  const roles = new Map<string, string>();
  for (const member of op.members) {
    const res = await importMarketplaceBot(deps, actorId, orgId, member.botId, {
      name: `${project} ${member.title}`,
      handle: `${slug}-${member.key}`,
      locale,
    });
    made.push({
      id: res.agent.id,
      name: res.agent.name,
      handle: res.agent.handle,
      key: member.key,
      lead: member.lead,
    });
    roles.set(res.agent.id, res.agent.role);
  }
  const lead = made.find((a) => a.lead) ?? made[0];
  const others = made.filter((a) => a.id !== lead?.id).map((a) => a.id);
  if (lead && others.length > 0)
    await db
      .update(schema.agents)
      .set({ reportsToAgentId: lead.id })
      .where(and(eq(schema.agents.orgId, orgId), inArray(schema.agents.id, others)));

  const playbook = operationPlaybook(
    op,
    project,
    made.map((a) => ({
      handle: a.handle,
      title: op.members.find((m) => m.key === a.key)?.title ?? a.name,
      role: roles.get(a.id) ?? "",
      lead: a.lead,
    })),
  );
  const at = new Date().toISOString();
  await db.transaction(async (tx) => {
    for (const a of made)
      await insertContextItem(tx, {
        orgId,
        kind: "fact",
        scopeType: "agent",
        scopeId: a.id,
        agentId: a.id,
        subject: `${op.name}: ${project}`,
        title: `${op.name}: ${project}`,
        content: playbook,
        pinned: true,
        trust: "high",
        evidence: [{ type: "app", ref: op.id, at }],
        confidence: 0.95,
        createdByKind: "job",
        createdById: actorId,
      });
  });

  const routineIds: string[] = [];
  let pausedRoutines = 0;
  for (const a of made) {
    const member = op.members.find((m) => m.key === a.key);
    for (const r of member?.routines ?? []) {
      const routine = {
        name: r.name,
        agentId: a.id,
        prompt: r.prompt.replaceAll("{project}", () => project),
        target: { type: "dm" as const },
        trigger: { type: "schedule" as const, phrase: r.cron },
      };
      let row: { id: string } | null = null;
      if (startNow) {
        // The routine cap is the workspace's: past it, this one waits paused like the default.
        row = await createRoutine(deps, actorId, orgId, { ...routine, paused: false }).catch((error) => {
          if (error instanceof ValidationError && error.code === "routine.too_many") return null;
          throw error;
        });
        if (!row) pausedRoutines += 1;
      }
      row ??= await createRoutine(deps, actorId, orgId, { ...routine, paused: true });
      routineIds.push(row.id);
    }
  }

  const view = await mySidebarView(db, orgId, actorId);
  let folderId: string | null = null;
  if (view.folders.length < SIDEBAR_FOLDER_LIMIT) {
    folderId = `op-${crypto.randomUUID().slice(0, 8)}`;
    await setMySidebarView(db, orgId, actorId, {
      ...view,
      folders: [...view.folders, { id: folderId, name: project, items: made.map((a) => `a:${a.id}`) }],
    });
  }

  await recordAudit(db, {
    orgId,
    actor: { type: "person", id: actorId },
    action: "marketplace.operation_installed",
    target: { type: "agent", id: lead?.id ?? "" },
    details: { itemId: op.id, agents: made.length, routines: routineIds.length, startNow },
  });

  return { project, agents: made, routineIds, pausedRoutines, folderId, connectors: op.connectors };
}
