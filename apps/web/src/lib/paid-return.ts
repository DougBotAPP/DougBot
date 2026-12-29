import { isPaidReturn } from "@dougbot/client/lib/billing";
import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";
import { STORAGE_KEYS, sessionStore } from "@/lib/storage";

/** Fast path avoiding `URLSearchParams` allocation unless `paid=` actually appears in the query string. */
function paidInSearchStr(searchStr: string): boolean {
  if (!searchStr?.includes("paid=")) return false;
  return new URLSearchParams(searchStr).getAll("paid").at(-1) === "1";
}

/**
 * Back from a paid Checkout (`isPaidReturn`), until the hold lifts. Read from the address itself, since only some
 * routes keep `paid` in their search, and kept for the tab, since the first move to another page drops it.
 */
export function usePaidReturn(orgId: string, held: boolean) {
  const key = `${STORAGE_KEYS.paidReturn}.${orgId}`;
  const inAddress = useRouterState({
    select: (s) => {
      if (!held) return false;
      if (isPaidReturn(s.location.search as Record<string, unknown>)) return true;
      if (paidInSearchStr(s.location.searchStr)) return true;
      return typeof window !== "undefined" && paidInSearchStr(window.location.search);
    },
  });
  useEffect(() => {
    if (!held) sessionStore.remove(key);
    else if (inAddress) sessionStore.set(key, "1");
  }, [held, inAddress, key]);
  return held && (inAddress || sessionStore.get(key) === "1");
}
