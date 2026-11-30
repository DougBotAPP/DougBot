import { useLocalSearchParams } from "expo-router";
import { RoutinesScreen } from "@/features/routines/RoutinesScreen";
import { isSafeId } from "@/features/shared/logic";

/** Rotinas, pushed from Você ("Do workspace") or an agent's profile (`?agent=<id>`). */
export default function RoutinesRoute() {
  const { agent } = useLocalSearchParams<{ agent?: string }>();
  return <RoutinesScreen agentId={isSafeId(agent) ? agent : null} />;
}
