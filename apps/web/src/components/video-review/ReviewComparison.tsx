import type { VideoReview } from "@dougbot/client";
import { Button } from "@dougbot/ui";
import { lazy, type RefObject, Suspense, useState } from "react";
import type { ReviewWords } from "./words";

const LazyReviewComparisonDialog = lazy(() =>
  import("./ReviewComparisonBody").then((m) => ({ default: m.ReviewComparisonDialog })),
);

/** Kept over the review so closing it returns to the same decision, draft and position. */
export function ReviewComparison({
  review,
  w,
  video,
  version,
}: {
  review: VideoReview;
  w: ReviewWords;
  video?: RefObject<HTMLVideoElement | null>;
  version?: number;
}) {
  const [open, setOpen] = useState(false);
  if (review.versions.length < 2) return null;
  return (
    <>
      <Button
        size="sm"
        icon="layers"
        onClick={() => {
          video?.current?.pause();
          setOpen(true);
        }}
      >
        {w.compare.title}
      </Button>
      {open && (
        <Suspense fallback={null}>
          <LazyReviewComparisonDialog review={review} w={w} version={version} onOpenChange={setOpen} />
        </Suspense>
      )}
    </>
  );
}
