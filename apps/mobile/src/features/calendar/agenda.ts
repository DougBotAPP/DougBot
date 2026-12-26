import {
  addDays,
  type CalItem,
  type DayEntry,
  DENSE_RUNS,
  dayEntries,
  sameDay,
  startOfDay,
} from "@dougbot/client/lib/calendar";

/**
 * Agenda on the phone (the redesign's Ferramentas tile and its "Agenda de hoje" widget, docs/adr/doug-0057-redesign-vidro-celular.md):
 * the workspace's own calendar (`GET …/calendar`, the web's), today and the days after it as one list. Pure, so it is
 * unit-tested.
 */

/** How many days it reads, today first. The tile, the widget and the screen read the same range: one request. */
export const AGENDA_DAYS = 14;

/** Which items the Agenda screen displays: commitments by default, optional routines, or everything. */
export type AgendaFilter = "schedule" | "routines" | "all";

const DATE_FMT_MAX = 32;
const shortDayFormats = new Map<string, Intl.DateTimeFormat>();
const longDayFormats = new Map<string, Intl.DateTimeFormat>();

function getDateFmt(
  cache: Map<string, Intl.DateTimeFormat>,
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  let fmt = cache.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, options);
    if (cache.size >= DATE_FMT_MAX) cache.clear();
    cache.set(locale, fmt);
  }
  return fmt;
}

/** "ter, 20 out": cached mobile formatter with exact parity to `shortDay`. */
export const shortDayLabel = (locale: string, d: Date): string =>
  getDateFmt(shortDayFormats, locale, { weekday: "short", day: "numeric", month: "short" })
    .format(d)
    .replace(/\./g, "")
    .replace(/ de /g, " ");

/** "terça-feira, 20 de outubro": cached mobile formatter for the Agenda header date. */
export const longDayLabel = (locale: string, d: Date): string =>
  getDateFmt(longDayFormats, locale, { weekday: "long", day: "numeric", month: "long" }).format(d);

/** Filters calendar items into commitments (events, reminders, deadlines) or routine runs. */
export function filterAgendaItems(items: readonly CalItem[], filter: AgendaFilter): CalItem[] {
  if (filter === "all") return [...items];
  if (filter === "routines") return items.filter((it) => it.kind === "routine");
  return items.filter((it) => it.kind !== "routine");
}

/** Localized tab and empty-state labels for the mobile Agenda filter without altering synced locale bundles. */
export function agendaFilterWords(lang: string | undefined) {
  if (lang?.toLowerCase().startsWith("pt")) {
    return {
      schedule: "Compromissos",
      routines: "Rotinas",
      emptyScheduleTitle: "Sem compromissos nos próximos 14 dias",
      emptyScheduleText: "Reuniões, lembretes e prazos de tarefas do workspace aparecem aqui.",
      emptyRoutinesTitle: "Nenhuma rotina agendada",
      emptyRoutinesText: "Execuções automáticas das rotinas do time nos próximos 14 dias aparecem aqui.",
    };
  }
  return {
    schedule: "Schedule",
    routines: "Routines",
    emptyScheduleTitle: "No schedule for the next 14 days",
    emptyScheduleText: "Workspace events, reminders, and task deadlines appear here.",
    emptyRoutinesTitle: "No scheduled routines",
    emptyRoutinesText: "Automatic runs of your team's routines in the next 14 days appear here.",
  };
}

/** The days it covers, from today's midnight. */
export const agendaDays = (today: Date, n = AGENDA_DAYS): Date[] =>
  Array.from({ length: n }, (_, i) => addDays(today, i));

const dayKey = (d: Date): number => d.getFullYear() * 10000 + d.getMonth() * 100 + d.getDate();
const toYmdLocal = (d: Date): string => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
const isAllDayEntry = (it: CalItem): boolean => it.allDay && !it.runs;
const byRoutineTime = (a: DayEntry, b: DayEntry): number =>
  a.at.getTime() - b.at.getTime() || a.item.title.localeCompare(b.item.title);
const byDayOrder = (a: DayEntry, b: DayEntry): number =>
  Number(isAllDayEntry(b.item)) - Number(isAllDayEntry(a.item)) || a.at.getTime() - b.at.getTime();

function spacingOfSorted(sortedRuns: readonly CalItem[]): number | null {
  if (sortedRuns.length < 2) return null;
  const first = Math.round(
    ((sortedRuns[1] as CalItem).start.getTime() - (sortedRuns[0] as CalItem).start.getTime()) / 60_000,
  );
  if (first <= 0) return null;
  for (let i = 2; i < sortedRuns.length; i++) {
    const gap = Math.round(
      ((sortedRuns[i] as CalItem).start.getTime() - (sortedRuns[i - 1] as CalItem).start.getTime()) / 60_000,
    );
    if (gap !== first) return null;
  }
  return first;
}

/** Indexed O(N) routine collapsing matching `@dougbot/client/lib/calendar`'s `collapseRoutines`. */
export function collapseAgendaRoutines(items: readonly CalItem[], days: readonly Date[]): CalItem[] {
  const n = days.length;
  if (n === 0 || items.length === 0) return [...items];
  const dayFirstIdx = new Map<number, number>();
  const dayNextKey = new Int32Array(n);
  const dayKeys = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const d = days[i] as Date;
    const k = dayKey(d);
    dayKeys[i] = k;
    if (!dayFirstIdx.has(k)) dayFirstIdx.set(k, i);
    dayNextKey[i] = dayKey(addDays(d, 1));
  }
  const out: CalItem[] = [];
  const byRoutine = new Map<string, Map<number, CalItem[]>>();
  for (let i = 0; i < items.length; i++) {
    const it = items[i] as CalItem;
    if (it.kind === "routine" && it.routineId && !it.runs) {
      const idx = dayFirstIdx.get(dayKey(it.start));
      if (idx !== undefined) {
        let perDay = byRoutine.get(it.routineId);
        if (!perDay) {
          perDay = new Map<number, CalItem[]>();
          byRoutine.set(it.routineId, perDay);
        }
        let bucket = perDay.get(idx);
        if (!bucket) {
          bucket = [];
          perDay.set(idx, bucket);
        }
        bucket.push(it);
        continue;
      }
    }
    out.push(it);
  }
  for (const perDay of byRoutine.values()) {
    const sortedIndices = [...perDay.keys()].sort((a, b) => a - b);
    let segStart = -1;
    let segEnd = -1;
    const flush = () => {
      if (segStart < 0) return;
      const first = segStart;
      const last = segEnd;
      segStart = -1;
      segEnd = -1;
      const runs: CalItem[] = [];
      let firstSorted: CalItem[] = [];
      for (let d = first; d <= last; d++) {
        const list = perDay.get(d);
        if (!list) continue;
        const sorted = [...list].sort((a, b) => a.start.getTime() - b.start.getTime());
        if (d === first) firstSorted = sorted;
        for (let j = 0; j < sorted.length; j++) runs.push(sorted[j] as CalItem);
      }
      const head = runs[0] as CalItem;
      const start = startOfDay(days[first] as Date);
      out.push({
        ...head,
        key: `${head.routineId}~${start.getTime()}`,
        start,
        end: addDays(days[last] as Date, 1),
        allDay: true,
        runs: runs.map((r) => r.start),
        every: spacingOfSorted(firstSorted),
      });
    };
    for (let k = 0; k < sortedIndices.length; k++) {
      const idx = sortedIndices[k] as number;
      const list = perDay.get(idx) ?? [];
      if (list.length < DENSE_RUNS) {
        flush();
        for (let j = 0; j < list.length; j++) out.push(list[j] as CalItem);
        continue;
      }
      if (segEnd >= 0 && (segEnd !== idx - 1 || dayNextKey[segEnd] !== dayKeys[idx])) flush();
      if (segStart < 0) segStart = idx;
      segEnd = idx;
    }
    flush();
  }
  return out;
}

/** Each day that has something, its rows in order (all day first, then by time); the empty days are left out. */
export function agendaGroups(
  items: CalItem[],
  days: readonly Date[],
  filter: AgendaFilter = "all",
): { day: Date; list: DayEntry[] }[] {
  const n = days.length;
  if (n === 0 || items.length === 0) return [];

  const dayKeys = new Int32Array(n);
  const dayNextKey = new Int32Array(n);
  const dayStarts = new Float64Array(n);
  const dayEnds = new Float64Array(n);
  const dayYmds = new Array<string>(n);
  const dayFirstIdx = new Map<number, number>();
  let dupDays: Map<number, number[]> | null = null;
  let ascending = true;

  for (let i = 0; i < n; i++) {
    const d = days[i] as Date;
    const k = dayKey(d);
    const start = startOfDay(d);
    const next = addDays(start, 1);
    const startMs = start.getTime();
    dayKeys[i] = k;
    dayNextKey[i] = dayKey(next);
    dayStarts[i] = startMs;
    dayEnds[i] = next.getTime();
    dayYmds[i] = toYmdLocal(d);
    if (i > 0 && startMs <= (dayStarts[i - 1] as number)) ascending = false;
    const prev = dayFirstIdx.get(k);
    if (prev === undefined) {
      dayFirstIdx.set(k, i);
    } else {
      if (!dupDays) dupDays = new Map<number, number[]>();
      let arr = dupDays.get(k);
      if (!arr) {
        arr = [prev];
        dupDays.set(k, arr);
      }
      arr.push(i);
    }
  }

  const minStart = dayStarts[0] as number;
  const maxEnd = dayEnds[n - 1] as number;
  const otherByDay: DayEntry[][] = Array.from({ length: n }, () => []);
  const routineByDay: DayEntry[][] = Array.from({ length: n }, () => []);
  const byRoutine = new Map<string, Map<number, CalItem[]>>();

  const pushRoutine = (k: number, firstIdx: number, entryFor: (idx: number) => DayEntry) => {
    const dups = dupDays?.get(k);
    if (!dups) {
      (routineByDay[firstIdx] as DayEntry[]).push(entryFor(firstIdx));
      return;
    }
    for (let j = 0; j < dups.length; j++) {
      const idx = dups[j] as number;
      (routineByDay[idx] as DayEntry[]).push(entryFor(idx));
    }
  };

  for (let i = 0; i < items.length; i++) {
    const it = items[i] as CalItem;
    if (filter === "routines") {
      if (it.kind !== "routine") continue;
    } else if (filter === "schedule") {
      if (it.kind === "routine") continue;
    }

    if (it.kind !== "routine") {
      const s = it.start.getTime();
      const e = it.end.getTime();
      if (ascending && (e <= minStart || s >= maxEnd)) continue;
      if (!dupDays) {
        const idx = dayFirstIdx.get(dayKey(it.start));
        if (idx !== undefined && s >= (dayStarts[idx] as number) && e <= (dayEnds[idx] as number)) {
          if (s < (dayEnds[idx] as number) && e > (dayStarts[idx] as number)) {
            (otherByDay[idx] as DayEntry[]).push({ key: it.key, item: it, at: it.start });
          }
          continue;
        }
      }
      for (let d = 0; d < n; d++) {
        if (s < (dayEnds[d] as number) && e > (dayStarts[d] as number)) {
          (otherByDay[d] as DayEntry[]).push({ key: it.key, item: it, at: it.start });
        }
      }
      continue;
    }

    if (it.runs) {
      let counts: Map<number, { first: Date; count: number; key: number }> | null = null;
      for (let j = 0; j < it.runs.length; j++) {
        const r = it.runs[j] as Date;
        const rk = dayKey(r);
        const idx = dayFirstIdx.get(rk);
        if (idx === undefined) continue;
        if (!counts) counts = new Map();
        const hit = counts.get(idx);
        if (hit) hit.count += 1;
        else counts.set(idx, { first: r, count: 1, key: rk });
      }
      if (counts) {
        for (const [idx, info] of counts) {
          pushRoutine(info.key, idx, (d) => ({
            key: `${it.key}@${dayYmds[d]}`,
            item: it,
            at: info.first,
            day: { at: info.first, count: info.count },
          }));
        }
      }
      continue;
    }

    const rk = dayKey(it.start);
    const idx = dayFirstIdx.get(rk);
    if (idx === undefined) continue;
    if (it.routineId) {
      let perDay = byRoutine.get(it.routineId);
      if (!perDay) {
        perDay = new Map<number, CalItem[]>();
        byRoutine.set(it.routineId, perDay);
      }
      let bucket = perDay.get(idx);
      if (!bucket) {
        bucket = [];
        perDay.set(idx, bucket);
      }
      bucket.push(it);
    } else {
      pushRoutine(rk, idx, () => ({ key: it.key, item: it, at: it.start, day: undefined }));
    }
  }

  for (const perDay of byRoutine.values()) {
    const sortedIndices = [...perDay.keys()].sort((a, b) => a - b);
    let segStart = -1;
    let segEnd = -1;
    const flush = () => {
      if (segStart < 0) return;
      const first = segStart;
      const last = segEnd;
      segStart = -1;
      segEnd = -1;
      const perDaySorted: { idx: number; list: CalItem[] }[] = [];
      const allRuns: CalItem[] = [];
      for (let d = first; d <= last; d++) {
        const list = perDay.get(d);
        if (!list) continue;
        const sorted = [...list].sort((a, b) => a.start.getTime() - b.start.getTime());
        perDaySorted.push({ idx: d, list: sorted });
        for (let j = 0; j < sorted.length; j++) allRuns.push(sorted[j] as CalItem);
      }
      const head = allRuns[0] as CalItem;
      const start = startOfDay(days[first] as Date);
      const band: CalItem = {
        ...head,
        key: `${head.routineId}~${start.getTime()}`,
        start,
        end: addDays(days[last] as Date, 1),
        allDay: true,
        runs: allRuns.map((r) => r.start),
        every: spacingOfSorted(perDaySorted[0]?.list ?? []),
      };
      for (let k = 0; k < perDaySorted.length; k++) {
        const { idx, list } = perDaySorted[k] as { idx: number; list: CalItem[] };
        const firstAt = (list[0] as CalItem).start;
        pushRoutine(dayKeys[idx] as number, idx, (d) => ({
          key: `${band.key}@${dayYmds[d]}`,
          item: band,
          at: firstAt,
          day: { at: firstAt, count: list.length },
        }));
      }
    };
    for (let k = 0; k < sortedIndices.length; k++) {
      const idx = sortedIndices[k] as number;
      const list = perDay.get(idx) ?? [];
      if (list.length < DENSE_RUNS) {
        flush();
        const dk = dayKeys[idx] as number;
        for (let j = 0; j < list.length; j++) {
          const it = list[j] as CalItem;
          pushRoutine(dk, idx, () => ({ key: it.key, item: it, at: it.start, day: undefined }));
        }
        continue;
      }
      if (segEnd >= 0 && (segEnd !== idx - 1 || dayNextKey[segEnd] !== dayKeys[idx])) flush();
      if (segStart < 0) segStart = idx;
      segEnd = idx;
    }
    flush();
  }

  const groups: { day: Date; list: DayEntry[] }[] = [];
  for (let d = 0; d < n; d++) {
    const others = otherByDay[d] as DayEntry[];
    const routines = routineByDay[d] as DayEntry[];
    if (others.length === 0 && routines.length === 0) continue;
    if (routines.length > 1) routines.sort(byRoutineTime);
    const list = others.length === 0 ? routines : routines.length === 0 ? others : [...others, ...routines];
    if (list.length > 1) list.sort(byDayOrder);
    groups.push({ day: days[d] as Date, list });
  }
  return groups;
}

/** Today at a glance: how many things it has, and the next one still to come (else its first). */
export function todayGlance(items: CalItem[], today: Date, now: Date): { count: number; next: DayEntry | null } {
  const list = dayEntries(items, today);
  const next = list.find((e) => !e.item.allDay && e.at >= now) ?? list[0] ?? null;
  return { count: list.length, next };
}

/** A day's name in the list: "Hoje", "Amanhã", else its short date ("sex, 28 nov"). */
export function dayName(day: Date, today: Date, words: { today: string; tomorrow: string }, short: string): string {
  if (sameDay(day, today)) return words.today;
  if (sameDay(day, addDays(today, 1))) return words.tomorrow;
  return short;
}

/** Whose a routine's row is, to say it: who set it up, when that isn't the person reading. */
export const routineMaker = (item: Pick<CalItem, "kind" | "setBy">, meId: string | null): string | null =>
  item.kind === "routine" && item.setBy && meId && item.setBy !== meId ? item.setBy : null;
