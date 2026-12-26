import { useMemo } from "react";
import type { WorkItem } from "../agents/logic";
import type { ConversationRow } from "./logic";
import { agentRowStates } from "./now";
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
  return useMemo(() => agentRowStates(rows, work, waiting, offline), [rows, work, waiting, offline]);
}
