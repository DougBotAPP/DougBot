import type { Agenda, AgendaTask } from "@dougbot/client";
import { type AgendaDay, type AgendaNow, type TeamRow, teamRows, undatedTasks } from "@dougbot/client/lib/agenda";
import { Button, Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import type { Draft } from "./Capture";
import { type TaskActions, TaskCard } from "./TaskCard";
import { type Drag, Ghost } from "./Timeline";

const TEAM_SHOWN = 4;

/** Beside the day: what has no time yet, what nobody gave a date, and what the team is doing for the person. */
export function Side({
  data,
  day,
  what,
  draft,
  open,
  onOpen,
  actions,
  drag,
  onFit,
  doug,
}: {
  data: Agenda;
  day: AgendaDay;
  what: AgendaNow;
  draft: Draft | null;
  open: string | null;
  onOpen: (id: string | null) => void;
  actions: TaskActions;
  drag: Drag;
  onFit: () => void;
  /** The right hand, whose face is on the button that arranges the day. */
  doug: { id: string; name: string } | null;
}) {
  const { t } = useTranslation();
  const loose = day.loose.filter((task) => what.kind !== "task" || task.id !== what.task.id);
  const undated = undatedTasks(data);
  const [showUndated, setShowUndated] = useState(false);
  const card = (task: AgendaTask) => (
    <div key={task.id} data-k={`t:${task.id}`}>
      <TaskCard
        task={task}
        open={open === task.id}
        onOpen={(on) => onOpen(on ? task.id : null)}
        actions={actions}
        data-away={drag.dragging === task.id || undefined}
        {...(actions.mayPost ? drag.grab(task) : {})}
      />
    </div>
  );
  return (
    <div className="agenda-side">
      <section data-drop="loose" data-over={drag.over?.kind === "loose" || undefined}>
        <h2>{t("agenda.side.loose")}</h2>
        <div className="agenda-stack">
          {draft && draft.time === null && (
            <div data-k="draft">
              <Ghost draft={draft} />
            </div>
          )}
          {loose.map(card)}
          {loose.length === 0 && !draft && <p className="agenda-empty">{t("agenda.side.placed")}</p>}
          {loose.length > 0 && actions.mayPost && (
            <Button block onClick={onFit} data-k="fit" className="agenda-fit">
              {doug && <ActorAvatar actor={{ type: "agent", id: doug.id }} name={doug.name} size="xs" />}
              {t("agenda.side.fit")}
            </Button>
          )}
        </div>
      </section>
      {undated.length > 0 && (
        <section>
          <h2>
            <button type="button" aria-expanded={showUndated} onClick={() => setShowUndated((v) => !v)}>
              {t("agenda.side.undated")}
              <span className="agenda-count">{undated.length}</span>
              <Icon name="chevronDown" size={16} />
            </button>
          </h2>
          {showUndated && <div className="agenda-stack">{undated.map(card)}</div>}
        </section>
      )}
      <Team data={data} actions={actions} drag={drag} />
      {!data.calendar.connected && (
        <section className="agenda-connect">
          <p>{t("agenda.empty.calendar")}</p>
          <Link
            to="/org/$orgId/settings/$section"
            params={{ orgId: actions.orgId, section: "connectors" }}
            className="ac-btn ac-btn--secondary ac-btn--sm"
          >
            {t("agenda.empty.connect")}
          </Link>
        </section>
      )}
    </div>
  );
}

function Team({ data, actions, drag }: { data: Agenda; actions: TaskActions; drag: Drag }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const rows = teamRows(
    data.team,
    actions.agents.map((a) => a.id),
  );
  if (rows.length === 0) return null;
  return (
    <section>
      <h2>{t("agenda.side.team")}</h2>
      <div className="agenda-team">
        {rows.slice(0, all ? undefined : TEAM_SHOWN).map((row) => (
          <Mate key={row.agentId} row={row} actions={actions} drag={drag} />
        ))}
      </div>
      {!all && rows.length > TEAM_SHOWN && (
        <Button variant="ghost" size="sm" onClick={() => setAll(true)}>
          {t("agenda.side.all")}
        </Button>
      )}
    </section>
  );
}

/** An agent: what of the person's it has, and a place to let a task go on. */
function Mate({ row, actions, drag }: { row: TeamRow; actions: TaskActions; drag: Drag }) {
  const { t } = useTranslation();
  const name = actions.nameOf(row.agentId);
  const { item } = row;
  const mayAsk = actions.agents.some((a) => a.id === row.agentId);
  const over = drag.over?.kind === "agent" && drag.over.agentId === row.agentId;
  const state = item?.state === "running" ? null : t(`agenda.side.${item ? (item.state ?? "queued") : "free"}`);
  return (
    <div
      className="agenda-mate"
      data-k={`a:${row.agentId}`}
      data-drop={mayAsk ? `agent:${row.agentId}` : undefined}
      data-over={over || undefined}
    >
      <div className="agenda-mate__head">
        <ActorAvatar actor={{ type: "agent", id: row.agentId }} name={name} size="md" />
        <span className="agenda-name">{name}</span>
        {!item && <span className="agenda-mate__state">{state}</span>}
      </div>
      {item && (
        <Link
          to="/org/$orgId/issues/$number"
          params={{ orgId: actions.orgId, number: String(item.number) }}
          className="agenda-open agenda-mate__task"
          draggable={false}
        >
          {item.title}
        </Link>
      )}
      {item?.state === "review" ? (
        <Link
          to="/org/$orgId/issues/$number"
          params={{ orgId: actions.orgId, number: String(item.number) }}
          className="ac-btn ac-btn--primary ac-btn--sm"
          aria-label={`${t("agenda.side.review")}: ${item.title}`}
        >
          {t("agenda.side.review")}
        </Link>
      ) : (
        item && state && <span className={item.state ? "agenda-late" : "agenda-mate__state"}>{state}</span>
      )}
      {row.more > 0 && <span className="agenda-mate__state">{t("agenda.side.more", { count: row.more })}</span>}
    </div>
  );
}
