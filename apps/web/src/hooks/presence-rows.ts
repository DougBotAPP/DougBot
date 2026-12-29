import type { AgentStatus, AiStatus, Person } from "@dougbot/client";
import { type ApiClient, keys, useApi } from "@dougbot/client/boot";
import { createFinishTracker } from "@dougbot/client/lib/bot-state";
import { rowLookup } from "@dougbot/client/lib/row-lookup";
import { type QueryClient, QueryObserver, useQueryClient } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";

type List<T> = { queryKey: readonly unknown[]; queryFn: () => Promise<T>; staleTime: number };
const inactive = () => () => {};

/** One cache observer while at least one row is visible. A new reader can still revalidate stale data. */
function rows<T, R>(qc: QueryClient, options: List<T>, pick: (data: T, id: string) => R) {
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  let observer: QueryObserver<T> | undefined;
  let data: T | undefined;
  function change(next: T | undefined) {
    if (data === next) return;
    data = next;
    for (const notify of listeners) notify();
  }
  function subscribe(notify: () => void) {
    if (!listeners.size) {
      const current = new QueryObserver(qc, { ...options, notifyOnChangeProps: ["data"] });
      observer = current;
      const unsubscribe = current.subscribe((result) => change(result.data));
      data = current.getCurrentResult().data;
      const hash = current.getCurrentQuery().queryHash;
      // A clear drops the old data synchronously. Do not fetch while leaving a workspace.
      const detach = qc.getQueryCache().subscribe(({ type, query }) => {
        if (query.queryHash !== hash) return;
        if (type === "removed") {
          observer = undefined;
          change(undefined);
        }
        if (!observer && type === "updated") {
          observer = current;
          current.setOptions(current.options);
          change(current.getCurrentResult().data);
        }
      });
      stop = () => {
        detach();
        unsubscribe();
        observer = undefined;
        data = undefined;
      };
    } else if (observer) {
      const q = observer.getCurrentQuery();
      const policy = observer.options.refetchOnMount;
      const onMount = typeof policy === "function" ? policy(q) : policy;
      if (
        q.state.fetchStatus === "idle" &&
        (q.state.data === undefined
          ? observer.options.retryOnMount !== false || q.state.status !== "error"
          : onMount === "always" || (onMount !== false && q.isStaleByTime(options.staleTime)))
      )
        void observer.refetch({ cancelRefetch: false });
    }
    listeners.add(notify);
    return () => {
      if (listeners.delete(notify) && !listeners.size) {
        stop?.();
        stop = undefined;
      }
    };
  }
  return {
    options,
    subscribe,
    get(id: string) {
      const source = stop ? data : qc.getQueryData<T>(options.queryKey);
      return source === undefined ? undefined : pick(source, id);
    },
  };
}

const personById = rowLookup<Person>((p) => p.userId, "last");
const agentById = rowLookup<AgentStatus>((a) => a.agentId, "last");
const aiById = rowLookup<AiStatus["agents"][number]>((a) => a.agentId, "last");

function createRows(qc: QueryClient, api: ApiClient, id: string) {
  return {
    finishes: createFinishTracker(),
    people: rows(
      qc,
      { queryKey: keys.people(id), queryFn: () => api.orgs.people(id), staleTime: 30000 },
      (people, key) => personById(people, key) ?? null,
    ),
    statuses: rows(
      qc,
      { queryKey: keys.agentStatus(id), queryFn: () => api.agents.statuses(id), staleTime: 15000 },
      (list, key) => agentById(list, key) ?? null,
    ),
    ai: rows(
      qc,
      { queryKey: keys.aiStatus(id), queryFn: () => api.agents.aiStatus(id), staleTime: 30000 },
      (status, key) => aiById(status.agents, key)?.state ?? null,
    ),
  };
}

export function usePresenceRows(orgId: string) {
  const qc = useQueryClient();
  const api = useApi();
  return useMemo(() => createRows(qc, api, orgId), [qc, api, orgId]);
}

export function usePresenceRow<T>(
  source: { subscribe: (notify: () => void) => () => void; get: (id: string) => T },
  id: string | null | undefined,
) {
  const read = () => (id ? source.get(id) : undefined);
  return useSyncExternalStore(id ? source.subscribe : inactive, read, read);
}
