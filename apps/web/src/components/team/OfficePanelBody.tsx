import { TASK_MANAGER_POLL_MS, useTaskSteps } from "@dougbot/client";
import { shownName } from "@dougbot/client/lib/shown-name";
import { endedText, taskPlace, taskTitle } from "@dougbot/client/lib/task-manager";
import { type Desk, taskStatus } from "@dougbot/client/lib/team-office";
import { Button, GroupHeading, Select } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { SidePanel } from "@/components/SidePanel";
import { colorOf } from "@/components/Sky";
import { TaskStepsBlock } from "@/components/ToolCalls";
import { useOpenTask } from "@/components/tasks/TaskBits";
import { useDirectory } from "@/hooks/useDirectory";
import { useEscClose } from "@/hooks/useEscClose";
import { OfficeAction, OfficeAgent, OfficeBadge, OfficeTime } from "./OfficeBits";
import { OfficeMonitor, ScreenButton } from "./OfficeMonitor";
import "@/components/threads/threads.css";

type Detail = { desk: Desk; now: number; activity: Record<string, number[]>; stale: boolean };

export type OfficePanelProps = Detail & {
  shown: Desk[];
  select: (id: string) => void;
  onClose: () => void;
};

export function OfficePanelBody({ desk, shown, select, onClose, ...detail }: OfficePanelProps) {
  const { t } = useTranslation();
  useEscClose(onClose);
  const index = shown.indexOf(desk);
  const move = (by: number) => {
    const start = index < 0 && by < 0 ? 0 : index;
    const next = shown[(start + by + shown.length) % shown.length];
    if (next) select(next.agent.id);
  };
  return (
    <SidePanel className="office-panel" label={shownName(desk.agent.name)} onClose={onClose}>
      <header>
        <OfficeAgent desk={desk} />
        {shown.length > 1 && (
          <>
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="chevronLeft"
              aria-label={t("teamOffice.previous")}
              onClick={() => move(-1)}
            />
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="chevronRight"
              aria-label={t("teamOffice.next")}
              onClick={() => move(1)}
            />
          </>
        )}
        <Button size="sm" variant="ghost" iconOnly icon="close" aria-label={t("common.close")} onClick={onClose} />
      </header>
      <Details key={desk.agent.id} desk={desk} {...detail} />
    </SidePanel>
  );
}

function Details({ desk, now, activity, stale }: Detail) {
  const { org, me } = useOrg();
  const { t } = useTranslation();
  const dir = useDirectory(org.id);
  const open = useOpenTask();
  const { agent, tasks, lead, state, hidden } = desk;
  const [picked, pick] = useState(lead?.runId);
  const task = tasks.find((task) => task.runId === picked) ?? lead;
  const last = state === "free" ? desk.last : undefined;
  const source = task ?? last;
  const plan = task?.plan;
  const canOpen = source && (source.background ? source.routine : !source.betweenAgents || task?.delegation?.from);
  const screen = !hidden && !stale && !!task;
  return (
    <>
      <div className="thread-panel__page office-panel__page">
        <section>
          <div className="office-panel__state">
            <OfficeBadge state={task ? taskStatus(task) : state} />
            {task && <OfficeTime task={task} now={now} />}
            {stale && <span role="status">{t("teamOffice.stale")}</span>}
          </div>
          {tasks.length > 1 && (
            <Select
              value={task?.runId}
              onValueChange={pick}
              aria-label={t("teamOffice.task")}
              size="sm"
              renderValue={({ value }) =>
                `${t("teamOffice.task")} · ${tasks.findIndex((item) => item.runId === value) + 1}/${tasks.length}`
              }
              options={tasks.map((item) => ({
                value: item.runId,
                label:
                  item.work?.state === "you"
                    ? [taskTitle(t, item), t("taskManager.state.ok")].join(" · ")
                    : taskTitle(t, item),
              }))}
            />
          )}
          {last && (
            <span>
              {t("teamOffice.last")} · {endedText(t, last, me.user.id, (id) => dir.anyAgent(id)?.name)}
            </span>
          )}
          {source && (
            <>
              <h2>{taskTitle(t, source)}</h2>
              <span>{[taskPlace(t, source), task?.machine?.name].filter(Boolean).join(" · ")}</span>
            </>
          )}
          {task && <OfficeAction task={task} now={now} />}
          {plan && plan.total > 0 && (
            <label className="office-plan">
              {t("teamOffice.plan", plan)}
              <progress value={plan.done} max={plan.total} />
            </label>
          )}
          {hidden > 0 && <span>{t("taskManager.hiddenTasks", { count: hidden })}</span>}
          {!source && !hidden && (
            <span>
              {desk.why
                ? t(`presence.agentWhy.${desk.why}`)
                : state === "free"
                  ? t("teamOffice.idle")
                  : t("teamOffice.active")}
            </span>
          )}
        </section>
        {screen && <OfficeMonitor agentId={agent.id} activity={activity} now={now} working={state === "running"} />}
        {source && (
          <Execution
            key={source.runId}
            runId={source.runId}
            desk={desk}
            working={!!task && taskStatus(task) === "running"}
          />
        )}
      </div>
      <footer>
        {!hidden && !stale && <ScreenButton agentId={agent.id} runningOnly={!task} />}
        {canOpen && (
          <Button size="sm" icon="message" onClick={() => open({ ...source, messageId: task?.work?.card })}>
            {task?.work?.state === "you"
              ? t("teamOffice.review")
              : source.background
                ? t("calendar.openRoutine")
                : t("taskManager.actions.open")}
          </Button>
        )}
        {!canOpen && (
          <Button size="sm" asChild>
            <Link to="/org/$orgId/agents/$agentId" params={{ orgId: org.id, agentId: agent.id }}>
              {t("teamOffice.profile")}
            </Link>
          </Button>
        )}
      </footer>
    </>
  );
}

function Execution({ runId, desk, working }: { runId: string; desk: Desk; working: boolean }) {
  const { org } = useOrg();
  const { t } = useTranslation();
  const dir = useDirectory(org.id);
  const steps = useTaskSteps(org.id, runId, working ? TASK_MANAGER_POLL_MS : false);
  const { refetch } = steps;
  const wasWorking = useRef(working);
  useEffect(() => {
    if (wasWorking.current && !working) void refetch();
    wasWorking.current = working;
  }, [working, refetch]);
  return (
    <section>
      <GroupHeading level={3} title={t("teamOffice.execution")} />
      {steps.isError ? (
        <ErrorState error={steps.error} onRetry={() => void refetch()} />
      ) : steps.isLoading ? (
        <LoadingList count={2} avatar={false} />
      ) : steps.data?.steps.some((s) => s.kind === "tool_call") ? (
        <TaskStepsBlock
          steps={steps.data.steps}
          run={steps.data.run}
          working={working}
          agentName={shownName(desk.agent.name)}
          color={colorOf(dir.anyAgent(desk.agent.id))}
        />
      ) : (
        <span>{t("taskManager.panel.noSteps")}</span>
      )}
    </section>
  );
}
