import { lazy, Suspense } from "react";

const LazyTemplateGalleryDialogBody = lazy(() =>
  import("./TemplateGalleryDialogBody").then((m) => ({ default: m.TemplateGalleryDialogBody })),
);

/**
 * Closed-dialog shell + lazy facade over `TemplateGalleryDialogBody` so `timeline-studio.css` stays off
 * `VideoReviewPage` until the styles gallery opens.
 */
export function TemplateGalleryDialog(props: { open: boolean; onClose: () => void }) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyTemplateGalleryDialogBody {...props} />
    </Suspense>
  );
}
