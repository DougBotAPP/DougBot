import type { CanvasPreview } from "@dougbot/live/canvas";
import { lazy, Suspense } from "react";

const LazyCanvasMiniBody = lazy(() => import("./CanvasMiniBody").then((m) => ({ default: m.CanvasMiniBody })));

/**
 * Lazy facade over `CanvasMiniBody` so `canvas.css` and `@dougbot/live/canvas` only load when a non-empty canvas
 * cover actually mounts.
 */
export function CanvasMini({ preview, fileId }: { preview: CanvasPreview; fileId?: string }) {
  if (!preview.bounds || !preview.shapes.length) {
    return <div className="cnv-mini cnv-mini--empty" data-bg={preview.bg} aria-hidden="true" />;
  }
  return (
    <Suspense fallback={<div className="cnv-mini cnv-mini--empty" data-bg={preview.bg} aria-hidden="true" />}>
      <LazyCanvasMiniBody preview={preview} fileId={fileId} />
    </Suspense>
  );
}
