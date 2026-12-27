import { lazy, Suspense } from "react";
import type { ForgottenAttachmentProps } from "./ForgottenAttachmentBody";

const LazyForgottenAttachmentBody = lazy(() =>
  import("./ForgottenAttachmentBody").then((m) => ({ default: m.ForgottenAttachmentBody })),
);

/**
 * The message speaks of a file it doesn't carry (`@dougbot/client/lib/forgotten-attachment`): renders nothing while
 * closed so chat keystrokes never filter files or reconcile a closed Dialog, and lazy-loads the dialog on trigger.
 */
export function ForgottenAttachment(props: ForgottenAttachmentProps) {
  if (props.kind === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyForgottenAttachmentBody {...props} kind={props.kind} />
    </Suspense>
  );
}
