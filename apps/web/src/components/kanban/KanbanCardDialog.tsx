import { lazy, Suspense } from "react";
import type { KanbanCardDialogProps } from "./KanbanCardDialogBody";

const LazyKanbanCardDialogBody = lazy(() =>
  import("./KanbanCardDialogBody").then((m) => ({ default: m.KanbanCardDialogBody })),
);

/**
 * Closed-dialog shell + lazy facade over `KanbanCardDialogBody` so card mutations, CRM queries and detail JSX stay off
 * `KanbanBoardPage` until a card is opened.
 */
export function KanbanCardDialog({ board, cardId, onClose }: KanbanCardDialogProps) {
  if (!cardId) return null;
  return (
    <Suspense fallback={null}>
      <LazyKanbanCardDialogBody board={board} cardId={cardId} onClose={onClose} />
    </Suspense>
  );
}
