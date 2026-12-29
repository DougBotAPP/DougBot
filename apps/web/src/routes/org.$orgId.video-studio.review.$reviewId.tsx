import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { VideoReviewDetailPage } from "@/pages/VideoReviewPage";

export const Route = createFileRoute("/org/$orgId/video-studio/review/$reviewId")({
  loader: ({ context, params: { orgId, reviewId }, cause }) => {
    if (cause === "stay" || !orgId || !reviewId) return;
    if ("membership" in context && (!context.membership || context.membership.standing?.state === "suspended")) return;
    const videoReviews = context.api.videoReviews;
    if (!videoReviews?.get) return;
    void context.queryClient.prefetchQuery({
      queryKey: ["org", orgId, "video-reviews", reviewId] as const,
      queryFn: () => videoReviews.get(orgId, reviewId),
    });
  },
  validateSearch: (s: Record<string, unknown>): { tab?: "review" | "timeline"; project?: string } => ({
    ...(s.tab === "timeline" || s.tab === "review" ? { tab: s.tab } : {}),
    ...(typeof s.project === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(s.project) ? { project: s.project } : {}),
  }),
  component: function StudioReview() {
    const { reviewId } = Route.useParams();
    const { project, tab } = Route.useSearch();
    return (
      <Main>
        <VideoReviewDetailPage studio reviewId={reviewId} initialTab={tab} project={project} />
      </Main>
    );
  },
});
