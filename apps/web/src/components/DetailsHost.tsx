import { useRouterState } from "@tanstack/react-router";
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { type DetailsItem, OpenDetailsContext } from "@/components/details-link";

const RoutineDetailsDialog = lazy(() =>
  import("@/pages/RoutinesPage").then((m) => ({ default: m.RoutineDetailsDialog })),
);
const ApprovalDetailsDialog = lazy(() =>
  import("@/pages/ApprovalsPage").then((m) => ({ default: m.ApprovalDetailsDialog })),
);
const RoutineAlertDialog = lazy(() =>
  import("@/components/RoutineAlertDialog").then((m) => ({ default: m.RoutineAlertDialog })),
);
const UsageQueueDialog = lazy(() => import("@/components/UsageQueue").then((m) => ({ default: m.UsageQueueDialog })));

/** Subscribes to location changes only while a details dialog is open so closed navigations never re-render `DetailsHost`. */
function CloseOnNavigate({ onClose }: { onClose: () => void }) {
  const href = useRouterState({ select: (s) => s.location.href });
  const openedAt = useRef(href);
  useEffect(() => {
    if (href !== openedAt.current) onClose();
  }, [href, onClose]);
  return null;
}

/**
 * One details dialog for the workspace, over the page the person is on: a `DetailsLink` opens it in place and
 * the page underneath keeps its place. Like the agent panel, it lives outside the URL; any navigation closes it,
 * a search change too (a run's "Abrir na conversa" into the conversation underneath only sets `?m=`).
 */
export function DetailsHost({ children }: { children: ReactNode }) {
  const [item, setItem] = useState<DetailsItem | null>(null);
  const close = useCallback(() => setItem(null), []);
  return (
    <OpenDetailsContext.Provider value={setItem}>
      {children}
      {item && <CloseOnNavigate onClose={close} />}
      <Suspense fallback={null}>
        {item?.kind === "routine" && <RoutineDetailsDialog key={item.id} routineId={item.id} onClose={close} />}
        {item?.kind === "approval" && <ApprovalDetailsDialog key={item.id} approvalId={item.id} onClose={close} />}
        {item?.kind === "alert" && <RoutineAlertDialog key={item.id} notice={item.notice} onClose={close} />}
        {item?.kind === "usage_queue" && (
          <UsageQueueDialog
            key={item.id}
            agentId={item.id}
            tab={item.tab}
            open
            onOpenChange={(open) => !open && close()}
          />
        )}
      </Suspense>
    </OpenDetailsContext.Provider>
  );
}
