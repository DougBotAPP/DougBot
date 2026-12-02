import { useLocalSearchParams } from "expo-router";
import { AgentLookScreen } from "@/features/agents/AgentLookScreen";

/** Native editor for an agent's look, photo, and identity. */
export default function AgentLookRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AgentLookScreen key={id} agentId={id ?? ""} />;
}
