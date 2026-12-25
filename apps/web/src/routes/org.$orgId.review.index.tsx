import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import type { ReviewPart } from "@/pages/ReviewHome";
import { VideoReviewsPage } from "@/pages/VideoReviewPage";

export const Route = createFileRoute("/org/$orgId/review/")({
  validateSearch: (search: Record<string, unknown>): { view?: "list"; part?: ReviewPart } => ({
    ...(search.view === "list" ? { view: "list" as const } : {}),
    ...(search.part === "decisions" || search.part === "materials" ? { part: search.part } : {}),
  }),
  component: function VideoReviews() {
    const { view, part } = Route.useSearch();
    return (
      <Main>
        <VideoReviewsPage view={view} part={part} />
      </Main>
    );
  },
});
