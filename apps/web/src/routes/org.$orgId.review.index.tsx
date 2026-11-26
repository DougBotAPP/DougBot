import { labShape } from "@dougbot/client/lib/simple-mode";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { useOrg } from "@/components/org-context";
import { LabReview } from "@/pages/lab/LabReview";
import { VideoReviewsPage } from "@/pages/VideoReviewPage";

/**
 * Videos agents sent for the team's review (docs/adr/doug-0007-video-review.md); in the lab's shape, the lab's grid of
 * pieces (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26).
 */
export const Route = createFileRoute("/org/$orgId/review/")({
  component: function VideoReviews() {
    const { org } = useOrg();
    return <Main>{labShape(org) ? <LabReview /> : <VideoReviewsPage />}</Main>;
  },
});
