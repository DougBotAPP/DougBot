import { keys, usePortalOverview } from "@dougbot/client";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useFocusEffect } from "expo-router";
import { useCallback, useMemo, useRef } from "react";
import { usePortalOn } from "../portal/hooks";
import { useBootSettled, useOrgId } from "../shared/hooks";
import { useWaitingNotifications } from "../shared/queries";
import { changesOf, decisionsOf, readState } from "./decisions";

/**
 * Triggers `refetch` on screen focus only when the cached query has settled at least once, is currently stale,
 * and does not already have a fetch in flight. Avoids focus-induced refetch storms while data is fresh.
 */
export function refetchIfStale(
  qc: QueryClient,
  queryKey: readonly unknown[],
  refetch: () => Promise<unknown>,
): boolean {
  const query = qc.getQueryCache().find({ queryKey, exact: true });
  if (!query || query.state.dataUpdatedAt === 0) return false;
  if (!query.isStale() || query.state.fetchStatus === "fetching") return false;
  void refetch();
  return true;
}

/**
 * What waits on this person, from the same read as the Decisões tab (`decisionsOf`): its query is the tab's, so the
 * two never disagree; kept live by the inbox's realtime events, and read again when stale as the screen comes into
 * focus.
 */
export function useDecisions(enabled = true) {
  const orgId = useOrgId();
  const booted = useBootSettled(orgId);
  const active = enabled && booted;
  const qc = useQueryClient();
  const list = useWaitingNotifications(orgId, active);
  const { refetch } = list;
  const activeRef = useRef(active);
  activeRef.current = active;
  useFocusEffect(
    useCallback(() => {
      if (activeRef.current) refetchIfStale(qc, keys.notificationList(orgId, "waiting"), refetch);
    }, [qc, orgId, refetch]),
  );
  const decisions = useMemo(() => {
    const pages = list.data?.pages;
    return decisionsOf(pages?.flatMap((p) => p.items) ?? [], pages?.[0]?.counts);
  }, [list.data]);
  return { ...decisions, state: readState(list), retry: () => void refetch() };
}

/** The clients' change requests (`changesOf`), from the portal's overview the Portal tab reads; none without a portal. */
export function useClientChanges(enabled = true) {
  const orgId = useOrgId();
  const booted = useBootSettled(orgId);
  const on = usePortalOn();
  const active = on && enabled && booted;
  const qc = useQueryClient();
  const overview = usePortalOverview(orgId, active);
  const { refetch } = overview;
  const activeRef = useRef(active);
  activeRef.current = active;
  useFocusEffect(
    useCallback(() => {
      if (activeRef.current) refetchIfStale(qc, keys.portalOverview(orgId), refetch);
    }, [qc, orgId, refetch]),
  );
  const changes = useMemo(() => changesOf(overview.data?.clients ?? []), [overview.data]);
  return {
    ...changes,
    clients: overview.data?.clients ?? [],
    asking: changes.clients,
    state: readState(overview),
    retry: () => void refetch(),
  };
}
