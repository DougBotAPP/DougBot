import type { Message } from "@dougbot/client";
import type { Initiative } from "@dougbot/client/lib/proactivity";
import { lazy, Suspense } from "react";

const LazyMessageInitiative = lazy(() =>
  import("./InitiativeActionsView").then((m) => ({ default: m.MessageInitiativeView })),
);
const LazyInitiativeActions = lazy(() =>
  import("./InitiativeActionsView").then((m) => ({ default: m.InitiativeActionsView })),
);

export function MessageInitiative({ orgId, message }: { orgId: string; message: Message }) {
  if (message.author.type !== "agent" || typeof message.meta?.proactiveId !== "string") return null;
  return (
    <Suspense fallback={null}>
      <LazyMessageInitiative orgId={orgId} message={message} />
    </Suspense>
  );
}

export function InitiativeActions({
  orgId,
  item,
  inChat = false,
}: {
  orgId: string;
  item: Initiative;
  inChat?: boolean;
}) {
  return (
    <Suspense fallback={null}>
      <LazyInitiativeActions orgId={orgId} item={item} inChat={inChat} />
    </Suspense>
  );
}
