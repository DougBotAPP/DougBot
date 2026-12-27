import { lazy, Suspense } from "react";

const LazyArchivedChannelsDialogBody = lazy(() =>
  import("./ArchivedChannelsDialogBody").then((m) => ({ default: m.ArchivedChannelsDialogBody })),
);

/**
 * "Canais arquivados": renders nothing while closed and lazy-loads the dialog + restore helper only when opened.
 */
export function ArchivedChannelsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <LazyArchivedChannelsDialogBody onClose={onClose} />
    </Suspense>
  );
}
