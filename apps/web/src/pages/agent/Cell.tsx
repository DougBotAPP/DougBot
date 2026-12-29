import { Icon } from "@dougbot/ui";
import type { ReactNode } from "react";

/**
 * A cell of the memory's counts, or (`row`) a row of the overview's fact sheet (Ficha.tsx): its icon, what it is, the
 * value; a button for who may change it, which opens its dialog (`open`: that dialog is open now).
 */
export function Cell({
  icon,
  label,
  value,
  more,
  sub,
  muted,
  openLabel,
  onOpen,
  row,
  open,
}: {
  icon: ReactNode;
  label: string;
  value: ReactNode;
  more?: string | null;
  sub?: string | null;
  muted?: boolean;
  openLabel?: string;
  onOpen?: () => void;
  row?: boolean;
  open?: boolean;
}) {
  const body = (
    <>
      <span className="agp-cell__key">{icon}</span>
      <span className="agp-cell__text">
        <small>{label}</small>
        <span
          className="agp-cell__value"
          data-muted={muted || undefined}
          data-name={(typeof value === "string" && /^[#@]/.test(value)) || undefined}
        >
          {value}
          {more && <span className="agp-cell__more"> · {more}</span>}
          {/* A row of the fact sheet says its note on the value's line. */}
          {row && sub && <span className="agp-cell__sub">{sub}</span>}
        </span>
        {!row && sub && <span className="agp-cell__sub">{sub}</span>}
      </span>
    </>
  );
  if (!onOpen) return <div className={row ? "agp-cell agp-cell--ro agp-frow" : "agp-cell agp-cell--ro"}>{body}</div>;
  return (
    <button
      type="button"
      className={row ? "agp-cell agp-frow" : "agp-cell"}
      data-open={open || undefined}
      aria-haspopup="dialog"
      aria-label={openLabel}
      onClick={onOpen}
    >
      {body}
      <Icon name={row ? "chevronRight" : "chevronDown"} size={14} className="agp-cell__chev" />
    </button>
  );
}
