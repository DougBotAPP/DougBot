import { useLocalSearchParams } from "expo-router";
import { DeleteWorkspaceScreen } from "@/features/settings/DeleteWorkspaceScreen";

/** Apagar o workspace: the proof and the hold, pushed from the workspace's settings after its alert (owners). */
export default function DeleteWorkspaceRoute() {
  const { orgId } = useLocalSearchParams<{ orgId?: string }>();
  return <DeleteWorkspaceScreen {...(typeof orgId === "string" && orgId ? { orgId } : {})} />;
}
