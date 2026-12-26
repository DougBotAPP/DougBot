import { Button, EDGE_ROOM, modKey, TIP_GAP } from "@dougbot/ui";
import { formatShortcut } from "@dougbot/ui/format";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { matchesNow, TOUCH } from "@/hooks/useMatchMedia";
import { selectedPassages } from "./passages";
import "./quote-selection.css";

/** Room for the system's own handles under a selection made by touch. */
const HANDLES = 28;

/** Where the button goes in the window: over the words, under them on touch (the system's own bar is over them). */
export function placeQuote(
  words: { left: number; top: number; right: number; bottom: number },
  button: { width: number; height: number },
  list: { left: number; top: number; right: number; bottom: number },
  touch: boolean,
): { left: number; top: number } | null {
  // Scrolled out of the list: nothing to point at.
  if (words.bottom <= list.top || words.top >= list.bottom) return null;
  const middle = (Math.max(words.left, list.left) + Math.min(words.right, list.right) - button.width) / 2;
  const left = Math.max(list.left + EDGE_ROOM, Math.min(middle, list.right - EDGE_ROOM - button.width));
  const over = words.top - TIP_GAP - button.height;
  const under = words.bottom + (touch ? HANDLES : TIP_GAP);
  const fits = (top: number) => top >= list.top && top + button.height <= list.bottom;
  const top = (touch ? [under, over] : [over, under]).find(fits);
  // Words past both ends of the list: on them, at its foot, always in reach.
  return { left, top: top ?? list.bottom - EDGE_ROOM - button.height };
}

/**
 * "Citar" beside the words selected in this conversation's messages (docs/adr/doug-0232-quote-a-passage.md): they go
 * into this conversation's composer as a quote. Also ⌘/Ctrl ⇧ 9, the composer's own key for a quote, and in the right
 * click over the selection (`useMessageMenu`).
 */
export function QuoteSelection({
  view,
  list,
  onQuote,
}: {
  /** The conversation this composer writes in. */
  view: RefObject<HTMLElement | null>;
  /** Its list of messages. */
  list: RefObject<HTMLElement | null>;
  onQuote: (passages: string[]) => void;
}) {
  const { t } = useTranslation();
  const [passages, setPassages] = useState<string[]>([]);
  const button = useRef<HTMLDivElement>(null);
  const open = passages.length > 0;
  /** A press on the button: touch drops the selection before the click lands. */
  const pressing = useRef(false);

  useEffect(() => {
    let frame = 0;
    let dragging = false;
    let released: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (pressing.current) return;
        const next = dragging || !view.current ? [] : selectedPassages(view.current, document.getSelection());
        setPassages((now) => (now.length === 0 && next.length === 0 ? now : next));
      });
    };
    const letGo = () => {
      pressing.current = false;
      read();
    };
    // Shown once the mouse lets go: following the drag, it would stand in the way of the words still to select.
    const down = (e: PointerEvent) => {
      if (e.target instanceof Node && button.current?.contains(e.target)) return;
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      dragging = true;
      read();
    };
    const up = () => {
      dragging = false;
      read();
      // Let go off the button: no click comes, and the selection is read again.
      if (pressing.current) released = setTimeout(letGo, 400);
    };
    document.addEventListener("selectionchange", read);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(released);
      document.removeEventListener("selectionchange", read);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
  }, [view]);

  const quote = () => {
    pressing.current = false;
    setPassages([]);
    onQuote(passages);
  };
  const latest = useRef(quote);
  useEffect(() => {
    latest.current = quote;
  });

  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || formatShortcut(e) !== "quote") return;
      e.preventDefault();
      latest.current();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: placed again when the selection changes
  useLayoutEffect(() => {
    if (!open) return;
    type Metrics = {
      box: { left: number; top: number; right: number; bottom: number };
      origin: { left: number; top: number };
      size: { width: number; height: number };
      touch: boolean;
      scrollEl: HTMLElement;
      baseScrollTop: number;
      baseScrollLeft: number;
      baseWords: { left: number; top: number; right: number; bottom: number };
      inList: boolean;
    };
    let metrics: Metrics | null = null;
    let dirty = true;
    let raf = 0;
    let anchored = false;
    let lastAway: boolean | null = null;
    let lastTransform = "";

    const readMetrics = (): Metrics | null => {
      const el = button.current;
      const scrollEl = list.current;
      const selection = document.getSelection();
      if (!el || !scrollEl || !selection?.rangeCount) return null;
      const offsetParent = el.offsetParent;
      if (!offsetParent) return null;
      const range = selection.getRangeAt(0);
      const box = scrollEl.getBoundingClientRect();
      const origin = offsetParent.getBoundingClientRect();
      const r = range.getBoundingClientRect();
      const size = { width: el.offsetWidth, height: el.offsetHeight };
      return {
        box: { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
        origin: { left: origin.left, top: origin.top },
        size,
        touch: matchesNow(TOUCH),
        scrollEl,
        baseScrollTop: scrollEl.scrollTop,
        baseScrollLeft: scrollEl.scrollLeft,
        baseWords: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
        inList: scrollEl.contains(range.commonAncestorContainer),
      };
    };

    const place = () => {
      raf = 0;
      const el = button.current;
      if (!el) return;
      if (dirty || !metrics) {
        metrics = readMetrics();
        dirty = false;
      }
      if (!metrics) return;
      let words: { left: number; top: number; right: number; bottom: number };
      if (metrics.inList) {
        const dy = metrics.baseScrollTop - metrics.scrollEl.scrollTop;
        const dx = metrics.baseScrollLeft - metrics.scrollEl.scrollLeft;
        words = {
          left: metrics.baseWords.left + dx,
          right: metrics.baseWords.right + dx,
          top: metrics.baseWords.top + dy,
          bottom: metrics.baseWords.bottom + dy,
        };
      } else {
        const selection = document.getSelection();
        if (!selection?.rangeCount) return;
        const r = selection.getRangeAt(0).getBoundingClientRect();
        words = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      }
      const at = placeQuote(words, metrics.size, metrics.box, metrics.touch);
      const away = !at;
      if (away !== lastAway) {
        lastAway = away;
        el.toggleAttribute("data-away", away);
      }
      if (!at) return;
      if (!anchored) {
        anchored = true;
        el.style.left = "0px";
        el.style.top = "0px";
      }
      const next = `translate3d(${at.left - metrics.origin.left}px, ${at.top - metrics.origin.top}px, 0)`;
      if (lastTransform !== next) {
        lastTransform = next;
        el.style.transform = next;
      }
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(place);
    };
    const onScroll = (e: Event) => {
      if (!metrics || e.target !== metrics.scrollEl) dirty = true;
      schedule();
    };
    const onResize = () => {
      dirty = true;
      schedule();
    };

    place();
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", onResize, { passive: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onResize);
    };
  }, [open, passages, list]);

  if (!open) return null;
  return (
    <div
      ref={button}
      className="quote-selection"
      role="toolbar"
      aria-label={t("channel.passage.selected")}
      // The press keeps the selection until the click reads it.
      onPointerDown={() => {
        pressing.current = true;
      }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <Button
        variant="ghost"
        size="sm"
        icon="quote"
        title={`${t("channel.passage.quote")} (${modKey()} ⇧ 9)`}
        aria-keyshortcuts="Meta+Shift+9 Control+Shift+9"
        onClick={quote}
      >
        {t("channel.passage.quote")}
      </Button>
    </div>
  );
}
