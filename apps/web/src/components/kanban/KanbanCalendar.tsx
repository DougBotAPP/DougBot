import type { KanbanBoard, KanbanCard } from "@dougbot/client";
import { capitalize } from "@dougbot/client/lib/format";
import { Button, monthGrid, ymd } from "@dougbot/ui";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

/** How many cards a day shows before "Mais N" opens the rest. */
const DAY_ROOM = 3;

const CAL_FMT_CACHE = new Map<string, Intl.DateTimeFormat>();

function calFormatter(kind: "wd" | "my", locale: string): Intl.DateTimeFormat {
  const key = `${kind}|${locale}`;
  let fmt = CAL_FMT_CACHE.get(key);
  if (!fmt) {
    if (CAL_FMT_CACHE.size >= 32) CAL_FMT_CACHE.clear();
    fmt = new Intl.DateTimeFormat(locale, kind === "wd" ? { weekday: "short" } : { month: "long", year: "numeric" });
    CAL_FMT_CACHE.set(key, fmt);
  }
  return fmt;
}

/**
 * A board by due date (docs/adr/doug-0050-boards.md): a month, its weeks as rows from Monday, each card with a due
 * day a chip on that day in its first label's colour (gray without one), struck through once done. A chip opens its
 * card. Cards with no due day aren't here: the line under the month says how many.
 */
export function KanbanCalendar({ board, onOpen }: { board: KanbanBoard; onOpen: (cardId: string) => void }) {
  const { t, i18n } = useTranslation();
  const today = new Date();
  const [month, setMonth] = useState(() => new Date(today.getFullYear(), today.getMonth(), 1));
  const [open, setOpen] = useState<string | null>(null);
  const cards = useMemo(() => board.lists.flatMap((l) => l.cards), [board.lists]);
  const labelColorById = useMemo(() => new Map(board.labels.map((l) => [l.id, l.color])), [board.labels]);
  const days = useMemo(() => {
    const out = new Map<string, KanbanCard[]>();
    for (const c of cards) {
      if (!c.due) continue;
      const bucket = out.get(c.due);
      if (bucket) bucket.push(c);
      else out.set(c.due, [c]);
    }
    return out;
  }, [cards]);
  const undated = cards.filter((c) => !c.due).length;
  const grid = monthGrid(month, 1);
  const wdFmt = calFormatter("wd", i18n.language);
  const weekdays = grid.slice(0, 7).map((d) => capitalize(wdFmt.format(d), i18n.language));
  const name = capitalize(calFormatter("my", i18n.language).format(month), i18n.language);
  const step = (by: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + by, 1));
  const colorOf = (card: KanbanCard) => (card.labels[0] ? labelColorById.get(card.labels[0]) : undefined) ?? "gray";
  return (
    <section className="plan-cal kb-cal" aria-label={name}>
      <div className="plan-cal__bar">
        <h2 className="plan-cal__month" aria-live="polite">
          {name}
        </h2>
        <span className="plan-cal__nav">
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="chevronLeft"
            aria-label={t("common.previousMonth")}
            onClick={() => step(-1)}
          />
          <Button size="sm" onClick={() => setMonth(new Date(today.getFullYear(), today.getMonth(), 1))}>
            {t("kanban.calendar.today")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="chevronRight"
            aria-label={t("common.nextMonth")}
            onClick={() => step(1)}
          />
        </span>
        {undated > 0 && <span className="small muted">{t("kanban.calendar.noDue", { count: undated })}</span>}
      </div>
      <div className="plan-cal__grid">
        {weekdays.map((w) => (
          <span key={w} className="plan-cal__dow" aria-hidden="true">
            {w}
          </span>
        ))}
        {grid.map((d) => {
          const day = ymd(d);
          const entries = days.get(day) ?? [];
          const all = open === day || entries.length <= DAY_ROOM + 1;
          const shown = all ? entries : entries.slice(0, DAY_ROOM);
          return (
            <div
              key={day}
              className="plan-cal__day"
              data-day={day}
              data-out={d.getMonth() !== month.getMonth() || undefined}
              data-today={day === ymd(today) || undefined}
            >
              <time className="plan-cal__num" dateTime={day}>
                {d.getDate()}
              </time>
              {entries.length > 0 && (
                <ul className="plan-cal__chips">
                  {shown.map((c) => (
                    <li key={c.id}>
                      <button
                        type="button"
                        className="plan-cal__chip kb-cal__chip"
                        data-kb-color={colorOf(c)}
                        data-done={c.done || undefined}
                        title={c.title}
                        onClick={() => onOpen(c.id)}
                      >
                        {c.title}
                      </button>
                    </li>
                  ))}
                  {!all && (
                    <li>
                      <button
                        type="button"
                        className="plan-cal__more"
                        aria-label={t("kanban.calendar.more", { count: entries.length - DAY_ROOM })}
                        onClick={() => setOpen(day)}
                      >
                        <span className="plan-cal__more-long" aria-hidden="true">
                          {t("kanban.calendar.more", { count: entries.length - DAY_ROOM })}
                        </span>
                        <span className="plan-cal__more-short" aria-hidden="true">
                          +{entries.length - DAY_ROOM}
                        </span>
                      </button>
                    </li>
                  )}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
