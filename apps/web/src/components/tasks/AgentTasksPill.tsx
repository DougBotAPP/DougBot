import { agentSummary, taskState } from "@dougbot/client/lib/task-manager";
import { Button, Icon } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { AgentSpinner } from "@/components/AgentAvatar";
import { WaitMark } from "@/components/RequestCard";
import { useAgentTasks } from "./agent-tasks-context";

/**
 * In a DM's header (ADR 0128), while the agent has tasks the person can see: the orbit (or the waiting mark),
 * "3 tarefas · 1 espera você" and a chevron. It opens and closes the agent's tasks in the side panel.
 * Kept separate from `AgentTasksPanel` so `ChannelPage`'s lazy import of the panel stays split out of `DmPage`.
 */
export function AgentTasksPill() {
  const { t } = useTranslation();
  const control = useAgentTasks();
  if (!control || control.tasks.length === 0) return null;
  const { tasks, open, toggle } = control;
  const { waiting } = agentSummary(tasks);
  const working = tasks.find((task) => taskState(task) === "working");
  const words = t("taskManager.tasks", { count: tasks.length });
  const wait = waiting > 0 ? t("taskManager.waiting", { count: waiting }) : null;
  // On a phone only the counts show, as the phone app's badge: the words took the agent's name down to "O…".
  return (
    <Button
      size="sm"
      className="tm-pill"
      aria-label={wait ? `${words} · ${wait}` : words}
      aria-expanded={open}
      onClick={toggle}
    >
      <span className="tm-pill__mark" aria-hidden="true">
        {working ? <AgentSpinner agentId={working.agentId} size={14} /> : <WaitMark />}
      </span>
      <span className="tm-pill__words" aria-hidden="true">
        {words}
        {wait && <span className="tm-pill__wait">{` · ${wait}`}</span>}
      </span>
      <span className="tm-pill__count" aria-hidden="true">
        {tasks.length}
        {working && wait && (
          <>
            <WaitMark />
            <span className="tm-pill__wait">{waiting}</span>
          </>
        )}
      </span>
      <Icon name="chevronRight" size={14} className="tm-pill__chevron" />
    </Button>
  );
}
