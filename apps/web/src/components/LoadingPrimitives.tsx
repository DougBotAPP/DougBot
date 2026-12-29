import {
  Skeleton,
  SkeletonCard,
  SkeletonConversation,
  SkeletonGroup,
  SkeletonList,
  TopProgress,
  useDelayed,
} from "@dougbot/ui/boot";
import { notifyManager, type Query, useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

/** Placeholder rows for a list (members, routines, PCs, search results…). */
export function LoadingList({
  count = 4,
  avatar = true,
  trailing,
  className,
}: {
  count?: number;
  avatar?: boolean;
  trailing?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <SkeletonList
      label={t("common.loadingList")}
      count={count}
      avatar={avatar}
      trailing={trailing}
      className={className}
    />
  );
}

/** One text line still loading (a summary row, a count): sized at once, shown after 150 ms. */
export function LoadingLine({ width = 180 }: { width?: number | string }) {
  const { t } = useTranslation();
  const shown = useDelayed(true);
  return (
    <span className="loading-line" role="status" aria-label={t("common.loading")}>
      <Skeleton width={width} style={{ visibility: shown ? "visible" : "hidden" }} />
    </span>
  );
}

/** A conversation loading: messages shaped like the real ones (`count`: a thread's replies still on their way). */
export function LoadingConversation({ count }: { count?: number }) {
  const { t } = useTranslation();
  return <SkeletonConversation label={t("common.loadingMessages")} count={count} />;
}

/** Cards (Issues board, Drive, Calendário). */
export function LoadingCards({ count = 3, className }: { count?: number; className?: string }) {
  const { t } = useTranslation();
  return (
    <SkeletonGroup label={t("common.loadingList")} className={className ?? "loading-cards"}>
      {Array.from({ length: count }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed placeholders
        <SkeletonCard key={i} seed={i} lines={2} />
      ))}
    </SkeletonGroup>
  );
}

export { STEP_EVERY_MS, stepAt, useStepText } from "@dougbot/client/lib/step-text";

/**
 * Whether a query's refresh lights the bar: it already has data, it is no background query
 * (`meta: { quiet: true }`), and nothing on screen polls it. A poll (`refetchInterval`) is the app keeping
 * itself fresh, never something the person waits on, and the same query read again on an event (an agent's
 * status, every run that starts or ends) is that same background: with many agents at work it kept the bar
 * running without end.
 */
export function refreshShows(q: Query): boolean {
  if (q.state.fetchStatus !== "fetching" || q.state.data === undefined || q.meta?.quiet === true) return false;
  return !q.observers.some((o) => {
    const every = o.options.refetchInterval;
    const ms = typeof every === "function" ? every(q as never) : every;
    return typeof ms === "number" && ms > 0;
  });
}

/**
 * A thin bar at the top of the page while cached data the person waits on refreshes (`refreshShows`). Its place stays
 * in the page while the bar comes and goes: a first child of the shell appearing and leaving had the browser make the
 * whole sidebar's styles again, twice on every conversation opened.
 */
export function RefetchBar() {
  const { t } = useTranslation();
  const cache = useQueryClient().getQueryCache();
  // Not `useIsFetching`: it scans every query on every cache event, each row's observers coming and going included,
  // and with a long conversation on screen that is most of the work of drawing it. A fetch starting or ending is an
  // `updated` event.
  const subscribe = useCallback(
    (change: () => void) => {
      const batched = notifyManager.batchCalls(change);
      return cache.subscribe((e) => {
        if (e.type === "updated" || e.type === "removed") batched();
      });
    },
    [cache],
  );
  const refreshing = useSyncExternalStore(subscribe, () => cache.getAll().some(refreshShows));
  return (
    <div className="refetch-bar">
      <TopProgress active={refreshing} label={t("common.refreshing")} />
    </div>
  );
}
