import type { CalendarEvent, CalendarRange, SeriesScope } from "@dougbot/client";
import { useCalendar, useCalendarAction, useReminderAction, useRoutines } from "@dougbot/client";
import {
  addDays,
  type CalendarView,
  type CalItem,
  collapseRoutines,
  type ItemSource,
  isBarItem,
  itemOwners,
  myRsvp,
  rangeLabel,
  sameDay,
  shortDay,
  startOfDay,
  stepFocus,
  toItems,
  upcomingItems,
  viewDays,
  viewRange,
} from "@dougbot/client/lib/calendar";
import { errorText } from "@dougbot/client/lib/errors";
import { dateOnly, toYmd } from "@dougbot/client/lib/format";
import { can } from "@dougbot/client/lib/permissions";
import { runPixelStatus, runPixels } from "@dougbot/client/lib/routine-view";
import { browserTimezone } from "@dougbot/client/lib/routines";
import { calendarClock } from "@dougbot/client/lib/zone-clock";
import {
  Button,
  FilterToggle,
  Icon,
  type IconName,
  Kbd,
  ListRow,
  OPEN_LAYER,
  PageHeader,
  Popover,
  Segmented,
  Toolbar,
  useDelayed,
} from "@dougbot/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { actorKey, useActors } from "@/components/actors";
import { AgendaTabs } from "@/components/agenda/AgendaTabs";
import { AgendaView } from "@/components/calendar/AgendaView";
import { ItemDetails } from "@/components/calendar/EventChip";
import { EventDialog, type EventDraft, type EventSave } from "@/components/calendar/EventDialog";
import { MiniMonth } from "@/components/calendar/MiniMonth";
import { MonthView } from "@/components/calendar/MonthView";
import { Owners } from "@/components/calendar/Owners";
import { Proposal } from "@/components/calendar/Proposal";
import { SeriesPrompt } from "@/components/calendar/SeriesPrompt";
import { TimeGrid } from "@/components/calendar/TimeGrid";
import { ErrorState, LoadingList } from "@/components/Loading";
import { PHONE_QUERY } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { ZoneSelect } from "@/components/ZoneSelect";
import { matchesNow } from "@/hooks/useMatchMedia";
import { useOpenParam } from "@/lib/open-param";
import { useToast } from "@/lib/toast";
import "./calendar.css";

export { mondayOf } from "@dougbot/client/lib/calendar";

const VIEWS: CalendarView[] = ["day", "week", "month", "agenda"];
/** A linked event's day goes with it when its details close. */
const WITH_OPEN = ["day"];
const SOURCES: { source: ItemSource; icon: IconName }[] = [
  { source: "person", icon: "person" },
  { source: "agent", icon: "agent" },
  { source: "routine", icon: "routines" },
  { source: "reminder", icon: "bell" },
  { source: "deadline", icon: "issues" },
];
type Filters = Record<ItemSource, boolean>;
const ALL_SOURCES: Filters = { person: true, agent: true, routine: true, reminder: true, deadline: true };

/** A pending edit or delete of a recurring event: which occurrences? */
interface SeriesAsk {
  action: "edit" | "delete";
  run: (scope: SeriesScope) => void;
}

const isSeries = (e: CalendarEvent | undefined) => Boolean(e?.rule && e.rule.freq !== "once");
const seriesOf = (e: CalendarEvent, scope: SeriesScope) => ({ scope, occurrenceStart: e.occurrenceStart ?? e.start });
/** Nobody's typing and nothing modal is open: single-key shortcuts apply. */
const shortcutsFree = (e: KeyboardEvent) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return false;
  const el = e.target as HTMLElement | null;
  if (el?.closest("input, textarea, select, [contenteditable='true'], [role='combobox']")) return false;
  return !document.querySelector(OPEN_LAYER);
};

/**
 * The Agenda's "Calendário" (docs/adr/doug-0222-agenda.md), v2: Dia / Semana / Mês / Agenda, a collapsible side panel
 * (mini month, Agentes e pessoas, Próximos, filters by source), drag to create
 * and to move, recurring events with "Só este / Este e os próximos / Todos".
 * Keys: ←/→ move the day, N creates, T goes to today.
 */
export function CalendarPage({ today: todayProp, day }: { today?: Date; day?: string }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const toast = useToast();
  const actors = useActors();
  const action = useCalendarAction(org.id);
  const reminders = useReminderAction(org.id);
  const [now, setNow] = useState(() => new Date());
  // The calendar can be read in another zone: items are shown at that zone's wall-clock time.
  const [viewZone, setViewZone] = useState(() => browserTimezone() ?? "UTC");
  const clock = useMemo(() => calendarClock(viewZone, browserTimezone()), [viewZone]);
  const today = clock.day(todayProp ?? now);
  // A phone's width holds one day's column, not a week of seven unreadable ones.
  const [view, setView] = useState<CalendarView>(() => (matchesNow(PHONE_QUERY) ? "day" : "week"));
  // A link to an event (an invitation's email) says its day, so the view starts on its week.
  const [linked, setLinked] = useOpenParam("open", WITH_OPEN);
  const [focus, setFocus] = useState(() => startOfDay(day ? dateOnly(day) : today));
  const [businessOnly, setBusinessOnly] = useState(false);
  // Beside a week only from 1440: under it the panel would leave the week columns too narrow for a name.
  const [panel, setPanel] = useState(() => typeof window === "undefined" || window.innerWidth >= 1440);
  const [filters, setFilters] = useState<Filters>(ALL_SOURCES);
  // Whose items are hidden (Agentes e pessoas), by `actorKey`.
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ draft: EventDraft | null; event: CalendarEvent | null } | null>(null);
  const [ask, setAsk] = useState<SeriesAsk | null>(null);

  // The current-time line moves every minute.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const days = useMemo(() => viewDays(view, focus, businessOnly), [view, focus, businessOnly]);
  const { from, to } = useMemo(() => viewRange(view, focus), [view, focus]);
  const range = useCalendar(org.id, clock.dayStart(from).toISOString(), clock.dayStart(to).toISOString());
  const soon = useCalendar(
    org.id,
    clock.dayStart(clock.day(now)).toISOString(),
    clock.dayStart(clock.day(now), 14).toISOString(),
  );
  const all = useMemo(() => toItems(range.data, clock), [range.data, clock]);
  const soonItems = useMemo(() => toItems(soon.data, clock), [soon.data, clock]);
  const routines = useRoutines(org.id);
  const sourced = useMemo(
    () =>
      collapseRoutines(
        all.filter((it) => filters[it.source]),
        days,
        clock,
      ),
    [all, filters, days, clock],
  );
  const ownerShown = useMemo(
    () => (it: CalItem) => !it.owner || itemOwners(it).some((o) => !hidden.has(actorKey(o))),
    [hidden],
  );
  const items = useMemo(() => {
    const byId = new Map((routines.data ?? []).map((r) => [r.id, r]));
    const history = new Map<string, NonNullable<CalItem["pastRuns"]>>();
    return sourced.filter(ownerShown).map((it) => {
      const r = it.routineId ? byId.get(it.routineId) : undefined;
      if (!r) return it;
      let pastRuns = history.get(r.id);
      if (!pastRuns) {
        pastRuns = runPixels(r.recentRuns).map((x) => ({ ...x, at: new Date(x.at) }));
        history.set(r.id, pastRuns);
      }
      if (it.runs) return { ...it, pastRuns, running: r.state === "running" };
      const start = it.start.getTime();
      const own = pastRuns.find((x) => Math.abs(x.at.getTime() - start) < 5 * 60_000);
      const last = r.lastRun ? (runPixelStatus(r.lastRun.status) ?? undefined) : undefined;
      return { ...it, result: own?.status, lastResult: pastRuns[0]?.status ?? last };
    });
  }, [sourced, ownerShown, routines.data]);
  const counts = useMemo(() => {
    const result = { person: 0, agent: 0, routine: 0, reminder: 0, deadline: 0 };
    for (const it of all) result[it.source]++;
    return result;
  }, [all]);
  const events = useMemo(() => eventsByKey(range.data), [range.data]);
  const upcoming = useMemo(
    () =>
      upcomingItems(
        soonItems.filter((it) => filters[it.source] && ownerShown(it)),
        now,
      ),
    [soonItems, filters, ownerShown, now],
  );
  // Once the linked event has loaded, its details open; closing them drops the link.
  const shownLink = useRef<string | null>(null);
  useEffect(() => {
    const item = linked && shownLink.current !== linked ? items.find((it) => it.eventId === linked) : undefined;
    if (!item || !linked) return;
    shownLink.current = linked;
    setFocus(startOfDay(clock.day(item.start)));
    setOpenKey(item.key);
  });
  const onOpenKey = (key: string | null) => {
    setOpenKey(key);
    if (!key && linked) setLinked(null);
  };
  const placeholders = useDelayed(range.isLoading);
  const busy = useMemo(() => new Set(all.map((it) => toYmd(clock.day(it.start)))), [all, clock]);
  const proposal = range.data?.proposals[0];

  const newAt = (day: Date) => {
    setDialog({ draft: { day, start: 540, end: 570 }, event: null });
  };
  // Keyboard: ←/→ (↑/↓ by week), N, T.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!shortcutsFree(e)) return;
      const k = e.key;
      if (k === "n" || k === "N") {
        e.preventDefault();
        if (posts) newAt(focus);
      } else if (k === "t" || k === "T") {
        e.preventDefault();
        setFocus(startOfDay(today));
      } else if (k === "ArrowLeft" || k === "ArrowRight") {
        e.preventDefault();
        setFocus((f) => addDays(f, k === "ArrowLeft" ? -1 : 1));
      } else if ((k === "ArrowUp" || k === "ArrowDown") && view !== "day") {
        e.preventDefault();
        setFocus((f) => addDays(f, k === "ArrowUp" ? -7 : 7));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const save = ({ input, patch }: EventSave) => {
    const editing = dialog?.event;
    const done = (msg: string) => () => {
      toast.show(msg);
      setDialog(null);
    };
    if (!editing) {
      action.mutate(
        { type: "create", input: { ...input, recurrence: "none" } },
        { onSuccess: done(t("calendar.form.created")) },
      );
      return;
    }
    if (Object.keys(patch).length === 0) {
      setDialog(null);
      return;
    }
    const id = editing.id;
    if (isSeries(editing)) {
      setAsk({
        action: "edit",
        run: (scope) =>
          action.mutate(
            { type: "update", id, patch, series: seriesOf(editing, scope) },
            { onSuccess: done(t("calendar.saved")) },
          ),
      });
      return;
    }
    action.mutate({ type: "update", id, patch }, { onSuccess: done(t("calendar.saved")) });
  };
  const move = (item: CalItem, r: { start: Date; end: Date } | null) => {
    const e = events.get(item.key);
    if (!e) return;
    if (!r || r.end <= r.start) {
      toast.show(t(!r ? "calendar.form.timeGap" : "calendar.form.timeInvalid"), "error");
      return;
    }
    const patch = { start: r.start.toISOString(), end: r.end.toISOString() };
    const run = (scope?: SeriesScope) =>
      action.mutate(
        { type: "update", id: e.id, patch, ...(scope ? { series: seriesOf(e, scope) } : {}) },
        { onSuccess: () => toast.show(t("calendar.moved")) },
      );
    if (isSeries(e)) setAsk({ action: "edit", run });
    else run();
  };
  const remove = (item: CalItem) => {
    const e = events.get(item.key);
    if (!e) return;
    setOpenKey(null);
    const run = (scope?: SeriesScope) =>
      action.mutate(
        { type: "remove", id: e.id, ...(scope ? { series: seriesOf(e, scope) } : {}) },
        { onSuccess: () => toast.show(t("calendar.deleted")) },
      );
    if (isSeries(e)) setAsk({ action: "delete", run });
    else run();
  };
  const cancelReminder = (id: string) => {
    setOpenKey(null);
    reminders.mutate(
      { type: "cancel", id },
      {
        onSuccess: () => toast.show(t("calendar.reminderCancelled")),
        onError: (error) => toast.show(errorText(t, error), "error"),
      },
    );
  };
  const respond = (item: CalItem, status: "accepted" | "declined") => {
    const e = events.get(item.key);
    if (!e) return;
    action.mutate(
      { type: "respond", id: e.id, status },
      { onError: (error) => toast.show(errorText(t, error, i18n.language), "error") },
    );
  };
  const rsvpOf = (item: CalItem) => {
    const e = item.kind === "event" ? events.get(item.key) : undefined;
    const status = myRsvp(e, me.user.id);
    if (!e || !status) return undefined;
    const answers = new Map(e.rsvp.filter((r) => r.type === "person").map((r) => [r.id, r.status]));
    return { status, answers, onRespond: (next: "accepted" | "declined") => respond(item, next) };
  };
  const details = (item: CalItem) => (
    <ItemDetails
      clock={clock}
      item={item}
      rsvp={rsvpOf(item)}
      onEdit={
        item.kind === "event"
          ? () => {
              setOpenKey(null);
              setDialog({ draft: null, event: events.get(item.key) ?? null });
            }
          : undefined
      }
      onDelete={item.kind === "event" ? () => remove(item) : undefined}
      onCancel={item.reminderId && item.canCancel ? () => cancelReminder(item.reminderId as string) : undefined}
    />
  );
  // Each view shows a contiguous range. A business week ends after Friday.
  const visible = useMemo(() => {
    const until = clock.dayStart(days[days.length - 1] ?? focus, 1).getTime();
    const start = clock.dayStart(days[0] ?? focus).getTime();
    return sourced.filter((it) => it.start.getTime() < until && it.end.getTime() > start);
  }, [sourced, days, focus, clock]);
  const empty = !visible.some(ownerShown);
  const posts = can(org, "post");
  const filtersOff = Object.values(filters).includes(false) || hidden.size > 0;
  const clearFilters = () => {
    setFilters(ALL_SOURCES);
    setHidden(new Set());
  };
  const owners = (
    <Owners
      items={visible}
      hidden={hidden}
      onToggle={(key) =>
        setHidden((h) => {
          const next = new Set(h);
          if (!next.delete(key)) next.add(key);
          return next;
        })
      }
    />
  );
  // The last range stays on screen while the next one loads: its items say nothing about these days.
  const agendaWaits = range.isLoading || range.isPlaceholderData;
  const agendaEmpty = view === "agenda" && range.isSuccess && !agendaWaits && empty && !filtersOff;
  const filterChips = (
    <Toolbar size="sm" label={t("calendar.filters")}>
      {SOURCES.map(({ source, icon }) => (
        <FilterToggle
          key={source}
          icon={icon}
          pressed={filters[source]}
          count={counts[source] ?? 0}
          onPressedChange={() => setFilters((f) => ({ ...f, [source]: !f[source] }))}
        >
          {t(`calendar.filter.${source}`)}
        </FilterToggle>
      ))}
    </Toolbar>
  );

  return (
    <div className="cal-page" data-panel={panel || undefined}>
      <PageHeader
        className="cal-page__header"
        title={t("agenda.views.calendar")}
        meta={rangeLabel(i18n.language, view, days, focus)}
        metaLive
        actions={
          <>
            <AgendaTabs value="calendar" />
            <Button
              variant="ghost"
              iconOnly
              icon="sidebar"
              aria-label={panel ? t("calendar.hidePanel") : t("calendar.showPanel")}
              aria-expanded={panel}
              onClick={() => setPanel((p) => !p)}
            />
            {/* Creating an event is posting. An empty agenda holds this button: one way in, in the middle of the page. */}
            {posts && !agendaEmpty && (
              <Button variant="primary" icon="plus" className="cal-page__new" onClick={() => newAt(focus)}>
                {t("calendar.new")}
                <Kbd aria-hidden="true">N</Kbd>
              </Button>
            )}
          </>
        }
      >
        <div className="cal-page__tools">
          {/* biome-ignore lint/a11y/useSemanticElements: prev / today / next as one compact group */}
          <div className="cal-nav" role="group" aria-label={t("calendar.nav")}>
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="chevronLeft"
              aria-label={t(`calendar.prev.${view}`)}
              onClick={() => setFocus((f) => stepFocus(view, f, -1))}
            />
            <Button size="sm" variant="ghost" onClick={() => setFocus(startOfDay(today))}>
              {t("calendar.today")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="chevronRight"
              aria-label={t(`calendar.next.${view}`)}
              onClick={() => setFocus((f) => stepFocus(view, f, 1))}
            />
          </div>
          <Segmented
            label={t("calendar.view")}
            size="sm"
            value={view}
            onValueChange={setView}
            options={VIEWS.map((v) => ({ value: v, label: t(`calendar.views.${v}`) }))}
          />
          {view === "week" && (
            <FilterToggle pressed={businessOnly} onPressedChange={setBusinessOnly}>
              {t("calendar.businessDays")}
            </FilterToggle>
          )}
        </div>
        {!panel && (
          <Popover
            label={t("calendar.filters")}
            side="bottom"
            align="end"
            trigger={
              <Button size="sm" variant="ghost" icon="filter">
                {t("calendar.filters")}
              </Button>
            }
          >
            <div className="cal-filters">
              {filterChips}
              {owners}
            </div>
          </Popover>
        )}
      </PageHeader>
      <div className="cal-page__body">
        <div className="cal-page__main">
          {range.isError && !range.data && <ErrorState error={range.error} onRetry={() => void range.refetch()} />}
          {(view === "day" || view === "week") && (
            <TimeGrid
              clock={clock}
              days={days}
              items={items}
              today={today}
              now={now}
              loading={placeholders}
              focusDay={focus}
              openKey={openKey}
              onOpenKey={onOpenKey}
              details={details}
              onCreate={(r) => {
                if (posts) setDialog({ draft: r, event: null });
              }}
              onMove={move}
              onFocusDay={setFocus}
              emptyHint={posts && range.isSuccess && empty ? t("calendar.emptyHint") : null}
            />
          )}
          {view === "month" && (
            <MonthView
              clock={clock}
              days={days}
              month={focus.getMonth()}
              items={items}
              today={today}
              now={now}
              focusDay={focus}
              openKey={openKey}
              onOpenKey={onOpenKey}
              details={details}
              onFocusDay={setFocus}
            />
          )}
          {view === "agenda" && agendaWaits && <LoadingList count={4} avatar={false} />}
          {view === "agenda" && range.data && !agendaWaits && (
            <AgendaView
              clock={clock}
              days={days}
              items={items}
              today={today}
              now={now}
              openKey={openKey}
              onOpenKey={onOpenKey}
              details={details}
              onNew={posts ? () => newAt(focus) : undefined}
              onClearFilters={filtersOff ? clearFilters : undefined}
            />
          )}
        </div>
        {panel && (
          <aside className="cal-side" aria-label={t("calendar.panel")}>
            {proposal && <Proposal proposal={proposal} />}
            <MiniMonth
              focus={focus}
              today={today}
              busy={busy}
              onPick={(d) => {
                setFocus(d);
                if (view === "agenda") setView("day");
              }}
            />
            {owners}
            <section className="cal-side__section" aria-label={t("calendar.upcoming")}>
              <h2 className="cal-side__title">{t("calendar.upcoming")}</h2>
              {upcoming.length === 0 ? (
                <p className="small muted">{t("calendar.upcomingEmpty")}</p>
              ) : (
                <ol className="cal-upcoming">
                  {upcoming.map((it) => {
                    const date = clock.day(it.start);
                    const day = sameDay(date, clock.day(now)) ? t("calendar.today") : shortDay(i18n.language, date);
                    return (
                      <li key={it.key}>
                        <ListRow
                          lead={
                            it.owner ? (
                              <ActorAvatar actor={it.owner} size="xs" name={actors.name(it.owner)} />
                            ) : (
                              <Icon name="calendar" size={16} aria-hidden="true" />
                            )
                          }
                          title={it.title}
                          meta={
                            isBarItem(it, clock)
                              ? day
                              : t("calendar.upcomingMeta", {
                                  day,
                                  time: clock.time(i18n.language, it.start),
                                })
                          }
                          onClick={() => {
                            setFocus(startOfDay(clock.day(it.start)));
                            if (view === "agenda" || view === "month") setView("week");
                          }}
                        />
                      </li>
                    );
                  })}
                </ol>
              )}
            </section>
            <section className="cal-side__section" aria-label={t("calendar.filters")}>
              <h2 className="cal-side__title">{t("calendar.filters")}</h2>
              {filterChips}
            </section>
            <section className="cal-side__section" aria-label={t("calendar.viewZone")}>
              <h2 className="cal-side__title">{t("calendar.viewZone")}</h2>
              <ZoneSelect value={viewZone} onChange={setViewZone} aria-label={t("calendar.viewZone")} />
            </section>
          </aside>
        )}
      </div>
      {dialog && (
        <EventDialog
          open
          viewZone={viewZone}
          draft={dialog.draft}
          event={dialog.event}
          onClose={() => setDialog(null)}
          onSave={save}
          saving={action.isPending}
        />
      )}
      <SeriesPrompt
        open={Boolean(ask)}
        action={ask?.action ?? "edit"}
        onCancel={() => setAsk(null)}
        onPick={(scope) => {
          ask?.run(scope);
          setAsk(null);
        }}
      />
    </div>
  );
}

/** Range events by the key their items use (an occurrence: series id + its start). */
function eventsByKey(range: CalendarRange | undefined) {
  const map = new Map<string, CalendarEvent>();
  for (const e of range?.events ?? [])
    map.set(e.occurrenceStart ? `${e.seriesId ?? e.id}@${e.occurrenceStart}` : e.id, e);
  return map;
}
