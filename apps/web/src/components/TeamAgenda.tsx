import type { TeamAgendaTask } from "@dougbot/client";
import { useTeamAgenda } from "@dougbot/client";
import { dateFormat, dateOnly } from "@dougbot/client/lib/format";
import { can } from "@dougbot/client/lib/permissions";
import {
  type AgendaItem,
  type AgendaPerson,
  addDays,
  agendaByAssignee,
  agendaInReview,
  daysBetween,
  localDay,
  TEAM_AGENDA_DAYS,
} from "@dougbot/client/lib/team-agenda";
import { Button, Chip, GroupHeading, Segmented, Select } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import {
  ALL,
  chipDay,
  keyOf,
  type QueueDrag,
  QueueGrip,
  shortDay,
  useTeamQueue,
  WEEK,
  WEEKS_AHEAD,
} from "@/components/agenda/team-queue";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useNow } from "@/hooks/useNow";
import "@/pages/portal.css";

/**
 * "Agenda da equipe" on Home, for owners and administrators: each person's (then each agent's) queue, the tasks they
 * have in the order they are to do them (ADR doug-0022). A task joins the end of its assignee's queue when it reaches
 * them; dragging it by its handle, or its handle's arrow keys, moves it up or down, and that order is the priority.
 * Each row keeps its date as a chip, late ones marked. A strip of days picks one ("Amanhã", "Ter 17"), still in queue
 * order, and the arrows go a week at a time. The portal's cards are tasks with their production day as the due date.
 */
export function TeamAgenda() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const now = useNow(60_000);
  const admin = can(org, "administrator");
  const today = localDay(new Date(now));
  const [weeks, setWeeks] = useState(0);
  const [day, setDay] = useState<string>(WEEK);
  const from = addDays(today, weeks * TEAM_AGENDA_DAYS);
  const agenda = useTeamAgenda(org.id, from, TEAM_AGENDA_DAYS, admin).data;
  const [picked, setPicked] = useState(ALL);
  const name = (a: TeamAgendaTask["assignee"]) =>
    a.type === "agent"
      ? (dir.anyAgent(a.id)?.name ?? t("channel.unknownAgent"))
      : (dir.memberById.get(a.id)?.name ?? t("channel.unknownPerson"));
  const everyone = agenda ? agendaByAssignee(agenda, name) : [];
  const inReviewAll = agenda ? agendaInReview(agenda) : [];
  const { drag, said, moveTo, days, shownDay, chosen, counts, list, total } = useTeamQueue(
    org.id,
    everyone,
    today,
    from,
    day,
    picked,
  );
  // Nothing at all to do or in review, this week or late: Home shows nothing here. Another week keeps the strip to come back.
  if (!admin || !agenda || (weeks === 0 && everyone.length === 0 && inReviewAll.length === 0)) return null;

  const inReviewShown = chosen
    ? inReviewAll.filter((task) => `${task.assignee.type}:${task.assignee.id}` === picked)
    : inReviewAll;
  const goWeek = (n: number) => {
    setWeeks(n);
    setDay(WEEK);
  };
  return (
    <section className="home-sec team-agenda" aria-label={t("home.agenda.title")}>
      <GroupHeading
        title={t("home.agenda.title")}
        count={total}
        aside={
          everyone.length > 1 ? (
            <Select
              size="sm"
              align="end"
              aria-label={t("home.agenda.who")}
              value={chosen ? picked : ALL}
              onValueChange={setPicked}
              options={[
                { value: ALL, label: t("home.agenda.everyone") },
                ...everyone.map((p) => ({
                  value: keyOf(p),
                  label: name(p.assignee),
                  leading: <ActorAvatar actor={p.assignee} name={name(p.assignee)} size="xs" />,
                })),
              ]}
            />
          ) : null
        }
      />
      <div className="team-agenda__days">
        <Button
          size="sm"
          variant="ghost"
          icon="chevronLeft"
          iconOnly
          aria-label={t("home.agenda.prevWeek")}
          disabled={weeks === 0}
          onClick={() => goWeek(weeks - 1)}
        />
        <Segmented
          size="sm"
          className="team-agenda__strip"
          label={t("home.agenda.pickDay")}
          value={shownDay ?? WEEK}
          onValueChange={setDay}
          options={[
            { value: WEEK, label: t(weeks === 0 ? "home.agenda.thisWeek" : "home.agenda.wholeWeek") },
            ...days.map((d) => ({
              value: d,
              label: chipDay(t, i18n.language, d, today),
              hint: counts.get(d) || undefined,
            })),
          ]}
        />
        <Button
          size="sm"
          variant="ghost"
          icon="chevronRight"
          iconOnly
          aria-label={t("home.agenda.nextWeek")}
          disabled={weeks >= WEEKS_AHEAD}
          onClick={() => goWeek(weeks + 1)}
        />
      </div>
      {list.length > 0 ? (
        <div className="team-agenda__people">
          {list.map((p) => (
            <PersonAgenda
              key={keyOf(p)}
              lane={keyOf(p)}
              person={p}
              name={name(p.assignee)}
              today={today}
              drag={drag}
              onStep={(id, index) => moveTo(keyOf(p), id, index)}
            />
          ))}
        </div>
      ) : (
        <p className="list-card team-agenda__none">{shownDay ? t("home.agenda.noneDay") : t("home.agenda.noneWeek")}</p>
      )}
      {inReviewShown.length > 0 && (
        <details className="list-card team-agenda__review">
          <summary className="team-agenda__review-sum">
            <span>{t("home.agenda.inReviewGroup", { count: inReviewShown.length })}</span>
          </summary>
          <ul className="home-tasks__list" aria-label={t("home.agenda.status.in_review")}>
            {inReviewShown.map((task) => (
              <li key={`${task.id}:${task.assignee.type}:${task.assignee.id}`}>
                <Link
                  className="home-tasks__row"
                  to="/org/$orgId/issues/$number"
                  params={{ orgId: org.id, number: String(task.number) }}
                >
                  <span className="home-tasks__text">
                    <span className="home-tasks__title">{task.title}</span>
                    <span className="home-tasks__meta">
                      <span className="tabular">#{task.number}</span>
                      <span>{name(task.assignee)}</span>
                      {task.project && <span>{task.project.name}</span>}
                    </span>
                  </span>
                  <span className="home-tasks__chips">
                    <Chip tone="info">{t("home.agenda.status.in_review")}</Chip>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="ac-visually-hidden" aria-live="polite">
        {said}
      </p>
    </section>
  );
}

function PersonAgenda({
  lane,
  person,
  name,
  today,
  drag,
  onStep,
}: {
  lane: string;
  person: AgendaPerson;
  name: string;
  today: string;
  drag: QueueDrag;
  /** The keyboard's move: `id` to `index` among the others. */
  onStep: (id: string, index: number) => void;
}) {
  const { t } = useTranslation();
  const todayCount = person.tasks.filter((i) => i.task.dueDate === today).length;
  const summary = [
    person.now > 0 ? t("home.agenda.nowCount", { count: person.now }) : "",
    person.late > 0 ? t("home.agenda.lateCount", { count: person.late }) : "",
    todayCount > 0 ? t("home.agenda.todayCount", { count: todayCount }) : "",
    t("home.agenda.total", { count: person.count }),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <section className="list-card team-agenda__person" aria-label={name}>
      <header className="team-agenda__who">
        <ActorAvatar actor={person.assignee} name={name} size="sm" />
        <span className="team-agenda__name">{name}</span>
        <span className="team-agenda__sum">{summary}</span>
      </header>
      <ol className="home-tasks__list team-queue" data-queue={lane} aria-label={t("home.agenda.queue.list", { name })}>
        {person.tasks.map((item, i) => (
          <QueueRow
            key={item.task.id}
            item={item}
            place={i + 1}
            today={today}
            drag={drag}
            onStep={(step) => {
              const index = i + step;
              if (index < 0 || index >= person.tasks.length) return;
              onStep(item.task.id, index);
            }}
          />
        ))}
      </ol>
    </section>
  );
}

function QueueRow({
  item,
  place,
  today,
  drag,
  onStep,
}: {
  item: AgendaItem;
  place: number;
  today: string;
  drag: QueueDrag;
  onStep: (step: -1 | 1) => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const { task, kind } = item;
  const drop = drag.drop?.id === task.id ? drag.drop.where : undefined;
  return (
    <li
      className="team-queue__row"
      data-queue-row={task.id}
      data-drop={drop}
      data-lifted={drag.lifted === task.id || undefined}
      data-kind={kind}
    >
      <QueueGrip className="team-queue__grip" task={task} drag={drag} onStep={onStep} />
      <span className="team-queue__place tabular" aria-hidden="true">
        {place}
      </span>
      <Link
        className="home-tasks__row team-queue__task"
        to="/org/$orgId/issues/$number"
        params={{ orgId: org.id, number: String(task.number) }}
        draggable={false}
      >
        <span className="home-tasks__text">
          <span className="home-tasks__title">{task.title}</span>
          <span className="home-tasks__meta">
            <span className="tabular">#{task.number}</span>
            {task.project && <span>{task.project.name}</span>}
          </span>
        </span>
        <span className="home-tasks__chips">
          {kind === "late" && task.dueDate && (
            <Chip tone="waiting" icon="alert">
              {t("home.agenda.wasDue", { when: shortDay(i18n.language, task.dueDate) })}
            </Chip>
          )}
          {kind !== "late" && task.dueDate && (
            <Chip icon="calendar">
              {t("home.agenda.due", { when: dayLabel(t, i18n.language, task.dueDate, today) })}
            </Chip>
          )}
          {kind === "now" && <Chip tone="info">{t(`home.agenda.status.${task.status as "in_progress"}`)}</Chip>}
          {task.priority === "high" && <Chip tone="waiting">{t("home.agenda.high")}</Chip>}
          {task.blocked && <Chip tone="waiting">{t("home.agenda.blocked")}</Chip>}
        </span>
      </Link>
    </li>
  );
}

function dayLabel(t: TFunction, locale: string, day: string, today: string) {
  const away = daysBetween(today, day);
  if (away === 0) return t("home.agenda.todayShort");
  if (away === 1) return t("home.agenda.tomorrowShort");
  return dateFormat(locale, { weekday: "long", day: "numeric" }).format(dateOnly(day));
}
