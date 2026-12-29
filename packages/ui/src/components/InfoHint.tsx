import { Popover as RPopover } from "radix-ui";
import {
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cx } from "../cx";
import { hoverPointer, movesByKeys, trackInput } from "../device";
import { EDGE_ROOM } from "../floating";
import { useHoverCard } from "../hooks/useHoverCard";
import { Icon } from "../icons/Icon";

/** The app's own tooltip delay (`.ac-msg__tip`): a pointer resting this long on the ⓘ opens the hint. */
const OPEN_MS = 250;

export interface InfoHintProps {
  /** The ⓘ's accessible name, translated: `t("common.about", { label })` → "About Time zone". */
  name: string;
  /** The hint: plain sentences only (no links, buttons or lists). */
  children: ReactNode;
  /** The id of the always-present description, for a control's `aria-describedby` (default: generated). */
  id?: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
}

type PendingAction =
  | { kind: "hover"; currentTarget: HTMLElement; pointerType: string; clientX: number; clientY: number }
  | { kind: "focus" }
  | { kind: "click" };

interface LiveHintHandlers {
  onPointerEnter: (e: PointerEvent<HTMLButtonElement>) => void;
  onPointerLeave: (e: PointerEvent<HTMLButtonElement>) => void;
  onFocus: () => void;
  onBlur: () => void;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
}

/** Mounted lazily only once a user interacts with an ⓘ, keeping closed hints at zero Radix trees and zero effects. */
function InfoHintPopover({
  anchor,
  children,
  side,
  align,
  pending,
  handlersRef,
  onOpenState,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
  side: "top" | "bottom" | "left" | "right";
  align: "start" | "center" | "end";
  pending: RefObject<PendingAction | null>;
  handlersRef: RefObject<LiveHintHandlers | null>;
  onOpenState: (open: boolean) => void;
}) {
  const hint = useHoverCard(OPEN_MS);
  const [focused, setFocused] = useState(() => pending.current?.kind === "focus");
  const open = focused || hint.open !== false;

  handlersRef.current = {
    onPointerEnter: (e) => hint.trigger.onPointerEnter(e),
    onPointerLeave: (e) => hint.trigger.onPointerLeave(e),
    onFocus: () => {
      if (movesByKeys()) setFocused(true);
    },
    onBlur: () => setFocused(false),
    onClick: () => {
      setFocused(false);
      hint.onOpenChange(hint.open !== "press");
    },
  };

  useLayoutEffect(() => {
    const initial = pending.current;
    pending.current = null;
    if (!initial) return;
    if (initial.kind === "click") {
      hint.onOpenChange(true);
    } else if (initial.kind === "hover") {
      hint.trigger.onPointerEnter(initial as unknown as PointerEvent<HTMLElement>);
    }
    return () => {
      handlersRef.current = null;
    };
  }, [hint, pending, handlersRef]);

  useEffect(() => {
    onOpenState(open);
  }, [open, onOpenState]);

  // A press on the ⓘ is decided by its own click, not taken for a press outside the bubble.
  const onAnchor = (e: Event) => {
    if (e.target instanceof Node && anchor.current?.contains(e.target)) e.preventDefault();
  };

  if (!open) return null;
  return (
    <RPopover.Root
      open
      onOpenChange={(o) => {
        if (o) return;
        hint.close();
        setFocused(false);
      }}
    >
      <RPopover.Anchor virtualRef={anchor} />
      <RPopover.Portal>
        <RPopover.Content
          role="tooltip"
          className="ac-hint__bubble ac-glass"
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={EDGE_ROOM}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onPointerDownOutside={onAnchor}
          onFocusOutside={onAnchor}
          {...hint.content}
        >
          {children}
        </RPopover.Content>
      </RPopover.Portal>
    </RPopover.Root>
  );
}

/**
 * An ⓘ beside a label with the setting's explanation in a bubble. A mouse or pen resting on it opens it, keyboard
 * focus opens it at once, and a click, a tap, Enter or Space pins it open (a second one closes it); Escape or a
 * press elsewhere closes it. Its text is always in the page, hidden, so the ⓘ (and the control, through `id`) is
 * described by it while the bubble is closed. Put the label and the ⓘ in one `.ac-hintline`.
 */
export function InfoHint({ name, children, id, side = "top", align = "center" }: InfoHintProps) {
  trackInput();
  const generated = useId();
  const hintId = id ?? `hint${generated.replace(/[^\w-]/g, "")}`;
  const anchor = useRef<HTMLButtonElement>(null);
  const [engaged, setEngaged] = useState(false);
  const [open, setOpen] = useState(false);
  const pending = useRef<PendingAction | null>(null);
  const handlersRef = useRef<LiveHintHandlers | null>(null);

  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="ac-hint"
        aria-label={name}
        aria-describedby={hintId}
        data-state={open ? "open" : "closed"}
        onPointerEnter={(e) => {
          if (handlersRef.current) {
            handlersRef.current.onPointerEnter(e);
            return;
          }
          if (!hoverPointer(e.pointerType)) return;
          pending.current = {
            kind: "hover",
            currentTarget: e.currentTarget,
            pointerType: e.pointerType,
            clientX: e.clientX,
            clientY: e.clientY,
          };
          setEngaged(true);
        }}
        onPointerLeave={(e) => {
          if (handlersRef.current) {
            handlersRef.current.onPointerLeave(e);
            return;
          }
          if (pending.current?.kind === "hover") pending.current = null;
        }}
        // Focus the keys bring opens it; a press's focus opens nothing, since the press's own click decides, so
        // one click never opens and closes it at once.
        onFocus={() => {
          if (handlersRef.current) {
            handlersRef.current.onFocus();
            return;
          }
          if (!movesByKeys()) return;
          pending.current = { kind: "focus" };
          setEngaged(true);
        }}
        onBlur={() => {
          if (handlersRef.current) {
            handlersRef.current.onBlur();
            return;
          }
          if (pending.current?.kind === "focus") pending.current = null;
        }}
        onClick={(e) => {
          if (handlersRef.current) {
            handlersRef.current.onClick(e);
            return;
          }
          pending.current = { kind: "click" };
          setEngaged(true);
        }}
      >
        <Icon name="info" size={14} />
      </button>
      <span id={hintId} hidden>
        {children}
      </span>
      {engaged && (
        <InfoHintPopover
          anchor={anchor}
          side={side}
          align={align}
          pending={pending}
          handlersRef={handlersRef}
          onOpenState={setOpen}
        >
          {children}
        </InfoHintPopover>
      )}
    </>
  );
}

export interface HintLineProps {
  /** The one sentence that stays on screen. */
  children: ReactNode;
  /** The ⓘ's accessible name, translated ("About Time zone"). */
  name: string;
  /** What the ⓘ holds: plain sentences only. */
  hint: ReactNode;
  className?: string;
}

/** One sentence with the rest of its explanation behind an ⓘ at its end, inside whatever line holds it. */
export function HintLine({ children, name, hint, className }: HintLineProps) {
  return (
    <span className={cx("ac-hintline", className)}>
      <span>{children}</span>
      <InfoHint name={name}>{hint}</InfoHint>
    </span>
  );
}
