import type { QueryClient } from "@tanstack/react-query";
import { keys } from "../api/keys";

/** A board changed (ADR 0135): its title, who sees it, its layout, a widget added or removed, deleted. */
export const DASHBOARD_CHANGED = "dashboard.changed";
/** A widget's data or status changed. */
export const DASHBOARD_WIDGET = "dashboard.widget";

export type DashboardEvent =
  | { type: "dashboard.changed"; orgId: string; dashboardId: string; deleted?: true }
  | {
      type: "dashboard.widget";
      orgId: string;
      dashboardId: string;
      widgetId: string;
      status: "building" | "ok" | "updating" | "failed" | "removed";
    };

const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

const COALESCE_MS = 150;

interface CoalesceEntry {
  timer: ReturnType<typeof setTimeout>;
  dirty: boolean;
  queryKey: readonly unknown[];
}

const pending = new WeakMap<QueryClient, Map<string, CoalesceEntry>>();

/** Leading + trailing coalesce: first event invalidates immediately, burst events within 150 ms coalesce into one trailing invalidation. */
function invalidateCoalesced(qc: QueryClient, keyHash: string, queryKey: readonly unknown[]) {
  let map = pending.get(qc);
  if (!map) {
    map = new Map();
    pending.set(qc, map);
  }
  const existing = map.get(keyHash);
  if (existing) {
    existing.dirty = true;
    return;
  }
  void qc.invalidateQueries({ queryKey });
  const entry: CoalesceEntry = {
    dirty: false,
    queryKey,
    timer: setTimeout(() => {
      map.delete(keyHash);
      if (entry.dirty) void qc.invalidateQueries({ queryKey: entry.queryKey });
    }, COALESCE_MS),
  };
  (entry.timer as { unref?: () => void })?.unref?.();
  map.set(keyHash, entry);
}

function cancelCoalesced(qc: QueryClient, keyHash: string) {
  const map = pending.get(qc);
  const existing = map?.get(keyHash);
  if (!existing) return;
  clearTimeout(existing.timer);
  map?.delete(keyHash);
}

/**
 * A board or widget event, from the workspace's broadcast or the person's own topic (a private or home board's):
 * only ids come, so the boards it touches are fetched again (only the ones on screen refetch). True when it was one.
 * The web (`realtime/context.tsx`) and the phone (`features/shared/userEvents.ts`) call it with every event.
 */
export function applyDashboardEvent(qc: QueryClient, orgId: string, event: { type: string }): boolean {
  if (event.type !== DASHBOARD_CHANGED && event.type !== DASHBOARD_WIDGET) return false;
  const e = event as Partial<Record<"dashboardId" | "widgetId" | "status", unknown>> & { deleted?: unknown };
  const dashboardId = isString(e.dashboardId) ? e.dashboardId : null;
  if (event.type === DASHBOARD_CHANGED || e.status === "removed" || e.status === "building") {
    invalidateCoalesced(qc, `list:${orgId}`, keys.dashboardList(orgId));
  }
  const cachedHome = qc.getQueryData<{ id?: string }>(keys.dashboardHome(orgId));
  if (!dashboardId || !cachedHome?.id || cachedHome.id === dashboardId) {
    invalidateCoalesced(qc, `home:${orgId}`, keys.dashboardHome(orgId));
  }
  if (dashboardId) {
    const dashHash = `one:${orgId}:${dashboardId}`;
    if (e.deleted === true) {
      cancelCoalesced(qc, dashHash);
      qc.removeQueries({ queryKey: keys.dashboard(orgId, dashboardId) });
    } else {
      invalidateCoalesced(qc, dashHash, keys.dashboard(orgId, dashboardId));
    }
  }
  if (event.type === DASHBOARD_WIDGET && isString(e.widgetId)) {
    if (e.status === "removed") qc.removeQueries({ queryKey: keys.widget(orgId, e.widgetId) });
    else void qc.invalidateQueries({ queryKey: keys.widget(orgId, e.widgetId) });
  }
  // A list of blocks to pin doesn't change with a board; cost and suggestions neither.
  return true;
}
