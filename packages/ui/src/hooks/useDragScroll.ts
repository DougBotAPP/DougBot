import { type RefObject, useEffect } from "react";

/** How far a press moves before it pans: a shaky click stays a click. */
const SLOP = 3;
/** Speed kept per 16 ms after the release, and below what (px/ms) the glide stops. */
const FRICTION = 0.95;
const STOP = 0.02;
/** Only the last moves count toward the speed at release: a pause before letting go means no glide. */
const SAMPLE_MS = 80;

/** Fixed ring capacity for velocity samples within `SAMPLE_MS` (avoids per-move array/object allocations). */
const SAMPLE_RING = 64;

const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * A sideways scroller a mouse drags, as Trello's board: a press on its empty space (`from`, matched by the pressed
 * element itself, so words, cards and buttons inside keep their own press) and a drag moves it, and it glides on a
 * little after the release unless the system asks for less motion. Shift and the wheel slide it too. A finger and a pen
 * already pan it natively.
 */
export function useDragScroll(ref: RefObject<HTMLElement | null>, from: string) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let glide = 0;
    let abortDrag: (() => void) | null = null;
    const moveX = new Float64Array(SAMPLE_RING);
    const moveT = new Float64Array(SAMPLE_RING);
    const stopGlide = () => {
      if (glide) {
        cancelAnimationFrame(glide);
        glide = 0;
      }
    };
    const onDown = (e: PointerEvent) => {
      stopGlide();
      abortDrag?.();
      if (e.button !== 0 || e.pointerType !== "mouse" || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      if (!(e.target instanceof Element) || !e.target.matches(from)) return;
      const maxScroll = el.scrollWidth - el.clientWidth;
      if (maxScroll <= 0) return;
      // No text selection starts from the press; the focus leaves what had it, as any press on empty space does.
      e.preventDefault();
      if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body)
        document.activeElement.blur();
      const x0 = e.clientX;
      const left0 = el.scrollLeft;
      let panning = false;
      let head = 0;
      let count = 0;
      let moveFrame = 0;
      let pendingScroll: number | null = null;
      const flushMove = () => {
        moveFrame = 0;
        if (pendingScroll !== null) {
          el.scrollLeft = pendingScroll;
          pendingScroll = null;
        }
      };
      const onMove = (m: PointerEvent) => {
        if (m.pointerId !== e.pointerId) return;
        if (!panning && Math.abs(m.clientX - x0) < SLOP) return;
        if (!panning) {
          panning = true;
          el.style.cursor = "grabbing";
        }
        const target = left0 - (m.clientX - x0);
        // Leading-edge RAF coalescing: apply first write immediately and coalesce high-rate (120–240Hz) moves per frame.
        if (moveFrame === 0) {
          el.scrollLeft = target;
          moveFrame = requestAnimationFrame(flushMove);
        } else {
          pendingScroll = target;
        }
        // In-place ring buffer prune & append (zero allocations per move).
        while (count > 0 && m.timeStamp - moveT[head]! >= SAMPLE_MS) {
          head = (head + 1) % SAMPLE_RING;
          count -= 1;
        }
        if (count === SAMPLE_RING) {
          head = (head + 1) % SAMPLE_RING;
          count -= 1;
        }
        const tail = (head + count) % SAMPLE_RING;
        moveX[tail] = m.clientX;
        moveT[tail] = m.timeStamp;
        count += 1;
      };
      const cleanupDrag = () => {
        if (moveFrame) {
          cancelAnimationFrame(moveFrame);
          moveFrame = 0;
        }
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.removeEventListener("pointercancel", onUp);
        el.style.cursor = "";
        abortDrag = null;
      };
      const onUp = (u: PointerEvent) => {
        if (u.pointerId !== e.pointerId) return;
        if (pendingScroll !== null) {
          el.scrollLeft = pendingScroll;
          pendingScroll = null;
        }
        cleanupDrag();
        if (!panning || count < 2 || reduced()) return;
        const lastIdx = (head + count - 1) % SAMPLE_RING;
        const firstT = moveT[head]!;
        const lastT = moveT[lastIdx]!;
        if (lastT === firstT || u.timeStamp - lastT > SAMPLE_MS) return;
        let v = (moveX[head]! - moveX[lastIdx]!) / (lastT - firstT);
        let pos = el.scrollLeft;
        const limit = Math.max(0, el.scrollWidth - el.clientWidth);
        let at = performance.now();
        const step = (now: number) => {
          glide = 0;
          const dt = now - at;
          at = now;
          const next = Math.max(0, Math.min(limit, pos + v * dt));
          const moved = next !== pos;
          pos = next;
          el.scrollLeft = pos;
          v *= FRICTION ** (dt / 16);
          if (Math.abs(v) > STOP && moved) glide = requestAnimationFrame(step);
        };
        glide = requestAnimationFrame(step);
      };
      abortDrag = cleanupDrag;
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onUp);
    };
    // The wheel or a trackpad takes over from a glide. Shift and an up-and-down wheel go sideways, over a column that
    // scrolls up and down too: the system does it on some (macOS hands over sideways deltas), not on all.
    const onWheel = (e: WheelEvent) => {
      stopGlide();
      if (!e.shiftKey || e.deltaX || !e.deltaY || e.ctrlKey) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? el.clientWidth : 1);
    };
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stopGlide();
      abortDrag?.();
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("wheel", onWheel);
    };
  }, [ref, from]);
}
