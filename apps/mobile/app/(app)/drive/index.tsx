import { useLocalSearchParams } from "expo-router";
import { DriveScreen } from "@/features/drive/DriveScreen";
import { isSafeId } from "@/features/shared/logic";

/**
 * The Drive, pushed from Você. `?folder=<id>`: a folder, each one a page of its own, so the phone's own back goes up
 * one; `order` and `grid` go with it. `?artifact=<id>` ("Ver no Drive" in the file viewer) outlines that item in its
 * folder. `?agent=<id>` filters by that agent.
 */
export default function DriveRoute() {
  const { artifact, agent, folder, order, grid } = useLocalSearchParams<{
    artifact?: string;
    agent?: string;
    folder?: string;
    order?: string;
    grid?: string;
  }>();
  const agentId = isSafeId(agent) ? agent : null;
  return (
    <DriveScreen
      key={agentId ?? "all"}
      highlightId={isSafeId(artifact) ? artifact : null}
      agentId={agentId}
      folderId={isSafeId(folder) ? folder : null}
      startOrder={order === "recent" || order === "nameDesc" ? order : "name"}
      startGrid={grid === "1"}
    />
  );
}
