import { and, type Executor, eq, inArray, isNull, ne, or, schema, sql } from "@dougbot/db";
import { deletedHandle, requireAgentManager } from "./agents";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { invalidateOrg } from "./cache";
import { stopOrgWork } from "./cancel";
import { demoteChannelAgentPolicies } from "./channel-policies";
import { NotFoundError } from "./errors";
import { publishAgentsChanged, publishChannelsChanged, publishOrgEvent } from "./events";
import { unassignGone } from "./issues";
import { announceReleasedAccounts, releaseAgentLogin } from "./machine-accounts";
import { publishMachineAgentsChanged } from "./machines";
import { concludeMission, type MissionDeps, OPEN_MISSION_STATUSES } from "./missions";
import { resolveNotifications } from "./notifications";
import { recordOperatorEvent } from "./operator-events";
import { refuseRightHand } from "./right-hand";
import { deleteAgentRoutines, type RoutineDeps } from "./routines";
import { removeAgentSecrets } from "./secrets";

const {
  agentBudgetPeriods,
  agentRepositories,
  agentScopes,
  agentSkills,
  agents,
  approvalRules,
  approvals,
  browserHandoffs,
  budgetReservations,
  channelMembers,
  channels,
  contextItems,
  contextProposals,
  dbAgentPolicies,
  mailAgentPolicies,
  missions,
  notifications,
  outcomes,
  searchDocuments,
  usageCapHolds,
} = schema;

export type AgentDeletionDeps = MissionDeps & Pick<RoutineDeps, "pubsub" | "mail">;

/**
 * Deletes an agent for good (ADR 0082): who manages it (`requireAgentManager`, ADR 0085 addendum of 2026-11-17),
 * archived or not. It is archived first, so nothing new starts while its missions close, its routines go and its work
 * stops; then, in one transaction, what it had goes and its row stays as a tombstone (name, role and look; its handle
 * freed) for its messages, runs, usage and audit.
 */
export async function deleteAgent(deps: AgentDeletionDeps, actorId: string, orgId: string, agentId: string) {
  await requireAgentManager(deps.db, actorId, orgId, agentId);
  await refuseRightHand(deps.db, orgId, agentId, "deleted");
  await eraseAgent(deps, actorId, orgId, agentId);
}

/**
 * `deleteAgent` without its checks, for a caller that made its own (a workspace's reset, which takes the right hand
 * too: its tombstone stops being the right hand, so a new one can be made). `replace` makes what takes its place in
 * the tombstone's own transaction: the agent is then never archived first, so a failure before leaves it in use, and
 * its work is stopped once more after, for what started meanwhile.
 */
export async function eraseAgent(
  deps: AgentDeletionDeps,
  actorId: string,
  orgId: string,
  agentId: string,
  replace?: (tx: Executor) => Promise<unknown>,
) {
  const { db } = deps;
  const it = and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt));
  const [agent] = replace
    ? await db.select({ name: agents.name, handle: agents.handle }).from(agents).where(it)
    : await db
        .update(agents)
        .set({ archivedAt: sql`coalesce(${agents.archivedAt}, now())` })
        .where(it)
        .returning({ name: agents.name, handle: agents.handle });
  if (!agent) throw new NotFoundError("Agent not found");
  invalidateOrg(orgId);
  // Archived here or before, it is on no task from now on (ADR 0188).
  await unassignGone({ db, pubsub: deps.pubsub }, orgId, { type: "agent", id: agentId }).catch(() => null);
  // Fail-closed: channels designating this agent as browser or lead demote atomically (doug-0097 §2, §4).
  await demoteChannelAgentPolicies(db, orgId, agentId).catch(() => null);

  const open = await db
    .select()
    .from(missions)
    .where(
      and(eq(missions.orgId, orgId), eq(missions.agentId, agentId), inArray(missions.status, OPEN_MISSION_STATUSES)),
    );
  for (const mission of open) {
    await concludeMission(deps, mission, actorId, true, { outcome: "canceled" }).catch(() => null);
  }
  await deleteAgentRoutines(deps, actorId, orgId, agentId);
  const stopWork = () =>
    stopOrgWork({ db, pubsub: deps.pubsub, hub: deps.hub ?? undefined }, orgId, "agent_archived", "deleted", agentId);
  await stopWork();
  // Before the tombstone: the runner finds a secret's file by the agent's handle.
  await removeAgentSecrets({ db, machines: deps.hub ? { hub: deps.hub } : null }, actorId, orgId, agentId);

  const now = new Date();
  const { released, dms } = await db.transaction(async (tx) => {
    const released = await releaseAgentLogin(tx, orgId, agentId);
    // Only its name, role and look stay: every other setting goes back to its default.
    const [gone] = await tx
      .update(agents)
      .set({
        // Undo may have cleared the initial archive while the agent's work was being stopped.
        archivedAt: sql`coalesce(${agents.archivedAt}, now())`,
        deletedAt: now,
        builtin: null,
        handle: deletedHandle(agentId),
        previousHandles: [],
        instructions: "",
        model: "",
        credentialId: null,
        ownerUserId: null,
        monthlyBudgetNanoUsd: null,
        audienceMode: "everyone",
        audienceUserIds: [],
        audienceRoleIds: [],
        editorUserIds: [],
        editorRoleIds: [],
        machineId: null,
        missionCommandApproval: null,
        brain: "model",
        brainModel: null,
        brainAccountId: null,
        brainAccountLentBy: null,
        brainExtraUsage: false,
        brainEffort: null,
        brainSpeed: "standard",
        browserAllowedDomains: null,
        browserMachineId: null,
        operatorHoldAt: null,
        operatorHoldReason: null,
        updatedAt: now,
      })
      .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)))
      .returning({ id: agents.id });
    if (!gone) throw new NotFoundError("Agent not found");
    const memory = tx
      .select({ id: contextItems.id })
      .from(contextItems)
      .where(and(eq(contextItems.orgId, orgId), eq(contextItems.agentId, agentId)));
    await tx
      .delete(searchDocuments)
      .where(and(eq(searchDocuments.kind, "context_item"), inArray(searchDocuments.sourceId, memory)));
    // A decided card's rows stay: the card that deleted it (or changed it before) still reads how it ended.
    await tx
      .delete(contextProposals)
      .where(
        and(
          eq(contextProposals.orgId, orgId),
          eq(contextProposals.agentId, agentId),
          or(ne(contextProposals.target, "agent_settings"), eq(contextProposals.status, "pending")),
        ),
      );
    for (const table of [
      contextItems,
      outcomes,
      agentSkills,
      agentScopes,
      approvalRules,
      agentRepositories,
      mailAgentPolicies,
      dbAgentPolicies,
      agentBudgetPeriods,
      budgetReservations,
      usageCapHolds,
    ]) {
      await tx.delete(table).where(and(eq(table.orgId, orgId), eq(table.agentId, agentId)));
    }
    // Uses `channel_members_agent_id_index` and returns the agent's channel IDs so DM archiving uses PK lookup instead
    // of a leading-wildcard `dm_key LIKE '%a:...%'` scan over `channels`.
    const memberChannelIds = (
      await tx
        .delete(channelMembers)
        .where(and(eq(channelMembers.orgId, orgId), eq(channelMembers.agentId, agentId)))
        .returning({ channelId: channelMembers.channelId })
    ).map((row) => row.channelId);
    await tx
      .update(approvals)
      .set({ status: "canceled", decidedAt: now })
      .where(and(eq(approvals.orgId, orgId), eq(approvals.agentId, agentId), eq(approvals.status, "pending")));
    await tx
      .update(browserHandoffs)
      .set({ status: "cancelled", resolvedAt: now })
      .where(and(eq(browserHandoffs.agentId, agentId), inArray(browserHandoffs.status, ["pending", "active"])));
    const dms =
      memberChannelIds.length > 0
        ? await tx
            .update(channels)
            .set({ archivedAt: now })
            .where(
              and(
                eq(channels.orgId, orgId),
                eq(channels.kind, "dm"),
                isNull(channels.archivedAt),
                inArray(channels.id, memberChannelIds),
              ),
            )
            .returning({ id: channels.id })
        : [];
    await recordAudit(tx, {
      orgId,
      ...actingFor(actorId),
      action: "agent.deleted",
      target: { type: "agent", id: agentId },
      details: { name: agent.name, handle: agent.handle },
    });
    await recordOperatorEvent(tx, { type: "agent.deleted", orgId, userId: actorId, data: { agentId } });
    await replace?.(tx);
    return { released, dms };
  });
  invalidateOrg(orgId);
  if (replace) await stopWork();
  // What it waited on people for (approvals, questions, handoffs, secrets) leaves their inboxes, as a closed source
  // does.
  const waiting = await db
    .selectDistinct({ groupKey: notifications.groupKey })
    .from(notifications)
    .where(
      and(
        eq(notifications.orgId, orgId),
        isNull(notifications.doneAt),
        eq(notifications.waiting, true),
        inArray(notifications.kind, ["approval", "agent_question", "browser_handoff", "secret_request"]),
        sql`${notifications.actors} @> ${JSON.stringify([{ type: "agent", id: agentId }])}::jsonb`,
      ),
    );
  for (const { groupKey } of waiting) await resolveNotifications(deps, orgId, { groupKey });
  await announceReleasedAccounts(deps, released, { wakeWaits: false });
  for (const dm of dms) await publishOrgEvent(deps.pubsub, { type: "channel.archived", orgId, channelId: dm.id });
  await publishAgentsChanged(deps.pubsub, orgId);
  await publishChannelsChanged(deps.pubsub, orgId);
  // Its computer lists its agents again without it: the runner stops its desktop and takes back lent folders.
  await publishMachineAgentsChanged(deps.pubsub, orgId);
}
