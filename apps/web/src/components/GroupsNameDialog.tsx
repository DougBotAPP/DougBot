import { lazy, Suspense } from "react";

const LazyGroupsNameDialogBody = lazy(() =>
  import("./GroupsNameDialogBody").then((m) => ({ default: m.GroupsNameDialogBody })),
);

/**
 * What this person calls the sidebar's groups: renders nothing while closed and lazy-loads the dialog only when opened.
 */
export function GroupsNameDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <LazyGroupsNameDialogBody onClose={onClose} />
    </Suspense>
  );
}
