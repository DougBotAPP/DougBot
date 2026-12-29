import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "../api/context";
import { draftLinks, isOwnFileLink, type LinkCheck } from "../lib/link-check";
import { deviceTimezone, type FoundPromise, findPromise } from "../lib/promise-check";
import type { PromiseVerdict } from "./api";

/** How long typing rests before a draft is read again. */
export const SEND_CHECK_REST_MS = 700;

export const sendCheckKeys = {
  promise: (orgId: string, day: string, time: string | null, timezone: string) =>
    ["org", orgId, "send-checks", "promise", day, time, timezone] as const,
  ownLinks: (orgId: string, channelId: string, urls: readonly string[]) =>
    ["org", orgId, "send-checks", "links", channelId, ...urls] as const,
};

function useRested<T>(value: T, enabled: boolean, ms = SEND_CHECK_REST_MS): T {
  const [rested, setRested] = useState(value);
  useEffect(() => {
    if (!enabled || Object.is(value, rested)) return;
    const timer = setTimeout(() => setRested(value), ms);
    return () => clearTimeout(timer);
  }, [value, rested, enabled, ms]);
  return rested;
}

/**
 * "Antes de você prometer": the deadline promised in the draft (once typing rests) and the server's verdict on it.
 * A verdict comes back only for the deadline still in the draft; a dismissed one stays quiet until the deadline changes.
 */
export function usePromiseCheck(orgId: string, draft: string, on = true) {
  const api = useApi();
  const rested = useRested(draft, on);
  const found: FoundPromise | null = useMemo(() => (on ? findPromise(rested) : null), [rested, on]);
  const timezone = useMemo(deviceTimezone, []);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const key = found ? `${found.day}|${found.time ?? ""}` : null;
  const query = useQuery<PromiseVerdict>({
    queryKey: sendCheckKeys.promise(orgId, found?.day ?? "", found?.time ?? null, timezone),
    queryFn: () => api.sendChecks.promise(orgId, { day: found?.day ?? "", time: found?.time ?? null, timezone }),
    enabled: Boolean(found) && key !== dismissed,
    staleTime: 60_000,
    retry: false,
    meta: { quiet: true },
  });
  // The words may have moved on since the check: only a deadline still in the draft is offered.
  const live = found && draft.slice(found.start, found.end) === rested.slice(found.start, found.end) ? found : null;
  const data: PromiseVerdict | undefined = query.data;
  const verdict: PromiseVerdict | null = live && key !== dismissed ? (data ?? null) : null;
  const dismiss = useCallback(() => setDismissed(key), [key]);
  return {
    found: live,
    verdict: verdict?.conflict ? verdict : null,
    dismiss,
  };
}

/**
 * "Na pele do cliente": the draft's links as the others here would open them. Links to this server's own files are
 * checked once typing rests (the server reads its own rules, nothing is visited); outside links only on `checkAll`.
 */
export function useLinkCheck(orgId: string, channelId: string, draft: string, origin: string | null, on = true) {
  const api = useApi();
  const rested = useRested(draft, on);
  const links = useMemo(() => (on ? draftLinks(rested) : []), [rested, on]);
  const { own, outside, ownSet, outsideSet, outsideKey } = useMemo(() => {
    const ownList: string[] = [];
    const outList: string[] = [];
    for (const u of links) {
      if (isOwnFileLink(u, origin)) ownList.push(u);
      else outList.push(u);
    }
    return {
      own: ownList,
      outside: outList,
      ownSet: new Set(ownList),
      outsideSet: new Set(outList),
      outsideKey: outList.join(" "),
    };
  }, [links, origin]);
  const ownQuery = useQuery<LinkCheck[]>({
    queryKey: sendCheckKeys.ownLinks(orgId, channelId, own),
    queryFn: () => api.sendChecks.links(orgId, channelId, own),
    enabled: own.length > 0,
    staleTime: 30_000,
    retry: false,
    meta: { quiet: true },
  });
  const all = useMutation({
    mutationFn: (urls: string[]) => api.sendChecks.links(orgId, channelId, urls),
    meta: { silent: true },
  });
  const checkedOutside = useMemo(
    () => (all.data ? all.data.filter((c) => outsideSet.has(c.url)) : []),
    [all.data, outsideSet],
  );
  const results = useMemo(
    () => [...(ownQuery.data ? ownQuery.data.filter((c) => ownSet.has(c.url)) : []), ...checkedOutside],
    [ownQuery.data, ownSet, checkedOutside],
  );
  const pending = useMemo(() => {
    if (!outside.length) return [];
    if (!checkedOutside.length) return outside;
    const checkedUrls = new Set(checkedOutside.map((c) => c.url));
    return outside.filter((u) => !checkedUrls.has(u));
  }, [outside, checkedOutside]);
  const { reset, mutate, isIdle } = all;
  const isIdleRef = useRef(isIdle);
  isIdleRef.current = isIdle;
  // A new set of links forgets the last answers about the old ones.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the outside links alone
  useEffect(() => {
    if (!isIdleRef.current) reset();
  }, [outsideKey, reset]);
  const checkAll = useCallback(() => mutate(outside), [mutate, outside]);
  return {
    links,
    results,
    /** Outside links not asked about yet. */
    pending,
    checking: all.isPending,
    failed: all.isError,
    checkAll,
  };
}
