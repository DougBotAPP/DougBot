import { useLocalSearchParams } from "expo-router";
import { AgentFallbackScreen } from "@/features/ai/AgentFallbackScreen";

/** Per-agent multi-LLM priority & fallback order settings screen. */
export default function AgentFallbackRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AgentFallbackScreen agentId={id ?? ""} />;
}
