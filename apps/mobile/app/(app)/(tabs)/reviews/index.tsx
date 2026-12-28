import { ReviewsScreen } from "@/features/review/ReviewsScreen";
import { WideHome } from "@/features/wide/WideHome";
import { usePaneBeside } from "@/ui/pane";

/** Revisão (docs/adr/doug-0007-video-review.md, doug-0010): videos and design pieces waiting on the team. */
export default function ReviewsTab() {
  // The column beside the page holds it already (docs/adr/doug-0237-big-screens.md).
  return usePaneBeside() ? <WideHome /> : <ReviewsScreen tab />;
}
