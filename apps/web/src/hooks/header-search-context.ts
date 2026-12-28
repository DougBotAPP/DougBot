import { createContext, useContext } from "react";
import type { WorkspaceSearch } from "./useWorkspaceSearch";

/** "Ir para" into another conversation: its results stay open there, a reply over them in its thread. */
export interface CarriedSearch {
  channelId: string;
  thread?: string;
}

export interface HeaderSearchRefs {
  /** "Filtros" in the results: back to the header's field with its menu open (the phone's sheet on a phone). */
  field: { current: { focus: () => void } | null };
  carry: { current: CarriedSearch | null };
}

export interface HeaderSearch extends WorkspaceSearch, HeaderSearchRefs {}

/** Static refs shared across workspace conversations without subscribing to reactive search state. */
export const HeaderSearchRefsContext = createContext<HeaderSearchRefs | null>(null);
export const HeaderSearchContext = createContext<HeaderSearch | null>(null);
export const HeaderSearchStateContext = HeaderSearchContext;

const DEMAND_EVENT = "dougbot:header-search-needed";
let requested = false;

/** Requests immediate mount of the workspace header search runtime (idempotent). */
export function requestHeaderSearch(): void {
  requested = true;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(DEMAND_EVENT));
}

export function isHeaderSearchRequested(): boolean {
  return requested;
}

export function subscribeHeaderSearchDemand(onDemand: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(DEMAND_EVENT, onDemand);
  return () => window.removeEventListener(DEMAND_EVENT, onDemand);
}

/** Static field/carry refs; null outside a workspace's pages. */
export const useHeaderSearchRefs = () => useContext(HeaderSearchRefsContext);

/** Reactive workspace search state; null until hydrated or outside a workspace's pages. */
export const useHeaderSearch = () => useContext(HeaderSearchContext);
