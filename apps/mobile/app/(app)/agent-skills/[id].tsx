import { useLocalSearchParams } from "expo-router";
import { AgentSkillsScreen } from "@/features/agents/AgentSkillsScreen";

/** An agent's skills ("Habilidades"), pushed from its profile. */
export default function AgentSkillsRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AgentSkillsScreen key={id} agentId={id ?? ""} />;
}
