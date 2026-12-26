import { matchesWords } from "@dougbot/ui/search";
import type { TFunction } from "i18next";
import type { AgentStatus, AiStatus, ManagedTask, TaskManagerView, TeamAgent } from "../api/types";
import { durationText } from "./computer-queue";
import { aiStateOf } from "./no-ai";
import { agentFaceOf, agentStatusText, agentWhyKey } from "./presence";
import { groupLead, hiddenCount, taskSince, tasksOf, taskTitle } from "./task-manager";

export const officeFilters = ["all", "running", "waiting", "free", "other"] as const;
export type OfficeFilter = (typeof officeFilters)[number];
export type OfficeState = "running" | "waiting" | "queued" | "free" | "offline" | "private";

export function taskStatus(task: ManagedTask) {
  if (task.status === "queued" || task.held === "computer_busy" || task.wait?.code === "work_queue") return "queued";
  return task.status === "running" ? "running" : "waiting";
}

const priority: Record<OfficeState, number> = { running: 0, waiting: 1, queued: 2, private: 3, free: 4, offline: 5 };

export function officeDesks(
  agents: TeamAgent[],
  view: TaskManagerView,
  statuses: AgentStatus[],
  ai: AiStatus | undefined,
) {
  const presence = new Map(statuses.map((s) => [s.agentId, s]));
  return agents
    .map((agent) => {
      const tasks = tasksOf(view.tasks, agent.id);
      const lead = tasks.length ? groupLead({ tasks }) : undefined;
      const status = presence.get(agent.id);
      const hidden = hiddenCount(view.hidden, agent.id);
      const { presence: face, noAi } = agentFaceOf(status, aiStateOf(ai, agent.id), !status && agent.busy);
      const why = agentWhyKey(face, noAi);
      const last = view.ended.find((task) => task.agentId === agent.id);
      // A private task only carries a count. Never borrow the previous task's description for it.
      const finished = status?.work && view.ended.some((task) => task.runId === status.work?.runId);
      function currentState(): OfficeState {
        if (lead) return taskStatus(lead);
        if (hidden) return "private";
        if (why) return "offline";
        if (finished) return "free";
        if (face === "working" || status?.work?.state === "working") return "running";
        if (status?.work?.state === "queued") return "queued";
        if (status?.work && status.work.state !== "later") return "waiting";
        return "free";
      }
      const state = currentState();
      const filter = state === "queued" ? "waiting" : state === "offline" || state === "private" ? "other" : state;
      return {
        agent,
        tasks,
        lead,
        status,
        last,
        hidden,
        state,
        filter,
        why,
        review: tasks.find((task) => task.work?.state === "you"),
      };
    })
    .sort((a, b) => priority[a.state] - priority[b.state] || a.agent.name.localeCompare(b.agent.name));
}
export type Desk = ReturnType<typeof officeDesks>[number];

export function deskTitle(t: TFunction, d: Desk) {
  if (d.lead) return taskTitle(t, d.lead);
  if (d.hidden) return t("taskManager.hiddenTasks", { count: d.hidden });
  if (d.why) return t(`presence.agentWhy.${d.why}`);
  if (d.state === "free" && d.last) return taskTitle(t, d.last);
  const line = d.status?.status && agentStatusText(t, d.status.status);
  if (line) return line.text;
  return d.state === "free" ? t("teamOffice.idle") : t("teamOffice.active");
}

export function matchesDesk(t: TFunction, desk: Desk, query: string) {
  if (!query.trim()) return true;
  const { name, role, handle } = desk.agent;
  const words = desk.tasks.flatMap((task) => [
    taskTitle(t, task),
    task.channelName,
    task.now?.detail,
    task.now?.connector,
    task.brain,
    task.now?.tool,
    task.machine?.name,
  ]);
  return matchesWords([name, role, handle, ...words].join(" "), query);
}

export function remaining(task: ManagedTask, now: number) {
  if (taskStatus(task) !== "running" || !task.estimateAt) return null;
  const end = Date.parse(task.estimateAt);
  return Number.isFinite(end) ? end - now : null;
}

export function elapsed(task: ManagedTask, now: number) {
  const start =
    taskStatus(task) === "running"
      ? taskSince(task)
      : Date.parse(task.wait?.since ?? task.work?.since ?? task.createdAt);
  return Math.max(0, now - start);
}

export function estimateText(t: TFunction, task: ManagedTask, now: number) {
  if (taskStatus(task) !== "running") return null;
  const left = remaining(task, now);
  if (left === null) return t("teamOffice.unknown");
  if (left <= 0) return t("teamOffice.overdue");
  if (left < 60_000) return t("teamOffice.soon");
  return t("teamOffice.eta", { time: durationText(t, left) });
}

export function officeList(t: TFunction, desks: Desk[], query: string, filter: OfficeFilter) {
  const matches = desks.filter((d) => matchesDesk(t, d, query));
  const options = officeFilters
    .filter((k) => k !== "other" || filter === k || desks.some((d) => d.filter === k))
    .map((key) => ({
      key,
      label: key === "all" ? t("taskManager.all") : t(`teamOffice.${key}`),
      count: key === "all" ? matches.length : matches.filter((d) => d.filter === key).length,
    }));
  return { options, shown: matches.filter((d) => filter === "all" || d.filter === filter) };
}
