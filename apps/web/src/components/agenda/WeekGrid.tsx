import type { Agenda, AgendaTask } from "@dougbot/client";
import {
  AGENDA_STEP,
  type AgendaDay,
  agendaDay,
  atMinutes,
  DAY_LOAD,
  dayLoad,
  freeMinutes,
  shortLength,
} from "@dougbot/client/lib/agenda";
import { addDays } from "@dougbot/client/lib/calendar";
import { formatTime, toYmd, upperFirst } from "@dougbot/client/lib/format";
import { Popover } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { cachedDateTimeFormat } from "@/lib/intl";
import type { Draft } from "./Capture";
import { type TaskActions, TaskPanel } from "./TaskCard";
import { type Drag, EventName, Ghost } from "./Timeline";

const DAYS = 7;

/** Seven days from today, each with how much of it is free. A task goes from day to day in the hand. */
export function WeekGrid({
  data,
  draft,
  open,
  onOpen,
  actions,
  drag,
}: {
  data: Agenda;
  draft: Draft | null;
  open: string | null;
  onOpen: (id: string | null) => void;
  actions: TaskActions;
  drag: Drag;
}) {
  const days = Array.from({ length: DAYS }, (_, i) => agendaDay(data, toYmd(addDays(actions.now, i)), actions.now));
  return (
    <div className="agenda-week">
      {days.map((day) => (
        <WeekDay
          key={day.ymd}
          day={day}
          draft={draft?.ymd === day.ymd ? draft : null}
          open={open}
          onOpen={onOpen}
          actions={actions}
          drag={drag}
        />
      ))}
    </div>
  );
}

function WeekDay({
  day,
  draft,
  open,
  onOpen,
  actions,
  drag,
}: {
  day: AgendaDay;
  draft: Draft | null;
  open: string | null;
  onOpen: (id: string | null) => void;
  actions: TaskActions;
  drag: Drag;
}) {
  const { t, i18n } = useTranslation();
  const date = atMinutes(day.ymd, 0);
  const weekday = cachedDateTimeFormat(i18n.language, "weekday:short", { weekday: "short" })
    .format(date)
    .replace(/\.$/, "");
  const title = `${upperFirst(weekday, i18n.language)} ${date.getDate()}`;
  const load = dayLoad(day);
  const free = Math.floor(freeMinutes(day, actions.now) / AGENDA_STEP) * AGENDA_STEP;
  const clock = (m: number) => formatTime(i18n.language, atMinutes(day.ymd, m).toISOString());
  const task = (item: AgendaTask, at: number | null) => (
    <Popover
      key={item.id}
      label={item.title}
      side="bottom"
      className="agenda-pop"
      open={open === item.id}
      onOpenChange={(on) => onOpen(on ? item.id : null)}
      trigger={
        <button
          type="button"
          className="agenda-chip agenda-chip--task"
          data-k={`t:${item.id}`}
          data-away={drag.dragging === item.id || undefined}
          {...(actions.mayPost ? drag.grab(item) : {})}
        >
          <b>{item.title}</b>
          <span>{at === null ? t("agenda.week.noTime") : clock(at)}</span>
        </button>
      }
    >
      <TaskPanel task={item} actions={actions} onClose={() => onOpen(null)} />
    </Popover>
  );
  return (
    <section
      className="agenda-wday"
      aria-label={title}
      data-today={day.ymd === actions.today || undefined}
      data-drop={`day:${day.ymd}`}
      data-over={(drag.over?.kind === "day" && drag.over.ymd === day.ymd) || undefined}
    >
      <header>
        <Link
          to="/org/$orgId/calendar"
          params={{ orgId: actions.orgId }}
          search={{ view: "calendar", day: day.ymd }}
          className="agenda-open agenda-wday__name"
          draggable={false}
        >
          {title}
        </Link>
        <span>{free > 0 ? t("agenda.week.free", { length: shortLength(free) }) : t("agenda.week.full")}</span>
        <span className="agenda-load" aria-hidden="true" data-full={free <= 0 || undefined}>
          <span style={{ width: `${Math.min(100, Math.round((load / DAY_LOAD) * 100))}%` }} />
        </span>
      </header>
      {day.allDay.map((e) => (
        <div key={e.id} className="agenda-chip">
          <EventName event={e} ymd={day.ymd} />
          <span>{t("agenda.day.allDay")}</span>
        </div>
      ))}
      {day.blocks
        .filter((b) => !b.done)
        .map((b) =>
          b.event ? (
            <div key={b.id} className="agenda-chip" data-k={`e:${b.id}:${day.ymd}`}>
              <EventName event={b.event} ymd={day.ymd} />
              <span>{clock(b.start)}</span>
            </div>
          ) : (
            b.task && task(b.task, b.start)
          ),
        )}
      {day.loose.map((item) => task(item, null))}
      {draft && <Ghost draft={draft} />}
    </section>
  );
}
