import type { Approval, Proposal } from "@dougbot/client";
import type { TeamWeekCard, TeamWeekRow, TeamWeekRowState } from "@dougbot/client/lib/team-week";

/** Pre-indexed live maps/sets for a TeamWeek card so row state and channel/proposal lookups stay O(1). */
export interface TeamWeekLiveIndex<C extends { id: string; name: string } = { id: string; name: string }> {
  readonly channelById: ReadonlyMap<string, C>;
  readonly proposalById: ReadonlyMap<string, Proposal>;
  readonly pendingApprovalIds: ReadonlySet<string> | null;
  readonly waitingIds: ReadonlySet<string> | null;
}

/** Indexes channels, proposals, pending approvals, and waiting inbox items once per live data change. */
export function buildTeamWeekIndex<C extends { id: string; name: string }>(live: {
  channels: readonly C[];
  proposals: readonly Proposal[];
  approvals: readonly Approval[] | undefined;
  waiting?: readonly string[] | undefined;
}): TeamWeekLiveIndex<C> {
  const channelById = new Map<string, C>();
  for (const channel of live.channels) {
    if (!channelById.has(channel.id)) channelById.set(channel.id, channel);
  }
  const proposalById = new Map<string, Proposal>();
  for (const proposal of live.proposals) {
    if (!proposalById.has(proposal.id)) proposalById.set(proposal.id, proposal);
  }
  let pendingApprovalIds: Set<string> | null = null;
  if (live.approvals !== undefined) {
    pendingApprovalIds = new Set<string>();
    for (const approval of live.approvals) {
      if (approval.status === "pending") pendingApprovalIds.add(approval.id);
    }
  }
  const waitingIds = live.waiting !== undefined ? new Set(live.waiting) : null;
  return { channelById, proposalById, pendingApprovalIds, waitingIds };
}

/** Resolves a TeamWeek row's live state in O(1) per id, matching `teamWeekRowState` semantics. */
export function teamWeekRowStateIndexed(
  card: TeamWeekCard,
  row: TeamWeekRow,
  index: TeamWeekLiveIndex,
): TeamWeekRowState {
  if (card.skipped?.[row.id]) return "skipped";
  if (card.done[row.id]) return "done";
  if (row.kind === "waiting") {
    return !index.waitingIds || row.ids.some((id) => index.waitingIds?.has(id)) ? "open" : "done";
  }
  if (row.kind === "approvals") {
    if (!index.pendingApprovalIds) return "open";
    return row.approvalIds.some((id) => index.pendingApprovalIds?.has(id)) ? "open" : "done";
  }
  if ("proposalId" in row) {
    const proposal = index.proposalById.get(row.proposalId);
    if (!proposal || proposal.status === "pending") return proposal?.stale ? "gone" : "open";
    return proposal.status === "accepted" ? "done" : "gone";
  }
  return "open";
}
