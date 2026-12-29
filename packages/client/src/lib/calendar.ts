import { addDays, localDate, monthGrid } from "@dougbot/ui/calendar-days";
import type { Actor, CalendarEvent, CalendarRange, RoutineTarget } from "../api/types";
import { dateFormat, dateOnly, formatTime, uses12h } from "./format";
import type { CalendarClock } from "./zone-clock";

export { uses12h };

/** "ter, 20 out": a day as the calendar writes it, in the reader's language. */
export const shortDay = (locale: string, d: Date) =>
  dateFormat(locale, { weekday: "short", day: "numeric", month: "short" })
    .format(d)
    .replace(/\./g, "")
    .replace(/ de /g, " ");

/** "ter, 20 out, 15:00–15:30": an event's or a proposal's day and times. */
export const slotText = (locale: string, start: string, end: string) =>
  `${shortDay(locale, new Date(start))}, ${formatTime(locale, start)}–${formatTime(locale, end)}`;

export type RsvpStatus = CalendarEvent["rsvp"][number]["status"];

/** The viewer's answer to an event they're invited to; null when they aren't. */
export const myRsvp = (event: Pick<CalendarEvent, "rsvp"> | undefined, userId: string) =>
  event?.rsvp.find((r) => r.type === "person" && r.id === userId)?.status ?? null;

/** Pixels per hour in the day/week grid. */
export const HOUR_PX = 44;
/** Snap for drag-to-create, move and resize. */
export const SNAP_MIN = 15;

export type CalendarView = "day" | "week" | "month" | "agenda";
/** Where an item comes from (its left color). */
export type ItemSource = "person" | "agent" | "routine" | "reminder" | "deadline";

export interface CalItem {
  key: string;
  kind: "event" | "routine" | "reminder" | "deadline";
  source: ItemSource;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  recurring: boolean;
  /** The agent behind it (agent events, routines): its avatar and color. */
  agentId?: string;
  /**
   * Whose it is: who made an event, the agent of a routine run or a reminder, who has a task due. The calendar opens
   * the item with their face.
   */
  owner?: Actor;
  /** A task due that several have: all of them, `owner` being the first. */
  owners?: Actor[];
  eventId?: string;
  seriesId?: string | null;
  occurrenceStart?: string | null;
  routineId?: string;
  /** A reminder: its id, who set it and whether this person may cancel it. A routine's run: who set it up. */
  reminderId?: string;
  setBy?: string | null;
  canCancel?: boolean;
  issueId?: string;
  issueNumber?: number;
  people: Actor[];
  description?: string;
  location?: string | null;
  target?: RoutineTarget;
  /** A routine band: every run it stands for, and their spacing in minutes when regular. */
  runs?: Date[];
  every?: number | null;
  /** A band's recent runs as they went (from the routine), and whether one is running now. */
  pastRuns?: { at: Date; status: RunStatus; weight?: number }[];
  running?: boolean;
  /** A single run: how it went (when it already ran), else how the routine's last run went. */
  result?: RunStatus;
  lastResult?: RunStatus;
}

export type RunStatus = "ok" | "silent" | "failed" | "skipped";

// ── Dates (local days) ──────────────────────────────────────────────────────

export const startOfDay = (d: Date) => addDays(d, 0);
export { addDays };
export const addMinutes = (d: Date, n: number) => new Date(d.getTime() + n * 60_000);
/** The same wall-clock time `n` days later (addDays drops the time). */
export const shiftDays = (d: Date, n: number, minutes = 0) =>
  localDate(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() + n,
    d.getHours(),
    d.getMinutes() + minutes,
    d.getSeconds(),
    d.getMilliseconds(),
  );
export function mondayOf(d: Date) {
  return addDays(d, -((d.getDay() + 6) % 7));
}
export const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
export const minutesOfDay = (d: Date) => d.getHours() * 60 + d.getMinutes();
export const isWeekend = (d: Date) => d.getDay() === 0 || d.getDay() === 6;

type GridClock = Pick<CalendarClock, "day" | "minute" | "second" | "dayStart">;
const device: GridClock = {
  day: (at) => at,
  minute: minutesOfDay,
  second: (d) => d.getSeconds(),
  dayStart: (d, n = 0) => addDays(d, n),
};

/** The days a view shows around `focus`. */
export function viewDays(view: CalendarView, focus: Date, businessOnly = false): Date[] {
  if (view === "day") return [startOfDay(focus)];
  if (view === "week") {
    const monday = mondayOf(focus);
    return Array.from({ length: 7 }, (_, i) => addDays(monday, i)).filter((d) => !businessOnly || !isWeekend(d));
  }
  if (view === "month") return monthGrid(focus);
  return Array.from({ length: 30 }, (_, i) => addDays(focus, i));
}

/** The range to fetch for a view: [from, to). */
export function viewRange(view: CalendarView, focus: Date): { from: Date; to: Date } {
  const days = viewDays(view, focus);
  return { from: days[0] as Date, to: addDays(days[days.length - 1] as Date, 1) };
}

/** Moves the focus one step of the view (−1 / +1). */
export function stepFocus(view: CalendarView, focus: Date, dir: number): Date {
  if (view === "day") return addDays(focus, dir);
  if (view === "week") return addDays(focus, 7 * dir);
  if (view === "month") return localDate(focus.getFullYear(), focus.getMonth() + dir, 1);
  return addDays(focus, 30 * dir);
}

/** "12–18 de outubro de 2026", "28 de setembro – 4 de outubro de 2026", "outubro de 2026". */
export function rangeLabel(locale: string, view: CalendarView, days: Date[], focus: Date) {
  if (view === "month") return dateFormat(locale, { month: "long", year: "numeric" }).format(focus);
  const first = days[0] ?? focus;
  const last = days[days.length - 1] ?? focus;
  if (view === "day")
    return dateFormat(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(first);
  const f = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric" });
  try {
    return f.formatRange(first, last);
  } catch {
    return `${f.format(first)} – ${f.format(last)}`;
  }
}

// ── Items ───────────────────────────────────────────────────────────────────

/** Range data → items (events, routine runs, reminders, issue due dates). */
export function toItems(range: CalendarRange | undefined, clock: GridClock = device): CalItem[] {
  if (!range) return [];
  const fromDay = (ymd: string, offset = 0) => clock.dayStart(dateOnly(ymd), offset);
  return [
    ...range.events.map((e): CalItem => {
      const agentAuthor = e.createdBy.type === "agent";
      // All-day: the days themselves (`endDate` inclusive), never shifted by a zone.
      const start = e.allDay && e.startDate ? fromDay(e.startDate) : new Date(e.start);
      const end =
        e.allDay && e.endDate
          ? fromDay(e.endDate, 1)
          : e.allDay
            ? clock.dayStart(clock.day(new Date(e.end)))
            : new Date(e.end);
      return {
        key: e.occurrenceStart ? `${e.seriesId ?? e.id}@${e.occurrenceStart}` : e.id,
        kind: "event",
        source: agentAuthor ? "agent" : "person",
        title: e.title,
        start,
        end: end > start ? end : addMinutes(start, 30),
        allDay: e.allDay,
        recurring: Boolean(e.rule && e.rule.freq !== "once") || e.recurrence !== "none" || Boolean(e.seriesId),
        agentId: agentAuthor ? e.createdBy.id : undefined,
        owner: e.createdBy,
        eventId: e.id,
        seriesId: e.seriesId ?? null,
        occurrenceStart: e.occurrenceStart ?? null,
        people: e.participants,
        description: e.description,
        location: e.location ?? null,
      };
    }),
    ...range.routines.map(
      (r): CalItem => ({
        key: `${r.routineId}@${r.at}`,
        kind: "routine",
        source: "routine",
        title: r.name,
        // A run is a moment, not a meeting: drawn small at its time.
        start: new Date(r.at),
        end: addMinutes(new Date(r.at), 15),
        allDay: false,
        recurring: true,
        agentId: r.agentId,
        owner: { type: "agent", id: r.agentId },
        routineId: r.routineId,
        setBy: r.createdBy ?? null,
        people: [{ type: "agent", id: r.agentId }],
        target: r.target,
      }),
    ),
    ...(range.reminders ?? []).map(
      (r): CalItem => ({
        key: `reminder-${r.id}`,
        kind: "reminder",
        source: "reminder",
        title: r.message,
        // A moment too: a minute long, so one at 23:50 stays on its day; `layoutDay` draws it tall enough to read.
        start: new Date(r.at),
        end: addMinutes(new Date(r.at), 1),
        allDay: false,
        recurring: false,
        agentId: r.agentId,
        owner: { type: "agent", id: r.agentId },
        reminderId: r.id,
        setBy: r.createdBy,
        canCancel: r.canCancel,
        people: [],
        target: { type: "conversation", channelId: r.channelId, threadId: r.threadId, reminder: true },
      }),
    ),
    ...range.deadlines.map((d): CalItem => {
      const start = fromDay(d.date);
      return {
        key: `deadline-${d.issueId}`,
        kind: "deadline",
        source: "deadline",
        title: d.title,
        start,
        end: fromDay(d.date, 1),
        allDay: true,
        recurring: false,
        issueId: d.issueId,
        issueNumber: d.number,
        owner: d.assignees?.[0],
        owners: d.assignees?.length ? d.assignees : undefined,
        people: [],
      };
    }),
  ];
}

/** Everyone an item counts for: a due task's assignees, else its one owner. */
export const itemOwners = (it: Pick<CalItem, "owner" | "owners">): Actor[] => it.owners ?? (it.owner ? [it.owner] : []);

/** All-day, or crossing midnight: drawn as a bar above the hour grid. */
export function isBarItem(it: CalItem, clock: GridClock = device) {
  if (it.allDay) return true;
  const day = clock.day(it.start);
  return !sameDay(day, clock.day(it.end)) && +it.end > +clock.dayStart(day, 1) + 60_000;
}

/** Whether an item touches a day. */
export const onDay = (it: CalItem, d: Date) => it.start < addDays(d, 1) && it.end > startOfDay(d);

const dayKey = (d: Date) => (d.getFullYear() * 12 + d.getMonth()) * 32 + d.getDate();

/** First visible day ending after the start, then every day starting before the
 * exclusive end. The grid's days are chronological but can omit weekends. */
function daySpan(days: readonly Date[], clock: GridClock) {
  const starts = days.map((d) => clock.dayStart(d).getTime());
  const ends = days.map((d) => clock.dayStart(d, 1).getTime());
  return (item: CalItem) => {
    let from = 0,
      hi = days.length;
    const start = item.start.getTime(),
      end = item.end.getTime();
    while (from < hi) {
      const mid = (from + hi) >>> 1;
      if ((ends[mid] as number) <= start) from = mid + 1;
      else hi = mid;
    }
    let to = from;
    while (to < days.length && (starts[to] as number) < end) to++;
    return { from, to };
  };
}

/** From this many runs on a day, a routine is one band with its runs as ticks, not a chip per run. */
export const DENSE_RUNS = 4;

/**
 * Routines that run often (≥ DENSE_RUNS on a day) become one band per routine
 * over consecutive days, carrying the runs; sparser runs stay as they are.
 */
export function collapseRoutines(items: CalItem[], days: readonly Date[], clock: GridClock = device): CalItem[] {
  const indices = new Map<number, number>();
  for (let i = days.length - 1; i >= 0; i--) indices.set(dayKey(days[i] as Date), i);
  const out: CalItem[] = [];
  const byRoutine = new Map<string, Map<number, CalItem[]>>();
  for (const it of items) {
    const i = it.kind === "routine" && it.routineId && !it.runs ? indices.get(dayKey(clock.day(it.start))) : undefined;
    if (i === undefined || !it.routineId) {
      out.push(it);
      continue;
    }
    const perDay = byRoutine.get(it.routineId) ?? new Map<number, CalItem[]>();
    byRoutine.set(it.routineId, perDay);
    const bucket = perDay.get(i);
    if (bucket) bucket.push(it);
    else perDay.set(i, [it]);
  }
  for (const perDay of byRoutine.values()) {
    let band: (CalItem & { runs: Date[] }) | undefined;
    for (const i of [...perDay.keys()].sort((a, b) => a - b)) {
      const list = perDay.get(i) as CalItem[];
      if (list.length < DENSE_RUNS) {
        out.push(...list);
        continue;
      }
      list.sort((a, b) => a.start.getTime() - b.start.getTime());
      const day = days[i] as Date;
      const start = clock.dayStart(day),
        end = clock.dayStart(day, 1);
      if (band && +band.end === +start) band.end = end;
      else {
        const head = list[0] as CalItem;
        band = {
          ...head,
          key: `${head.routineId}~${start.getTime()}`,
          start,
          end,
          allDay: true,
          runs: [],
          every: spacing(list),
        };
        out.push(band);
      }
      for (const item of list) band.runs.push(item.start);
    }
  }
  return out;
}

/** The gap between runs in minutes when it never changes, else null. */
function spacing(runs: CalItem[]): number | null {
  let gap: number | undefined;
  let previous: Date | undefined;
  for (const { start } of runs) {
    if (previous) {
      const minutes = Math.round((start.getTime() - previous.getTime()) / 60_000);
      if (minutes <= 0 || (gap !== undefined && minutes !== gap)) return null;
      gap = minutes;
    }
    previous = start;
  }
  return gap ?? null;
}

// ── Layout ──────────────────────────────────────────────────────────────────

export interface Placed {
  item: CalItem | RunStack;
  /** Minutes from midnight (clipped to the day). */
  top: number;
  /** How long it is in minutes (a stack: how tall it is drawn). */
  height: number;
  /** Side by side when overlapping: column and how many share the cluster. */
  col: number;
  cols: number;
  /**
   * A column of routine runs alone beside a meeting is narrow, so the meeting keeps room for its name (the runs are
   * faces at the least): how many such columns the cluster has (0: every column as wide), how many come before this
   * one, and whether this one is.
   */
  thins: number;
  thinBefore: number;
  thin: boolean;
}

/** Pixels in the day/week grid → minutes, and back. */
const toPx = (minutes: number) => (minutes / 60) * HOUR_PX;
const toMinutes = (px: number) => (px / HOUR_PX) * 60;

/** Sorted intervals share the lowest available lane. Each node stores the earliest
 * end in its subtree, so the left child wins whenever any lane there is free. */
function lanePicker(capacity: number) {
  let base = 1;
  while (base < capacity) base *= 2;
  const ends = new Float64Array(base * 2);
  return (start: number, end: number) => {
    let i = 1;
    while (i < base) {
      i *= 2;
      if ((ends[i] as number) > start) i++;
    }
    const lane = i - base;
    ends[i] = end;
    while (i > 1) {
      i >>= 1;
      ends[i] = Math.min(ends[i * 2] as number, ends[i * 2 + 1] as number);
    }
    return lane;
  };
}

// A grid has 24 wall-clock hours even on days with 23 or 25 elapsed hours.
const wallMinute = (d: Date, clock: GridClock) =>
  clock.minute(d) + (clock.second(d) * 1000 + d.getMilliseconds()) / 60_000;
export const atMinute = (d: Date, m: number) => localDate(d.getFullYear(), d.getMonth(), d.getDate(), 0, m);

/**
 * Timed items of one day, and its stacks of routine runs, laid out side by
 * side when they overlap: each cluster of overlapping items splits the width
 * into as many columns as it needs (greedy, by start). `heights` (px, by key)
 * are what the page measured: a block whose title wraps past its slot reaches
 * as far as it is drawn, and whatever starts under it goes beside it.
 */
export function layoutDay(
  items: CalItem[],
  day: Date,
  stacks: RunStack[] = [],
  heights: ReadonlyMap<string, number> = new Map(),
  clock: GridClock = device,
): Placed[] {
  const lo = clock.dayStart(day).getTime(),
    hi = clock.dayStart(day, 1).getTime();
  const timed: { item: CalItem | RunStack; top: number; end: number; reach: number }[] = [];
  for (const item of items) {
    if (item.start.getTime() >= hi || item.end.getTime() <= lo || isBarItem(item, clock)) continue;
    const top = item.start.getTime() < lo ? 0 : wallMinute(item.start, clock);
    const end = Math.min(
      1440,
      Math.max(
        item.end.getTime() >= hi ? 1440 : wallMinute(item.end, clock),
        top + (item.kind === "reminder" ? 30 : 15),
      ),
    );
    timed.push({ item, top, end, reach: Math.min(1440, Math.max(end, top + toMinutes(heights.get(item.key) ?? 0))) });
  }
  for (const item of stacks) {
    const end = Math.min(1440, item.top + item.height);
    timed.push({ item, top: item.top, end, reach: end });
  }
  timed.sort((a, b) => a.top - b.top || b.reach - a.reach);
  const out: Placed[] = [];
  const lane = lanePicker(timed.length);
  let first = 0,
    clusterEnd = 0;
  const runsOnly: boolean[] = [];
  const flush = () => {
    let thins = 0;
    const before = runsOnly.map((only) => {
      const left = thins;
      if (only) thins++;
      return left;
    });
    if (thins === runsOnly.length) thins = 0;
    for (let i = first; i < out.length; i++) {
      const placed = out[i] as Placed;
      placed.cols = runsOnly.length;
      placed.thins = thins;
      if (thins) {
        placed.thinBefore = before[placed.col] as number;
        placed.thin = !!runsOnly[placed.col];
      }
    }
    first = out.length;
    runsOnly.length = 0;
  };
  for (const { item, top, end, reach } of timed) {
    if (runsOnly.length && top >= clusterEnd) flush();
    const col = lane(top, reach);
    runsOnly[col] = item.kind === "runs" && runsOnly[col] !== false;
    out.push({ item, top, height: end - top, col, cols: 1, thins: 0, thinBefore: 0, thin: false });
    clusterEnd = Math.max(clusterEnd, reach);
  }
  flush();
  return out;
}

/** A single routine run (not a band): a one-line row in the grid, stacked with the runs around it. */
export const isRunMark = (it: CalItem, clock: GridClock = device) =>
  it.kind === "routine" && !it.runs && !isBarItem(it, clock);

/**
 * A routine's entry: one single run, or (in the month and agenda views) a
 * frequent routine's runs on one day, as one entry with their count.
 */
export interface RunEntry {
  key: string;
  item: CalItem;
  /** When it runs (the first of the day's runs for a frequent routine). */
  at: Date;
  /** How many runs it stands for (1 for a single run). */
  count: number;
  /** How it went, when it already ran (a frequent routine: failed if any run that day failed). */
  status?: RunStatus;
}

const byTime = (a: RunEntry, b: RunEntry) =>
  a.at.getTime() - b.at.getTime() || a.item.title.localeCompare(b.item.title);
const single = (it: CalItem): RunEntry => ({ key: it.key, item: it, at: it.start, count: 1, status: it.result });

/** A run's row in the day/week grid (px, its least: a name that wraps makes it taller), and the room between rows. */
const RUN_ROW_PX = 20;
const ROW_GAP_PX = 2;
/** The "+N rotinas" line under a stack's rows (px). */
const MORE_LINE_PX = 18;

/** How tall a stack is drawn (px) with `shown` rows, and the "+N" line under them when it holds more. */
const stackPx = (shown: number, more: number) =>
  shown * (RUN_ROW_PX + ROW_GAP_PX) - ROW_GAP_PX + (more > 0 ? ROW_GAP_PX + MORE_LINE_PX : 0);

/** Routine runs at one place in a day's column: a row each, up to `shown`, then "+N rotinas" for the `more` others. */
export interface RunStack {
  kind: "runs";
  key: string;
  /** Minutes from midnight of its first run. */
  top: number;
  /** How tall it is drawn, in minutes. */
  height: number;
  runs: RunEntry[];
  shown: number;
  more: number;
}

/**
 * One day's single routine runs as stacks of one-line rows at their time:
 * a run that would start inside the stack above joins it. A stack shows two
 * rows at most, and only as many as fit before the next item under it (at
 * least one); the others go behind "+N rotinas". `heights` (px, by key) are
 * what the page measured: a name that wraps makes a row taller than a line.
 */
export function runStacks(
  items: CalItem[],
  day: Date,
  heights: ReadonlyMap<string, number> = new Map(),
  clock: GridClock = device,
): RunStack[] {
  const runs = items
    .filter((it) => it.kind === "routine" && sameDay(clock.day(it.start), day) && isRunMark(it, clock))
    .map(single)
    .sort((a, b) => clock.minute(a.at) - clock.minute(b.at) || byTime(a, b));
  const groups: { key: string; top: number; runs: RunEntry[] }[] = [];
  for (const r of runs) {
    const top = toPx(clock.minute(r.at));
    const open = groups[groups.length - 1];
    // The least it takes: its first row, and "+N" under it once it holds two.
    const least = open && stackPx(1, open.runs.length - 1);
    if (open && top < open.top + Math.max(least ?? 0, heights.get(open.key) ?? 0)) open.runs.push(r);
    else groups.push({ key: `runs-${r.key}`, top, runs: [r] });
  }
  // Where each stack's room ends: the next stack, or a block (an event, a reminder) that starts under it.
  if (!groups.length) return [];
  const starts = items
    .filter((it) => it.kind !== "routine" && sameDay(clock.day(it.start), day) && !isBarItem(it, clock))
    .map((it) => toPx(wallMinute(it.start, clock)))
    .sort((a, b) => a - b);
  let next = 0;
  return groups.map((g, i): RunStack => {
    while (next < starts.length && (starts[next] as number) <= g.top) next++;
    const room = Math.min(groups[i + 1]?.top ?? Infinity, starts[next] ?? Infinity, toPx(1440)) - g.top;
    // Two rows where they fit before the next item (with "+N" under them when there are more), else one.
    const shown = g.runs.length > 1 && stackPx(2, g.runs.length - 2) <= room ? 2 : 1;
    const more = g.runs.length - shown;
    const px = Math.max(stackPx(shown, more), heights.get(g.key) ?? 0);
    return {
      kind: "runs",
      key: g.key,
      top: Math.round(toMinutes(g.top)),
      height: toMinutes(px),
      runs: g.runs,
      shown,
      more,
    };
  });
}

/** One mark per single run or band per visible day. A failed run wins over the latest status. */
export function dayRuns(items: readonly CalItem[], day: Date | readonly Date[], clock: GridClock = device): RunEntry[] {
  const visible = new Set((day instanceof Date ? [day] : day).map(dayKey));
  const out: RunEntry[] = [];
  for (const item of items) {
    if (item.kind !== "routine") continue;
    if (!item.runs) {
      if (visible.has(dayKey(clock.day(item.start)))) out.push(single(item));
      continue;
    }
    const marks = new Map<number, RunEntry>();
    for (const at of item.runs) {
      const date = clock.day(at);
      const id = dayKey(date);
      if (!visible.has(id)) continue;
      const row = marks.get(id);
      if (row) row.count++;
      else
        marks.set(id, {
          key: `${item.key}@${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`,
          item,
          at,
          count: 1,
          status: undefined,
        });
    }
    const latest = new Map<number, number>();
    for (const past of item.pastRuns ?? []) {
      const id = dayKey(clock.day(past.at));
      const mark = marks.get(id);
      if (
        mark &&
        mark.status !== "failed" &&
        (past.status === "failed" || past.at.getTime() > (latest.get(id) ?? -Infinity))
      ) {
        mark.status = past.status;
        latest.set(id, past.at.getTime());
      }
    }
    for (const mark of marks.values()) out.push(mark);
  }
  return out.sort(byTime);
}

/** A row of a day in the month and the agenda: an item, or a routine's runs that day. */
export interface DayEntry {
  key: string;
  item: CalItem;
  at: Date;
  /** A routine that runs often: its first run that day, and how many. */
  day?: { at: Date; count: number };
}

/** Group the whole month or agenda at once. Runs are instants, while events
 * and deadlines have a half-open date range. Keep empty days for the month grid. */
export function calendarEntries(items: readonly CalItem[], days: readonly Date[], clock: GridClock = device) {
  const groups = days.map((day) => ({ day, list: [] as DayEntry[] }));
  const byDay = new Map(groups.map((g) => [dayKey(g.day), g.list]));
  const span = daySpan(days, clock);
  for (const item of items) {
    if (item.kind === "routine") continue;
    const { from, to } = span(item);
    for (let i = from; i < to; i++) groups[i]?.list.push({ key: item.key, item, at: item.start });
  }
  for (const { key, item, at, count } of dayRuns(items, days, clock)) {
    byDay.get(dayKey(clock.day(at)))?.push({ key, item, at, day: item.runs ? { at, count } : undefined });
  }
  const allDay = (it: CalItem) => it.allDay && !it.runs;
  for (const { list } of groups)
    list.sort((a, b) => Number(allDay(b.item)) - Number(allDay(a.item)) || a.at.getTime() - b.at.getTime());
  return groups;
}

export function dayEntries(items: CalItem[], day: Date): DayEntry[] {
  return calendarEntries(items, [day])[0]?.list ?? [];
}

export interface Bar {
  item: CalItem;
  /** First visible day index and how many days it covers. */
  from: number;
  span: number;
  lane: number;
}

/** All-day and multi-day items as bars over the visible days, stacked in lanes. */
export function layoutBars(items: CalItem[], days: Date[], clock: GridClock = device): Bar[] {
  const bars: Bar[] = [];
  const sorted = items.filter((it) => isBarItem(it, clock)).sort((a, b) => a.start.getTime() - b.start.getTime());
  const visible = daySpan(days, clock);
  const lane = lanePicker(sorted.length);
  for (const item of sorted) {
    const { from, to } = visible(item);
    if (from < to) bars.push({ item, from, span: to - from, lane: lane(from, to) });
  }
  return bars;
}

/** A y offset in the grid (px) → minutes from midnight, snapped. */
export function yToMinutes(y: number, hourPx = HOUR_PX, snap = SNAP_MIN) {
  const min = (Math.max(0, y) / hourPx) * 60;
  return Math.min(24 * 60, Math.round(min / snap) * snap);
}

/**
 * A drag in a day column (from y0 to y1, px) → the new event's time range.
 * A click gives 30 minutes, shifted earlier if needed to fit in the day.
 */
export function dragMinutes(y0: number, y1: number, hourPx = HOUR_PX) {
  const a = yToMinutes(Math.min(y0, y1), hourPx),
    b = yToMinutes(Math.max(y0, y1), hourPx);
  return a === b ? { start: Math.min(a, 1410), end: Math.min(a + 30, 1440) } : { start: a, end: b };
}

/** Move by displayed time, keeping elapsed duration across offset changes.
 * A resize changes only the end. Reject destinations skipped by the selected clock. */
export function moveSlot(item: CalItem, clock: CalendarClock, kind: "move" | "resize", days: number, minutes: number) {
  if (kind === "move") {
    const start = clock.shift(item.start, days, minutes);
    return start && { start, end: new Date(+start + (+item.end - +item.start)) };
  }
  const end = clock.shift(item.end, 0, minutes);
  return end && { start: item.start, end: end > item.start ? end : addMinutes(item.start, SNAP_MIN) };
}

export function dragRange(day: Date, y0: number, y1: number, hourPx = HOUR_PX) {
  const { start: a, end: b } = dragMinutes(y0, y1, hourPx);
  const start = atMinute(day, a),
    end = atMinute(day, b);
  return { start, end: end > start ? end : addMinutes(start, b - a) };
}

/** Where the week opens: around 07:00, or a little before the first timed item. */
export function initialScrollMinutes(items: CalItem[], days: Date[], clock: GridClock = device) {
  const shown = new Set(days.map(dayKey));
  let first = 450;
  for (const it of items) {
    if (it.allDay) continue;
    const minute = wallMinute(it.start, clock);
    const start = clock.day(it.start),
      end = clock.day(it.end);
    if (!sameDay(start, end) && shown.has(dayKey(end)) && it.end > clock.dayStart(end) && !isBarItem(it, clock))
      return 0;
    if (minute < first && shown.has(dayKey(start)) && !isBarItem(it, clock)) first = minute;
  }
  return Math.max(0, first - 30);
}

/** The next `n` items from `now` (for "Próximos"); a routine only by its next run. */
export function upcomingItems(items: CalItem[], now: Date, n = 5) {
  const seen = new Set<string>();
  return items
    .filter((it) => it.kind !== "deadline" && it.end > now)
    .sort((a, b) => a.start.getTime() - b.start.getTime())
    .filter((it) => {
      if (!it.routineId) return true;
      if (seen.has(it.routineId)) return false;
      seen.add(it.routineId);
      return true;
    })
    .slice(0, n);
}

/** The grid's hour label: "1 AM" … "12 PM" in 12-hour locales, "01:00" … "23:00" otherwise. */
export function hourLabel(locale: string, h: number) {
  if (uses12h(locale)) return dateFormat(locale, { hour: "numeric" }).format(new Date(2000, 0, 1, h));
  return `${String(h).padStart(2, "0")}:00`;
}
