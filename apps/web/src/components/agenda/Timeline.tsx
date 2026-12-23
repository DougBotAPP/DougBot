import type { AgendaEvent } from "@dougbot/client";
import { useMeetingLink } from "@dougbot/client";
import {
  type AgendaBlock,
  type AgendaDay,
  type AgendaNow,
  atMinutes,
  clashAt,
  dayEnd,
  freeSpans,
  minutesOf,
  placeFrom,
  placeLink,
  type Span,
  shortLength,
} from "@dougbot/client/lib/agenda";
import { formatTime } from "@dougbot/client/lib/format";
import { Button } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import type { Draft } from "./Capture";
import { type TaskActions, TaskCard, TaskFacts, TaskPanel } from "./TaskCard";
import type { useAgendaDrag } from "./useAgendaDrag";

export type Drag = ReturnType<typeof useAgendaDrag>;

/** The parts of the day still to come, in order: what has a time, the holes between and the task being written. */
type Row =
  | { kind: "block"; at: number; block: AgendaBlock }
  | { kind: "gap"; at: number; span: Span }
  | { kind: "draft"; at: number; draft: Draft };

/** Today from top to bottom: what went by, what is now, then every hour with something in it or free. */
export function Timeline({
  day,
  what,
  draft,
  open,
  onOpen,
  actions,
  drag,
  onLater,
}: {
  day: AgendaDay;
  what: AgendaNow;
  draft: Draft | null;
  /** The task whose choices are open. */
  open: string | null;
  onOpen: (id: string | null) => void;
  actions: TaskActions;
  drag: Drag;
  onLater: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const nowMinutes = minutesOf(actions.now);
  const clock = (m: number) => formatTime(i18n.language, atMinutes(day.ymd, m).toISOString());
  const current = what.kind === "running" ? what.block : null;
  const past = day.blocks.filter((b) => b !== current && b.end <= nowMinutes);
  const end = dayEnd(day, nowMinutes);
  const rows: Row[] = [
    ...day.blocks
      .filter((b) => b !== current && b.end > nowMinutes)
      .map((block): Row => ({ kind: "block", at: block.start, block })),
    ...freeSpans(day.blocks, placeFrom(what, nowMinutes), end).map((span): Row => ({ kind: "gap", at: span[0], span })),
  ];
  if (draft && draft.time !== null) rows.push({ kind: "draft", at: draft.time, draft });
  rows.sort((a, b) => a.at - b.at);

  const block = (b: AgendaBlock) => {
    if (b.event) return <EventRow key={b.id} block={b} time={clock(b.start)} actions={actions} ymd={day.ymd} />;
    const task = b.task;
    if (!task) return null;
    return (
      <Line key={b.id} time={clock(b.start)} k={`t:${b.id}`}>
        <TaskCard
          task={task}
          done={b.done}
          open={open === b.id}
          onOpen={(on) => onOpen(on ? b.id : null)}
          actions={actions}
          data-away={drag.dragging === b.id || undefined}
          {...(!b.done && actions.mayPost ? drag.grab(task) : {})}
        />
      </Line>
    );
  };

  return (
    <div className="agenda-day">
      {day.allDay.length > 0 && (
        <Line time={t("agenda.day.allDay")} k="all-day" className="agenda-line--quiet">
          <p className="agenda-allday">
            {day.allDay.map((e) => (
              <span key={e.id}>{e.title}</span>
            ))}
          </p>
        </Line>
      )}
      {past.map(block)}
      <Line time={clock(nowMinutes)} k="now" className="agenda-line--now">
        <NowCard what={what} open={open} onOpen={onOpen} actions={actions} drag={drag} onLater={onLater} clock={clock} />
      </Line>
      {rows.map((r) => {
        if (r.kind === "block") return block(r.block);
        if (r.kind === "draft")
          return (
            <Line key="draft" time={clock(r.at)} k="draft">
              <Ghost draft={r.draft} bad={clashAt(day.blocks, r.at, r.draft.minutes) !== null || r.at < nowMinutes} />
            </Line>
          );
        const [from, to] = r.span;
        const over = drag.over?.kind === "gap" && drag.over.key === `gap:${from}:${to}` ? drag.over.time : null;
        return (
          <Line key={`gap:${to}`} time={clock(from)} k={`gap:${to}`} className="agenda-line--gap">
            <div className="agenda-gap" data-drop={`gap:${from}:${to}`} data-over={over !== null || undefined}>
              {over !== null
                ? t("agenda.day.drop", { time: clock(over) })
                : to === end
                  ? t("agenda.day.freeRest")
                  : t("agenda.day.free", { length: shortLength(to - from) })}
            </div>
          </Line>
        );
      })}
    </div>
  );
}

/** One line of the day: its time, then what is there. */
function Line({
  time,
  k,
  className,
  children,
}: {
  time: string;
  k: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={["agenda-line", className].filter(Boolean).join(" ")} data-k={k}>
      <span className="agenda-hour">{time}</span>
      {children}
    </div>
  );
}

/** The task being written, where it would go. */
export function Ghost({ draft, bad = false }: { draft: Draft; bad?: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="agenda-card agenda-ghost" data-bad={bad || undefined} aria-hidden="true">
      <div className="agenda-card__text">
        <span className="agenda-name">{draft.title || t("agenda.write.label")}</span>
        <div className="agenda-facts">
          <span>{shortLength(draft.minutes)}</span>
        </div>
      </div>
    </div>
  );
}

const CALLS = { google_meet: "Google Meet", microsoft_teams: "Microsoft Teams" } as const;

function EventFacts({ event, until }: { event: AgendaEvent; until: string }) {
  const { t } = useTranslation();
  const place = event.location && !placeLink(event.location) ? event.location : null;
  return (
    <div className="agenda-facts">
      <span>{t("agenda.day.until", { time: until })}</span>
      {event.call ? <span>{CALLS[event.call]}</span> : place && <span>{place}</span>}
      {event.others > 0 && <span>{t("agenda.day.others", { count: event.others })}</span>}
    </div>
  );
}

/** A meeting's name: one of DougBot's own opens its details on the calendar. */
export function EventName({ event, ymd }: { event: AgendaEvent; ymd: string }) {
  const { org } = useOrg();
  if (event.provider !== "internal") return <span className="agenda-name">{event.title}</span>;
  return (
    <Link
      to="/org/$orgId/calendar"
      params={{ orgId: org.id }}
      search={{ view: "calendar", open: event.id, day: ymd }}
      className="agenda-open agenda-name"
    >
      {event.title}
    </Link>
  );
}

function EventRow({ block, time, actions, ymd }: { block: AgendaBlock; time: string; actions: TaskActions; ymd: string }) {
  const { i18n } = useTranslation();
  const event = block.event as AgendaEvent;
  const over = block.end <= minutesOf(actions.now);
  return (
    <Line time={time} k={`e:${block.id}`} className={over ? "agenda-line--past" : undefined}>
      <div
        className="agenda-card agenda-event"
        // Longer meetings stand a little taller, so the day's weight shows without a grid of hours.
        style={{ "--agenda-len": over ? 0 : Math.min(block.end - block.start, 240) } as React.CSSProperties}
      >
        <div className="agenda-card__text">
          <EventName event={event} ymd={ymd} />
          {!over && (
            <EventFacts
              event={event}
              until={formatTime(i18n.language, atMinutes(ymd, block.end).toISOString())}
            />
          )}
        </div>
        <Join event={event} now={actions.now} />
      </div>
    </Line>
  );
}

const JOIN_BEFORE_MS = 60 * 60_000;

/** "Entrar", from an hour before a call to its end. */
function Join({ event, now, primary = false }: { event: AgendaEvent; now: Date; primary?: boolean }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const near =
    new Date(event.start).getTime() - JOIN_BEFORE_MS <= now.getTime() && new Date(event.end).getTime() > now.getTime();
  const written = placeLink(event.location);
  const asked = useMeetingLink(org.id, near && !written && event.call ? event.id : null);
  const url = near ? (written ?? asked) : null;
  if (!url) return null;
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className={`ac-btn ac-btn--${primary ? "primary" : "secondary ac-btn--sm"} agenda-join`}
      aria-label={`${t("agenda.day.join")}: ${event.title}`}
    >
      {t("agenda.day.join")}
    </a>
  );
}

/** The one thing to do now: the meeting going on, the task that fits before the next one, or the free time. */
function NowCard({
  what,
  open,
  onOpen,
  actions,
  drag,
  onLater,
  clock,
}: {
  what: AgendaNow;
  open: string | null;
  onOpen: (id: string | null) => void;
  actions: TaskActions;
  drag: Drag;
  onLater: (id: string) => void;
  clock: (minutes: number) => string;
}) {
  const { t } = useTranslation();
  const event = what.kind === "running" ? what.block.event : undefined;
  const task = what.kind === "task" ? what.task : what.kind === "running" ? what.block.task : undefined;
  if (event && what.kind === "running")
    return (
      <div className="agenda-now">
        <p className="agenda-now__label">{t("agenda.day.now")}</p>
        <EventName event={event} ymd={actions.today} />
        <EventFacts event={event} until={clock(what.block.end)} />
        <div className="agenda-now__acts agenda-now__acts--join">
          <Join event={event} now={actions.now} primary />
        </div>
      </div>
    );
  if (!task) {
    const next = what.kind === "free" ? what.next : null;
    return (
      <div className="agenda-now agenda-now--free">
        <p className="agenda-now__label">{t("agenda.day.now")}</p>
        <span className="agenda-name">
          {what.kind === "free" && what.waiting ? t("agenda.day.nothingShort") : t("agenda.day.nothing")}
        </span>
        <div className="agenda-facts">
          <span>
            {next
              ? t("agenda.day.next", { title: next.title, time: clock(next.start) })
              : t("agenda.head.rest")}
          </span>
        </div>
      </div>
    );
  }
  const opened = open === task.id;
  return (
    <div
      className="agenda-now"
      data-away={drag.dragging === task.id || undefined}
      data-grab={actions.mayPost || undefined}
      {...(actions.mayPost ? drag.grab(task) : {})}
    >
      {/* Its own piece: the task glides here from the list, the card stays. */}
      <div data-k={`t:${task.id}`}>
        <p className="agenda-now__label">{t("agenda.day.now")}</p>
        <Link
          to="/org/$orgId/issues/$number"
          params={{ orgId: actions.orgId, number: String(task.number) }}
          className="agenda-open agenda-name"
          draggable={false}
        >
          {task.title}
        </Link>
        <TaskFacts
          task={task}
          now={actions.now}
          until={what.kind === "running" ? clock(what.block.end) : undefined}
        />
      </div>
      {actions.mayPost && (
        <div className="agenda-now__acts" data-nodrag>
          <Button variant="primary" onClick={() => actions.finish(task, true)}>
            {t("agenda.day.done")}
          </Button>
          <Button onClick={() => onLater(task.id)}>{t("agenda.day.later")}</Button>
          <Button aria-expanded={opened} onClick={() => onOpen(opened ? null : task.id)}>
            {t("agenda.day.pass")}
          </Button>
        </div>
      )}
      {opened && <TaskPanel task={task} actions={actions} onClose={() => onOpen(null)} />}
    </div>
  );
}
