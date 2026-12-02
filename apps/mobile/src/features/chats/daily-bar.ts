import { inRange, type LaneTask, laneLate, plusDays } from "../issues/team-board";

export const DAILY_ALL = "all";
export const DAILY_PREVIEW_LIMIT = 4;
export const DAILY_AVATARS_MAX = 3;
export const DAILY_WAITING_LIMIT = 2;

export type DailyDay = "today" | "tomorrow";

export interface DailyTaskItem {
  id: string;
  number: number;
  title: string;
  status: LaneTask["status"];
  late: boolean;
  blocked: boolean;
  project: string | null;
  assigneeKey: string;
  assignee: { type: "person" | "agent"; id: string };
  assigneeName: string;
}

export interface DailyPersonChip {
  key: string;
  assignee: { type: "person" | "agent"; id: string };
  name: string;
  count: number;
  late: number;
  isMe: boolean;
}

export interface DailySummary {
  alertCount: number;
  todayCount: number;
  tomorrowCount: number;
  reviewCount: number;
  toScheduleCount: number;
  stackPeople: DailyPersonChip[];
  people: DailyPersonChip[];
  tasks: DailyTaskItem[];
  hasContent: boolean;
}

export interface DailyWords {
  today: string;
  headline: (input: { alerts: number; deliveries: number; reviews: number }) => string;
  tapOpen: string;
  tapClose: string;
  open: string;
  seeAgenda: string;
  late: string;
  reviewLine: (n: number) => string;
  toScheduleLine: (n: number) => string;
  moreWaiting: (n: number) => string;
  moreTasks: (n: number) => string;
  you: string;
}

const WORDS: Record<"pt" | "en", DailyWords> = {
  pt: {
    today: "Hoje",
    headline: ({ alerts, deliveries, reviews }) => {
      const parts = ["Hoje"];
      if (alerts > 0) parts.push(alerts === 1 ? "1 alerta" : `${alerts} alertas`);
      if (deliveries > 0) parts.push(deliveries === 1 ? "1 entrega" : `${deliveries} entregas`);
      if (alerts === 0 && deliveries === 0 && reviews > 0) parts.push(`${reviews} em revisão`);
      return parts.join(" · ");
    },
    tapOpen: "Toque para ver você e a equipe",
    tapClose: "Toque para recolher",
    open: "Abrir",
    seeAgenda: "Ver agenda completa",
    late: "atrasada",
    reviewLine: (n) => (n === 1 ? "1 peça aguardando" : `${n} peças aguardando`),
    toScheduleLine: (n) => (n === 1 ? "1 post aprovado para agendar" : `${n} posts aprovados para agendar`),
    moreWaiting: (n) => `+${n} esperando`,
    moreTasks: (n) => `+${n} na agenda`,
    you: "Você",
  },
  en: {
    today: "Today",
    headline: ({ alerts, deliveries, reviews }) => {
      const parts = ["Today"];
      if (alerts > 0) parts.push(alerts === 1 ? "1 alert" : `${alerts} alerts`);
      if (deliveries > 0) parts.push(deliveries === 1 ? "1 due" : `${deliveries} due`);
      if (alerts === 0 && deliveries === 0 && reviews > 0) parts.push(`${reviews} in review`);
      return parts.join(" · ");
    },
    tapOpen: "Tap to see you and your team",
    tapClose: "Tap to collapse",
    open: "Open",
    seeAgenda: "See full agenda",
    late: "overdue",
    reviewLine: (n) => (n === 1 ? "1 item waiting" : `${n} items waiting`),
    toScheduleLine: (n) => (n === 1 ? "1 approved post to schedule" : `${n} approved posts to schedule`),
    moreWaiting: (n) => `+${n} waiting`,
    moreTasks: (n) => `+${n} more`,
    you: "You",
  },
};

export function dailyWords(lang: string | undefined): DailyWords {
  return WORDS[lang?.startsWith("pt") ? "pt" : "en"];
}

/** Creation tasks due on the picked mobile range: `today` reuses team-board rules; `tomorrow` picks tomorrow's due date (never `in_review`). */
export function dailyTasksForDay(tasks: readonly LaneTask[], today: string, day: DailyDay): LaneTask[] {
  if (day === "today") return tasks.filter((t) => Boolean(t.assignee?.id) && inRange(t, today, "today"));
  const tomorrow = plusDays(today, 1);
  return tasks.filter(
    (t) => Boolean(t.assignee?.id) && (t.status === "todo" || t.status === "in_progress") && t.dueDate === tomorrow,
  );
}

function groupPeople(
  tasks: readonly LaneTask[],
  today: string,
  meId: string | null | undefined,
  nameOf: (a: { type: "person" | "agent"; id: string }) => string,
): DailyPersonChip[] {
  const map = new Map<string, DailyPersonChip>();
  for (const t of tasks) {
    const a = t.assignee;
    if (!a?.id) continue;
    const key = `${a.type}:${a.id}`;
    const isLate = laneLate(t, today);
    let chip = map.get(key);
    if (!chip) {
      chip = {
        key,
        assignee: { type: a.type, id: a.id },
        name: nameOf(a) || a.id,
        count: 0,
        late: 0,
        isMe: a.type === "person" && a.id === meId,
      };
      map.set(key, chip);
    }
    chip.count += 1;
    if (isLate) chip.late += 1;
  }
  return [...map.values()].sort(
    (a, b) =>
      Number(b.isMe) - Number(a.isMe) ||
      Number(a.assignee.type === "agent") - Number(b.assignee.type === "agent") ||
      b.late - a.late ||
      a.name.localeCompare(b.name),
  );
}

/**
 * Pure state builder for Option 3A ("Faixa única expansível" above Conversas): aggregates waiting alerts,
 * portal approvals to schedule, pending review count, and Today/Tomorrow team queues filtered by person.
 */
export function buildDailyBar(input: {
  tasks: readonly LaneTask[];
  today: string;
  day: DailyDay;
  who: string;
  meId: string | null | undefined;
  nameOf: (a: { type: "person" | "agent"; id: string }) => string;
  waitingCount: number;
  toScheduleCount: number;
  reviewCount: number;
}): DailySummary {
  const { tasks, today, day, who, meId, nameOf, waitingCount, toScheduleCount, reviewCount } = input;
  const todayTasks = dailyTasksForDay(tasks, today, "today");
  const tomorrowTasks = dailyTasksForDay(tasks, today, "tomorrow");
  const activeTasks = day === "today" ? todayTasks : tomorrowTasks;

  const people = groupPeople(activeTasks, today, meId, nameOf);
  const stackSource = todayTasks.length > 0 ? todayTasks : tomorrowTasks;
  const stackPeople = groupPeople(stackSource, today, meId, nameOf).slice(0, DAILY_AVATARS_MAX);

  const selected = who === DAILY_ALL || people.some((p) => p.key === who) ? who : DAILY_ALL;
  const filteredTasks: DailyTaskItem[] = [];
  for (const t of activeTasks) {
    const a = t.assignee;
    if (!a?.id) continue;
    const key = `${a.type}:${a.id}`;
    if (selected !== DAILY_ALL && key !== selected) continue;
    filteredTasks.push({
      id: t.id,
      number: t.number,
      title: t.title,
      status: t.status,
      late: laneLate(t, today),
      blocked: t.blocked,
      project: t.project?.name ?? null,
      assigneeKey: key,
      assignee: { type: a.type, id: a.id },
      assigneeName: nameOf(a) || a.id,
    });
  }

  const alertCount = waitingCount + toScheduleCount;
  const hasContent = alertCount > 0 || todayTasks.length > 0 || tomorrowTasks.length > 0 || reviewCount > 0;

  return {
    alertCount,
    todayCount: todayTasks.length,
    tomorrowCount: tomorrowTasks.length,
    reviewCount,
    toScheduleCount,
    stackPeople,
    people,
    tasks: filteredTasks,
    hasContent,
  };
}

export function visibleDailyTasks<T>(items: readonly T[], limit = DAILY_PREVIEW_LIMIT): { items: T[]; more: number } {
  return { items: items.slice(0, limit), more: Math.max(0, items.length - limit) };
}
