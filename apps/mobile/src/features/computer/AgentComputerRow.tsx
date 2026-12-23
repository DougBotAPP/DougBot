import type { Seat } from "@dougbot/client/lib/seat";
import { router } from "@/ui/navigation";

/**
 * Opens an agent's computer full screen. `seat`: the right hand's shared place on the workspace's computer instead
 * of the viewer's own (ADR 0175).
 */
export const openComputer = (agentId: string, seat?: Seat) =>
  router.push(seat ? { pathname: "/computer/[agentId]", params: { agentId, seat } } : `/computer/${agentId}`);
