import { createFileRoute, notFound } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

const LazyGalleryPage = import.meta.env.DEV
  ? lazy(() => import("@/pages/GalleryPage").then((m) => ({ default: m.GalleryPage })))
  : null;

function DevGallery() {
  if (!LazyGalleryPage) return null;
  return (
    <Suspense fallback={null}>
      <LazyGalleryPage />
    </Suspense>
  );
}

/** Component gallery, development builds only. */
export const Route = createFileRoute("/dev/gallery")({
  beforeLoad: () => {
    if (!import.meta.env.DEV) throw notFound();
  },
  component: DevGallery,
});
