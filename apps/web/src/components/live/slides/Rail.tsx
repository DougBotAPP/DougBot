import type { Peer, PeerUser } from "@dougbot/live/awareness";
import type { DeckView, SlideTheme } from "@dougbot/live/slides";
import { Button, cx, Icon, Menu, MenuItem, MenuSeparator, useMatchMedia } from "@dougbot/ui";
import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { type MenuEntry, openContextMenu } from "@/lib/context-menu";
import { PeerFace, type PeerLook, peerWorking } from "../peers";
import { SlideThumb } from "./SlideThumb";
import { useBoxSize } from "./useBoxSize";

/**
 * The slides of a presentation down the editor's left side (ADR 0196 §2), each drawn small and live (a slide an agent
 * writes changes here as it writes), numbered, the current one outlined in ink, hidden ones dimmed, with the faces of
 * who is on each. A drag moves a slide (Alt+↑/↓ too); ⋯ beside its number (never over the slide) and a right click
 * hold New slide, Duplicate, Hide, Present from here, Move and Delete. The thumbnails take the rail's width as it is
 * (a scrollbar's room taken out), so they are never cut. Under 760 px it is a strip under the slide.
 */

export interface RailProps {
  deck: DeckView;
  theme: SlideTheme;
  current: string | null;
  readOnly: boolean;
  /** Who else is on each slide. */
  peersBySlide: ReadonlyMap<string, Peer[]>;
  looks: (user: PeerUser) => PeerLook;
  onPick(id: string): void;
  onMove(id: string, to: number): void;
  onNewAfter(id: string): void;
  onDuplicate(id: string): void;
  onHide(id: string, hidden: boolean): void;
  onDelete(id: string): void;
  onPresentFrom(id: string): void;
}

/** A thumbnail's width in page pixels: beside the slide (at most; the rail's room decides), and in the strip under it. */
export const THUMB_W = 176;
export const THUMB_W_COMPACT = 112;
/** The number's column beside a thumbnail, and the list's right edge (the rail's CSS). */
const NUM_COL = 32;
const LIST_END = 8;
/** The narrowest a thumbnail gets beside the slide. */
const THUMB_MIN = 96;
/** A press that moves this far is a drag. */
const DRAG_SLOP = 4;
/** Faces shown on a thumbnail. */
const THUMB_FACES = 3;

interface Drag {
  id: string;
  from: number;
  /** Where it would land: the index among the other slides. */
  to: number;
  /** The drop line's offset in the list (px along it). */
  line: number;
}

/** Cached slide-slot geometry measured once at drag start in scroll-content coordinates. */
interface DragLayout {
  from: number;
  hostStart: number;
  hostSize: number;
  mids: number[];
  edges: number[];
}

export function Rail(props: RailProps) {
  const { t } = useTranslation();
  const { deck, current, readOnly } = props;
  const compact = useMatchMedia("(max-width: 760px)");
  const list = useRef<HTMLOListElement>(null);
  // The list's inner width (without its scrollbar, which a mouse's system draws in the rail's own room).
  const [measure, box] = useBoxSize<HTMLOListElement>();
  const placeList = useCallback(
    (el: HTMLOListElement | null) => {
      list.current = el;
      measure(el);
    },
    [measure],
  );
  const width = compact
    ? THUMB_W_COMPACT
    : box.w > 0
      ? Math.max(THUMB_MIN, Math.min(THUMB_W, box.w - NUM_COL - LIST_END))
      : THUMB_W;
  const press = useRef<{ id: string; x: number; y: number; pointer: number } | null>(null);
  const dragLayout = useRef<DragLayout | null>(null);
  const scrollFrame = useRef(0);
  const scrollStep = useRef(0);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  dragRef.current = drag;
  /** The click that ends a drag doesn't also pick the slide. */
  const swallow = useRef(false);
  const count = deck.slides.length;

  const stopAutoScroll = useCallback(() => {
    scrollStep.current = 0;
    if (scrollFrame.current) {
      cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = 0;
    }
  }, []);

  useEffect(() => stopAutoScroll, [stopAutoScroll]);

  // The current slide stays in view (a new one, one picked from the keys or by following someone).
  useEffect(() => {
    if (!current) return;
    const el = list.current?.querySelector<HTMLElement>(`[data-slide="${CSS.escape(current)}"]`);
    el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [current]);

  /** Measures slide item midpoints and slot edges once on drag start so pointermove avoids layout thrash. */
  const measureDragLayout = (id: string): DragLayout | null => {
    const host = list.current;
    if (!host) return null;
    const items = host.querySelectorAll<HTMLElement>("li[data-slide]");
    const n = items.length;
    let from = -1;
    const box = host.getBoundingClientRect();
    const hostStart = compact ? box.left : box.top;
    const hostSize = compact ? box.width : box.height;
    const scrollPos = compact ? host.scrollLeft : host.scrollTop;
    const pad = compact ? 4 : 6;
    const mids = new Array<number>(n);
    const edges = new Array<number>(n + 1);
    let lastEnd = 0;
    for (let i = 0; i < n; i++) {
      const el = items[i] as HTMLElement;
      if (el.dataset.slide === id) from = i;
      const r = el.getBoundingClientRect();
      const start = (compact ? r.left : r.top) - hostStart + scrollPos;
      const size = compact ? r.width : r.height;
      mids[i] = start + size / 2;
      edges[i] = start - pad;
      lastEnd = start + size;
    }
    if (from < 0) return null;
    edges[n] = n > 0 ? lastEnd + pad : 0;
    return { from, hostStart, hostSize, mids, edges };
  };

  /** Where a slide dragged to (x, y) lands using cached slot geometry (0 forced reflows). */
  const targetFromLayout = (id: string, layout: DragLayout, x: number, y: number): { drag: Drag; rel: number } => {
    const host = list.current;
    const rel = (compact ? x : y) - layout.hostStart;
    const scrollPos = host ? (compact ? host.scrollLeft : host.scrollTop) : 0;
    const at = rel + scrollPos;
    let lo = 0;
    let hi = layout.mids.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((layout.mids[mid] as number) <= at) lo = mid + 1;
      else hi = mid;
    }
    const slot = lo;
    // Its index among the others: past its own place, one less.
    const to = slot > layout.from ? slot - 1 : slot;
    return { drag: { id, from: layout.from, to, line: layout.edges[slot] ?? 0 }, rel };
  };

  const onPointerDown = (e: PointerEvent<HTMLButtonElement>, id: string) => {
    if (readOnly || e.button !== 0 || e.pointerType === "touch") return;
    press.current = { id, x: e.clientX, y: e.clientY, pointer: e.pointerId };
  };
  const onPointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId) return;
    if (!dragRef.current && Math.hypot(e.clientX - p.x, e.clientY - p.y) < DRAG_SLOP) return;
    if (!dragRef.current) {
      e.currentTarget.setPointerCapture?.(e.pointerId);
      dragLayout.current = measureDragLayout(p.id);
    }
    const layout = dragLayout.current;
    if (!layout) return;
    const { drag: next, rel } = targetFromLayout(p.id, layout, e.clientX, e.clientY);
    setDrag((prev) =>
      prev && prev.id === next.id && prev.from === next.from && prev.to === next.to && prev.line === next.line
        ? prev
        : next,
    );
    // Near the rail's ends it scrolls along on animation frames rather than dirtying layout inside pointermove.
    const step = rel < 32 ? -12 : rel > layout.hostSize - 32 ? 12 : 0;
    scrollStep.current = step;
    if (step && !scrollFrame.current) {
      const tickScroll = () => {
        const host = list.current;
        const delta = scrollStep.current;
        if (!host || !delta || !press.current) {
          scrollFrame.current = 0;
          return;
        }
        host.scrollBy?.(compact ? { left: delta } : { top: delta });
        scrollFrame.current = requestAnimationFrame(tickScroll);
      };
      scrollFrame.current = requestAnimationFrame(tickScroll);
    } else if (!step && scrollFrame.current) {
      stopAutoScroll();
    }
  };
  const onPointerUp = (e: PointerEvent<HTMLButtonElement>) => {
    const p = press.current;
    press.current = null;
    dragLayout.current = null;
    stopAutoScroll();
    const done = dragRef.current;
    if (!p || !done) return;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    setDrag(null);
    swallow.current = true;
    if (done.to !== done.from) props.onMove(done.id, done.to);
  };
  const onPointerCancel = () => {
    press.current = null;
    dragLayout.current = null;
    stopAutoScroll();
    setDrag(null);
  };

  const focusSlide = (id: string | undefined) => {
    if (!id) return;
    props.onPick(id);
    requestAnimationFrame(() =>
      list.current?.querySelector<HTMLElement>(`[data-slide="${CSS.escape(id)}"] .sl-rail__thumb`)?.focus(),
    );
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, id: string, index: number) => {
    const back = compact ? "ArrowLeft" : "ArrowUp";
    const forth = compact ? "ArrowRight" : "ArrowDown";
    const mod = e.metaKey || e.ctrlKey;
    if ((e.key === back || e.key === forth) && e.altKey && !readOnly) {
      e.preventDefault();
      const to = index + (e.key === back ? -1 : 1);
      if (to >= 0 && to < count) {
        props.onMove(id, to);
        requestAnimationFrame(() =>
          list.current?.querySelector<HTMLElement>(`[data-slide="${CSS.escape(id)}"] .sl-rail__thumb`)?.focus(),
        );
      }
    } else if (e.key === back || e.key === forth) {
      e.preventDefault();
      focusSlide(deck.slides[index + (e.key === back ? -1 : 1)]?.id);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      focusSlide(deck.slides[e.key === "Home" ? 0 : count - 1]?.id);
    } else if ((e.key === "Delete" || e.key === "Backspace") && !readOnly) {
      e.preventDefault();
      props.onDelete(id);
    } else if (mod && e.key.toLowerCase() === "d" && !readOnly) {
      e.preventDefault();
      props.onDuplicate(id);
    } else if (e.key === "Enter" && !mod && !readOnly) {
      e.preventDefault();
      props.onNewAfter(id);
    }
  };

  const entries = (id: string, index: number, hidden: boolean): MenuEntry[] => {
    const out: MenuEntry[] = [];
    if (!readOnly) {
      out.push({
        kind: "item",
        id: "new",
        label: t("live.slides.rail.newAfter"),
        icon: "plus",
        run: () => props.onNewAfter(id),
      });
      out.push({
        kind: "item",
        id: "dup",
        label: t("live.slides.rail.duplicate"),
        icon: "copy",
        run: () => props.onDuplicate(id),
      });
      out.push({
        kind: "item",
        id: "hide",
        label: hidden ? t("live.slides.rail.show") : t("live.slides.rail.hide"),
        icon: hidden ? "eye" : "eyeOff",
        run: () => props.onHide(id, !hidden),
      });
    }
    out.push({
      kind: "item",
      id: "present",
      label: t("live.slides.rail.presentFrom"),
      icon: "present",
      run: () => props.onPresentFrom(id),
    });
    if (!readOnly) {
      out.push({ kind: "separator" });
      out.push({
        kind: "item",
        id: "up",
        label: t("live.slides.rail.moveUp"),
        icon: "arrowUp",
        disabled: index === 0,
        run: () => props.onMove(id, index - 1),
      });
      out.push({
        kind: "item",
        id: "down",
        label: t("live.slides.rail.moveDown"),
        icon: "arrowDown",
        disabled: index >= count - 1,
        run: () => props.onMove(id, index + 1),
      });
      out.push({ kind: "separator" });
      out.push({
        kind: "item",
        id: "delete",
        label: t("live.slides.rail.delete"),
        icon: "trash",
        danger: true,
        run: () => props.onDelete(id),
      });
    }
    return out;
  };

  return (
    <nav className="sl-rail" aria-label={t("live.slides.rail.label")} data-dragging={drag ? "true" : undefined}>
      <ol ref={placeList} className="sl-rail__list">
        {deck.slides.map((slide, index) => {
          const here = props.peersBySlide.get(slide.id) ?? [];
          const isCurrent = slide.id === current;
          const label = slide.hidden
            ? t("live.slides.rail.slideHidden", { n: index + 1 })
            : t("live.slides.rail.slide", { n: index + 1 });
          return (
            <li
              key={slide.id}
              className={cx(
                "sl-rail__item",
                isCurrent && "is-current",
                slide.hidden && "is-hidden",
                drag?.id === slide.id && "is-dragged",
              )}
              data-slide={slide.id}
              onContextMenu={(e: MouseEvent) => {
                e.preventDefault();
                props.onPick(slide.id);
                openContextMenu(e.clientX, e.clientY, entries(slide.id, index, !!slide.hidden), e.target);
              }}
            >
              <span className="sl-rail__side">
                <span className="sl-rail__num tabular" aria-hidden="true">
                  {index + 1}
                  {slide.hidden && <Icon name="eyeOff" size={14} className="sl-rail__hidden" />}
                </span>
                <Menu
                  label={t("live.slides.rail.more", { n: index + 1 })}
                  align="start"
                  trigger={
                    <Button
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon="more"
                      className="sl-rail__more"
                      aria-label={t("live.slides.rail.more", { n: index + 1 })}
                      title={t("live.slides.rail.more", { n: index + 1 })}
                      tabIndex={-1}
                    />
                  }
                >
                  {entries(slide.id, index, !!slide.hidden).map((entry, i) =>
                    entry.kind === "separator" ? (
                      // biome-ignore lint/suspicious/noArrayIndexKey: separators of one fixed menu
                      <MenuSeparator key={`sep${i}`} />
                    ) : entry.kind === "item" ? (
                      <MenuItem
                        key={entry.id}
                        icon={entry.icon}
                        danger={entry.danger}
                        disabled={entry.disabled}
                        onSelect={entry.run}
                      >
                        {entry.label}
                      </MenuItem>
                    ) : null,
                  )}
                </Menu>
              </span>
              <span className="sl-rail__frame">
                <button
                  type="button"
                  className="sl-rail__thumb"
                  aria-label={label}
                  aria-current={isCurrent ? "true" : undefined}
                  onClick={() => {
                    if (swallow.current) {
                      swallow.current = false;
                      return;
                    }
                    props.onPick(slide.id);
                  }}
                  onKeyDown={(e) => onKeyDown(e, slide.id, index)}
                  onPointerDown={(e) => onPointerDown(e, slide.id)}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerCancel={onPointerCancel}
                >
                  <SlideThumb slide={slide} theme={props.theme} width={width} deck={deck} />
                </button>
                {here.length > 0 && (
                  <span className="sl-rail__faces">
                    {here.slice(0, THUMB_FACES).map((p) => {
                      const look = props.looks(p.user);
                      return (
                        <PeerFace
                          key={p.clientId}
                          user={p.user}
                          name={look.name}
                          color={look.color}
                          size="xs"
                          working={peerWorking(p)}
                          ring
                          labelled
                        />
                      );
                    })}
                  </span>
                )}
              </span>
            </li>
          );
        })}
        {drag && (
          <li className="sl-rail__drop" aria-hidden="true" style={compact ? { left: drag.line } : { top: drag.line }} />
        )}
      </ol>
    </nav>
  );
}
