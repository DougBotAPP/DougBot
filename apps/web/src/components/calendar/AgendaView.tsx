import { type CalItem, calendarEntries, sameDay, shortDay } from "@dougbot/client/lib/calendar";
import { toYmd } from "@dougbot/client/lib/format";
import type { CalendarClock } from "@dougbot/client/lib/zone-clock";
import { Button, EmptyState } from "@dougbot/ui";
import { type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useRightHandLook } from "@/hooks/useRightHandLook";
import { EventChip } from "./EventChip";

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
  clock,
}: {
  clock: CalendarClock;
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
  const groups = useMemo(
    () => calendarEntries(items, days, clock).filter((g) => g.list.length > 0),
    [items, days, clock],
  );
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
        <section key={toYmd(g.day)} className="cal-agenda__day" aria-label={shortDay(i18n.language, g.day)}>
          <h2 className="cal-agenda__date" data-today={sameDay(g.day, today) || undefined}>
            <span className="cal-agenda__num tabular">{g.day.getDate()}</span>
            <span className="small muted">{shortDay(i18n.language, g.day)}</span>
          </h2>
          <div className="cal-agenda__list">
            {g.list.map((e) => (
              <EventChip
                clock={clock}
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
