import { useApi } from "@dougbot/client";
import { useOrg } from "@/components/org-context";

/**
 * The approval's own picture, when what it sends carries one (docs/adr/doug-0055-redesign-vidro.md §9): a post's
 * cover, else its first file for the kinds that are pictures. A video, or anything else, has none; a file that turns
 * out not to be a picture falls back to the icon (`DecisionLead`).
 */
export function approvalPictureId(params: Record<string, unknown> | undefined): string | null {
  if (!params) return null;
  const id = (v: unknown) => (typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null);
  const cover = id(params.cover_artifact_id);
  if (cover) return cover;
  const files = Array.isArray(params.artifact_ids) ? params.artifact_ids : [];
  if (params.type !== "reel" && files.length > 0) return id(files[0]);
  return id(params.artifact_id);
}

export function usePictureUrl(artifactId: string | null) {
  const api = useApi();
  const { org } = useOrg();
  return artifactId ? api.artifacts.pictureUrl(org.id, artifactId, { size: "tile" }) : null;
}
