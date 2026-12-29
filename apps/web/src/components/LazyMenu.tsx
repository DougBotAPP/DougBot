import { Menu } from "@dougbot/ui";
import {
  cloneElement,
  type ReactElement,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useState,
} from "react";

type TriggerElement = ReactElement<{
  "aria-haspopup"?: string;
  "aria-expanded"?: boolean;
  onPointerDown?: (e: ReactPointerEvent<HTMLElement>) => void;
  onClick?: (e: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLElement>) => void;
}>;

/**
 * Dropdown `Menu` that defers mounting Radix `DropdownMenu` and evaluating menu items until the trigger is first
 * activated. Ideal for repeated cards/rows so closed rows pay only a plain button.
 */
export function LazyMenu({
  align = "end",
  side = "bottom",
  label,
  className,
  trigger,
  children,
}: {
  align?: "start" | "center" | "end";
  side?: "top" | "bottom" | "left" | "right";
  label?: string;
  className?: string;
  trigger: TriggerElement;
  children: () => ReactNode;
}) {
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);

  if (!mounted) {
    const openNow = () => {
      setMounted(true);
      setOpen(true);
    };
    return cloneElement(trigger, {
      "aria-haspopup": "menu",
      "aria-expanded": false,
      onPointerDown: (e) => {
        trigger.props.onPointerDown?.(e);
        if (!e.defaultPrevented && e.button === 0 && !e.ctrlKey) {
          e.preventDefault();
          openNow();
        }
      },
      onClick: (e) => {
        trigger.props.onClick?.(e);
        if (!e.defaultPrevented) openNow();
      },
      onKeyDown: (e) => {
        trigger.props.onKeyDown?.(e);
        if (!e.defaultPrevented && (e.key === "Enter" || e.key === " " || e.key === "ArrowDown")) {
          e.preventDefault();
          openNow();
        }
      },
    });
  }

  return (
    <Menu
      align={align}
      side={side}
      label={label}
      className={className}
      open={open}
      onOpenChange={setOpen}
      trigger={trigger}
    >
      {open ? children() : null}
    </Menu>
  );
}
