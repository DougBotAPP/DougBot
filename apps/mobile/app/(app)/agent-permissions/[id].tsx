import { useLocalSearchParams } from "expo-router";
import { AgentPermissionsScreen } from "@/features/agents/AgentPermissionsScreen";

/** An agent's permissions ("Permissões"), pushed from its profile. */
export default function AgentPermissionsRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AgentPermissionsScreen key={id} agentId={id ?? ""} />;
}
