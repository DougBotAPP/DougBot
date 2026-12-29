import type { AgendaTask } from "@dougbot/client";
import { atMinutes, lengthsFor, shortLength, taskMinutes } from "@dougbot/client/lib/agenda";
import { shortDay } from "@dougbot/client/lib/calendar";
import { dateOnly, formatTime, toYmd } from "@dougbot/client/lib/format";
import { Button, DatePicker, Icon, Menu, MenuItem } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { type HTMLAttributes, type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { lateWords, repeatWords } from "./words";

/** What a person can do with a task from the Agenda. */
export interface TaskActions {
  orgId: string;
  now: Date;
  /** `now`'s day. */
  today: string;
  finish: (task: AgendaTask, done: boolean) => void;
  /** On that day; `minutes` null: no time. */
  place: (task: AgendaTask, ymd: string, minutes: number | null) => void;
  setLength: (task: AgendaTask, minutes: number) => void;
  give: (task: AgendaTask, agentId: string) => void;
  stopRepeat: (task: AgendaTask) => void;
  /** Free starts today for so long. */
  starts: (task: AgendaTask) => number[];
  /** The agents the person may hand a task to. */
  agents: { id: string; name: string }[];
  nameOf: (agentId: string) => string;
  mayPost: boolean;
}

/** The facts under a task's name: late first, then how it repeats, its project and how long (or until when). */
export function TaskFacts({ task, now, until }: { task: AgendaTask; now: Date; until?: string }) {
  const { t, i18n } = useTranslation();
  const late = lateWords(t, i18n.language, task, now);
  const due = task.dueDate && task.dueDate > toYmd(now) && task.dueDate !== task.day ? task.dueDate : null;
  return (
    <div className="agenda-facts">
      {late && <span className="agenda-late">{late}</span>}
      {task.blocked && <span className="agenda-late">{t("agenda.day.blocked")}</span>}
      {task.priority === "high" && (
        <span>
          <Icon name="flag" size={14} />
          {t("agenda.write.high")}
        </span>
      )}
      {due && <span>{t("agenda.day.due", { date: shortDay(i18n.language, dateOnly(due)) })}</span>}
      {task.repeat && (
        <span>
          <Icon name="repeat" size={14} />
          {repeatWords(t, i18n.language, task.repeat)}
        </span>
      )}
      {task.project && <span>{task.project.name}</span>}
      <span>{until ? t("agenda.day.until", { time: until }) : shortLength(taskMinutes(task))}</span>
    </div>
  );
}

/** The round mark that finishes a task, or opens it again. */
export function TaskCheck({ task, done = false, actions }: { task: AgendaTask; done?: boolean; actions: TaskActions }) {
  const { t } = useTranslation();
  // Filled on the press, a moment before the task leaves: the hand sees what it did.
  const [pressed, setPressed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <button
      type="button"
      className="agenda-check"
      data-nodrag
      data-on={done || pressed || undefined}
      disabled={!actions.mayPost}
      aria-label={t(done ? "agenda.day.uncheck" : "agenda.day.check", { title: task.title })}
      onClick={() => {
        if (done) return actions.finish(task, false);
        if (timer.current !== null) return;
        setPressed(true);
        timer.current = setTimeout(() => {
          timer.current = null;
          setPressed(false);
          actions.finish(task, true);
        }, 180);
      }}
    >
      <Icon name="check" size={14} strokeWidth={2.6} />
    </button>
  );
}

/** A task on the day or among the ones with no time. A press on its name opens what can be done with it. */
export function TaskCard({
  task,
  done = false,
  open,
  onOpen,
  actions,
  ...rest
}: {
  task: AgendaTask;
  done?: boolean;
  open: boolean;
  onOpen: (open: boolean) => void;
  actions: TaskActions;
} & HTMLAttributes<HTMLDivElement>) {
  return (
    <div className="agenda-card agenda-task" data-done={done || undefined} data-open={open || undefined} {...rest}>
      <TaskCheck task={task} done={done} actions={actions} />
      <div className="agenda-card__text">
        {done ? (
          <span className="agenda-name">{task.title}</span>
        ) : (
          <button type="button" className="agenda-open" aria-expanded={open} onClick={() => onOpen(!open)}>
            <span className="agenda-name">{task.title}</span>
          </button>
        )}
        {!done && <TaskFacts task={task} now={actions.now} />}
        {open && !done && <TaskPanel task={task} actions={actions} onClose={() => onOpen(false)} />}
      </div>
    </div>
  );
}

const AGENTS_SHOWN = 3;

/** When, how long and who: the choices a finger has where the mouse drags. */
export function TaskPanel({ task, actions, onClose }: { task: AgendaTask; actions: TaskActions; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const labels = {
    previousMonth: t("common.previousMonth"),
    nextMonth: t("common.nextMonth"),
    choose: t("common.chooseDate"),
  };
  const { now } = actions;
  const today = toYmd(now);
  const tomorrow = toYmd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const after = (run: () => void) => () => {
    onClose();
    run();
  };
  const place = (ymd: string, minutes: number | null) => after(() => actions.place(task, ymd, minutes));
  const day = task.day ?? task.dueDate;
  const others = actions.agents.slice(AGENTS_SHOWN);
  return (
    <div className="agenda-panel" data-nodrag>
      {actions.mayPost && (
        <>
          <Choice label={t("agenda.task.when")}>
            {actions.starts(task).map((m) => (
              <Button key={m} size="sm" onClick={place(today, m)}>
                {formatTime(i18n.language, atMinutes(today, m).toISOString())}
              </Button>
            ))}
            {day !== null && day > today && (
              <Button size="sm" onClick={place(today, null)}>
                {t("agenda.task.today")}
              </Button>
            )}
            {day !== tomorrow && (
              <Button size="sm" onClick={place(tomorrow, null)}>
                {t("agenda.task.tomorrow")}
              </Button>
            )}
            {task.at && day !== null && (
              <Button size="sm" onClick={place(day < today ? today : day, null)}>
                {t("agenda.task.noTime")}
              </Button>
            )}
            <DatePicker
              size="sm"
              short
              value={day ?? ""}
              min={today}
              locale={i18n.language}
              labels={labels}
              placeholder={labels.choose}
              aria-label={t("agenda.task.when")}
              onChange={(ymd) => ymd && place(ymd, null)()}
            />
          </Choice>
          <Choice label={t("agenda.task.length")}>
            {lengthsFor(task).map((m) => (
              <Button
                key={m}
                size="sm"
                aria-pressed={taskMinutes(task) === m}
                onClick={() => actions.setLength(task, m)}
              >
                {shortLength(m)}
              </Button>
            ))}
          </Choice>
          {actions.agents.length > 0 && (
            <Choice label={t("agenda.task.who")}>
              <Button size="sm" aria-pressed onClick={onClose}>
                {t("agenda.task.me")}
              </Button>
              {actions.agents.slice(0, AGENTS_SHOWN).map((a) => (
                <Button key={a.id} size="sm" className="agenda-who" onClick={after(() => actions.give(task, a.id))}>
                  <ActorAvatar actor={{ type: "agent", id: a.id }} size="xs" name={a.name} />
                  {a.name}
                </Button>
              ))}
              {others.length > 0 && (
                <Menu
                  label={t("agenda.task.who")}
                  trigger={
                    <Button size="sm">
                      {t("agenda.task.others")}
                      <Icon name="chevronDown" size={16} />
                    </Button>
                  }
                >
                  {others.map((a) => (
                    <MenuItem
                      key={a.id}
                      leading={<ActorAvatar actor={{ type: "agent", id: a.id }} size="sm" name={a.name} />}
                      onSelect={after(() => actions.give(task, a.id))}
                    >
                      {a.name}
                    </MenuItem>
                  ))}
                </Menu>
              )}
            </Choice>
          )}
        </>
      )}
      <div className="agenda-panel__foot">
        <Link
          to="/org/$orgId/issues/$number"
          params={{ orgId: org.id, number: String(task.number) }}
          className="ac-btn ac-btn--ghost ac-btn--sm"
        >
          {t("agenda.task.open")}
        </Link>
        {task.repeat && actions.mayPost && (
          <Button size="sm" variant="ghost" onClick={after(() => actions.stopRepeat(task))}>
            {t("agenda.task.noRepeat")}
          </Button>
        )}
      </div>
    </div>
  );
}

function Choice({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a line of buttons under its name, no form
    <div role="group" aria-label={label} className="agenda-choice">
      <p>{label}</p>
      <div>{children}</div>
    </div>
  );
}
