import type { RealtimeConnection } from "@dougbot/client";
import { lazy, type ReactNode, Suspense, useEffect, useMemo, useState } from "react";
import { onBootCoverRemoved } from "@/lib/boot-cover";
import { createBridgeStore, RealtimeContext } from "./live-context";

const LazyRealtimeRuntimeBridge = lazy(() => import("./context").then((m) => ({ default: m.RealtimeRuntimeBridge })));

const DEMAND_EVENT = "agentes:realtime-needed";
let realtimeRequested = false;

/** Requests immediate mount of the full realtime socket runtime (idempotent). */
export function requestRealtime(): void {
  realtimeRequested = true;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(DEMAND_EVENT));
}

/**
 * Non-remounting realtime provider: renders `{children}` under one stable `RealtimeContext.Provider` immediately
 * and defers importing/connecting the heavy `realtime/context` runtime until on-demand activation or post-boot idle.
 */
export function DeferredRealtimeProvider({ orgId, children }: { orgId: string; children: ReactNode }) {
  const inTest = Boolean((globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT);
  const [ready, setReady] = useState(() => inTest || realtimeRequested);
  const [connection, setConnection] = useState<RealtimeConnection | null>(null);
  const bridge = useMemo(() => createBridgeStore(requestRealtime), []);

  useEffect(() => {
    const onDemand = () => setReady(true);
    if (realtimeRequested) setReady(true);
    window.addEventListener(DEMAND_EVENT, onDemand);
    if (inTest || ready) {
      return () => window.removeEventListener(DEMAND_EVENT, onDemand);
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const kick = () => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(() => setReady(true), { timeout: 1500 });
      } else {
        setReady(true);
      }
    };
    const off = onBootCoverRemoved(() => {
      timer = setTimeout(kick, 5000);
    });
    const fallback = setTimeout(kick, 11000);
    return () => {
      window.removeEventListener(DEMAND_EVENT, onDemand);
      off();
      if (timer !== null) clearTimeout(timer);
      clearTimeout(fallback);
    };
  }, [inTest, ready]);

  const value = useMemo(() => ({ connection, streams: bridge.store }), [connection, bridge]);

  return (
    <RealtimeContext.Provider value={value}>
      {children}
      {ready && (
        <Suspense fallback={null}>
          <LazyRealtimeRuntimeBridge orgId={orgId} onAttach={bridge.attach} onConnection={setConnection} />
        </Suspense>
      )}
    </RealtimeContext.Provider>
  );
}
