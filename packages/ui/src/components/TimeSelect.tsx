import { Popover as RPopover } from "radix-ui";
import { type KeyboardEvent, type RefObject, useEffect, useId, useRef, useState } from "react";
import { cx } from "../cx";
import { EDGE_ROOM } from "../floating";
import { useFieldControl } from "./Field";

/** Every `step` minutes of the day: "00:00", "00:15", … */
export function timeOptions(step = 15) {
  // Hard bound: at least 15 minutes between options, so at most 96 of them.
  const safe = Number.isFinite(step) ? Math.max(15, Math.round(step)) : 15;
  const out: string[] = [];
  for (let m = 0; m < 24 * 60 && out.length < 96; m += safe) {
    out.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
  }
  return out;
}

/** What people type → "HH:MM": "9" → 09:00, "930" → 09:30, "9h15" → 09:15. Null when invalid. */
export function normalizeTime(raw: string): string | null {
  const t = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (!t) return null;
  let h: number;
  let m: number;
  const sep = t.match(/^(\d{1,2})[:h.](\d{0,2})$/);
  if (sep) {
    h = Number(sep[1]);
    m = sep[2] ? Number(sep[2]) : 0;
  } else if (/^\d{1,4}$/.test(t)) {
    if (t.length <= 2) {
      h = Number(t);
      m = 0;
    } else {
      h = Number(t.slice(0, t.length - 2));
      m = Number(t.slice(-2));
    }
  } else return null;
  if (h > 23 || m > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export interface TimeSelectProps {
  /** "HH:MM". */
  value: string;
  onChange: (value: string) => void;
  /** Minutes between suggestions (default 15). */
  step?: number;
  id?: string;
  disabled?: boolean;
  "aria-label"?: string;
  className?: string;
}

const TIME_OPTIONS_CACHE = new Map<number, readonly string[]>();

function cachedTimeOptions(step: number): readonly string[] {
  const safe = Number.isFinite(step) ? Math.max(15, Math.round(step)) : 15;
  let cached = TIME_OPTIONS_CACHE.get(safe);
  if (!cached) {
    cached = timeOptions(safe);
    if (TIME_OPTIONS_CACHE.size < 16) TIME_OPTIONS_CACHE.set(safe, cached);
  }
  return cached;
}

function findAnchorIndex(options: readonly string[], draft: string, value: string): number {
  const exact = options.indexOf(normalizeTime(draft) ?? value);
  if (exact >= 0) return exact;
  const typed = draft.replace(/\D/g, "");
  if (typed) {
    const prefix = typed.padStart(typed.length > 2 ? 4 : 2, "0");
    const i = options.findIndex((o) => o.replace(":", "").startsWith(prefix));
    if (i >= 0) return i;
  }
  return Math.max(0, options.indexOf(value));
}

function TimeSelectPopover({
  open,
  setOpen,
  inputRef,
  listId,
  ariaLabel,
  options,
  value,
  draft,
  active,
  commit,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  listId: string;
  ariaLabel?: string;
  options: readonly string[];
  value: string;
  draft: string;
  active: number;
  commit: (next: string | null) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const anchorIndex = open ? findAnchorIndex(options, draft, value) : 0;
  useEffect(() => {
    if (!open) return;
    const i = active >= 0 ? active : anchorIndex;
    const box = list.current?.parentElement;
    // Only scroll a list that actually scrolls (never in layout-less test DOMs).
    if (!box || box.scrollHeight <= box.clientHeight) return;
    list.current?.querySelector(`[data-index="${i}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, active, anchorIndex]);
  const optionId = (i: number) => `${listId}-${i}`;

  return (
    <RPopover.Root
      open={open}
      onOpenChange={(o) => {
        if (o !== open) setOpen(o);
      }}
    >
      <RPopover.Anchor virtualRef={inputRef} />
      <RPopover.Portal>
        <RPopover.Content
          className="ac-menu ac-time__list"
          align="start"
          sideOffset={4}
          collisionPadding={EDGE_ROOM}
          // Focus stays in the text box (combobox).
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => {
            if (e.target instanceof Node && inputRef.current?.contains(e.target)) e.preventDefault();
          }}
        >
          <div ref={list} role="listbox" id={listId} aria-label={ariaLabel}>
            {options.map((o, i) => (
              <div
                key={o}
                id={optionId(i)}
                role="option"
                tabIndex={-1}
                data-index={i}
                aria-selected={o === value}
                data-active={i === (active >= 0 ? active : -1) || undefined}
                className="ac-menu__item ac-time__option"
                // Keep focus in the text box: pick on pointer down.
                onPointerDown={(e) => {
                  e.preventDefault();
                  commit(o);
                }}
                onClick={() => commit(o)}
                onKeyDown={() => {}}
              >
                <span className="ac-menu__label tabular">{o}</span>
              </div>
            ))}
          </div>
        </RPopover.Content>
      </RPopover.Portal>
    </RPopover.Root>
  );
}

/**
 * Time of day: a text box you can type in ("930", "9h30") with our list of
 * 15-minute steps (combobox pattern: arrows move, Enter picks, Esc closes).
 * Never the native time input.
 */
export function TimeSelect({ value, onChange, step = 15, id, disabled, className, ...rest }: TimeSelectProps) {
  const wiring = useFieldControl({ id });
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [everOpened, setEverOpened] = useState(false);
  const [draft, setDraft] = useState(value);
  const [active, setActive] = useState(-1);
  // Follow the value from outside only when it really changes.
  const lastValue = useRef(value);
  useEffect(() => {
    if (lastValue.current === value) return;
    lastValue.current = value;
    setDraft(value);
  }, [value]);

  const openMenu = () => {
    if (!everOpened) setEverOpened(true);
    setOpen(true);
  };
  const commit = (next: string | null) => {
    if (next && next !== value) onChange(next);
    const shown = next ?? value;
    if (shown !== draft) setDraft(shown);
    if (open) setOpen(false);
    if (active !== -1) setActive(-1);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const options = cachedTimeOptions(step);
      const from = active >= 0 ? active : findAnchorIndex(options, draft, value);
      const next = open ? from + (e.key === "ArrowDown" ? 1 : -1) : from;
      openMenu();
      setActive(Math.min(options.length - 1, Math.max(0, next)));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const options = open && active >= 0 ? cachedTimeOptions(step) : null;
      commit(options ? (options[active] ?? null) : normalizeTime(draft));
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setActive(-1);
    }
  };

  return (
    <>
      <input
        ref={inputRef}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        className={cx("ac-input ac-time", className)}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        aria-label={rest["aria-label"]}
        id={wiring.id}
        aria-describedby={wiring["aria-describedby"]}
        aria-invalid={wiring["aria-invalid"]}
        disabled={disabled}
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          if (active !== -1) setActive(-1);
          if (!open) openMenu();
        }}
        onClick={() => {
          if (!open) openMenu();
        }}
        onKeyDown={onKey}
        onBlur={() => {
          // Only when something changed: a blur must never reopen or re-render in a loop.
          if (open || draft !== value) commit(normalizeTime(draft));
        }}
      />
      {everOpened && (
        <TimeSelectPopover
          open={open}
          setOpen={setOpen}
          inputRef={inputRef}
          listId={listId}
          ariaLabel={rest["aria-label"]}
          options={cachedTimeOptions(step)}
          value={value}
          draft={draft}
          active={active}
          commit={commit}
        />
      )}
    </>
  );
}
