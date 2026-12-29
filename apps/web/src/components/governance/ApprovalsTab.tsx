import type { GovernanceOverview } from "@dougbot/client";
import { lazy, Suspense } from "react";
import { LoadingList } from "@/components/Loading";

const LazyApprovalsTabBody = lazy(() => import("./ApprovalsTabBody").then((m) => ({ default: m.ApprovalsTabBody })));

/** Governança › Aprovações (docs/adr/doug-0136-guardrails-and-governance.md): loaded only when the tab opens. */
export function ApprovalsTab({ overview }: { overview: GovernanceOverview }) {
  return (
    <Suspense fallback={<LoadingList count={2} avatar={false} />}>
      <LazyApprovalsTabBody overview={overview} />
    </Suspense>
  );
}
