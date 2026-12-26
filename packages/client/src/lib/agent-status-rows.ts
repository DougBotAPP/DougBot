import type { AgentStatus } from "../api/types";

/** The most agent ids `GET …/agent-status?agentIds=` answers at once (mirrored on the server). */
export const MAX_AGENT_STATUS_IDS = 50;

/**
 * The team's statuses with the rows read for `asked` written in (docs/adr/doug-0238-channel-activity-delta.md): an
 * asked agent with no row left the team. An answer with rows nobody asked for is a whole list (an older server, which
 * reads every agent whatever it is asked): it replaces the list.
 */
export function withAgentRows(
  list: readonly AgentStatus[],
  asked: ReadonlySet<string>,
  rows: readonly AgentStatus[],
): AgentStatus[] {
  if (rows.some((r) => !asked.has(r.agentId))) return rows.slice();
  const read = new Map(rows.map((r) => [r.agentId, r]));
  const out: AgentStatus[] = [];
  for (const s of list) {
    if (!asked.has(s.agentId)) out.push(s);
    else {
      const row = read.get(s.agentId);
      if (row) out.push(row);
      read.delete(s.agentId);
    }
  }
  // An agent the list didn't have yet (made a moment ago).
  for (const row of read.values()) out.push(row);
  return out;
}
