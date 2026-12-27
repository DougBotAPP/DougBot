import type { DougCentralDay, DougCentralDayEvent, DougCentralDayTask } from "./doug-central-day";
import { toYmd } from "./format";

export const DUE_GROUPS = ["selected", "overdue", "today", "upcoming", "noDate"] as const;

const compareAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A selected date brings its tasks to the front. "Overdue" always means before today on the user's clock. */
function byDeadline(rows: DougCentralDayTask[], day: Date, today: Date) {
  const focus = toYmd(day);
  const now = toYmd(today);
  const groups: Record<(typeof DUE_GROUPS)[number], DougCentralDayTask[]> = {
    selected: [],
    overdue: [],
    today: [],
    upcoming: [],
    noDate: [],
  };
  for (const task of rows) {
    const due = task.dueDate;
    const key = !due
      ? "noDate"
      : due === now
        ? "today"
        : due === focus
          ? "selected"
          : due < now
            ? "overdue"
            : "upcoming";
    groups[key].push(task);
  }
  for (const group of [groups.overdue, groups.upcoming]) {
    group.sort((a, b) => compareAsc(a.dueDate ?? "", b.dueDate ?? ""));
  }
  return groups;
}

interface ParsedEvent {
  event: DougCentralDayEvent;
  startMs: number;
  endMs: number;
}

/** In start order the latest end catches nested meetings. All-day notes and adjacent slots don't conflict. */
function overlaps(events: readonly ParsedEvent[]) {
  const conflicts = new Set<DougCentralDayEvent>();
  let longest: DougCentralDayEvent | undefined;
  let longestEnd = Number.NEGATIVE_INFINITY;
  for (const item of events) {
    if (item.event.allDay) continue;
    if (longest && item.startMs < longestEnd) {
      conflicts.add(longest);
      conflicts.add(item.event);
    }
    if (!longest || item.endMs > longestEnd) {
      longest = item.event;
      longestEnd = item.endMs;
    }
  }
  return conflicts;
}

/** Scope all three lists to the active account and filter before checking whose meetings overlap. */
export function centralDayView(
  data: DougCentralDay,
  workspaces: ReadonlyMap<string, unknown>,
  orgId: string,
  day: Date,
  today: Date,
) {
  const includes = (id: string) => workspaces.has(id) && (!orgId || id === orgId);
  const unavailable = data.unavailable.filter(includes);
  const tasks = data.tasks.filter((task) => includes(task.orgId));
  const parsedEvents: ParsedEvent[] = [];
  for (const event of data.events) {
    if (!includes(event.orgId)) continue;
    parsedEvents.push({
      event,
      startMs: Date.parse(event.start),
      endMs: event.allDay ? 0 : Date.parse(event.end),
    });
  }
  parsedEvents.sort((a, b) => Number(b.event.allDay) - Number(a.event.allDay) || a.startMs - b.startMs);
  return {
    tasks: byDeadline(tasks, day, today),
    taskCount: tasks.length,
    events: parsedEvents.map((item) => item.event),
    conflicts: overlaps(parsedEvents),
    unavailable,
  };
}
