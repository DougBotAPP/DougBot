import type { Agenda, AgendaEvent, AgendaMove, AgendaTask, AgendaTeamItem } from "../api/types";
import { addDays, startOfDay } from "./calendar";
import { dateOnly, toYmd } from "./format";

/**
 * The rules of the Agenda (docs/adr/doug-0222-agenda.md), the same on the web and the phone: which day a task is on,
 * where there is room, what is now. Everything is in the reader's own clock.
 */

/** Days read at once: the week the screen shows and the one after, so "next Monday" is there to look at. */
export const AGENDA_AHEAD = 14;
/** How long a task takes when nobody said. */
export const TASK_MINUTES = 30;
/** The steps a time is chosen in. */
export const AGENDA_STEP = 15;
/** The smallest hole in the day worth showing. */
export const GAP_MIN = 15;
const DAY_END = 19 * 60;
const EVENING_FROM = 18 * 60;
const EVENING_END = 23 * 60;
const DAY_MINUTES = 24 * 60;

/** Something with a place in the day: minutes from that day's midnight. */
export interface AgendaBlock {
  id: string;
  title: string;
  start: number;
  end: number;
  event?: AgendaEvent;
  task?: AgendaTask;
  done?: boolean;
}

export interface AgendaDay {
  ymd: string;
  allDay: AgendaEvent[];
  /** Timed: meetings, and tasks with a time still to come (today, one whose time is over goes to `loose`). */
  blocks: AgendaBlock[];
  /** Tasks of the day with no time. */
  loose: AgendaTask[];
}

export const minutesOf = (d: Date) => d.getHours() * 60 + d.getMinutes();
/** The instant `minutes` into `ymd`, by the clock on the wall (a day the clocks change included). */
export const atMinutes = (ymd: string, minutes: number) => {
  const d = startOfDay(dateOnly(ymd));
  d.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return d;
};
const ceilStep = (minutes: number) => Math.ceil(minutes / AGENDA_STEP) * AGENDA_STEP;

/** What the agenda asks the server for: from today's midnight. */
export function agendaRange(now: Date) {
  const from = startOfDay(now);
  return {
    from: from.toISOString(),
    to: addDays(from, AGENDA_AHEAD + 1).toISOString(),
    lastDay: toYmd(addDays(from, AGENDA_AHEAD)),
  };
}

const LENGTHS = [15, 30, 60, 120];
/** The lengths offered for a task, its own among them. */
export const lengthsFor = (task: Pick<AgendaTask, "minutes">) =>
  [...new Set([...LENGTHS, taskMinutes(task)])].sort((a, b) => a - b);
export const taskMinutes = (task: Pick<AgendaTask, "minutes">) => task.minutes ?? TASK_MINUTES;

/** The day a task is on: what the person planned, else its deadline; a day gone by is today. Null: no date. */
export function dayOfTask(task: Pick<AgendaTask, "day" | "dueDate">, today: string): string | null {
  const day = task.day ?? task.dueDate;
  return day && day < today ? today : day;
}

/** How many days past its deadline (0: none). */
export function daysLate(task: Pick<AgendaTask, "dueDate">, today: string): number {
  if (!task.dueDate || task.dueDate >= today) return 0;
  return Math.round((dateOnly(today).getTime() - dateOnly(task.dueDate).getTime()) / 86_400_000);
}

/** A time given for today that is over, on a task still open: "era às 9:00". */
export function missedAt(task: Pick<AgendaTask, "at" | "minutes">, now: Date): Date | null {
  if (!task.at) return null;
  const at = new Date(task.at);
  return at.getTime() + taskMinutes(task) * 60_000 <= now.getTime() ? at : null;
}

const RANK = { high: 0, normal: 1, low: 2 } as const;
/** Late first, then what matters more, then the shorter deadline; the server's order (the person's queue) decides. */
const byWeight = (today: string) => (a: AgendaTask, b: AgendaTask) =>
  Math.sign(daysLate(b, today)) - Math.sign(daysLate(a, today)) ||
  RANK[a.priority] - RANK[b.priority] ||
  (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999");

/** One day of the agenda. `now` only matters on today. */
export function agendaDay(data: Pick<Agenda, "events" | "tasks" | "done">, ymd: string, now: Date): AgendaDay {
  const today = toYmd(now);
  const from = atMinutes(ymd, 0).getTime();
  const to = addDays(dateOnly(ymd), 1);
  const until = startOfDay(to).getTime();
  const inDay = (iso: string) => {
    const at = new Date(iso);
    if (at.getTime() <= from) return 0;
    return at.getTime() >= until ? DAY_MINUTES : minutesOf(at);
  };
  const allDay: AgendaEvent[] = [];
  const blocks: AgendaBlock[] = [];
  for (const e of data.events) {
    if (e.allDay) {
      if ((e.startDate ?? toYmd(new Date(e.start))) <= ymd && (e.endDate ?? toYmd(new Date(e.end))) >= ymd)
        allDay.push(e);
      continue;
    }
    if (new Date(e.start).getTime() >= until || new Date(e.end).getTime() <= from) continue;
    // One that holds the whole day (a trip) is a day's fact, not a wall over it.
    const [start, end] = [inDay(e.start), inDay(e.end)];
    if (start === 0 && end === DAY_MINUTES) allDay.push(e);
    else blocks.push({ id: e.id, title: e.title, start, end: Math.max(end, start + 5), event: e });
  }
  const loose: AgendaTask[] = [];
  for (const task of data.tasks) {
    if (dayOfTask(task, today) !== ymd) continue;
    const timed = task.at && toYmd(new Date(task.at)) === ymd && !missedAt(task, now);
    if (!timed) loose.push(task);
    else {
      const start = minutesOf(new Date(task.at as string));
      blocks.push({ id: task.id, title: task.title, start, end: start + taskMinutes(task), task });
    }
  }
  // Done today with a time: it stays where it was, struck through.
  for (const task of data.done) {
    if (!task.at || toYmd(new Date(task.at)) !== ymd) continue;
    const start = minutesOf(new Date(task.at));
    blocks.push({ id: task.id, title: task.title, start, end: start + taskMinutes(task), task, done: true });
  }
  blocks.sort((a, b) => a.start - b.start || a.end - b.end);
  return { ymd, allDay, blocks, loose: loose.sort(byWeight(today)) };
}

/** Tasks with neither a deadline nor a day: nobody promised them. */
export const undatedTasks = (data: Pick<Agenda, "tasks">) => data.tasks.filter((t) => !t.day && !t.dueDate);

/** Where the day ends on screen: the working day, the evening once it is over, and whatever is later than that. */
export function dayEnd(day: Pick<AgendaDay, "blocks">, nowMinutes: number) {
  const end = nowMinutes >= EVENING_FROM ? EVENING_END : DAY_END;
  return Math.min(DAY_MINUTES, Math.max(end, ...day.blocks.filter((b) => !b.done).map((b) => b.end)));
}

export type Span = [start: number, end: number];

/** The holes between `from` and `to`, each at least `GAP_MIN`, starting on a round time. */
export function freeSpans(blocks: AgendaBlock[], from: number, to: number): Span[] {
  const spans: Span[] = [];
  let at = from;
  const add = (end: number) => {
    const start = ceilStep(at);
    if (end - start >= GAP_MIN) spans.push([start, end]);
  };
  for (const b of blocks) {
    if (b.done || b.end <= at) continue;
    if (b.start >= to) break;
    add(Math.min(b.start, to));
    at = Math.max(at, b.end);
  }
  add(to);
  return spans;
}

/** The first round time with `minutes` free. */
export const firstFit = (blocks: AgendaBlock[], minutes: number, from: number, to: number): number | null =>
  freeSpans(blocks, from, to).find(([a, b]) => b - a >= minutes)?.[0] ?? null;

/** What is already there at that time. */
export const clashAt = (blocks: AgendaBlock[], start: number, minutes: number, except?: string) =>
  blocks.find((b) => b.id !== except && !b.done && start < b.end && start + minutes > b.start) ?? null;

/**
 * Check the requested instant and fit the whole task after it, before the next local midnight. Work in elapsed
 * minutes here: the clock can skip or repeat an hour, and a timed task can reach in from the previous day.
 */
export function captureTime(data: Pick<Agenda, "events" | "tasks">, day: string, time: number, minutes: number) {
  const midnight = atMinutes(day, 0).getTime();
  const elapsed = (at: Date) => (at.getTime() - midnight) / 60_000;
  const until = elapsed(addDays(dateOnly(day), 1));
  const start = elapsed(atMinutes(day, time));
  const blocks: AgendaBlock[] = [];
  for (const event of data.events) {
    if (event.allDay) continue;
    const a = elapsed(new Date(event.start));
    const b = elapsed(new Date(event.end));
    // As on the day itself, a whole-day event is a heading, not a timed commitment.
    if (b <= start || a >= until || (a <= 0 && b >= until)) continue;
    blocks.push({ id: event.id, title: event.title, start: a, end: b, event });
  }
  for (const task of data.tasks) {
    if (!task.at) continue;
    const a = elapsed(new Date(task.at));
    const b = a + taskMinutes(task);
    if (b > start && a < until) blocks.push({ id: task.id, title: task.title, start: a, end: b, task });
  }
  blocks.sort((a, b) => a.start - b.start);
  const clash = clashAt(blocks, start, minutes);
  let offer: number | null = null;
  if (clash) {
    let fit = firstFit(blocks, minutes, clash.end, until);
    while (fit !== null) {
      const clock = minutesOf(new Date(midnight + fit * 60_000));
      // The repeated hour cannot be written unambiguously. Only offer a time the input will save as this instant.
      if (elapsed(atMinutes(day, clock)) === fit) {
        offer = clock;
        break;
      }
      fit = firstFit(blocks, minutes, fit + AGENDA_STEP, until);
    }
  }
  return { clash, offer };
}

/** Where a drop lands in a hole: `share` of the way down it, on a step, and always whole inside when it fits. */
export function dropTime([start, end]: Span, share: number, minutes: number) {
  const room = Math.max(0, end - start - minutes);
  return start + Math.round((room * Math.min(1, Math.max(0, share))) / AGENDA_STEP) * AGENDA_STEP;
}

export type AgendaNow =
  /** A meeting going on, or a task whose time is now. */
  | { kind: "running"; block: AgendaBlock }
  /** A task that fits before what comes next. */
  | { kind: "task"; task: AgendaTask; next: AgendaBlock | null }
  | { kind: "free"; next: AgendaBlock | null; waiting: boolean };

/** What to do now. `skipped`: the ones the person put off without a time. */
export function agendaNow(day: AgendaDay, nowMinutes: number, skipped: ReadonlySet<string> = new Set()): AgendaNow {
  const open = day.blocks.filter((b) => !b.done);
  const running = open.filter((b) => b.start <= nowMinutes && b.end > nowMinutes);
  // Someone waits in the meeting: it comes before a task put at the same time.
  const block = running.find((b) => b.event) ?? running[0];
  if (block) return { kind: "running", block };
  const next = open.find((b) => b.start > nowMinutes) ?? null;
  const room = (next?.start ?? dayEnd(day, nowMinutes)) - nowMinutes;
  const task = day.loose.find((t) => !skipped.has(t.id) && !t.blocked && taskMinutes(t) <= room);
  return task ? { kind: "task", task, next } : { kind: "free", next, waiting: day.loose.length > 0 };
}

/** From when a task can be put today: after what is now, on a round time. */
export function placeFrom(now: AgendaNow, nowMinutes: number) {
  if (now.kind === "running") return now.block.end;
  return now.kind === "task" ? nowMinutes + taskMinutes(now.task) : nowMinutes;
}

const moveTo = (task: AgendaTask, ymd: string | null, minutes: number | null): AgendaMove => ({
  issueId: task.id,
  day: ymd,
  at: ymd && minutes !== null ? atMinutes(ymd, minutes).toISOString() : null,
});

export { moveTo as agendaMove };

/** The plan a task has now, to put it back. */
export const planOf = (task: AgendaTask): AgendaMove => ({
  issueId: task.id,
  day: task.day,
  at: task.at,
  minutes: task.minutes,
});

/** Fits these tasks in the day's holes, the ones that matter first; what finds no room stays without a time. */
export function fitTasks(day: AgendaDay, tasks: AgendaTask[], from: number, to: number): AgendaMove[] {
  const blocks = [...day.blocks];
  const moves: AgendaMove[] = [];
  for (const task of tasks) {
    if (task.blocked) continue;
    const start = firstFit(blocks, taskMinutes(task), from, to);
    if (start === null) continue;
    blocks.push({ id: task.id, title: task.title, start, end: start + taskMinutes(task), task });
    blocks.sort((a, b) => a.start - b.start);
    moves.push(moveTo(task, day.ymd, start));
  }
  return moves;
}

/** How full a day is: the minutes taken, each hour once however many things share it. */
export function dayLoad(day: AgendaDay) {
  let taken = 0;
  let at = 0;
  for (const b of day.blocks) {
    if (b.done) continue;
    taken += Math.max(0, b.end - Math.max(at, b.start));
    at = Math.max(at, b.end);
  }
  return taken + day.loose.reduce((sum, t) => sum + taskMinutes(t), 0);
}
/** A working day, for the load's bar. */
export const DAY_LOAD = 9 * 60;

/** What is left free of a day: of today, only from now on. */
export function freeMinutes(day: AgendaDay, now: Date) {
  if (day.ymd !== toYmd(now)) return Math.max(0, DAY_LOAD - dayLoad(day));
  const from = minutesOf(now);
  const holes = freeSpans(day.blocks, from, dayEnd(day, from)).reduce((sum, [a, b]) => sum + b - a, 0);
  return Math.max(0, holes - day.loose.reduce((sum, t) => sum + taskMinutes(t), 0));
}

/** Moves as the agenda will read once the server has them: the person's plan, and the deadline that goes with it. */
export function withMoves<T extends Pick<Agenda, "tasks">>(data: T, moves: AgendaMove[]): T {
  const by = new Map(moves.map((m) => [m.issueId, m]));
  return {
    ...data,
    tasks: data.tasks.map((t) => {
      const m = by.get(t.id);
      if (!m) return t;
      const follows = t.own && t.day !== null && t.dueDate === t.day;
      return {
        ...t,
        day: m.day,
        at: m.at,
        ...(m.minutes !== undefined ? { minutes: m.minutes } : {}),
        ...(follows ? { dueDate: m.day } : {}),
      };
    }),
  };
}

/** A task marked done, or opened again, at once on screen. */
export function withDone(data: Agenda, id: string, done: boolean, now: Date): Agenda {
  const task = (done ? data.tasks : data.done).find((t) => t.id === id);
  if (!task) return data;
  const rest = (list: AgendaTask[]) => list.filter((t) => t.id !== id);
  return done
    ? { ...data, tasks: rest(data.tasks), done: [...data.done, { ...task, status: "done", doneAt: now.toISOString() }] }
    : { ...data, done: rest(data.done), tasks: [...data.tasks, { ...task, status: "todo", doneAt: null }] };
}

/** "45 min", "1h", "1h30". */
export function shortLength(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}\u00a0min`;
  return m ? `${h}h${String(m).padStart(2, "0")}` : `${h}h`;
}

/** An agent's row in "Seu time": the task that needs the person, else the one it is on. */
export interface TeamRow {
  agentId: string;
  item: AgendaTeamItem | null;
  /** How many more of the person's it has. */
  more: number;
}

/** The team's rows: whoever has something of the person's first (what waits on them on top), then who is free. */
export function teamRows(team: AgendaTeamItem[], agentIds: string[]): TeamRow[] {
  const by = new Map<string, AgendaTeamItem[]>();
  for (const item of team) by.set(item.agentId, [...(by.get(item.agentId) ?? []), item]);
  const busy = [...by].map(([agentId, items]) => ({ agentId, item: items[0] ?? null, more: items.length - 1 }));
  return [...busy, ...agentIds.filter((id) => !by.has(id)).map((agentId) => ({ agentId, item: null, more: 0 }))];
}

/** A call's address written in a meeting's place ("https://meet.google.com/…"), or null. */
export function placeLink(location: string | null): string | null {
  const found = location?.match(/https:\/\/[^\s<>"]+/)?.[0];
  return found && URL.canParse(found) ? found : null;
}
