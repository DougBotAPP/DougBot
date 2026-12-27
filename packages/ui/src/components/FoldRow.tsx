import { type ReactNode, type Ref, useId, useState } from "react";
import { cx } from "../cx";
import { Icon } from "../icons/Icon";

/**
 * A list row that opens in place: its one line (the face, the name and its pills, what ends the line, a chevron) is a
 * button, and what it holds (the details, the row's actions) unfolds under it. Closed, the rest is out of reach of the
 * keyboard and of screen readers, so whatever needs the person must be said on the line itself (a pill, a short word).
 * `end` leaves the line for one of its own under the name when the list is narrow (`.ac-mediarow__end--wrap`).
 * Supports uncontrolled (`defaultOpen`) or controlled (`open` + `onOpenChange`) disclosure.
 */
export function FoldRow({
  face,
  title,
  body,
  end,
  children,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  lazy = false,
  rowRef,
  className,
}: {
  face?: ReactNode;
  title: ReactNode;
  /** Under the name's line, at the row's full width (`.ac-mediarow__body`), above what ends that line once it wraps. */
  body?: ReactNode;
  end?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Defer mounting `children` until the row opens for the first time (latching open so collapse animation stays smooth). */
  lazy?: boolean;
  rowRef?: Ref<HTMLDivElement>;
  className?: string;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = controlledOpen ?? uncontrolledOpen;
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  const shown = !lazy || opened;
  const toggle = () => {
    const next = !open;
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const id = useId();
  return (
    <div ref={rowRef} className={cx("ac-list__row ac-foldrow", open && "ac-foldrow--open", className)}>
      <button
        type="button"
        className="ac-foldrow__head ac-mediarow"
        aria-expanded={open}
        aria-controls={id}
        onClick={toggle}
      >
        {face && <span className="ac-mediarow__face">{face}</span>}
        <span className="ac-mediarow__head">{title}</span>
        {body && (
          <>
            {" "}
            <span className="ac-mediarow__body">{body}</span>
          </>
        )}
        {end && (
          <>
            {" "}
            <span className="ac-mediarow__end ac-mediarow__end--wrap">{end}</span>
          </>
        )}
        <Icon name="chevronRight" size={16} className="ac-foldrow__chevron" />
      </button>
      <div id={id} className="ac-foldrow__fold" inert={!open} aria-hidden={!open}>
        <div className="ac-foldrow__more">{shown && children}</div>
      </div>
    </div>
  );
}
