import { lazy, type ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { onBootCoverRemoved } from "@/lib/boot-cover";
import {
  type CarriedSearch,
  type HeaderSearch,
  HeaderSearchContext,
  isHeaderSearchRequested,
  subscribeHeaderSearchDemand,
} from "./header-search-context";

const LazyHeaderSearchBridge = lazy(() =>
  import("./useWorkspaceSearch").then((m) => ({ default: m.HeaderSearchBridge })),
);

/**
 * Non-remounting HeaderSearch provider: keeps `HeaderSearchContext` at `null` during initial boot/home render
 * without pulling `useWorkspaceSearch`/`useDirectory`/`engine` into `org.$orgId`, then mounts on demand or idle.
 */
export function DeferredHeaderSearchProvider({ children }: { children: ReactNode }) {
  const inTest = Boolean((globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT);
  const [ready, setReady] = useState(() => inTest || isHeaderSearchRequested());
  const [value, setValue] = useState<HeaderSearch | null>(null);
  const fieldRef = useRef<{ focus: () => void } | null>(null);
  const carryRef = useRef<CarriedSearch | null>(null);

  useEffect(() => {
    if (isHeaderSearchRequested()) setReady(true);
    const unsubDemand = subscribeHeaderSearchDemand(() => setReady(true));
    if (inTest || ready) return unsubDemand;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const kick = () => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(() => setReady(true), { timeout: 2000 });
      } else {
        setReady(true);
      }
    };
    const off = onBootCoverRemoved(() => {
      timer = setTimeout(kick, 5500);
    });
    const fallback = setTimeout(kick, 12000);
    return () => {
      unsubDemand();
      off();
      if (timer !== null) clearTimeout(timer);
      clearTimeout(fallback);
    };
  }, [inTest, ready]);

  return (
    <HeaderSearchContext.Provider value={value}>
      {children}
      {ready && (
        <Suspense fallback={null}>
          <LazyHeaderSearchBridge fieldRef={fieldRef} carryRef={carryRef} onSync={setValue} />
        </Suspense>
      )}
    </HeaderSearchContext.Provider>
  );
}
