import { lazy, Suspense } from "react";
import type { InviteModeQuestionProps, WorkspaceModeDialogProps } from "./WorkspaceModeDialogBody";

const LazyWorkspaceModeDialogBody = lazy(() =>
  import("./WorkspaceModeDialogBody").then((m) => ({ default: m.WorkspaceModeDialogBody })),
);
const LazyInviteModeQuestionBody = lazy(() =>
  import("./WorkspaceModeDialogBody").then((m) => ({ default: m.InviteModeQuestionBody })),
);

/**
 * Closed-dialog shell + lazy facade over `WorkspaceModeDialogBody` so `PurposeScene`, `onboarding.css` and
 * `workspace-mode.css` stay off `SettingsPage` until a mode switch opens.
 */
export function WorkspaceModeDialog(props: WorkspaceModeDialogProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyWorkspaceModeDialogBody {...props} />
    </Suspense>
  );
}

/** Lazy facade over `InviteModeQuestionBody` behind an `if (!open) return null;` closed-dialog guard. */
export function InviteModeQuestion(props: InviteModeQuestionProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyInviteModeQuestionBody {...props} />
    </Suspense>
  );
}
