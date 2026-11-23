import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { VideoReviewsPage } from "@/pages/VideoReviewPage";

/**
 * Revisão (docs/adr/doug-0007-video-review.md): the first piece waiting, as the glass mock
 * (docs/adr/doug-0055-redesign-vidro.md), or with `?view=list` every review by who made it.
 */
export const Route = createFileRoute("/org/$orgId/review/")({
  validateSearch: (search: Record<string, unknown>): { view?: "list" } =>
    search.view === "list" ? { view: "list" } : {},
  component: function VideoReviews() {
    return (
      <Main>
        <VideoReviewsPage view={Route.useSearch().view} />
      </Main>
    );
  },
});
