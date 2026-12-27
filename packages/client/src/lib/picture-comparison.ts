import { useState } from "react";
import { useApiQuery } from "../api/api-hooks";
import { keys } from "../api/keys";
import type { ArtifactDetail, ArtifactVersion } from "../api/types";
import { isPreviewImage } from "./files";

export function picturePair(versions: readonly ArtifactVersion[], shown: number, picked?: number) {
  const images = versions.filter((v) => v.file && isPreviewImage(v.file));
  const active = images.find((v) => v.version === shown);
  // History is newest first. Opening an older picture compares it with the newest one.
  const others = images.filter((v) => v !== active);
  const peer = others.find((v) => v.version === picked) ?? others[0];
  if (!active || !peer) return null;
  const pair = active.version < peer.version ? [active, peer] : [peer, active];
  return { pair, others, peer };
}

/** The file actions always refer to the open version. Comparing adds a second picture without changing that target. */
export function usePictureComparison(
  orgId: string,
  a: ArtifactDetail | undefined,
  onVersion: (v: number | undefined) => void,
) {
  const enabled = a && a.version > 1 && a.versioned !== false && a.content.kind === "file" && isPreviewImage(a.content);
  const artifactId = enabled ? a.id : null;
  const history = useApiQuery(
    keys.artifactVersions(orgId, artifactId ?? ""),
    (api) => api.artifacts.versions(orgId, artifactId ?? ""),
    { enabled: Boolean(artifactId) },
  );
  const [choice, setChoice] = useState<{ id: string; shown: number; peer: number; compare: boolean } | null>(null);
  if (!enabled || !history.data) return null;
  const here = choice?.id === a.id && choice.shown === a.shownVersion ? choice : null;
  const pics = picturePair(history.data, a.shownVersion, here?.peer);
  if (!pics) return null;
  const { id, shownVersion: shown } = a;
  const compare = (peer: number) => setChoice({ id, shown, peer, compare: true });
  const select = (value: string) => {
    if (value === "compare") return compare(pics.peer.version);
    const v = Number(value);
    setChoice({ id, shown: v, peer: v === shown ? pics.peer.version : shown, compare: false });
    if (v !== shown) onVersion(v === a.version ? undefined : v);
  };
  return {
    ...pics,
    id,
    shown,
    comparing: here?.compare ?? false,
    value: here?.compare ? "compare" : String(shown),
    select,
    compare,
  };
}

export type PictureComparison = NonNullable<ReturnType<typeof usePictureComparison>>;

interface Dimensions {
  width: number;
  height: number;
}

/** Equal cells and one fit scale for both originals. Older files may give their size only when the previews load. */
export function pictureShares(pair: readonly ArtifactVersion[], loaded: Record<number, Dimensions>) {
  const known = pair.every((v) => v.file?.width && v.file.height);
  const sizes = pair.map((v) => (known ? v.file : loaded[v.version]));
  const w = Math.max(...sizes.map((s) => s?.width ?? 0));
  const h = Math.max(...sizes.map((s) => s?.height ?? 0));
  return sizes.map((size) => ({
    width: `${size?.width && w ? (size.width / w) * 100 : 100}%` as const,
    height: `${size?.height && h ? (size.height / h) * 100 : 100}%` as const,
  }));
}
