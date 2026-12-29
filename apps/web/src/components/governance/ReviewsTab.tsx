import { lazy, Suspense } from "react";
import { LoadingList } from "@/components/Loading";

const LazyReviewsTabBody = lazy(() => import("./ReviewsTabBody").then((m) => ({ default: m.ReviewsTabBody })));

/** Governança › Revisões (docs/adr/doug-0152-auditable-ai-governance.md, part 2): loaded only when the tab opens. */
export function ReviewsTab() {
  return (
    <Suspense fallback={<LoadingList count={2} avatar={false} />}>
      <LazyReviewsTabBody />
    </Suspense>
  );
}
