import {
  type DougCentralDayTask,
  type DougCentralTaskRef,
  useCompleteDougCentralTask,
  useDougCentralDay,
} from "@dougbot/client";
import { addDays, rangeLabel, sameDay, shortDay, viewRange } from "@dougbot/client/lib/calendar";
import { centralDayView, DUE_GROUPS } from "@dougbot/client/lib/central-day-view";
import { clockAt, dateOnly, formatShortDate, toYmd } from "@dougbot/client/lib/format";
import { Button, Checkbox, DougTileLogo, GroupHeading, Icon, Select, SettingNote, Spinner, useNow } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadingList } from "@/components/LoadingPrimitives";
import { useToast } from "@/lib/toast";
import type { CentralWorkspace, LocalWorkspaces } from "./model";

type DayView = ReturnType<typeof centralDayView>;

export function Day({ workspaces }: { workspaces: LocalWorkspaces }) {
  const { t, i18n } = useTranslation();
  const today = new Date(useNow(60_000));
  const [picked, setPicked] = useState<Date | null>(null);
  const [filter, setFilter] = useState("");
  const orgId = workspaces.has(filter) ? filter : "";
  const { from, to } = viewRange("day", picked ?? today);
  const day = useDougCentralDay(from.toISOString(), to.toISOString());
  const complete = useCompleteDougCentralTask();
  const toast = useToast();
  const finish = (task: DougCentralTaskRef) =>
    complete.mutate(task, {
      onSuccess: () => toast.show(t("centralTools.completed"), "success"),
      onError: () => toast.show(t("centralTools.completeFailed"), "error"),
    });
  const view = day.data && centralDayView(day.data, workspaces, orgId, from, today);
  const partial = !!view?.unavailable.length;
  const canShowEmpty = !partial && !day.isError;
  const move = (step: number) => {
    const next = addDays(from, step);
    setPicked(sameDay(next, today) ? null : next);
  };

  return (
    <section className="dgc-tool" aria-label={t("centralTools.day")}>
      <div className="dgc-day__bar">
        <h2 className="dgc-tool__title" aria-live="polite">
          <time dateTime={toYmd(from)}>{rangeLabel(i18n.language, "day", [from], from)}</time>
        </h2>
        <div className="dgc-day__steps">
          <Button size="sm" icon="chevronLeft" aria-label={t("centralTools.earlier")} onClick={() => move(-1)} />
          <Button size="sm" onClick={() => setPicked(null)} disabled={!picked}>
            {t("centralTools.today")}
          </Button>
          <Button size="sm" icon="chevronRight" aria-label={t("centralTools.later")} onClick={() => move(1)} />
        </div>
        {workspaces.size > 1 && (
          <Select
            size="sm"
            align="end"
            value={orgId}
            onValueChange={setFilter}
            aria-label={t("centralTools.filter")}
            options={[
              { value: "", label: t("centralTools.all") },
              ...Array.from(workspaces.values(), (w) => ({
                value: w.orgId,
                label: w.name,
                leading: <DougTileLogo color={w.color} size={20} />,
              })),
            ]}
          />
        )}
      </div>
      {(day.isError || partial) && (
        <SettingNote
          icon="alert"
          live
          action={
            <Button size="sm" icon="refresh" loading={day.isFetching} onClick={() => void day.refetch()}>
              {t("dougCentral.retry")}
            </Button>
          }
        >
          {day.isError ? t("dougCentral.loadFailed") : t("centralTools.partialDay")}
          {partial && ` ${view.unavailable.map((id) => workspaces.get(id)?.name).join(", ")}`}
        </SettingNote>
      )}
      {day.isPending && <LoadingList avatar={false} />}
      {view && (
        <div className="dgc-day__lists">
          <section aria-label={t("centralTools.agenda")}>
            <GroupHeading title={t("centralTools.agenda")} count={view.events.length} level={3} />
            {view.events.length ? (
              <Agenda view={view} day={from} workspaces={workspaces} />
            ) : canShowEmpty ? (
              <p className="dgc-tool__empty vd-card">{t("centralTools.emptyDay")}</p>
            ) : null}
          </section>
          <section aria-label={t("centralTools.tasks")}>
            <GroupHeading title={t("centralTools.tasks")} count={view.taskCount} level={3} />
            {view.taskCount ? (
              <Tasks
                tasks={view.tasks}
                day={from}
                today={today}
                workspaces={workspaces}
                pending={complete.isPending ? complete.variables : undefined}
                onComplete={finish}
              />
            ) : canShowEmpty ? (
              <p className="dgc-tool__empty vd-card">{t("centralTools.emptyTasks")}</p>
            ) : null}
          </section>
        </div>
      )}
    </section>
  );
}

function Agenda({ view, day, workspaces }: { view: DayView; day: Date; workspaces: LocalWorkspaces }) {
  const { t, i18n } = useTranslation();
  return (
    <ol className="dgc-day__rows vd-card">
      {view.events.map((event) => {
        const { orgId, id, start, end } = event;
        const workspace = workspaces.get(orgId);
        return (
          <li key={`${orgId}:${id}:${start}`}>
            <Link
              className="dgc-day__event"
              to="/org/$orgId/calendar"
              params={{ orgId }}
              search={{ open: id, day: toYmd(day) }}
            >
              <span className="dgc-day__time">
                {event.allDay ? (
                  t("centralTools.allDay")
                ) : (
                  <>
                    <time dateTime={start}>{clockAt(i18n.language, start, day)}</time>
                    {" – "}
                    <time dateTime={end}>{clockAt(i18n.language, end, day)}</time>
                  </>
                )}
                {view.conflicts.has(event) && (
                  <span className="dgc-day__conflict">
                    <Icon name="alert" inline size={14} /> {t("centralTools.conflict")}
                  </span>
                )}
              </span>
              <strong>{event.title}</strong>
              {workspace && (
                <span className="dgc-tool__workspace ac-iconline">
                  <DougTileLogo color={workspace.color} size={16} />
                  {workspace.name}
                </span>
              )}
            </Link>
          </li>
        );
      })}
    </ol>
  );
}

interface TaskActions {
  pending?: DougCentralTaskRef;
  onComplete: (task: DougCentralTaskRef) => void;
}

function Tasks({
  tasks,
  day,
  today,
  workspaces,
  ...actions
}: TaskActions & { tasks: DayView["tasks"]; day: Date; today: Date; workspaces: LocalWorkspaces }) {
  const { t, i18n } = useTranslation();
  const now = toYmd(today);
  return (
    <div className="dgc-day__tasks">
      {DUE_GROUPS.map(
        (key) =>
          tasks[key].length > 0 && (
            <div key={key} className="dgc-day__group vd-card">
              <h4 className="dgc-label" data-late={key === "overdue" || undefined}>
                {key === "selected" ? shortDay(i18n.language, day) : t(`centralTools.${key}`)}
              </h4>
              <ul className="dgc-day__rows">
                {tasks[key].map((task) => (
                  <TaskRow
                    key={`${task.orgId}:${task.id}`}
                    task={task}
                    workspace={workspaces.get(task.orgId)}
                    today={now}
                    {...actions}
                  />
                ))}
              </ul>
            </div>
          ),
      )}
    </div>
  );
}

function TaskRow({
  task,
  workspace,
  today,
  pending,
  onComplete,
}: TaskActions & { task: DougCentralDayTask; workspace?: CentralWorkspace; today: string }) {
  const { t, i18n } = useTranslation();
  const { orgId, id, number, title, dueDate } = task;
  const saving = pending?.orgId === orgId && pending.id === id;
  return (
    <li className="dgc-day__task" aria-busy={saving}>
      <div className="dgc-day__line ac-iconline">
        {saving ? (
          <Spinner size={16} />
        ) : (
          <Checkbox
            checked={false}
            aria-label={t("centralTools.complete", { title })}
            disabled={!!pending || !task.canComplete || workspace?.standing !== "active"}
            onCheckedChange={() => onComplete({ orgId, id })}
          />
        )}
        <Link to="/org/$orgId/issues/$number" params={{ orgId, number: String(number) }}>
          {t("issues.open", { number, title })}
        </Link>
      </div>
      <div className="dgc-day__meta">
        {workspace && (
          <span className="dgc-tool__workspace ac-iconline">
            <DougTileLogo color={workspace.color} size={16} />
            {workspace.name}
          </span>
        )}
        <span>{t(`issues.status.${task.status}`)}</span>
        {task.priority !== "normal" && (
          <span>
            {t("common.joinSentences", { a: t("issues.form.priority"), b: t(`issues.priorityLower.${task.priority}`) })}
          </span>
        )}
        {dueDate && (
          <time dateTime={dueDate} data-late={dueDate < today || undefined}>
            {formatShortDate(i18n.language, dateOnly(dueDate).toISOString(), dueDate.slice(0, 4) !== today.slice(0, 4))}
          </time>
        )}
      </div>
    </li>
  );
}
