import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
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

function useRested<T>(value: T, ms = SEND_CHECK_REST_MS): T {
  const [rested, setRested] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setRested(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return rested;
}

/**
 * "Antes de você prometer": the deadline promised in the draft (once typing rests) and the server's verdict on it.
 * A verdict comes back only for the deadline still in the draft; a dismissed one stays quiet until the deadline changes.
 */
export function usePromiseCheck(orgId: string, draft: string, on = true) {
  const api = useApi();
  const rested = useRested(draft);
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
  return {
    found: live,
    verdict: verdict?.conflict ? verdict : null,
    dismiss: () => setDismissed(key),
  };
}

/**
 * "Na pele do cliente": the draft's links as the others here would open them. Links to this server's own files are
 * checked once typing rests (the server reads its own rules, nothing is visited); outside links only on `checkAll`.
 */
export function useLinkCheck(orgId: string, channelId: string, draft: string, origin: string | null, on = true) {
  const api = useApi();
  const rested = useRested(draft);
  const links = useMemo(() => (on ? draftLinks(rested) : []), [rested, on]);
  const { own, outside } = useMemo(() => {
    const own: string[] = [];
    const outside: string[] = [];
    for (const url of links) (isOwnFileLink(url, origin) ? own : outside).push(url);
    return { own, outside };
  }, [links, origin]);
  const ownQuery = useQuery<LinkCheck[]>({
    queryKey: sendCheckKeys.ownLinks(orgId, channelId, own),
    // Send only paths automatically. Even a server with a different public origin cannot fetch a draft URL.
    queryFn: async () => {
      const paths = own.map((raw) => {
        const url = new URL(raw);
        return url.pathname + url.search;
      });
      const checks = await api.sendChecks.links(orgId, channelId, paths);
      return own.flatMap((url, i) => {
        const check = checks.find((c) => c.url === paths[i]);
        return check ? [{ ...check, url }] : [];
      });
    },
    enabled: draft === rested && own.length > 0,
    staleTime: 30_000,
    retry: false,
    meta: { quiet: true },
  });
  const all = useMutation({
    mutationFn: (urls: string[]) => api.sendChecks.links(orgId, channelId, urls),
    meta: { silent: true },
  });
  const checkedOutside = (all.data ?? []).filter((c) => outside.includes(c.url));
  const results = [...(ownQuery.data ?? []).filter((c) => own.includes(c.url)), ...checkedOutside];
  const pending = outside.filter((u) => !checkedOutside.some((c) => c.url === u));
  const { reset } = all;
  // A new set of links forgets the last answers about the old ones.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the outside links alone
  useEffect(() => reset(), [outside.join(" ")]);
  return {
    // While typing, neither a receipt nor the action for a previous link applies.
    links: draft === rested ? links : [],
    results,
    /** Outside links not asked about yet. */
    pending,
    checking: all.isPending,
    failed: all.isError,
    checkAll: () => all.mutate(outside),
  };
}
