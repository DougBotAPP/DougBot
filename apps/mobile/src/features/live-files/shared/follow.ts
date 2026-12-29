import type { Peer } from "@dougbot/live/awareness";
import { useCallback, useEffect, useMemo } from "react";
import { keyedValue } from "../../shared/keyed-value";

/** ADR 0196 §5. Client id zero is valid, and reconnecting peers may temporarily disappear. */
const follows = keyedValue<number>();
export const setFollowing = follows.set;
export const followingIn = follows.get;
export const useFollowing = follows.useValue;

export function useFollowedPeer(fileId: string, peers: readonly Peer[], live: boolean) {
  const followId = useFollowing(fileId);
  const followed = useMemo(
    () => (followId === null ? null : (peers.find((p) => p.clientId === followId && !p.self) ?? null)),
    [peers, followId],
  );
  const stopFollowing = useCallback(() => {
    if (followId !== null) follows.take(fileId, followId);
  }, [fileId, followId]);
  useEffect(() => {
    if (live && !followed) stopFollowing();
  }, [live, followed, stopFollowing]);
  return { followId, followed, stopFollowing };
}
