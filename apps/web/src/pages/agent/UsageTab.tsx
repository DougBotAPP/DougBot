import { Card } from "@dougbot/ui";
import { lazy, Suspense } from "react";
import { LoadingList } from "@/components/Loading";

const LazyUsageTabBody = lazy(() => import("./UsageTabBody").then((m) => ({ default: m.UsageTabBody })));

/** Lazy facade over `UsageTabBody` so `PlanUsage`, `PlanModels` and usage charts stay off `AgentPage`'s default tab. */
export function UsageTab() {
  return (
    <Suspense
      fallback={
        <Card as="section" className="agp-card">
          <LoadingList count={3} avatar={false} trailing />
        </Card>
      }
    >
      <LazyUsageTabBody />
    </Suspense>
  );
}
