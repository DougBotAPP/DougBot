import { useApi } from "@dougbot/client";
import { lazy, Suspense } from "react";
import { LoadingList } from "@/components/Loading";

const LazyRunUsageTabView = lazy(() => import("./RunUsageTabView").then((m) => ({ default: m.RunUsageTabView })));

/**
 * Usage by run (ADR 0063 addendum 2026-12-11): Configurações › Uso › Por execução.
 * Lazy-split so the default summary tab of `PeopleUsage` skips loading run-usage logic and table code until selected.
 */
export function RunUsageTab() {
  const api = useApi();
  if (!api.orgs.usageRuns) return null;
  return (
    <Suspense fallback={<LoadingList count={6} avatar trailing />}>
      <LazyRunUsageTabView />
    </Suspense>
  );
}
