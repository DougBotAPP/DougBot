import type { AgendaTask } from "@dougbot/client";
import { useAgendaDay } from "@dougbot/client";
import {
  type AgendaDay,
  type AgendaNow,
  agendaDay,
  clashAt,
  minutesOf,
  shortLength,
  taskMinutes,
} from "@dougbot/client/lib/agenda";
import { mayAsk } from "@dougbot/client/lib/audience";
import { upperFirst } from "@dougbot/client/lib/format";
import { can } from "@dougbot/client/lib/permissions";
import { rightHandOf } from "@dougbot/client/lib/right-hand";
import { PageHeader } from "@dougbot/ui";
import { useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { AgendaTabs } from "@/components/agenda/AgendaTabs";
import { Capture, type Draft } from "@/components/agenda/Capture";
import { Side } from "@/components/agenda/Side";
import type { TaskActions } from "@/components/agenda/TaskCard";
import { Timeline } from "@/components/agenda/Timeline";
import { type AgendaDrop, useAgendaDrag } from "@/components/agenda/useAgendaDrag";
import { useGlide } from "@/components/agenda/useGlide";
import { WeekGrid } from "@/components/agenda/WeekGrid";
import { useActors } from "@/components/actors";
import { Proposal } from "@/components/calendar/Proposal";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useNow } from "@/hooks/useNow";
import { useToast } from "@/lib/toast";
import "./agenda.css";

/**
 * The Agenda (docs/adr/doug-0221-agenda.md): the person's day as one list, their meetings, their tasks and the free
 * time between. A line at the top takes a task as it is said, the lit card says what to do now, and what agents have of
 * the person's stands beside it. Every change shows at once and has its Desfazer.
 */
export function AgendaPage({ view, now: fixed }: { view: "today" | "week"; now?: Date }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const actors = useActors();
  const ticking = useNow(fixed ? false : 30_000);
  const now = fixed ?? new Date(ticking);
  const dir = useDirectory(org.id);
  const agents = dir.agents.filter((a) => mayAsk(org, a)).map((a) => ({ id: a.id, name: a.name, handle: a.handle }));
  const doug = rightHandOf(dir.agents);
  const mayPost = can(org, "post");

  const [open, setOpen] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const root = useRef<HTMLDivElement>(null);

  const {
    read,
    data,
    day,
    what,
    today,
    nowMinutes,
    clock,
    count,
    fits,
    finish,
    place,
    give,
    later,
    fit,
    add,
    setLength,
    stopRepeat,
    starts,
  } = useAgendaDay({
    orgId: org.id,
    now,
    t,
    locale: i18n.language,
    say: (text, tone, undo) =>
      toast.show(text, tone, undo && { label: t("agenda.undo"), run: () => void undo() }),
    nameOf: (id) => actors.name({ type: "agent", id }),
    onChange: () => setOpen(null),
  });

  const drop = (task: AgendaTask, to: AgendaDrop) => {
    if (to.kind === "gap") return place(task, today, to.time);
    if (to.kind === "agent") return void give(task, to.agentId);
    if (to.kind === "loose") return task.at || task.day !== today ? place(task, today, null) : undefined;
    const at = task.at ? minutesOf(new Date(task.at)) : null;
    if ((task.day ?? task.dueDate) === to.ymd) return;
    // It keeps its hour on the new day, unless something is there already.
    const there = agendaDay(data, to.ymd, now);
    const free =
      at !== null && !clashAt(there.blocks, at, taskMinutes(task), task.id) && (to.ymd !== today || at >= nowMinutes);
    place(task, to.ymd, free ? at : null);
  };
  const drag = useAgendaDrag(drop);

  const actions: TaskActions = {
    orgId: org.id,
    now,
    today,
    mayPost,
    finish,
    place,
    give: (task, agentId) => void give(task, agentId),
    setLength,
    stopRepeat,
    starts,
    agents,
    nameOf: (id) => actors.name({ type: "agent", id }),
  };

  useGlide(
    root,
    JSON.stringify([
      view,
      open,
      draft && [draft.ymd, draft.time],
      what.kind,
      data.tasks.map((x) => [x.id, x.day, x.at, x.minutes]),
      data.done.length,
      data.team.map((x) => x.id),
    ]),
  );

  const date = upperFirst(
    new Intl.DateTimeFormat(i18n.language, { weekday: "long", day: "numeric", month: "long" }).format(now),
    i18n.language,
  );
  const nothing = data.events.length + data.tasks.length + data.done.length === 0;

  return (
    <div className="page page--full agenda" ref={root}>
      <PageHeader
        title={view === "week" ? t("agenda.head.week") : <Headline day={day} what={what} now={nowMinutes} clock={clock} />}
        meta={
          [date, count].filter(Boolean).join(", ")
        }
        actions={<AgendaTabs value={view} />}
      />
      {mayPost && (
        <Capture
          now={now}
          today={day}
          agents={agents}
          fits={fits}
          onDraft={setDraft}
          onAdd={add}
        />
      )}
      {view === "today" && data.proposals.length > 0 && (
        <div className="agenda-stack">
          {data.proposals.map((p) => (
            <Proposal key={p.id} proposal={p} />
          ))}
        </div>
      )}
      {read.isError && !read.data ? (
        <ErrorState error={read.error} onRetry={() => void read.refetch()} />
      ) : !read.data ? (
        <LoadingList count={5} />
      ) : view === "week" ? (
        <WeekGrid
          data={data}
          draft={draft && !draft.agentId ? draft : null}
          open={open}
          onOpen={setOpen}
          actions={actions}
          drag={drag}
        />
      ) : (
        <div className="agenda-cols">
          <div>
            <Timeline
              day={day}
              what={what}
              draft={draft && !draft.agentId && draft.ymd === today ? draft : null}
              open={open}
              onOpen={setOpen}
              actions={actions}
              drag={drag}
              onLater={later}
            />
            {nothing && mayPost && <p className="agenda-empty">{t("agenda.empty.write")}</p>}
          </div>
          <Side
            data={data}
            day={day}
            what={what}
            draft={draft && !draft.agentId && draft.ymd === today ? draft : null}
            open={open}
            onOpen={setOpen}
            actions={actions}
            drag={drag}
            onFit={fit}
            doug={doug ? { id: doug.id, name: doug.name } : null}
          />
        </div>
      )}
    </div>
  );
}

/** What the day says in one line: how long is free and until when. */
function Headline({
  day,
  what,
  now,
  clock,
}: {
  day: AgendaDay;
  what: AgendaNow;
  now: number;
  clock: (minutes: number) => string;
}) {
  const { t } = useTranslation();
  if (what.kind === "running") return t("agenda.head.busy", { time: clock(what.block.end) });
  if (!what.next) return t(day.blocks.length > 0 || day.loose.length > 0 ? "agenda.head.rest" : "agenda.head.empty");
  return (
    <Trans
      t={t}
      i18nKey="agenda.head.free"
      values={{ length: shortLength(what.next.start - now), time: clock(what.next.start) }}
      components={[<em key="free" />]}
    />
  );
}
