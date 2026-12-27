import { EDGE_ROOM, TIP_GAP } from "@dougbot/ui";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

/** The keys that move between a rail's faces: from the one at `at` of `count`. */
export const RAIL_KEYS: Record<string, (at: number, count: number) => number> = {
  ArrowDown: (at) => at + 1,
  ArrowUp: (at) => at - 1,
  Home: () => 0,
  End: (_, count) => count - 1,
};

/** A button's name under its icon, on the rail with names. Its accessible name is the button's own `aria-label`. */
export function RailCaption({ children }: { children: ReactNode }) {
  return (
    <span className="lab-rail__name" aria-hidden="true">
      {children}
    </span>
  );
}

/**
 * The page's name beside the rail while the pointer is on one of its buttons (or the keyboard's focus): a silver pill
 * that slides in from the rail and, moving to another button, glides along to it instead of blinking. On the body,
 * since the rail clips what leaves it; a touch shows none (the label is the button's `aria-label` anyway).
 */
type RailTip = { label: string; top: number; x: number; glide: boolean; on: boolean };

/**
 * `left`: the pages' rail, its label on its left; `right`: the conversations' rail, on its right; `below`: the strip
 * of pinned faces, its label under the face and on its middle. What it names (`data-rail-label`) carries `data-no-tip`
 * too: the name is said once, here, never again by the kit's tip over the same button (ui-polish rule 72).
 */
export function RailLabel({
  rail,
  side = "left",
}: {
  rail: RefObject<HTMLElement | null>;
  side?: "left" | "right" | "below";
}) {
  // Always on the page, hidden until wanted, so its first showing slides in too.
  const [tip, setTip] = useState<RailTip>({ label: "", top: 0, x: 0, glide: false, on: false });
  const pill = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const nav = rail.current;
    if (!nav) return;
    let shown = false;
    const show = (target: EventTarget | null) => {
      const button = target instanceof Element ? target.closest<HTMLElement>("[data-rail-label]") : null;
      // While a face is held (`side-drag.ts`) the label under it says what letting go does: no name beside it.
      if (document.body.classList.contains("lab-side-dragging")) return hide();
      if (!button || !nav.contains(button) || button.getAttribute("aria-expanded") === "true") return hide();
      // Its name whole under its icon (`RailCaption`): said once. One the column cuts is told in full here.
      const caption = button.querySelector<HTMLElement>(".lab-rail__name");
      if (caption && caption.scrollWidth <= caption.clientWidth) return hide();
      const box = button.getBoundingClientRect();
      const label = button.dataset.railLabel ?? "";
      setTip(
        side === "below"
          ? // `top` is the pill's middle (its 32 of height): `TIP_GAP` under the face.
            { label, top: box.bottom + TIP_GAP + 16, x: box.left + box.width / 2, glide: shown, on: true }
          : {
              label,
              top: box.top + box.height / 2,
              x: side === "right" ? box.right + 12 : window.innerWidth - box.left + 12,
              glide: shown,
              on: true,
            },
      );
      shown = true;
    };
    const hide = () => {
      shown = false;
      setTip((now) => (now.on ? { ...now, glide: false, on: false } : now));
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === "mouse") show(e.target);
    };
    // The keyboard's focus only: a click focuses too, and the label should go with the click.
    const focus = (e: FocusEvent) => {
      if (e.target instanceof Element && e.target.matches(":focus-visible")) show(e.target);
    };
    nav.addEventListener("pointerover", over);
    nav.addEventListener("pointerleave", hide);
    nav.addEventListener("pointerdown", hide);
    nav.addEventListener("focusin", focus);
    nav.addEventListener("focusout", hide);
    window.addEventListener("scroll", hide, { capture: true, passive: true });
    return () => {
      nav.removeEventListener("pointerover", over);
      nav.removeEventListener("pointerleave", hide);
      nav.removeEventListener("pointerdown", hide);
      nav.removeEventListener("focusin", focus);
      nav.removeEventListener("focusout", hide);
      window.removeEventListener("scroll", hide, { capture: true });
    };
  }, [rail, side]);
  // Under a face the pill stands on the face's middle, moved along only as far as it takes to stay `EDGE_ROOM` inside
  // the window: set here, once its new words are laid out, so its width is the one it will show.
  // biome-ignore lint/correctness/useExhaustiveDependencies: placed again when its words change, since its width does.
  useLayoutEffect(() => {
    const el = pill.current;
    if (side !== "below" || !el) return;
    const width = el.offsetWidth;
    el.style.left = `${Math.max(EDGE_ROOM, Math.min(tip.x - width / 2, window.innerWidth - EDGE_ROOM - width))}px`;
  }, [side, tip.x, tip.label]);
  const at: CSSProperties = side === "below" ? {} : side === "right" ? { left: tip.x } : { right: tip.x };
  return createPortal(
    <span
      ref={pill}
      className="lab-rail-label"
      aria-hidden="true"
      data-side={side}
      data-shown={tip.on ? "" : undefined}
      data-glide={tip.glide ? "" : undefined}
      style={{ "--tip-y": `${tip.top}px`, ...at } as CSSProperties}
    >
      {tip.label}
    </span>,
    document.body,
  );
}
