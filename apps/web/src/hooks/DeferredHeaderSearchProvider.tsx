import { lazy, type ReactNode, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useAfterBoot } from "@/lib/after-boot";
import {
  type CarriedSearch,
  type HeaderSearch,
  HeaderSearchContext,
  type HeaderSearchRefs,
  HeaderSearchRefsContext,
  isHeaderSearchRequested,
  subscribeHeaderSearchDemand,
} from "./header-search-context";

const LazyHeaderSearchBridge = lazy(() =>
  import("./useWorkspaceSearch").then((m) => ({ default: m.HeaderSearchBridge })),
);

/**
 * Non-remounting HeaderSearch provider: keeps `HeaderSearchRefsContext` referentially static from initial mount while
 * keeping reactive `HeaderSearchContext` at `null` during boot without pulling `useWorkspaceSearch`/`useDirectory`
 * into `org.$orgId`, then mounts on demand or once the first screen is up (`useAfterBoot`).
 */
export function DeferredHeaderSearchProvider({ children }: { children: ReactNode }) {
  const booted = useAfterBoot();
  const [requested, setRequested] = useState(isHeaderSearchRequested);
  const ready = booted || requested;
  const [value, setValue] = useState<HeaderSearch | null>(null);
  const fieldRef = useRef<{ focus: () => void } | null>(null);
  const carryRef = useRef<CarriedSearch | null>(null);
  const refs = useMemo<HeaderSearchRefs>(() => ({ field: fieldRef, carry: carryRef }), []);

  useEffect(() => {
    if (ready) return;
    if (isHeaderSearchRequested()) setRequested(true);
    return subscribeHeaderSearchDemand(() => setRequested(true));
  }, [ready]);

  return (
    <HeaderSearchRefsContext.Provider value={refs}>
      <HeaderSearchContext.Provider value={value}>
        {children}
        {ready && (
          <Suspense fallback={null}>
            <LazyHeaderSearchBridge fieldRef={fieldRef} carryRef={carryRef} onSync={setValue} />
          </Suspense>
        )}
      </HeaderSearchContext.Provider>
    </HeaderSearchRefsContext.Provider>
  );
}
