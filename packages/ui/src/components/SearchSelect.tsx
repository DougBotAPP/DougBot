import { Popover as RPopover } from "radix-ui";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { cx } from "../cx";
import { composes } from "../device";
import { EDGE_ROOM } from "../floating";
import { wordMatcher } from "../search";
import { ComboboxList, useListOpen } from "./ComboboxList";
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
  matches,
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
  const { open, setOpen, off } = useListOpen(disabled);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const viaKey = useRef(false);
  const all = useMemo(() => (Array.isArray(options) ? options : open ? options() : []), [options, open]);
  const flat = useMemo(() => {
    if (!query.trim()) return all;
    if (matches) return all.filter((o) => o.action || matches(o, query));
    const match = wordMatcher(query);
    return all.filter((o) => o.action || match(`${o.label} ${o.value} ${o.group ?? ""}`));
  }, [all, query, matches]);
  const current = Math.min(active, flat.length - 1);
  const optionId = (i: number) => `${listId}-o${i}`;
  const chosen = Array.isArray(options) ? options.find((o) => o.value === value) : undefined;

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
    document.getElementById(`${listId}-o${current}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, current, listId]);

  const pick = (o: O | undefined) => {
    if (off || !o || o.disabled) return;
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
    return current;
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (flat.length === 0 || composes(e.nativeEvent)) return;
    if (e.key === "Enter") pick(flat[current]);
    else {
      const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }[e.key];
      if (typeof step !== "number") return;
      viaKey.current = true;
      setActive(stepTo(current + step, step > 0 ? 1 : -1));
    }
    e.preventDefault();
  };

  return (
    <div className={cx("ac-select", size === "sm" && "ac-select--sm", className)}>
      <RPopover.Root open={open} onOpenChange={setOpen}>
        <RPopover.Trigger asChild disabled={off}>
          <button
            type="button"
            className="ac-select__trigger"
            id={wiring.id}
            role="combobox"
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-controls={open ? listId : undefined}
            aria-label={rest["aria-label"]}
            aria-describedby={
              [wiring["aria-describedby"], rest["aria-describedby"]].filter(Boolean).join(" ") || undefined
            }
            aria-invalid={wiring["aria-invalid"]}
            data-placeholder={value === undefined || (Array.isArray(options) && !chosen) ? "" : undefined}
            onKeyDown={(e) => {
              // The keys that open `Select`'s list open this one too.
              if (off || open || composes(e.nativeEvent) || !["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key))
                return;
              e.preventDefault();
              setOpen(true);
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
        </RPopover.Trigger>
        <RPopover.Portal>
          <RPopover.Content
            className="ac-menu ac-tz__menu"
            align={align}
            sideOffset={4}
            collisionPadding={EDGE_ROOM}
            onCloseAutoFocus={onCloseAutoFocus}
          >
            <div className="ac-tz__searchrow">
              <SearchField
                size="sm"
                role="combobox"
                aria-label={labels.search}
                aria-expanded="true"
                aria-controls={listId}
                aria-autocomplete="list"
                aria-activedescendant={flat.length ? optionId(current) : undefined}
                placeholder={labels.searchPlaceholder}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActive(0);
                }}
                onKeyDown={onKey}
              />
            </div>
            <ComboboxList
              rows={flat}
              id={listId}
              label={labels.list}
              active={current}
              onActive={setActive}
              onPick={pick}
              groupLabel={groupLabel}
              renderOption={renderOption}
              value={value}
              empty={() => labels.noResults}
            />
          </RPopover.Content>
        </RPopover.Portal>
      </RPopover.Root>
    </div>
  );
}
