import type { WhatsAppAccount } from "@dougbot/client";
import { lazy, Suspense } from "react";

const LazyAutoReplyDialogBody = lazy(() =>
  import("./AutoReplyDialogBody").then((m) => ({ default: m.AutoReplyDialogBody })),
);

/** What a number answers by rule, and a message tried on it. Lazy-split off `WhatsAppPage` initial load. */
export function AutoReplyDialog({ account, onClose }: { account: WhatsAppAccount; onClose: () => void }) {
  return (
    <Suspense fallback={null}>
      <LazyAutoReplyDialogBody account={account} onClose={onClose} />
    </Suspense>
  );
}
