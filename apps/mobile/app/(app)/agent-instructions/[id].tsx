import { useLocalSearchParams } from "expo-router";
import { InstructionsScreen } from "@/features/agents/InstructionsScreen";

/** An agent's instructions, from "O que faz" › Editar on its page in simple mode (doug-0045). */
export default function AgentInstructionsRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <InstructionsScreen key={id} agentId={id ?? ""} />;
}
