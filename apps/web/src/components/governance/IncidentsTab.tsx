import { lazy, Suspense } from "react";
import { LoadingList } from "@/components/Loading";

const LazyIncidentsTabBody = lazy(() => import("./IncidentsTabBody").then((m) => ({ default: m.IncidentsTabBody })));

/** Governança › Incidentes (docs/adr/doug-0152-auditable-ai-governance.md, part 2): loaded only when the tab opens. */
export function IncidentsTab() {
  return (
    <Suspense fallback={<LoadingList count={2} avatar={false} />}>
      <LazyIncidentsTabBody />
    </Suspense>
  );
}
