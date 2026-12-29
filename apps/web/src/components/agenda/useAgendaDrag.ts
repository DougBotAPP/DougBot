import type { AgendaTask } from "@dougbot/client";
import { dropTime, taskMinutes } from "@dougbot/client/lib/agenda";
import { type PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";

const SLOP = 6;
const EDGE = 56;
const STEP = 10;

/** Where a task can be let go: a hole of today, the ones with no time, a day of the week, an agent. */
export type AgendaDrop =
  | { kind: "gap"; key: string; time: number }
  | { kind: "loose"; key: string }
  | { kind: "day"; key: string; ymd: string }
  | { kind: "agent"; key: string; agentId: string };

/**
 * Carrying a task with the mouse (a finger scrolls the page: on a touch screen the task's own card has the same
 * choices). The task's name follows the pointer, the place under it says what would happen, Esc gives it up. Places
 * say themselves with `data-drop`: `gap:<start>:<end>`, `loose`, `day:<ymd>`, `agent:<id>`.
 */
export function useAgendaDrag(onDrop: (task: AgendaTask, drop: AgendaDrop) => void) {
  const [state, setState] = useState<{ id: string; over: AgendaDrop | null } | null>(null);
  const latest = useRef(onDrop);
  useLayoutEffect(() => {
    latest.current = onDrop;
  });
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  const read = (x: number, y: number, task: AgendaTask): AgendaDrop | null => {
    const el = document.elementFromPoint?.(x, y)?.closest<HTMLElement>("[data-drop]");
    const key = el?.dataset.drop;
    if (!el || !key) return null;
    const [kind, a, b] = key.split(":") as [string, string, string];
    if (kind === "gap") {
      const r = el.getBoundingClientRect();
      const share = (y - r.top - 8) / Math.max(1, r.height - 16);
      return { kind, key, time: dropTime([Number(a), Number(b)], share, taskMinutes(task)) };
    }
    if (kind === "day") return { kind, key, ymd: a };
    if (kind === "agent") return { kind, key, agentId: a };
    return { kind: "loose", key };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>, task: AgendaTask) => {
    if (e.button !== 0 || e.pointerType === "touch" || e.ctrlKey || e.metaKey || stop.current) return;
    if ((e.target as HTMLElement).closest("[data-nodrag], input, a")) return;
    const { clientX: x0, clientY: y0 } = e;
    let name: HTMLElement | null = null;
    let nameWidth = 0;
    let over: AgendaDrop | null = null;
    let [x, y] = [x0, y0];
    let placeFrame = 0;
    let scrollFrame = 0;
    const scroller = scrollerOf(e.currentTarget);
    const nearEdge = () => y > window.innerHeight - EDGE || y < EDGE;
    const place = () => {
      placeFrame = 0;
      if (!name) return;
      const px = Math.max(8, Math.min(x + 12, window.innerWidth - nameWidth - 8));
      const py = y + 10;
      name.style.transform = `translate3d(${px}px, ${py}px, 0)`;
      const next = read(x, y, task);
      if (next?.key === over?.key && (next?.kind !== "gap" || (over?.kind === "gap" && next.time === over.time)))
        return;
      over = next;
      setState({ id: task.id, over });
    };
    const schedulePlace = () => {
      if (placeFrame) return;
      placeFrame = requestAnimationFrame(place);
    };
    const tick = () => {
      scrollFrame = 0;
      if (!nearEdge()) return;
      const was = scroller.scrollTop;
      if (y > window.innerHeight - EDGE) scroller.scrollTop += STEP;
      else if (y < EDGE) scroller.scrollTop -= STEP;
      if (scroller.scrollTop !== was) place();
      scrollFrame = requestAnimationFrame(tick);
    };
    const ensureEdgeScroll = () => {
      if (!scrollFrame && nearEdge()) scrollFrame = requestAnimationFrame(tick);
    };
    const move = (m: PointerEvent) => {
      [x, y] = [m.clientX, m.clientY];
      if (!name) {
        if (Math.hypot(x - x0, y - y0) < SLOP) return;
        name = document.createElement("div");
        name.className = "agenda-fly";
        name.style.left = "0px";
        name.style.top = "0px";
        name.textContent = task.title;
        document.body.append(name);
        nameWidth = name.offsetWidth;
        document.body.classList.add("agenda-dragging");
        setState({ id: task.id, over: null });
        place();
        ensureEdgeScroll();
        return;
      }
      schedulePlace();
      ensureEdgeScroll();
    };
    const end = (commit: boolean) => {
      if (placeFrame) {
        cancelAnimationFrame(placeFrame);
        placeFrame = 0;
        if (commit && name) place();
      }
      if (scrollFrame) {
        cancelAnimationFrame(scrollFrame);
        scrollFrame = 0;
      }
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      document.body.classList.remove("agenda-dragging");
      stop.current = null;
      if (!name) return;
      name.remove();
      setState(null);
      // The press that ends a drag isn't a click on what is under it.
      const swallow = (c: MouseEvent) => {
        c.stopPropagation();
        c.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener("click", swallow, true), 0);
      if (commit && over) latest.current(task, over);
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const key = (k: KeyboardEvent) => {
      if (k.key !== "Escape" || !name) return;
      k.preventDefault();
      k.stopPropagation();
      end(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
    stop.current = () => end(false);
  };

  return {
    /** The task on its way. */
    dragging: state?.id ?? null,
    over: state?.over ?? null,
    grab: (task: AgendaTask) => ({ onPointerDown: (e: ReactPointerEvent<HTMLElement>) => onPointerDown(e, task) }),
  };
}

/** What scrolls the page around `el`. */
function scrollerOf(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if ((overflowY === "auto" || overflowY === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}
