import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { Main } from "@/components/Main";
import { useOrg } from "@/components/org-context";
import { ReviewHome, type ReviewPart } from "@/pages/ReviewHome";

const LazyVideoReviewsPage = lazy(() =>
  import("@/pages/VideoReviewPage").then((m) => ({ default: m.VideoReviewsPage })),
);

export const Route = createFileRoute("/org/$orgId/review/")({
  validateSearch: (search: Record<string, unknown>): { view?: "list"; part?: ReviewPart } => ({
    ...(search.view === "list" ? { view: "list" as const } : {}),
    ...(search.part === "decisions" || search.part === "materials" ? { part: search.part } : {}),
  }),
  component: function VideoReviews() {
    const { view, part } = Route.useSearch();
    const { org, me } = useOrg();
    return (
      <Main>
        {view === "list" ? (
          <Suspense fallback={null}>
            <LazyVideoReviewsPage view={view} part={part} />
          </Suspense>
        ) : (
          <ReviewHome key={`${org.id}:${me.user.id}:${part}`} part={part} />
        )}
      </Main>
    );
  },
});
