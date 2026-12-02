import { useLocalSearchParams } from "expo-router";
import { AgentNewScreen } from "@/features/agents/AgentNewScreen";
import { isSafeId } from "@/features/shared/logic";

/** Native agent creation screen. */
export default function AgentNewRoute() {
  const { channel } = useLocalSearchParams<{ channel?: string }>();
  return <AgentNewScreen channel={isSafeId(channel) ? channel : undefined} />;
}
