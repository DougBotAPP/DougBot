import { addDays, type CalItem, type DayEntry, sameDay, startOfDay } from "@dougbot/client/lib/calendar";
import { toYmd } from "@dougbot/client/lib/format";
import { Button, EmptyState } from "@dougbot/ui";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useRightHandLook } from "@/hooks/useRightHandLook";
import { dayLabel, EventChip } from "./EventChip";

const toYmdLocal = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
const isAllDayEntry = (it: CalItem) => it.allDay && !it.runs;

/**
 * Buckets items into each visible day in a single pass instead of scanning all items per day.
 * Produces the same entries and ordering as `dayEntries(items, d)` for every day in `days`.
 */
export function agendaDayGroups(days: Date[], items: CalItem[]): { d: Date; list: DayEntry[] }[] {
  if (days.length === 0 || items.length === 0) return [];
  const dayStarts: Date[] = [];
  const dayEnds: Date[] = [];
  const dayYmds: string[] = [];
  const byYmd = new Map<string, number>();
  let minStart = startOfDay(days[0] as Date);
  let maxEnd = addDays(minStart, 1);
  for (let i = 0; i < days.length; i++) {
    const start = startOfDay(days[i] as Date);
    const end = addDays(start, 1);
    const ymd = toYmdLocal(start);
    dayStarts.push(start);
    dayEnds.push(end);
    dayYmds.push(ymd);
    byYmd.set(ymd, i);
    if (start < minStart) minStart = start;
    if (end > maxEnd) maxEnd = end;
  }
  const nonRoutines: (DayEntry[] | undefined)[] = new Array(days.length);
  const routines: (DayEntry[] | undefined)[] = new Array(days.length);
  for (const it of items) {
    if (it.kind === "routine") {
      if (!it.runs) {
        const idx = byYmd.get(toYmdLocal(it.start));
        if (idx === undefined) continue;
        let bucket = routines[idx];
        if (!bucket) {
          bucket = [];
          routines[idx] = bucket;
        }
        bucket.push({ key: it.key, item: it, at: it.start });
        continue;
      }
      const perDay = new Map<number, { first: Date; count: number }>();
      for (const runAt of it.runs) {
        const idx = byYmd.get(toYmdLocal(runAt));
        if (idx === undefined) continue;
        const found = perDay.get(idx);
        if (found) found.count++;
        else perDay.set(idx, { first: runAt, count: 1 });
      }
      for (const [idx, { first, count }] of perDay) {
        let bucket = routines[idx];
        if (!bucket) {
          bucket = [];
          routines[idx] = bucket;
        }
        bucket.push({
          key: `${it.key}@${dayYmds[idx]}`,
          item: it,
          at: first,
          day: { at: first, count },
        });
      }
      continue;
    }
    if (it.end <= minStart || it.start >= maxEnd) continue;
    let cur = startOfDay(it.start < minStart ? minStart : it.start);
    while (cur < it.end && cur < maxEnd) {
      const idx = byYmd.get(toYmdLocal(cur));
      if (idx !== undefined && it.start < (dayEnds[idx] as Date) && it.end > (dayStarts[idx] as Date)) {
        let bucket = nonRoutines[idx];
        if (!bucket) {
          bucket = [];
          nonRoutines[idx] = bucket;
        }
        bucket.push({ key: it.key, item: it, at: it.start });
      }
      cur = addDays(cur, 1);
    }
  }
  const groups: { d: Date; list: DayEntry[] }[] = [];
  for (let i = 0; i < days.length; i++) {
    const nr = nonRoutines[i];
    const rt = routines[i];
    if (!nr && !rt) continue;
    if (rt && rt.length > 1) {
      rt.sort((a, b) => a.at.getTime() - b.at.getTime() || a.item.title.localeCompare(b.item.title));
    }
    const list = nr && rt ? [...nr, ...rt] : ((nr ?? rt) as DayEntry[]);
    if (list.length > 1) {
      list.sort(
        (a, b) => Number(isAllDayEntry(b.item)) - Number(isAllDayEntry(a.item)) || a.at.getTime() - b.at.getTime(),
      );
    }
    groups.push({ d: days[i] as Date, list });
  }
  return groups;
}

/**
 * Agenda: the next 30 days as a list, only the days with something. Each day's
 * rows are the month's (the owner's face, the time, the name), a routine's
 * runs among them.
 */
export function AgendaView({
  days,
  items,
  today,
  now,
  openKey,
  onOpenKey,
  details,
  onNew,
  onClearFilters,
}: {
  days: Date[];
  items: CalItem[];
  today: Date;
  now: Date;
  openKey: string | null;
  onOpenKey: (key: string | null) => void;
  details: (item: CalItem) => ReactNode;
  /** Absent for who can't post: creating an event is posting. */
  onNew?: (() => void) | undefined;
  /** With a source filtered out: nothing here says little about the days, the way out is the filter. */
  onClearFilters?: (() => void) | undefined;
}) {
  const { t, i18n } = useTranslation();
  const look = useRightHandLook();
  const groups = agendaDayGroups(days, items);
  if (groups.length === 0 && onClearFilters)
    return (
      <EmptyState size="panel" actions={<Button onClick={onClearFilters}>{t("filters.clearAll")}</Button>}>
        {t("calendar.noResults")}
      </EmptyState>
    );
  if (groups.length === 0)
    return (
      <EmptyState
        size="page"
        agent={look}
        title={t("calendar.agendaEmptyTitle")}
        actions={
          onNew && (
            <Button variant="primary" icon="plus" onClick={onNew}>
              {t("calendar.new")}
            </Button>
          )
        }
      >
        {t("calendar.agendaEmpty")}
      </EmptyState>
    );
  return (
    <div className="cal-agenda">
      {groups.map((g) => (
        <section key={toYmd(g.d)} className="cal-agenda__day" aria-label={dayLabel(i18n.language, g.d)}>
          <h2 className="cal-agenda__date" data-today={sameDay(g.d, today) || undefined}>
            <span className="cal-agenda__num tabular">{g.d.getDate()}</span>
            <span className="small muted">{dayLabel(i18n.language, g.d)}</span>
          </h2>
          <div className="cal-agenda__list">
            {g.list.map((e) => (
              <EventChip
                key={e.key}
                item={e.item}
                variant="line"
                now={now}
                day={e.day}
                open={openKey === e.key}
                onOpenChange={(o) => onOpenKey(o ? e.key : null)}
                details={details(e.item)}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
