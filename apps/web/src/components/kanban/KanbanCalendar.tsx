import { type KanbanBoard, type KanbanCard, kanbanCalendar } from "@dougbot/client";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { BoardCalendar } from "@/components/BoardCalendar";

/**
 * A board by due date (docs/adr/doug-0050-boards.md): a month, its weeks as rows from Monday, each card with a due
 * day a chip on that day in its first label's colour (gray without one), struck through once done. A chip opens its
 * card. Cards with no due day aren't here: the line under the month says how many.
 */
export function KanbanCalendar({ board, onOpen }: { board: KanbanBoard; onOpen: (cardId: string) => void }) {
  const { t } = useTranslation();
  const { days, undated } = useMemo(() => kanbanCalendar(board), [board]);
  const colorOf = (card: KanbanCard) => board.labels.find((l) => l.id === card.labels[0])?.color ?? "gray";
  return (
    <BoardCalendar
      kind="kanban"
      days={days}
      chip={(c) => (
        <li key={c.id}>
          <button
            type="button"
            className="plan-cal__chip kb-cal__chip"
            data-kb-color={colorOf(c)}
            data-done={c.done || undefined}
            title={c.title}
            onClick={() => onOpen(c.id)}
          >
            {c.title}
          </button>
        </li>
      )}
    >
      {undated > 0 && <span className="small muted">{t("kanban.calendar.noDue", { count: undated })}</span>}
    </BoardCalendar>
  );
}
