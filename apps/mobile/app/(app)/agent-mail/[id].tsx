import { useLocalSearchParams } from "expo-router";
import { AgentMailScreen } from "@/features/agents/AgentMailScreen";

/** An agent's own mailbox (docs/adr/doug-0134-agent-mailbox.md), pushed from its profile. */
export default function AgentMailRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AgentMailScreen key={id} agentId={id ?? ""} />;
}
