import type { DougCentralDay, DougCentralDayEvent, DougCentralDayTask } from "./doug-central-day";
import { toYmd } from "./format";

export const DUE_GROUPS = ["selected", "overdue", "today", "upcoming", "noDate"] as const;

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
    group.sort((a, b) => (a.dueDate ?? "").localeCompare(b.dueDate ?? ""));
  }
  return groups;
}

/** In start order the latest end catches nested meetings. All-day notes and adjacent slots don't conflict. */
function overlaps(events: DougCentralDayEvent[]) {
  const conflicts = new Set<DougCentralDayEvent>();
  let longest: DougCentralDayEvent | undefined;
  for (const event of events) {
    if (event.allDay) continue;
    if (longest && Date.parse(event.start) < Date.parse(longest.end)) {
      conflicts.add(longest);
      conflicts.add(event);
    }
    if (!longest || Date.parse(event.end) > Date.parse(longest.end)) longest = event;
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
  const events = data.events
    .filter((event) => includes(event.orgId))
    .sort((a, b) => Number(b.allDay) - Number(a.allDay) || Date.parse(a.start) - Date.parse(b.start));
  return {
    tasks: byDeadline(tasks, day, today),
    taskCount: tasks.length,
    events,
    conflicts: overlaps(events),
    unavailable,
  };
}
