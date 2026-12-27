import {
  addMinutes,
  type CalItem,
  dragRange,
  HOUR_PX,
  hourLabel,
  initialScrollMinutes,
  isRunMark,
  layoutBars,
  layoutDay,
  minutesOfDay,
  runStacks,
  SNAP_MIN,
  sameDay,
  shiftDays,
  uses12h,
  yToMinutes,
} from "@dougbot/client/lib/calendar";
import { toYmd } from "@dougbot/client/lib/format";
import { Icon, Skeleton } from "@dougbot/ui";
import {
  type CSSProperties,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { EventChip } from "./EventChip";
import { RoutineBand } from "./RoutineBand";
import { RunsPopover } from "./RunsPopover";

const HOURS = Array.from({ length: 24 }, (_, h) => h);
/** Movement before a press on a chip becomes a drag (px). */
const DRAG_SLOP = 4;

interface Gesture {
  kind: "create" | "move" | "resize";
  dayIndex: number;
  /** Pointer start (client px). */
  x0: number;
  y0: number;
  /** Create: y in the column. */
  colY0: number;
  colY1: number;
  item?: CalItem;
  dMin: number;
  dDay: number;
  moved: boolean;
  /** Direct DOM target for zero-rerender move/resize feedback. */
  el?: HTMLElement;
  baseTop?: number;
  baseHeight?: number;
  cols?: number;
}

interface CreateGhost {
  dayIndex: number;
  top: number;
  height: number;
}

/**
 * The day/week grid: hours 00:00–24:00 in a scroll area (opens around 07:00
 * or the first event), all-day and multi-day items as bars on top,
 * routines that run often as one band each (their runs as ticks), single
 * routine runs as one-line rows at their time (stacked, then "+N rotinas"),
 * overlapping items side by side, today's column tinted with a filled day
 * pill, and the current-time line. Drag on empty space to create; drag a
 * chip to move it, its bottom edge to resize.
 */
export function TimeGrid({
  days,
  items,
  today,
  now,
  loading,
  focusDay,
  openKey,
  onOpenKey,
  details,
  onCreate,
  onMove,
  onFocusDay,
  emptyHint,
}: {
  days: Date[];
  items: CalItem[];
  today: Date;
  now: Date;
  loading: boolean;
  focusDay: Date;
  openKey: string | null;
  onOpenKey: (key: string | null) => void;
  details: (item: CalItem) => ReactNode;
  onCreate: (range: { start: Date; end: Date }) => void;
  onMove: (item: CalItem, range: { start: Date; end: Date }) => void;
  onFocusDay: (d: Date) => void;
  emptyHint: string | null;
}) {
  const { t, i18n } = useTranslation();
  const scroller = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [createGhost, setCreateGhost] = useState<CreateGhost | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const stopDragRef = useRef<(() => void) | null>(null);
  const latestRef = useRef({ days, onCreate, onMove, openKey });
  latestRef.current = { days, onCreate, onMove, openKey };
  const suppressClick = useRef(false);
  const dowFormat = useMemo(() => new Intl.DateTimeFormat(i18n.language, { weekday: "short" }), [i18n.language]);
  // Routines that run often get their own band under the all-day bars.
  const bars = useMemo(
    () =>
      layoutBars(
        items.filter((it) => !it.runs),
        days,
      ),
    [items, days],
  );
  const bands = useMemo(
    () =>
      layoutBars(
        items.filter((it) => it.runs),
        days,
      ),
    [items, days],
  );
  const lanes = Math.max(0, ...bars.map((b) => b.lane + 1));
  const bandLanes = Math.max(0, ...bands.map((b) => b.lane + 1));
  const cols = days.length;

  // Opens scrolled to ~07:00 or a little before the first event (once per set of days).
  const daysKey = days.map(toYmd).join(",");
  const scrolledFor = useRef("");
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll once per set of days, when items first arrive
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || loading || scrolledFor.current === daysKey) return;
    scrolledFor.current = daysKey;
    // 12 above that line: its hour is centered on it, and flush with the top only its lower half showed.
    el.scrollTop = Math.max(0, (initialScrollMinutes(items, days) / 60) * HOUR_PX - 12);
  }, [daysKey, loading]);

  // How tall each block and stack of runs is drawn: a name that wraps reaches past its slot, and what starts under it
  // then goes beside it, never under it (`layoutDay`, `runStacks`). Set only when a height changed. A stack put beside
  // a meeting is narrow and short again, which would bring it back over the meeting: for the same items in the same
  // width the tallest it was drawn holds. A column's width changes with no render of ours, so it is watched.
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const measuredFor = useRef<{ items: typeof items; days: string; width: number } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure only when items, days, column width, loading, or settled heights change — never during drag frames
  useLayoutEffect(() => {
    const was = measuredFor.current;
    const same = was !== null && was.items === items && was.days === daysKey && was.width === width;
    measuredFor.current = { items, days: daysKey, width };
    const drawn = new Map<string, number>();
    for (const el of scroller.current?.querySelectorAll<HTMLElement>("[data-measure]") ?? []) {
      const key = el.dataset.measure ?? "";
      if (el.offsetHeight > 0) drawn.set(key, Math.max(el.offsetHeight, same ? (heights.get(key) ?? 0) : 0));
    }
    const moved =
      drawn.size !== heights.size || [...drawn].some(([key, h]) => Math.abs((heights.get(key) ?? 0) - h) > 0.5);
    if (moved) setHeights(drawn);
  }, [items, daysKey, width, heights, loading]);

  const dayLayouts = useMemo(() => {
    const nonRunItems = items.filter((it) => !isRunMark(it));
    return days.map((d) => {
      const stacks = runStacks(items, d, heights);
      return layoutDay(nonRunItems, d, stacks, heights);
    });
  }, [items, days, heights]);

  // Snapshot column rects once on pointerdown (and on scroll/resize while dragging) to avoid per-pointermove elementFromPoint layout flushes.
  const colRectsRef = useRef<{ index: number; left: number; right: number; top: number; bottom: number }[] | null>(
    null,
  );
  const snapshotCols = () => {
    const out: { index: number; left: number; right: number; top: number; bottom: number }[] = [];
    for (const el of scroller.current?.querySelectorAll<HTMLElement>("[data-col-index]") ?? []) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        out.push({ index: Number(el.dataset.colIndex), left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      }
    }
    colRectsRef.current = out.length > 0 ? out : null;
  };
  const colAt = (clientX: number, clientY: number) => {
    const rects = colRectsRef.current;
    if (rects) {
      for (const r of rects) {
        if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) return r.index;
      }
      return null;
    }
    const hit = typeof document.elementFromPoint === "function" ? document.elementFromPoint(clientX, clientY) : null;
    const col = hit?.closest<HTMLElement>("[data-col-index]");
    return col ? Number(col.dataset.colIndex) : null;
  };

  // Clean up any active window gesture listeners if TimeGrid unmounts mid-drag.
  useEffect(() => () => stopDragRef.current?.(), []);

  const ghostMetrics = (day: Date, colY0: number, colY1: number, moved: boolean) => {
    const range = dragRange(day, colY0, moved ? colY1 : colY0);
    return {
      top: (minutesOfDay(range.start) / 60) * HOUR_PX,
      height:
        ((range.end.getTime() - range.start.getTime()) / 3_600_000) * HOUR_PX ||
        (yToMinutes(HOUR_PX / 2) / 60) * HOUR_PX,
    };
  };

  const beginGesture = (g: Gesture) => {
    stopDragRef.current?.();
    gestureRef.current = g;
    if (latestRef.current.openKey !== null) setDragging(true);
    const refreshCols = () => {
      if (gestureRef.current?.kind === "move") snapshotCols();
    };
    const move = (e: PointerEvent) => {
      const cur = gestureRef.current;
      if (!cur) return;
      const dx = e.clientX - cur.x0;
      const dy = e.clientY - cur.y0;
      const moved = cur.moved || Math.abs(dx) > DRAG_SLOP || Math.abs(dy) > DRAG_SLOP;
      if (cur.kind === "create") {
        const nextColY1 = cur.colY0 + dy;
        const snappedChanged = moved !== cur.moved || yToMinutes(nextColY1) !== yToMinutes(cur.colY1);
        cur.colY1 = nextColY1;
        cur.moved = moved;
        if (!snappedChanged) return;
        const day = latestRef.current.days[cur.dayIndex];
        const ghostEl = ghostRef.current;
        if (day && ghostEl) {
          const m = ghostMetrics(day, cur.colY0, cur.colY1, cur.moved);
          ghostEl.style.top = `${m.top}px`;
          ghostEl.style.height = `${m.height}px`;
        }
        return;
      }
      const dMin = Math.round(((dy / HOUR_PX) * 60) / SNAP_MIN) * SNAP_MIN;
      const over = cur.kind === "move" ? colAt(e.clientX, e.clientY) : null;
      const dDay = over === null ? cur.dDay : over - cur.dayIndex;
      if (dMin === cur.dMin && dDay === cur.dDay && moved === cur.moved) return;
      cur.dMin = dMin;
      cur.dDay = dDay;
      cur.moved = moved;
      if (cur.moved && cur.el) {
        if (cur.kind === "move") {
          cur.el.style.top = `${(((cur.baseTop ?? 0) + dMin) / 60) * HOUR_PX + 1}px`;
          cur.el.style.transform = dDay ? `translateX(calc(${dDay * 100}% * ${cur.cols ?? 1}))` : "";
        } else {
          const height = Math.max(SNAP_MIN, (cur.baseHeight ?? SNAP_MIN) + dMin);
          cur.el.style.minHeight = `${Math.max(20, (height / 60) * HOUR_PX - 2)}px`;
        }
      }
    };
    const scrollerEl = scroller.current;
    const detach = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("resize", refreshCols);
      scrollerEl?.removeEventListener("scroll", refreshCols);
      stopDragRef.current = null;
    };
    const up = () => {
      detach();
      const cur = gestureRef.current;
      gestureRef.current = null;
      colRectsRef.current = null;
      if (cur?.el && cur.moved) {
        cur.el.style.top = `${((cur.baseTop ?? 0) / 60) * HOUR_PX + 1}px`;
        cur.el.style.minHeight = `${Math.max(20, (Math.max(SNAP_MIN, cur.baseHeight ?? SNAP_MIN) / 60) * HOUR_PX - 2)}px`;
        cur.el.style.transform = "";
      }
      setDragging(false);
      setCreateGhost(null);
      if (!cur) return;
      const { days: curDays, onCreate: createCb, onMove: moveCb } = latestRef.current;
      const day = curDays[cur.dayIndex];
      if (!day) return;
      if (cur.kind === "create") {
        createCb(dragRange(day, cur.colY0, cur.moved ? cur.colY1 : cur.colY0));
        return;
      }
      if (!cur.moved || !cur.item) return;
      suppressClick.current = true;
      const it = cur.item;
      if (cur.kind === "move") {
        const start = addMinutes(shiftDays(it.start, cur.dDay), cur.dMin);
        moveCb(it, { start, end: new Date(start.getTime() + (it.end.getTime() - it.start.getTime())) });
      } else {
        const end = addMinutes(it.end, cur.dMin);
        moveCb(it, { start: it.start, end: end > it.start ? end : addMinutes(it.start, SNAP_MIN) });
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("resize", refreshCols, { passive: true });
    scrollerEl?.addEventListener("scroll", refreshCols, { passive: true });
    stopDragRef.current = detach;
  };

  const startCreate = (e: ReactPointerEvent<HTMLDivElement>, dayIndex: number) => {
    if (e.button !== 0 || e.target !== e.currentTarget) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const day = days[dayIndex];
    if (day) {
      const m = ghostMetrics(day, y, y, false);
      setCreateGhost({ dayIndex, top: m.top, height: m.height });
    }
    beginGesture({
      kind: "create",
      dayIndex,
      x0: e.clientX,
      y0: e.clientY,
      colY0: y,
      colY1: y,
      dMin: 0,
      dDay: 0,
      moved: false,
    });
  };
  const startMove = (
    e: ReactPointerEvent<HTMLElement>,
    item: CalItem,
    dayIndex: number,
    kind: "move" | "resize",
    baseTop: number,
    baseHeight: number,
    colSpan: number,
  ) => {
    if (e.button !== 0 || item.kind !== "event") return;
    e.stopPropagation();
    const el = kind === "move" ? e.currentTarget : (e.currentTarget.closest<HTMLElement>(".cal-chip") ?? undefined);
    if (kind === "move") snapshotCols();
    beginGesture({
      kind,
      dayIndex,
      x0: e.clientX,
      y0: e.clientY,
      colY0: 0,
      colY1: 0,
      item,
      dMin: 0,
      dDay: 0,
      moved: false,
      el,
      baseTop,
      baseHeight,
      cols: colSpan,
    });
  };

  const nowTop = (minutesOfDay(now) / 60) * HOUR_PX;
  return (
    <section
      className="cal-week"
      data-days={cols}
      style={
        {
          "--hour-px": `${HOUR_PX}px`,
          "--cols": cols,
          "--lanes": lanes,
          // "12 PM" needs a little more room than "13:00".
          "--gutter": uses12h(i18n.language) ? "48px" : "44px",
        } as CSSProperties
      }
      aria-label={t("calendar.grid")}
      aria-busy={loading || undefined}
    >
      <div className="cal-week__head">
        <div className="cal-week__gutter" />
        {days.map((d) => {
          const isToday = sameDay(d, today);
          return (
            <div key={toYmd(d)} className="cal-week__day" data-today={isToday || undefined}>
              <button
                type="button"
                className="cal-week__daybtn"
                aria-current={isToday ? "date" : undefined}
                aria-pressed={sameDay(d, focusDay)}
                onClick={() => onFocusDay(d)}
              >
                <span className="cal-week__dow">{dowFormat.format(d).replace(/\.$/, "")}</span>
                <span className="cal-week__num tabular">{d.getDate()}</span>
              </button>
            </div>
          );
        })}
      </div>
      {lanes > 0 && (
        <div className="cal-week__bars">
          <div className="cal-week__gutter cal-week__gutter--lane muted" title={t("calendar.allDay")}>
            <Icon name="calendar" size={14} label={t("calendar.allDay")} />
          </div>
          <div className="cal-week__barlane">
            {bars.map((b) => (
              <EventChip
                key={b.item.key}
                item={b.item}
                variant="bar"
                now={now}
                style={{
                  gridColumn: `${b.from + 1} / span ${b.span}`,
                  gridRow: b.lane + 1,
                }}
                open={openKey === b.item.key}
                onOpenChange={(o) => onOpenKey(o ? b.item.key : null)}
                details={details(b.item)}
              />
            ))}
          </div>
        </div>
      )}
      {bandLanes > 0 && (
        <div className="cal-week__bars cal-week__bars--routines">
          <div className="cal-week__gutter cal-week__gutter--top muted" title={t("calendar.filter.routine")}>
            <Icon name="routines" size={14} label={t("calendar.filter.routine")} />
          </div>
          <div className="cal-week__barlane">
            {[...bands]
              .sort((a, b) => a.from - b.from || a.item.title.localeCompare(b.item.title))
              .map((b, row) => (
                <RoutineBand
                  key={b.item.key}
                  item={b.item}
                  now={now}
                  // One row per routine across the week (names line up on the left); the line covers its days.
                  track={{ from: b.from, span: b.span, cols }}
                  style={{ gridColumn: "1 / -1", gridRow: row + 1 }}
                  open={openKey === b.item.key}
                  onOpenChange={(o) => onOpenKey(o ? b.item.key : null)}
                  details={details(b.item)}
                />
              ))}
          </div>
        </div>
      )}
      <div className="cal-week__scroll" ref={scroller}>
        <div className="cal-week__body">
          <div className="cal-week__hours" aria-hidden="true">
            {HOURS.map((h) => (
              <div key={h} className="cal-week__hour">
                {h > 0 && <span className="cal-week__hour-label tabular">{hourLabel(i18n.language, h)}</span>}
              </div>
            ))}
          </div>
          {days.map((d, i) => {
            // A stack of runs is one item beside the meetings it meets: a meeting at the same time sits beside it.
            const placed = dayLayouts[i] ?? [];
            const isToday = sameDay(d, today);
            const ghost = createGhost?.dayIndex === i ? createGhost : null;
            const opens = (key: string) => ({
              open: openKey === key && !dragging,
              onOpenChange: (o: boolean) => onOpenKey(o ? key : null),
            });
            const run = (it: CalItem) => (
              <EventChip key={it.key} item={it} variant="run" now={now} details={details(it)} {...opens(it.key)} />
            );
            return (
              <div
                key={toYmd(d)}
                className="cal-week__col"
                data-day={toYmd(d)}
                data-col-index={i}
                data-today={isToday || undefined}
                onPointerDown={(e) => startCreate(e, i)}
              >
                {loading && i % 2 === 1 && (
                  <Skeleton
                    shape="block"
                    className="cal-chip cal-chip--skeleton"
                    style={{ top: (9 + i) * HOUR_PX + 2, height: HOUR_PX - 4 }}
                  />
                )}
                {placed.map((p) => {
                  const it = p.item;
                  // Across the column: the CSS lays the cluster's columns out from these (calendar.css).
                  const at = {
                    top: (p.top / 60) * HOUR_PX + 1,
                    "--col": p.col,
                    "--cols": p.cols,
                    "--thins": p.thins,
                    "--thin-before": p.thinBefore,
                  } as CSSProperties;
                  // Runs at one place, and a reminder: moments, a line each at their time.
                  if (it.kind === "runs")
                    return (
                      <div
                        key={it.key}
                        className="cal-week__runs"
                        data-measure={it.key}
                        data-thin={p.thin || undefined}
                        style={at}
                      >
                        {it.runs.slice(0, it.shown).map((r) => run(r.item))}
                        {it.more > 0 && <RunsPopover runs={it.runs} more={it.more} {...opens(it.key)} />}
                      </div>
                    );
                  if (it.kind === "reminder")
                    return (
                      <div key={it.key} className="cal-week__runs" data-measure={it.key} style={at}>
                        {run(it)}
                      </div>
                    );
                  const height = Math.max(SNAP_MIN, p.height);
                  return (
                    <EventChip
                      key={it.key}
                      item={it}
                      variant="block"
                      now={now}
                      style={{
                        ...at,
                        top: (p.top / 60) * HOUR_PX + 1,
                        // Its slot at the least: a title that needs more room makes it taller, never cut.
                        minHeight: Math.max(20, (height / 60) * HOUR_PX - 2),
                      }}
                      measure={it.key}
                      open={openKey === it.key && !dragging}
                      onOpenChange={(o) => {
                        if (suppressClick.current) {
                          suppressClick.current = false;
                          return;
                        }
                        onOpenKey(o ? it.key : null);
                      }}
                      details={details(it)}
                      onPointerDown={(e) => startMove(e, it, i, "move", p.top, p.height, p.cols)}
                      resizeHandle={
                        it.kind === "event" ? (
                          <span
                            className="cal-chip__resize"
                            aria-hidden="true"
                            onPointerDown={(e) => startMove(e, it, i, "resize", p.top, p.height, p.cols)}
                          />
                        ) : null
                      }
                    />
                  );
                })}
                {ghost && (
                  <div
                    ref={ghostRef}
                    className="cal-week__ghost"
                    style={{
                      top: ghost.top,
                      height: ghost.height,
                    }}
                    aria-hidden="true"
                  />
                )}
                {isToday && (
                  <div className="cal-week__now" style={{ top: nowTop }} title={t("calendar.now")} aria-hidden="true" />
                )}
              </div>
            );
          })}
          {emptyHint && (
            <p className="cal-week__empty" role="status">
              {emptyHint}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
