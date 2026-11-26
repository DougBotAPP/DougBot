import { labShape } from "@dougbot/client/lib/simple-mode";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { useOrg } from "@/components/org-context";
import { LabReview } from "@/pages/lab/LabReview";
import { VideoReviewsPage } from "@/pages/VideoReviewPage";

/**
 * Videos agents sent for the team's review (docs/adr/doug-0007-video-review.md): in the lab's shape, the lab's grid of
 * pieces (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26); otherwise the first piece waiting, as the glass mock
 * (docs/adr/doug-0055-redesign-vidro.md), or with `?view=list` every review by who made it.
 */
export const Route = createFileRoute("/org/$orgId/review/")({
  validateSearch: (search: Record<string, unknown>): { view?: "list" } =>
    search.view === "list" ? { view: "list" } : {},
  component: function VideoReviews() {
    const { org } = useOrg();
    const { view } = Route.useSearch();
    return <Main>{labShape(org) ? <LabReview /> : <VideoReviewsPage view={view} />}</Main>;
  },
});
