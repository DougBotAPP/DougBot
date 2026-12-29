import { capitalize, dateFormat } from "@dougbot/client/lib/format";
import { Button, monthGrid, ymd } from "@dougbot/ui";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";

const DAY_ROOM = 3;

/** Monday first. A fourth entry takes the space of the button when it would be the only one hidden. */
export function BoardCalendar<T>({
  kind,
  days,
  chip,
  children,
}: {
  kind: "kanban" | "portal";
  days: ReadonlyMap<string, T[]>;
  chip: (entry: T) => ReactNode;
  children: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const today = new Date();
  const [month, setMonth] = useState(() => new Date(today.getFullYear(), today.getMonth(), 1));
  const [open, setOpen] = useState<string | null>(null);
  const grid = monthGrid(month, 1);
  const todayKey = ymd(today);
  const weekday = dateFormat(i18n.language, { weekday: "short" });
  const name = capitalize(dateFormat(i18n.language, { month: "long", year: "numeric" }).format(month), i18n.language);
  const step = (by: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + by, 1));
  return (
    <section className={kind === "kanban" ? "plan-cal kb-cal" : "plan-cal"} aria-label={name}>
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
            {t(`${kind}.calendar.today`)}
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
        {children}
      </div>
      <div className="plan-cal__grid">
        {grid.slice(0, 7).map((d) => (
          <span key={d.getDay()} className="plan-cal__dow" aria-hidden="true">
            {capitalize(weekday.format(d), i18n.language)}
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
              data-today={day === todayKey || undefined}
            >
              <time className="plan-cal__num" dateTime={day}>
                {d.getDate()}
              </time>
              {entries.length > 0 && (
                <ul className="plan-cal__chips">
                  {shown.map(chip)}
                  {!all && (
                    <li>
                      <button
                        type="button"
                        className="plan-cal__more"
                        aria-label={t(`${kind}.calendar.more`, { count: entries.length - DAY_ROOM })}
                        onClick={() => setOpen(day)}
                      >
                        {/* On a phone the day is too narrow for the words: "+N", the words stay its name. */}
                        <span className="plan-cal__more-long" aria-hidden="true">
                          {t(`${kind}.calendar.more`, { count: entries.length - DAY_ROOM })}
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
