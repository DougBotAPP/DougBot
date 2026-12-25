import {
  ApiError,
  type Artifact,
  isLiveFileKind,
  type LiveCallStageWork,
  type LiveKind,
  useArtifact,
} from "@dougbot/client";

export type StageWorkView =
  | { status: "hidden" }
  | { status: "loading"; work: LiveCallStageWork }
  | { status: "ready"; work: LiveCallStageWork; artifact: Artifact; kind: LiveKind };

/**
 * Checks whether the signed-in person may see the live file currently staged on a call (`useArtifact`).
 * If the file is private (403), missing (404), trashed, or not a live kind, returns `{ status: "hidden" }` so the
 * call stage falls back silently to participant tiles or screen sharing without leaking existence.
 */
export function useStageWork(orgId: string, work: LiveCallStageWork | null): StageWorkView {
  const query = useArtifact(orgId, work?.fileId ?? null);
  if (!work) return { status: "hidden" };
  if (query.isError) {
    if (query.error instanceof ApiError && (query.error.status === 403 || query.error.status === 404)) {
      return { status: "hidden" };
    }
    return { status: "hidden" };
  }
  const artifact = query.data;
  if (!artifact) return { status: "loading", work };
  if (!isLiveFileKind(artifact.kind)) return { status: "hidden" };
  return { status: "ready", work, artifact, kind: artifact.kind };
}
