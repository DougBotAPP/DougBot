import { type TeamAgendaTask, useMoveInQueue } from "@dougbot/client";
import { capitalize, dateFormat, dateOnly } from "@dougbot/client/lib/format";
import {
  type AgendaPerson,
  addDays,
  agendaView,
  daysBetween,
  queueMoveFor,
  TEAM_AGENDA_DAYS,
  tasksByDay,
} from "@dougbot/client/lib/team-agenda";
import { Button } from "@dougbot/ui";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueueDrag } from "@/components/queue-drag";

export const ALL = "all",
  WEEK = "week",
  WEEKS_AHEAD = 8;
export const keyOf = (p: AgendaPerson) => `${p.assignee.type}:${p.assignee.id}`;
export const shortDay = (locale: string, day: string) =>
  dateFormat(locale, { day: "numeric", month: "short" }).format(dateOnly(day));
export function chipDay(t: TFunction, locale: string, day: string, today: string) {
  const away = daysBetween(today, day);
  if (away === 0) return t("home.agenda.todayChip");
  if (away === 1) return t("home.agenda.tomorrowChip");
  return capitalize(dateFormat(locale, { weekday: "short", day: "numeric" }).format(dateOnly(day)), locale);
}
const count = (rows: AgendaPerson[]) => rows.reduce((sum, p) => sum + p.count, 0);

/** A drop reorders just the displayed tasks within their assignee's complete queue. */
export function useTeamQueue(
  orgId: string,
  everyone: AgendaPerson[],
  today: string,
  from: string,
  day: string,
  picked: string,
) {
  const { t } = useTranslation();
  const move = useMoveInQueue(orgId);
  const [said, setSaid] = useState("");
  const chosen = everyone.find((p) => keyOf(p) === picked);
  const whose = chosen ? [chosen] : everyone;
  const days = Array.from({ length: TEAM_AGENDA_DAYS }, (_, i) => addDays(from, i));
  const shownDay = days.includes(day) ? day : null;
  const week = agendaView(whose, { today, from, day: null });
  const list = shownDay ? agendaView(whose, { today, from, day: shownDay }) : week;
  const counts = tasksByDay(week);
  const moveTo = (lane: string, id: string, index: number) => {
    const shown = list.find((p) => keyOf(p) === lane);
    const whole = everyone.find((p) => keyOf(p) === lane);
    if (!shown || !whole) return;
    const ids = (p: AgendaPerson) => p.tasks.map((i) => i.task.id);
    const at = queueMoveFor(ids(whole), ids(shown), id, index);
    if (!at) return;
    move.mutate({ assignee: shown.assignee, taskId: id, afterId: at.afterId });
    const number = shown.tasks.find((i) => i.task.id === id)?.task.number ?? 0;
    setSaid(t("home.agenda.queue.moved", { number, place: Math.min(index + 1, shown.count), count: shown.count }));
  };
  const drag = useQueueDrag({ enabled: list.length > 0, onDrop: moveTo });
  return {
    drag,
    said,
    moveTo,
    days,
    shownDay,
    chosen,
    counts,
    list,
    total: count(list),
    weekTotal: count(week),
    todayCount: (counts.get(today) ?? 0) + week.reduce((n, p) => n + p.now + p.late, 0),
  };
}

export type QueueDrag = ReturnType<typeof useQueueDrag>;
export function QueueGrip({
  className,
  task,
  drag,
  onStep,
}: {
  className: string;
  task: TeamAgendaTask;
  drag: QueueDrag;
  onStep: (step: -1 | 1) => void;
}) {
  const { t } = useTranslation();
  return (
    <Button
      size="sm"
      variant="ghost"
      icon="grip"
      iconOnly
      className={className}
      aria-label={t("home.agenda.queue.move", { number: task.number })}
      onKeyDown={(e) => {
        const step = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
        if (!step || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        e.preventDefault();
        onStep(step);
      }}
      {...drag.handle(task.id)}
    />
  );
}
