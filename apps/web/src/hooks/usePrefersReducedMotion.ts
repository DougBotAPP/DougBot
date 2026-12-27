import { simpleModeOf } from "@dougbot/client/lib/chat-look";
import { useSyncExternalStore } from "react";
import { useOrgIfAny } from "@/components/org-context";

const REDUCE = "(prefers-reduced-motion: reduce)";

const listeners = new Set<() => void>();
let sharedQuery: MediaQueryList | null = null;
let sharedMatchMedia: typeof window.matchMedia | null = null;
let listening = false;

const notify = () => {
  for (const listener of listeners) listener();
};

function getSharedQuery(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  if (!sharedQuery || sharedMatchMedia !== window.matchMedia) {
    if (sharedQuery && listening) {
      sharedQuery.removeEventListener?.("change", notify);
      listening = false;
    }
    sharedMatchMedia = window.matchMedia;
    sharedQuery = sharedMatchMedia(REDUCE);
  }
  return sharedQuery;
}

function subscribeReduced(listener: () => void) {
  listeners.add(listener);
  const query = getSharedQuery();
  if (query && !listening) {
    query.addEventListener?.("change", notify);
    listening = true;
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && sharedQuery) {
      if (listening) {
        sharedQuery.removeEventListener?.("change", notify);
        listening = false;
      }
      sharedQuery = null;
      sharedMatchMedia = null;
    }
  };
}

const getReducedSnapshot = () => getSharedQuery()?.matches ?? false;

const noopSubscribe = () => () => {};
const alwaysFalse = () => false;

/** Whether the person asked for less motion (follows changes to the setting via one shared MediaQueryList). */
export function usePrefersReducedMotion() {
  const simple = simpleModeOf(useOrgIfAny()?.org.chatPrefs);
  const reduced = useSyncExternalStore(
    simple ? noopSubscribe : subscribeReduced,
    simple ? alwaysFalse : getReducedSnapshot,
    alwaysFalse,
  );
  return simple || reduced;
}
