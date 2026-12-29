import { type QueryClient, type QueryKey, QueryObserver } from "@tanstack/react-query";
import type { ApiClient } from "../api/client";
import { allAgentsQuery, formerAgentsQuery, membersQuery, rolesQuery } from "../api/core-queries";
import type { Agent, FormerAgent, Member, OrgRoles } from "../api/types";

/** What a directory is built from: the four lists as the cache holds them, and whether two are still on their way. */
export interface DirectoryInput {
  agents: Agent[] | undefined;
  former: FormerAgent[] | undefined;
  members: Member[] | undefined;
  roles: OrgRoles | undefined;
  agentsPending: boolean;
  membersPending: boolean;
}

export function sameDirectoryInput(a: DirectoryInput, b: DirectoryInput) {
  return (
    a.agents === b.agents &&
    a.former === b.former &&
    a.members === b.members &&
    a.roles === b.roles &&
    a.agentsPending === b.agentsPending &&
    a.membersPending === b.membersPending
  );
}

/** One observer per list, independent of how many names and faces are on screen. */
export function observeDirectory<T>(
  qc: QueryClient,
  api: ApiClient,
  orgId: string,
  build: (input: DirectoryInput) => T,
  platform: "web" | "mobile",
) {
  function source<R, K extends QueryKey>(observer: QueryObserver<R, Error, R, R, K>) {
    let detached = false;
    function bind() {
      detached = false;
      observer.setOptions(observer.options);
    }
    return {
      hash: observer.getCurrentQuery().queryHash,
      result(live: boolean) {
        if (!live) return observer.getOptimisticResult(qc.defaultQueryOptions(observer.options));
        return detached ? { data: undefined, isPending: true, isLoading: false } : observer.getCurrentResult();
      },
      subscribe() {
        bind();
        return observer.subscribe(changed);
      },
      removed() {
        detached = true;
        changed();
      },
      reconnect() {
        if (detached) {
          bind();
          changed();
        }
      },
    };
  }
  const optimistic = { _optimisticResults: "optimistic" } as const;
  const agents = source(new QueryObserver(qc, { ...allAgentsQuery(api, orgId), ...optimistic }));
  const former = source(new QueryObserver(qc, formerAgentsQuery(api, orgId)));
  const members = source(new QueryObserver(qc, { ...membersQuery(api, orgId), ...optimistic }));
  const roles = platform === "web" ? source(new QueryObserver(qc, rolesQuery(api, orgId))) : undefined;
  const observers = roles ? [agents, former, members, roles] : [agents, former, members];
  const listeners = new Set<() => void>();
  let stops: (() => void)[] = [];
  let last: { input: DirectoryInput; directory: T } | undefined;
  let dirty = true;

  function getSnapshot() {
    const live = stops.length > 0;
    if (live && last && !dirty) return last.directory;
    const a = agents.result(live);
    const m = members.result(live);
    const input: DirectoryInput = {
      agents: a.data,
      former: former.result(live).data,
      members: m.data,
      roles: roles?.result(live).data,
      agentsPending: platform === "web" ? a.isPending : a.isLoading,
      membersPending: platform === "web" ? m.isPending : m.isLoading,
    };
    dirty = false;
    if (last && sameDirectoryInput(last.input, input)) return last.directory;
    last = { input, directory: build(input) };
    return last.directory;
  }

  function changed() {
    dirty = true;
    if (!stops.length) return;
    const before = last;
    getSnapshot();
    if (before !== last) for (const listener of [...listeners]) listener();
  }

  function subscribe(listener: () => void) {
    if (!listeners.size) {
      stops = observers.map((observer) => observer.subscribe());
      // A clear removes even active queries. Show no old identities and wait for replacement
      // data before rebinding, since creating a query during logout would start a new fetch.
      const lists = new Map(observers.map((o) => [o.hash, o]));
      stops.push(
        qc.getQueryCache().subscribe(({ type, query }) => {
          if (type === "removed") lists.get(query.queryHash)?.removed();
          if (type === "updated") lists.get(query.queryHash)?.reconnect();
        }),
      );
      dirty = true;
    }
    const notify = () => listener();
    listeners.add(notify);
    return () => {
      if (!listeners.delete(notify) || listeners.size) return;
      for (const stop of stops) stop();
      stops = [];
    };
  }
  return { orgId, subscribe, getSnapshot };
}
