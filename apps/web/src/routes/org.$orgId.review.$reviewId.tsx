import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { VideoReviewDetailPage } from "@/pages/VideoReviewDetailPage";

/**
 * One video in review: the player, notes on its seconds and the decision (docs/adr/doug-0007-video-review.md), or with
 * `?tab=timeline` the editor's timeline of the version (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md).
 */
export const Route = createFileRoute("/org/$orgId/review/$reviewId")({
  loader: ({ context: { queryClient, api }, params: { orgId, reviewId }, cause }) => {
    const reviews = api.videoReviews;
    if (cause === "stay" || queryClient.getQueryData(keys.agents(orgId)) === undefined || !reviews?.get) return;
    void queryClient.prefetchQuery({
      queryKey: ["org", orgId, "video-reviews", reviewId] as const,
      queryFn: () => reviews.get(orgId, reviewId),
      staleTime: 8_000,
    });
  },
  validateSearch: (search: Record<string, unknown>): { tab?: "review" | "timeline" } =>
    search.tab === "timeline" || search.tab === "review" ? { tab: search.tab } : {},
  component: function VideoReview() {
    const { reviewId } = Route.useParams();
    const { tab } = Route.useSearch();
    return (
      <Main>
        <VideoReviewDetailPage reviewId={reviewId} initialTab={tab} />
      </Main>
    );
  },
});
