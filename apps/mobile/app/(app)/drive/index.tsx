import { useLocalSearchParams } from "expo-router";
import { DriveScreen } from "@/features/drive/DriveScreen";
import { isSafeId } from "@/features/shared/logic";

/** The Drive, pushed from Você; `?artifact=<id>` ("Ver no Drive" in the file viewer) outlines that item; `?agent=<id>` filters by that agent. */
export default function DriveRoute() {
  const { artifact, agent } = useLocalSearchParams<{ artifact?: string; agent?: string }>();
  const agentId = isSafeId(agent) ? agent : null;
  return <DriveScreen key={agentId ?? "all"} highlightId={isSafeId(artifact) ? artifact : null} agentId={agentId} />;
}
