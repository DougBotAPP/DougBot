import { Popover as RPopover } from "radix-ui";
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useMemo, useRef, useState } from "react";
import { cx } from "../cx";
import { EDGE_ROOM } from "../floating";
import { matchesWords } from "../search";
import { useFieldControl } from "./Field";
import { ChosenValue, type SelectOption } from "./Select";
import { SearchField } from "./Toolbar";

export interface SearchSelectLabels {
  /** Accessible name of the search field ("Buscar modelos"). */
  search: string;
  searchPlaceholder: string;
  noResults: string;
  /** Accessible name of the list ("Modelos"). */
  list: string;
}

export interface SearchSelectProps<V extends string = string, O extends SelectOption<V> = SelectOption<V>> {
  value: V | undefined;
  onValueChange: (value: V) => void;
  /** Consecutive options with the same `group` get a heading. A function is read only while the list is open. */
  options: O[] | (() => O[]);
  labels: SearchSelectLabels;
  /** A group's heading; default: the group as given. */
  groupLabel?: (group: string) => string;
  /** Whether an option is among what was typed; default: every word in its label, value or group. */
  matches?: (option: O, query: string) => boolean;
  /** A row before its check; default: its leading mark, label and description, as `Select` draws them. */
  renderOption?: (option: O) => ReactNode;
  /** What the trigger shows; default: the chosen option's face or logo and its label, as `Select`'s, else `placeholder`. */
  renderValue?: (option: O | undefined) => ReactNode;
  placeholder?: string;
  id?: string;
  disabled?: boolean;
  "aria-label"?: string;
  "aria-describedby"?: string;
  className?: string;
  size?: "md" | "sm";
  /** The trigger's edge the list lines up with (`Select`'s). */
  align?: "start" | "end";
  onCloseAutoFocus?: (event: Event) => void;
}

const defaultMatches = (o: SelectOption, query: string) =>
  matchesWords(`${o.label} ${o.value} ${o.group ?? ""}`, query);

const defaultRow = (o: SelectOption) => (
  <>
    {o.leading && (
      <span className="ac-menu__leading" aria-hidden="true">
        {o.leading}
      </span>
    )}
    <span className="ac-menu__label">
      <span>{o.label}</span>
      {o.description && <span className="ac-menu__desc">{o.description}</span>}
    </span>
  </>
);

/** Runs of consecutive options by `group`. */
function groupsOf<O extends SelectOption>(options: O[]) {
  const out: [string | undefined, O[]][] = [];
  for (const o of options) {
    const last = out[out.length - 1];
    if (last && last[0] === o.group) last[1].push(o);
    else out.push([o.group, [o]]);
  }
  return out;
}

function SearchSelectPopover<V extends string, O extends SelectOption<V>>({
  open,
  setOpen,
  triggerRef,
  listId,
  value,
  onValueChange,
  options,
  labels,
  groupLabel,
  matches,
  renderOption,
  align,
  onCloseAutoFocus,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  listId: string;
  value: V | undefined;
  onValueChange: (value: V) => void;
  options: O[] | (() => O[]);
  labels: SearchSelectLabels;
  groupLabel: (group: string) => string;
  matches: (option: O, query: string) => boolean;
  renderOption?: (option: O) => ReactNode;
  align: "start" | "end";
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const [query, setQuery] = useState("");
  const all = useMemo(() => (Array.isArray(options) ? options : open ? options() : []), [options, open]);
  const [active, setActive] = useState(() =>
    Math.max(
      0,
      all.findIndex((o) => o.value === value),
    ),
  );
  const viaKey = useRef(false);
  const interactedOutside = useRef(false);
  const groups = useMemo(
    () => groupsOf(query.trim() ? all.filter((o) => o.action || matches(o, query)) : all),
    [all, query, matches],
  );
  const flat = useMemo(() => groups.flatMap(([, list]) => list), [groups]);
  const optionId = (i: number) => `${listId}-o${i}`;

  // Opening starts on the chosen option; typing goes back to the first match.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when it opens
  useEffect(() => {
    if (!open) return;
    setQuery("");
    viaKey.current = true;
    setActive(
      Math.max(
        0,
        all.findIndex((o) => o.value === value),
      ),
    );
  }, [open]);
  useEffect(() => {
    if (!open || !viaKey.current) return;
    viaKey.current = false;
    document.getElementById(`${listId}-o${active}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, active, listId]);

  const pick = (o: O | undefined) => {
    if (!o || o.disabled) return;
    onValueChange(o.value);
    setOpen(false);
  };
  const stepTo = (target: number, dir: 1 | -1) => {
    const clamped = Math.max(0, Math.min(flat.length - 1, target));
    for (let i = clamped; i >= 0 && i < flat.length; i += dir) {
      if (!flat[i]?.disabled) return i;
    }
    for (let i = clamped; i >= 0 && i < flat.length; i -= dir) {
      if (!flat[i]?.disabled) return i;
    }
    return active;
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (flat.length === 0) return;
    if (e.key === "ArrowDown") {
      viaKey.current = true;
      setActive((a) => stepTo(a + 1, 1));
    } else if (e.key === "ArrowUp") {
      viaKey.current = true;
      setActive((a) => stepTo(a - 1, -1));
    } else if (e.key === "PageDown") {
      viaKey.current = true;
      setActive((a) => stepTo(a + 10, 1));
    } else if (e.key === "PageUp") {
      viaKey.current = true;
      setActive((a) => stepTo(a - 10, -1));
    } else if (e.key === "Enter") pick(flat[active]);
    else return;
    e.preventDefault();
  };

  let index = -1;
  return (
    <RPopover.Root open={open} onOpenChange={setOpen}>
      <RPopover.Anchor virtualRef={triggerRef} />
      <RPopover.Portal>
        <RPopover.Content
          className="ac-menu ac-tz__menu"
          align={align}
          sideOffset={4}
          collisionPadding={EDGE_ROOM}
          onInteractOutside={(e) => {
            if (e.target instanceof Node && triggerRef.current?.contains(e.target)) {
              e.preventDefault();
              return;
            }
            interactedOutside.current = true;
          }}
          onCloseAutoFocus={(e) => {
            onCloseAutoFocus?.(e);
            if (!e.defaultPrevented && !interactedOutside.current) {
              e.preventDefault();
              triggerRef.current?.focus();
            }
            interactedOutside.current = false;
          }}
        >
          <div className="ac-tz__searchrow">
            <SearchField
              size="sm"
              role="combobox"
              aria-label={labels.search}
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={flat.length ? optionId(active) : undefined}
              placeholder={labels.searchPlaceholder}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKey}
            />
          </div>
          <div className="ac-tz__list" role="listbox" id={listId} aria-label={labels.list}>
            {!flat.some((o) => !o.action) && <p className="ac-tz__empty">{labels.noResults}</p>}
            {groups.map(([group, list], g) => {
              const rows = list.map((o) => {
                index += 1;
                const i = index;
                const row = (
                  // biome-ignore lint/a11y/useFocusableInteractive: options are reached through aria-activedescendant
                  // biome-ignore lint/a11y/useKeyWithClickEvents: the search field handles the keys
                  <div
                    key={o.value}
                    id={optionId(i)}
                    role="option"
                    aria-selected={o.value === value}
                    aria-disabled={o.disabled || undefined}
                    data-active={i === active || undefined}
                    className={cx("ac-tz__option", !renderOption && "ac-search__option")}
                    onPointerMove={() => setActive(i)}
                    onClick={() => pick(o)}
                  >
                    {renderOption ? renderOption(o) : defaultRow(o)}
                    <span className="ac-tz__check" aria-hidden="true">
                      {o.value === value && (
                        <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">
                          <path d="m5.5 10.5 3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" />
                        </svg>
                      )}
                    </span>
                  </div>
                );
                // As in `Select`: a line before the first of the rows that do something rather than choose.
                if (!o.action || i === 0 || flat[i - 1]?.action) return row;
                return [<div key={`${o.value}-sep`} className="ac-menu__separator" aria-hidden="true" />, row];
              });
              return group ? (
                // biome-ignore lint/a11y/useSemanticElements: a listbox group
                <div key={group} role="group" aria-label={groupLabel(group)}>
                  <div className="ac-menu__heading" aria-hidden="true">
                    {groupLabel(group)}
                  </div>
                  {rows}
                </div>
              ) : (
                // biome-ignore lint/suspicious/noArrayIndexKey: ungrouped runs have nothing else to tell them apart
                <div key={`~${g}`}>{rows}</div>
              );
            })}
          </div>
        </RPopover.Content>
      </RPopover.Portal>
    </RPopover.Root>
  );
}

/**
 * One choice from a long list: our trigger, then a glass dropdown with a search over the options, in their groups,
 * the chosen one checked. Combobox semantics, arrows / Home / End / Page keys / Enter / Esc, `aria-activedescendant`.
 * A disabled option shows, but can't be picked.
 */
export function SearchSelect<V extends string = string, O extends SelectOption<V> = SelectOption<V>>({
  value,
  onValueChange,
  options,
  labels,
  groupLabel = (group) => group,
  matches = defaultMatches,
  renderOption,
  renderValue,
  placeholder,
  id,
  disabled,
  className,
  size = "md",
  align = "start",
  onCloseAutoFocus,
  ...rest
}: SearchSelectProps<V, O>) {
  const wiring = useFieldControl({ id });
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [everOpened, setEverOpened] = useState(false);
  const chosen = Array.isArray(options) ? options.find((o) => o.value === value) : undefined;
  const openMenu = () => {
    if (disabled || triggerRef.current?.matches(":disabled")) return;
    if (!everOpened) setEverOpened(true);
    setOpen(true);
  };
  const toggleMenu = () => {
    if (disabled || triggerRef.current?.matches(":disabled")) return;
    if (open) setOpen(false);
    else openMenu();
  };

  return (
    <div className={cx("ac-select", size === "sm" && "ac-select--sm", className)}>
      <button
        ref={triggerRef}
        type="button"
        className="ac-select__trigger"
        id={wiring.id}
        disabled={disabled}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        data-state={open ? "open" : "closed"}
        aria-label={rest["aria-label"]}
        aria-describedby={[wiring["aria-describedby"], rest["aria-describedby"]].filter(Boolean).join(" ") || undefined}
        aria-invalid={wiring["aria-invalid"]}
        data-placeholder={value === undefined || (Array.isArray(options) && !chosen) ? "" : undefined}
        onClick={toggleMenu}
        onKeyDown={(e) => {
          // The keys that open `Select`'s list open this one too.
          if (open || !["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key)) return;
          e.preventDefault();
          openMenu();
        }}
      >
        <span className="ac-select__value">
          {renderValue ? (
            renderValue(chosen)
          ) : chosen ? (
            <span>
              <ChosenValue option={chosen} />
            </span>
          ) : (
            placeholder && <span className="ac-select__text">{placeholder}</span>
          )}
        </span>
        <svg className="ac-select__chev" viewBox="0 0 20 20" aria-hidden="true">
          <path d="m6 8 4 4 4-4" />
        </svg>
      </button>
      {everOpened && (
        <SearchSelectPopover
          open={open}
          setOpen={setOpen}
          triggerRef={triggerRef}
          listId={listId}
          value={value}
          onValueChange={onValueChange}
          options={options}
          labels={labels}
          groupLabel={groupLabel}
          matches={matches}
          renderOption={renderOption}
          align={align}
          onCloseAutoFocus={onCloseAutoFocus}
        />
      )}
    </div>
  );
}
