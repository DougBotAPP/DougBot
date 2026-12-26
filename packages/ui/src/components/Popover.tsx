import { Popover as RPopover } from "radix-ui";
import {
  cloneElement,
  isValidElement,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { cx } from "../cx";
import { focusHeld } from "../device";
import { EDGE_ROOM, pullToFit } from "../floating";
import type { HoverCard } from "../hooks/useHoverCard";

/** Contents that opened without taking the focus: closing gives none back. */
const keptFocus = new WeakSet<EventTarget>();

interface TriggerElementProps {
  ref?: Ref<HTMLElement>;
  "aria-haspopup"?: "dialog" | "menu" | "listbox" | "tree" | "grid" | boolean;
  "aria-expanded"?: boolean;
  "aria-controls"?: string;
  "data-state"?: string;
  "data-no-tip"?: string;
  onClick?: (e: MouseEvent<HTMLElement>) => void;
  onPointerEnter?: (e: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (e: PointerEvent<HTMLElement>) => void;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): (() => void) | undefined {
  if (typeof ref === "function") return ref(value) ?? undefined;
  if (ref && typeof ref === "object") (ref as { current: T | null }).current = value;
  return undefined;
}

function PopoverLayer({
  open,
  onOpenChange,
  triggerRef,
  contentId,
  children,
  label,
  side,
  align,
  className,
  hover,
  moveFocus,
  sideOffset,
  alignOffset,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLElement | null>;
  contentId: string;
  children: ReactNode;
  label: string;
  side: "top" | "bottom" | "left" | "right";
  align: "start" | "center" | "end";
  className?: string;
  hover?: HoverCard;
  moveFocus: boolean;
  sideOffset: number;
  alignOffset?: number;
}) {
  // How far it moves over its trigger to fit the window (`pullToFit`): only ever for a card the room on its side cuts.
  const [pull, setPull] = useState(0);
  const pulled = useRef({ now: 0, base: 0 });
  const watch = useRef<ResizeObserver | null>(null);
  const interactedOutside = useRef(false);
  // The hover card's ref rides on this stable one: a ref that changed each render would rerun `fit` and reset the pull.
  const hoverRef = useRef(hover?.content.ref);
  hoverRef.current = hover?.content.ref;
  const fit = useCallback((el: HTMLDivElement | null) => {
    hoverRef.current?.(el);
    watch.current?.disconnect();
    watch.current = null;
    if (!el) {
      pulled.current.now = 0;
      setPull(0);
      return;
    }
    if (typeof ResizeObserver === "undefined") return;
    const check = () => {
      const room = Number.parseFloat(getComputedStyle(el).getPropertyValue("--radix-popover-content-available-height"));
      if (!pulled.current.now) pulled.current.base = room;
      // Measured without its scrollbar: the narrower rows wrap a line more than the card shows once it fits.
      const was = el.style.overflowY;
      el.style.overflowY = "hidden";
      const scroll = el.scrollHeight;
      const client = el.clientHeight;
      el.style.overflowY = was;
      const want = pullToFit({
        scroll,
        client,
        height: el.offsetHeight,
        room,
        base: pulled.current.base,
        window: window.innerHeight,
      });
      if (want > pulled.current.now) {
        pulled.current.now = want;
        setPull(want);
      }
    };
    watch.current = new ResizeObserver(check);
    // Its rows too: words loading into a card already at its cap grow what overflows, not the card.
    for (const box of [el, ...el.querySelectorAll(":scope > *, :scope > * > *")]) watch.current.observe(box);
  }, []);
  useEffect(() => {
    if (!pull) return;
    const again = () => {
      pulled.current.now = 0;
      setPull(0);
    };
    window.addEventListener("resize", again);
    return () => window.removeEventListener("resize", again);
  }, [pull]);

  return (
    <RPopover.Root open={open} onOpenChange={onOpenChange}>
      <RPopover.Anchor virtualRef={triggerRef} />
      <RPopover.Portal>
        <RPopover.Content
          id={contentId}
          className={cx("ac-menu ac-popover", className)}
          side={side}
          align={align}
          sideOffset={sideOffset - pull}
          alignOffset={alignOffset}
          collisionPadding={EDGE_ROOM}
          aria-label={label}
          role="dialog"
          {...hover?.content}
          ref={fit}
          onInteractOutside={(e) => {
            if (e.target instanceof Node && triggerRef.current?.contains(e.target)) {
              e.preventDefault();
              return;
            }
            interactedOutside.current = true;
          }}
          onOpenAutoFocus={(e) => {
            if (moveFocus || !e.currentTarget) return;
            e.preventDefault();
            keptFocus.add(e.currentTarget);
          }}
          // Each opening's own content: by the time one closes, `moveFocus` may already say how the next one opens.
          onCloseAutoFocus={(e) => {
            if ((e.currentTarget && keptFocus.has(e.currentTarget)) || focusHeld()) {
              e.preventDefault();
            } else if (!interactedOutside.current) {
              e.preventDefault();
              triggerRef.current?.focus();
            }
            interactedOutside.current = false;
          }}
        >
          {children}
        </RPopover.Content>
      </RPopover.Portal>
    </RPopover.Root>
  );
}

/**
 * Small popover (Radix Popover: opens from its trigger with Enter/Space or a
 * click, Esc closes, focus returns). Same surface as our menus. Controlled
 * with `open`/`onOpenChange`, or by `hover` for a card that also opens when the
 * pointer rests on its trigger (`useHoverCard`).
 */
export function Popover({
  trigger,
  children,
  label,
  side = "top",
  align = "start",
  className,
  open,
  onOpenChange,
  hover,
  moveFocus = hover?.open !== "hover",
  sideOffset = 6,
  alignOffset,
}: {
  /** A focusable element (a button with an accessible name). */
  trigger: ReactNode;
  children: ReactNode;
  /** Accessible name of the popover. */
  label: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  className?: string;
  /** By default, `hover` says: open however it opened. */
  open?: boolean;
  /** With `hover`, called after it. */
  onOpenChange?: (open: boolean) => void;
  hover?: HoverCard;
  /**
   * As it opens: focus goes to its first control, and back to the trigger when it closes. False for a card that
   * opens under a resting pointer (the default when `hover` opened it): whatever had focus (the box someone types
   * in) keeps it.
   */
  moveFocus?: boolean;
  /** How far from its trigger it opens (px): past a column the trigger sits in, so it covers none of it. */
  sideOffset?: number;
  /** How far along its side it moves from its trigger (px): to line up with the row a button sits in. */
  alignOffset?: number;
}) {
  const controlledOpen = open ?? (hover ? hover.open !== false : undefined);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isOpen = controlledOpen ?? uncontrolledOpen;
  const [everOpened, setEverOpened] = useState(isOpen);
  if (isOpen && !everOpened) setEverOpened(true);
  const contentId = useId();
  const triggerRef = useRef<HTMLElement | null>(null);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (next) setEverOpened(true);
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      hover?.onOpenChange(next);
      onOpenChange?.(next);
    },
    [controlledOpen, hover, onOpenChange],
  );

  const el = isValidElement<TriggerElementProps>(trigger) ? (trigger as ReactElement<TriggerElementProps>) : null;
  const childRef = el?.props.ref;
  const attachTriggerRef = useCallback(
    (node: HTMLElement | null) => {
      triggerRef.current = node;
      return assignRef(childRef, node);
    },
    [childRef],
  );

  if (!el) {
    return (
      <RPopover.Root open={controlledOpen} onOpenChange={handleOpenChange}>
        <RPopover.Trigger asChild {...hover?.trigger} data-no-tip={hover ? "" : undefined}>
          {trigger}
        </RPopover.Trigger>
        <RPopover.Portal>
          <RPopover.Content
            id={contentId}
            className={cx("ac-menu ac-popover", className)}
            side={side}
            align={align}
            sideOffset={sideOffset}
            alignOffset={alignOffset}
            collisionPadding={EDGE_ROOM}
            aria-label={label}
            role="dialog"
          >
            {children}
          </RPopover.Content>
        </RPopover.Portal>
      </RPopover.Root>
    );
  }

  const p = el.props;
  // A hover card says more than a tip would: its trigger gets none (`installTitleTips`).
  const triggerNode = cloneElement(el, {
    ref: attachTriggerRef,
    "aria-haspopup": p["aria-haspopup"] ?? "dialog",
    "aria-expanded": p["aria-expanded"] ?? isOpen,
    "aria-controls": p["aria-controls"] ?? (isOpen ? contentId : undefined),
    "data-state": p["data-state"] ?? (isOpen ? "open" : "closed"),
    ...(hover && p["data-no-tip"] === undefined ? { "data-no-tip": "" } : {}),
    ...(hover
      ? {
          onPointerEnter: (e: PointerEvent<HTMLElement>) => {
            p.onPointerEnter?.(e);
            if (!e.defaultPrevented) hover.trigger.onPointerEnter(e);
          },
          onPointerLeave: (e: PointerEvent<HTMLElement>) => {
            p.onPointerLeave?.(e);
            if (!e.defaultPrevented) hover.trigger.onPointerLeave(e);
          },
        }
      : {}),
    onClick: (e: MouseEvent<HTMLElement>) => {
      p.onClick?.(e);
      if (!e.defaultPrevented) hover?.trigger.onClick(e);
      if (!e.defaultPrevented) handleOpenChange(!isOpen);
    },
  });

  return (
    <>
      {triggerNode}
      {everOpened && (
        <PopoverLayer
          open={isOpen}
          onOpenChange={handleOpenChange}
          triggerRef={triggerRef}
          contentId={contentId}
          label={label}
          side={side}
          align={align}
          className={className}
          hover={hover}
          moveFocus={moveFocus}
          sideOffset={sideOffset}
          alignOffset={alignOffset}
        >
          {children}
        </PopoverLayer>
      )}
    </>
  );
}
