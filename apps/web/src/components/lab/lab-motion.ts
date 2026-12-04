import { type RefObject, useEffect, useRef, useState } from "react";

const SPEC_SELECTOR = ".lab-side__doug, .lab-mural__tile, .ac-composer";

export interface IndicatorRect {
  pos: number;
  size: number;
}

export interface SlidingIndicatorState {
  active: boolean;
  pos: number;
  size: number;
  glide: boolean;
}

const INACTIVE_INDICATOR: SlidingIndicatorState = {
  active: false,
  pos: 0,
  size: 0,
  glide: false,
};

/** Measure the active child element inside a tablist or rail group along the requested axis. */
export function measureIndicator(
  container: HTMLElement,
  activeSelector: string,
  axis: "x" | "y",
): IndicatorRect | null {
  const active = container.querySelector<HTMLElement>(activeSelector);
  if (!active) return null;

  const containerRect = container.getBoundingClientRect();
  const activeRect = active.getBoundingClientRect();

  if (axis === "x") {
    const size = active.offsetWidth || Math.round(activeRect.width);
    if (size <= 0) return null;
    const pos =
      active.offsetParent === container
        ? active.offsetLeft
        : activeRect.width > 0
          ? Math.round(activeRect.left - containerRect.left + container.scrollLeft)
          : active.offsetLeft;
    return { pos, size };
  }

  const size = active.offsetHeight || Math.round(activeRect.height);
  if (size <= 0) return null;
  const pos =
    active.offsetParent === container
      ? active.offsetTop
      : activeRect.height > 0
        ? Math.round(activeRect.top - containerRect.top + container.scrollTop)
        : active.offsetTop;
  return { pos, size };
}

/**
 * Track the active child inside `ref` and expose its offset/size along `axis`.
 * `glide` stays false on the first measurement so the indicator snaps into place on mount
 * instead of sweeping across from `0px`, then turns true on subsequent transitions.
 */
export function useSlidingIndicator(
  ref: RefObject<HTMLElement | null>,
  activeSelector: string,
  axis: "x" | "y",
  enabled = true,
  deps: readonly unknown[] = [],
): SlidingIndicatorState {
  const [state, setState] = useState<SlidingIndicatorState>(INACTIVE_INDICATOR);
  const wasActiveRef = useRef(false);
  const depsKey = deps.map((d) => String(d ?? "")).join("\0");

  // biome-ignore lint/correctness/useExhaustiveDependencies: callers pass a compact primitive deps array serialized into depsKey.
  useEffect(() => {
    const container = ref.current;
    if (!enabled || !container) {
      wasActiveRef.current = false;
      setState((now) => (now.active ? INACTIVE_INDICATOR : now));
      return;
    }

    const sync = () => {
      const next = measureIndicator(container, activeSelector, axis);
      if (!next) {
        wasActiveRef.current = false;
        setState((now) => (now.active ? INACTIVE_INDICATOR : now));
        return;
      }
      const glide = wasActiveRef.current;
      wasActiveRef.current = true;
      setState((now) =>
        now.active && now.pos === next.pos && now.size === next.size && now.glide === glide
          ? now
          : { active: true, pos: next.pos, size: next.size, glide },
      );
    };

    sync();

    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    resize?.observe(container);

    const mutate = typeof MutationObserver === "undefined" ? null : new MutationObserver(sync);
    mutate?.observe(container, {
      attributes: true,
      attributeFilter: ["aria-selected", "aria-current", "aria-expanded", "data-status"],
      childList: true,
      subtree: true,
    });

    return () => {
      resize?.disconnect();
      mutate?.disconnect();
    };
  }, [ref, activeSelector, axis, enabled, depsKey]);

  return state;
}

/**
 * Update `--spec-x` / `--spec-y` on hovered specular lab surfaces (`.lab-side__doug`,
 * `.lab-mural__tile`, `.ac-composer`) using a single rAF-coalesced passive mouse listener.
 */
export function useSpecularPointer(enabled: boolean): void {
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;

    const clearAll = () => {
      for (const node of document.querySelectorAll<HTMLElement>("[data-spec-hot]")) {
        node.removeAttribute("data-spec-hot");
      }
    };

    if (!enabled) {
      clearAll();
      return;
    }

    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
    let raf = 0;
    let hot: HTMLElement | null = null;
    let lastX = 0;
    let lastY = 0;
    let lastTarget: EventTarget | null = null;

    const clearHot = () => {
      if (hot) {
        hot.removeAttribute("data-spec-hot");
        hot = null;
      }
    };

    const flush = () => {
      raf = 0;
      const next = lastTarget instanceof Element ? lastTarget.closest<HTMLElement>(SPEC_SELECTOR) : null;
      if (hot && hot !== next) {
        hot.removeAttribute("data-spec-hot");
      }
      if (!next) {
        hot = null;
        return;
      }
      const rect = next.getBoundingClientRect();
      next.style.setProperty("--spec-x", `${Math.round(lastX - rect.left)}px`);
      next.style.setProperty("--spec-y", `${Math.round(lastY - rect.top)}px`);
      if (!next.hasAttribute("data-spec-hot")) {
        next.setAttribute("data-spec-hot", "1");
      }
      hot = next;
    };

    const onMove = (e: PointerEvent) => {
      if (mq?.matches) return;
      if (e.pointerType && e.pointerType !== "mouse") return;
      lastX = e.clientX;
      lastY = e.clientY;
      lastTarget = e.target;
      if (raf === 0) {
        raf = window.requestAnimationFrame(flush);
      }
    };

    const onMotionChange = () => {
      if (mq?.matches) {
        if (raf !== 0) {
          window.cancelAnimationFrame(raf);
          raf = 0;
        }
        clearHot();
      }
    };

    if (mq?.matches) {
      clearAll();
    }

    document.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerleave", clearHot);
    window.addEventListener("blur", clearHot);
    mq?.addEventListener?.("change", onMotionChange);

    return () => {
      if (raf !== 0) window.cancelAnimationFrame(raf);
      clearHot();
      clearAll();
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerleave", clearHot);
      window.removeEventListener("blur", clearHot);
      mq?.removeEventListener?.("change", onMotionChange);
    };
  }, [enabled]);
}
