import { useMemo } from "react";
import type { WorkItem } from "../agents/logic";
import { type ConversationRow, opensAt } from "./logic";
import { type AgentRowState, agentRowState } from "./now";
import type { WaitingItem } from "./waiting";

/**
 * What each agent DM says instead of its last message (it waits on you, waits for its offline computer, or
 * what the agent is doing), by row key.
 */
export function useAgentRowStates(
  rows: ConversationRow[],
  work: WorkItem[],
  waiting: WaitingItem[],
  offline?: ReadonlyMap<string, { name: string }>,
) {
  return useMemo(() => {
    const out = new Map<string, AgentRowState>();
    for (const r of rows) {
      if (r.kind === "dm" && r.with.type === "agent")
        out.set(r.key, agentRowState(r.with.id, opensAt(r), work, waiting, offline));
    }
    return out;
  }, [rows, work, waiting, offline]);
}
