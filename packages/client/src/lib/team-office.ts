import { fold } from "@dougbot/ui/search";
import type { TFunction } from "i18next";
import type { AgentStatus, AiStatus, EndedTask, ManagedTask, TaskManagerView, TeamAgent } from "../api/types";
import { durationText } from "./computer-queue";
import { agentFaceOf, agentStatusText, agentWhyKey } from "./presence";
import { groupLead, hiddenCount, taskSince, taskTitle } from "./task-manager";

export const officeFilters = ["all", "running", "waiting", "free", "other"] as const;
export type OfficeFilter = (typeof officeFilters)[number];
export type OfficeState = "running" | "waiting" | "queued" | "free" | "offline" | "private";

const nameCollator = new Intl.Collator();
const deskHaystacks = new WeakMap<Desk, { t: TFunction; hay: string }>();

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
  const presence = new Map<string, AgentStatus>();
  for (let i = 0; i < statuses.length; i++) {
    const s = statuses[i] as AgentStatus;
    presence.set(s.agentId, s);
  }
  const tasksByAgent = new Map<string, ManagedTask[]>();
  for (let i = 0; i < view.tasks.length; i++) {
    const task = view.tasks[i] as ManagedTask;
    const list = tasksByAgent.get(task.agentId);
    if (list) list.push(task);
    else tasksByAgent.set(task.agentId, [task]);
  }
  for (const list of tasksByAgent.values()) {
    if (list.length > 1) {
      const keyed = list.map((task) => ({ task, bg: task.background ? 1 : 0, since: taskSince(task) }));
      keyed.sort((a, b) => a.bg - b.bg || a.since - b.since);
      for (let i = 0; i < keyed.length; i++) list[i] = (keyed[i] as { task: ManagedTask }).task;
    }
  }
  const aiStateByAgent = new Map<string, AiStatus["agents"][number]["state"]>();
  if (ai) {
    for (let i = 0; i < ai.agents.length; i++) {
      const entry = ai.agents[i] as AiStatus["agents"][number];
      if (!aiStateByAgent.has(entry.agentId)) aiStateByAgent.set(entry.agentId, entry.state);
    }
  }
  const endedByAgent = new Map<string, EndedTask>();
  const endedRunIds = new Set<string>();
  for (let i = 0; i < view.ended.length; i++) {
    const task = view.ended[i] as EndedTask;
    if (!endedByAgent.has(task.agentId)) endedByAgent.set(task.agentId, task);
    endedRunIds.add(task.runId);
  }
  return agents
    .map((agent) => {
      const tasks = tasksByAgent.get(agent.id) ?? [];
      const lead = tasks.length ? groupLead({ tasks }) : undefined;
      const status = presence.get(agent.id);
      const hidden = hiddenCount(view.hidden, agent.id);
      const { presence: face, noAi } = agentFaceOf(status, aiStateByAgent.get(agent.id), !status && agent.busy);
      const why = agentWhyKey(face, noAi);
      const last = endedByAgent.get(agent.id);
      // A private task only carries a count. Never borrow the previous task's description for it.
      const finished = status?.work && endedRunIds.has(status.work.runId);
      let state: OfficeState;
      if (lead) state = taskStatus(lead);
      else if (hidden) state = "private";
      else if (why) state = "offline";
      else if (finished) state = "free";
      else if (face === "working" || status?.work?.state === "working") state = "running";
      else if (status?.work?.state === "queued") state = "queued";
      else if (status?.work && status.work.state !== "later") state = "waiting";
      else state = "free";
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
    .sort((a, b) => priority[a.state] - priority[b.state] || nameCollator.compare(a.agent.name, b.agent.name));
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

function deskHaystack(t: TFunction, desk: Desk): string {
  const cached = deskHaystacks.get(desk);
  if (cached && cached.t === t) return cached.hay;
  const { name, role, handle } = desk.agent;
  const parts: (string | null | undefined)[] = [name, role, handle];
  for (let i = 0; i < desk.tasks.length; i++) {
    const task = desk.tasks[i] as ManagedTask;
    parts.push(
      taskTitle(t, task),
      task.channelName,
      task.now?.detail,
      task.now?.connector,
      task.brain,
      task.now?.tool,
      task.machine?.name,
    );
  }
  const hay = fold(parts.join(" "));
  deskHaystacks.set(desk, { t, hay });
  return hay;
}

function queryWords(query: string): string[] | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  return fold(trimmed).split(/\s+/);
}

function matchesWordsFolded(hay: string, words: readonly string[]): boolean {
  for (let i = 0; i < words.length; i++) {
    if (!hay.includes(words[i] as string)) return false;
  }
  return true;
}

export function matchesDesk(t: TFunction, desk: Desk, query: string) {
  const words = queryWords(query);
  if (!words) return true;
  return matchesWordsFolded(deskHaystack(t, desk), words);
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
  const words = queryWords(query);
  const shown: Desk[] = [];
  let hasOther = false;
  let allCount = 0;
  let runningCount = 0;
  let waitingCount = 0;
  let freeCount = 0;
  let otherCount = 0;
  for (let i = 0; i < desks.length; i++) {
    const d = desks[i] as Desk;
    if (d.filter === "other") hasOther = true;
    if (words && !matchesWordsFolded(deskHaystack(t, d), words)) continue;
    allCount++;
    if (d.filter === "running") runningCount++;
    else if (d.filter === "waiting") waitingCount++;
    else if (d.filter === "free") freeCount++;
    else otherCount++;
    if (filter === "all" || d.filter === filter) shown.push(d);
  }
  const counts: Record<OfficeFilter, number> = {
    all: allCount,
    running: runningCount,
    waiting: waitingCount,
    free: freeCount,
    other: otherCount,
  };
  const options: { key: OfficeFilter; label: string; count: number }[] = [];
  for (let i = 0; i < officeFilters.length; i++) {
    const key = officeFilters[i] as OfficeFilter;
    if (key === "other" && filter !== "other" && !hasOther) continue;
    options.push({
      key,
      label: key === "all" ? t("taskManager.all") : t(`teamOffice.${key}`),
      count: counts[key],
    });
  }
  return { options, shown };
}
