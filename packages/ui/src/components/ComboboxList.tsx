import { memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { cx } from "../cx";
import { Icon } from "../icons/Icon";
import { useLocked } from "./Field";
import type { SelectOption } from "./Select";

/** The portalled menu sits outside the fieldset. Locking closes it even if the lock is temporary. */
export function useListOpen(disabled = false) {
  const locked = useLocked();
  const off = disabled || locked;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (off) setOpen(false);
  }, [off]);
  return { open: open && !off, setOpen, off };
}

/** Keep repeated groups separate. Each offset is in the filtered list used by the keyboard. */
export function optionGroups<O extends { group?: string }>(options: readonly O[]) {
  // An option disappearing from a group must not remount the other rows in that group.
  const counts = new Map<string | undefined, number>();
  const groups: { key: string; group?: string; start: number; items: O[] }[] = [];
  for (const [start, option] of options.entries()) {
    const last = groups.at(-1);
    if (last && last.group === option.group) last.items.push(option);
    else {
      const group = option.group;
      const run = counts.get(group) ?? 0;
      counts.set(group, run + 1);
      groups.push({ key: JSON.stringify([group, run]), group, start, items: [option] });
    }
  }
  return groups;
}

export function separatesAction(options: readonly { action?: boolean }[], index: number) {
  return index > 0 && !!options[index]?.action && !options[index - 1]?.action;
}

const OptionLabel = memo(function OptionLabel({ item: o }: { item: SelectOption }) {
  return (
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
});

/** Mount inside the popover so closed fields never build invisible headings or rows. */
export function ComboboxList<O extends SelectOption & { picked?: boolean; goes?: boolean }>({
  rows,
  id,
  label,
  active,
  onActive,
  onPick,
  groupLabel,
  renderOption,
  value,
  multiple,
  empty,
}: {
  rows: readonly O[];
  id: string;
  label?: string;
  active: number;
  onActive: (index: number) => void;
  onPick: (o: O) => void;
  groupLabel: (group: string) => string;
  renderOption?: (o: O) => ReactNode;
  value?: string;
  multiple?: boolean;
  empty: () => ReactNode;
}) {
  const groups = useMemo(() => optionGroups(rows), [rows]);
  return (
    <div className="ac-tz__list" role="listbox" id={id} aria-label={label} aria-multiselectable={multiple}>
      {(multiple ? rows.length === 0 : !rows.some((o) => !o.action)) && <p className="ac-tz__empty">{empty()}</p>}
      {groups.map(({ key, group, items, start }) => {
        const heading = group && groupLabel(group);
        return (
          <div key={key} {...(group && { role: "group", "aria-label": heading })}>
            {group && (
              <div className="ac-menu__heading" aria-hidden="true">
                {heading}
              </div>
            )}
            {items.map((o, offset) => {
              const i = start + offset;
              const selected = multiple ? o.picked === true : o.value === value;
              const row = (
                // biome-ignore lint/a11y/useFocusableInteractive: the input holds focus and names the active option
                // biome-ignore lint/a11y/useKeyWithClickEvents: the input handles keyboard selection
                <div
                  key={o.value}
                  id={`${id}-o${i}`}
                  role="option"
                  aria-selected={selected}
                  aria-disabled={o.disabled || undefined}
                  data-active={i === active || undefined}
                  className={cx("ac-tz__option", !renderOption && "ac-search__option")}
                  onPointerMove={() => onActive(i)}
                  onClick={() => onPick(o)}
                >
                  {renderOption ? renderOption(o) : <OptionLabel item={o} />}
                  <span className="ac-tz__check" aria-hidden="true">
                    {multiple && o.goes ? (
                      <Icon name="chevronRight" size={16} />
                    ) : (
                      selected && (
                        <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true">
                          <path d="m5.5 10.5 3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" />
                        </svg>
                      )
                    )}
                  </span>
                </div>
              );
              if (multiple || !separatesAction(rows, i)) return row;
              return [<div key={`${o.value}-sep`} className="ac-menu__separator" aria-hidden="true" />, row];
            })}
          </div>
        );
      })}
    </div>
  );
}
