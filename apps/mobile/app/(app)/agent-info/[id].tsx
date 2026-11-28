import { useLocalSearchParams } from "expo-router";
import { AgentInfoSheet } from "@/features/agents/AgentInfoSheet";

/** An agent's "Informações", as a form sheet over its conversation (presentation set in `_layout`). */
export default function AgentInfoRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AgentInfoSheet key={id} id={id ?? ""} />;
}
