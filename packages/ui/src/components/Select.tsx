import { Select as RSelect } from "radix-ui";
import { Fragment, type ReactNode, type RefObject, useContext, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cx } from "../cx";
import { movesByKeys, trackInput } from "../device";
import { EDGE_ROOM } from "../floating";
import { Icon } from "../icons/Icon";
import { useFieldControl } from "./Field";
import { SearchSelect } from "./SearchSelect";
import { SelectSearchContext } from "./SelectSearchContext";

export interface SelectOption<V extends string = string> {
  value: V;
  label: string;
  description?: ReactNode;
  disabled?: boolean;
  /** Consecutive options with the same group get a heading (e.g. the model provider). */
  group?: string;
  /** Something before the label in the list (a person's avatar, an icon). */
  leading?: ReactNode;
  /**
   * A note behind an ⓘ at the option's end (plain sentences): shown while the pointer rests on the ⓘ, on a tap or
   * click on it (which never picks the option), and while the keys rest on the option; always its description.
   */
  hint?: string;
  /** A row that does something rather than a choice ("Nova categoria…"): a line sets the first one apart. */
  action?: boolean;
}

export interface SelectProps<V extends string = string> {
  value: V | undefined;
  onValueChange: (value: V) => void;
  options: SelectOption<V>[];
  /** Taken from the surrounding `Field` when omitted. */
  id?: string;
  "aria-label"?: string;
  /** What the choice means, outside a `Field` (a strip's control: its meaning lives in its tip). */
  "aria-describedby"?: string;
  placeholder?: string;
  size?: "md" | "sm";
  disabled?: boolean;
  className?: string;
  /** Accessible name of the listbox; defaults to `aria-label`. */
  listLabel?: string;
  /** What the trigger shows for the chosen option (default: its `leading`, smaller, then its label). */
  renderValue?: (option: SelectOption<V>) => ReactNode;
  /**
   * The trigger's edge a list wider than the trigger lines up with: `end` for a select that ends its row, so the
   * list keeps the row's edge.
   */
  align?: "start" | "end";
  /** The list closed and focus goes back to the trigger (`preventDefault()` keeps it where it is). */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * What Radix gets for an option whose value is "" ("Ninguém"): Radix reads "" as nothing chosen and shows the
 * placeholder, so the trigger of a select set to that option would show an empty box.
 */
const EMPTY_VALUE = "\u0000";
const toRadix = (v: string) => (v === "" ? EMPTY_VALUE : v);

/** The options, a line before the first of a run of action rows that follows choices. */
function renderItems<V extends string>(items: SelectOption<V>[], all: typeof items, offset: number) {
  return items.map((o, i) => {
    const item = <SelectItem key={o.value || EMPTY_VALUE} option={o} />;
    const before = all[offset + i - 1];
    if (!o.action || !before || before.action) return item;
    return [<RSelect.Separator key={`${o.value}-sep`} className="ac-menu__separator" />, item];
  });
}

function SelectItem<V extends string>({ option: o }: { option: SelectOption<V> }) {
  const hintId = `hint${useId().replace(/[^\w-]/g, "")}`;
  const mark = useRef<HTMLSpanElement>(null);
  // Where the ⓘ is while its note shows: the list scrolls and clips, so the note is drawn over the page, above it.
  const [at, setAt] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (o.hint) trackInput();
  }, [o.hint]);
  const show = () => setAt(mark.current?.getBoundingClientRect() ?? null);
  const hide = () => setAt(null);
  const keep = (e: { stopPropagation: () => void }) => e.stopPropagation();
  return (
    // The chosen option shows by its background and a check at its end, whose room every row keeps: names line up.
    <RSelect.Item
      value={toRadix(o.value)}
      disabled={o.disabled}
      className="ac-menu__item"
      {...(o.hint
        ? {
            "aria-describedby": hintId,
            onFocus: () => (movesByKeys() ? show() : undefined),
            onBlur: hide,
          }
        : {})}
    >
      {o.leading && (
        <span className="ac-menu__leading" aria-hidden="true">
          {o.leading}
        </span>
      )}
      <span className="ac-menu__label">
        <RSelect.ItemText>{o.label}</RSelect.ItemText>
        {o.description && <span className="ac-menu__desc">{o.description}</span>}
      </span>
      {o.hint && (
        <span
          ref={mark}
          className="ac-hint ac-menu__hint"
          aria-hidden="true"
          data-state={at ? "open" : "closed"}
          onPointerEnter={show}
          onPointerLeave={hide}
          onPointerDown={keep}
          onPointerUp={keep}
          // Only shows: a mouse enters before it clicks, so a toggle would hide what the hover just showed.
          onClick={(e) => {
            keep(e);
            show();
          }}
        >
          <Icon name="info" size={14} />
          <span id={hintId} hidden>
            {o.hint}
          </span>
        </span>
      )}
      <svg className="ac-menu__check" viewBox="0 0 20 20" aria-hidden="true">
        <path d="m5.5 10.5 3 3 6-7" />
      </svg>
      {at &&
        createPortal(
          <span
            className="ac-hint__bubble ac-glass ac-menu__tip"
            aria-hidden="true"
            style={{ right: window.innerWidth - at.right - 4, top: at.top - 6 }}
          >
            {o.hint}
          </span>,
          document.body,
        )}
    </RSelect.Item>
  );
}

/** The chosen option in a trigger: a person's face or a maker's logo before the name, as in the list. */
export function ChosenValue<V extends string>({ option }: { option: SelectOption<V> }) {
  return (
    <>
      {option.leading && (
        <span className="ac-select__lead" aria-hidden="true">
          {option.leading}
        </span>
      )}
      <span className="ac-select__text">{option.label}</span>
    </>
  );
}

/** Runs of consecutive options by `group` (ungrouped ones keep their place). */
function groupOptions<V extends string>(options: SelectOption<V>[]) {
  const out: [string | undefined, SelectOption<V>[]][] = [];
  for (const o of options) {
    const last = out[out.length - 1];
    if (last && last[0] === o.group) last[1].push(o);
    else out.push([o.group, [o]]);
  }
  return out;
}

/** From this many options on, a list is searched rather than read. */
export const SEARCH_FROM = 10;

/**
 * One choice from a list. Our own trigger and listbox, never the native `<select>`. A long one (`SEARCH_FROM`) opens
 * with a search over its options (`SearchSelect`) wherever the app gave the search its words (`SelectSearchContext`).
 */
export function Select<V extends string = string>(props: SelectProps<V>) {
  const words = useContext(SelectSearchContext);
  // An option's ⓘ rests on Radix's focus moving along the rows: those lists stay as they are.
  if (!words || props.options.length < SEARCH_FROM || props.options.some((o) => o.hint))
    return <ShortSelect {...props} />;
  const { listLabel, renderValue, placeholder, ...rest } = props;
  return (
    <SearchSelect<V>
      {...rest}
      labels={{ ...words(), list: listLabel ?? props["aria-label"] ?? "" }}
      placeholder={placeholder}
      renderValue={renderValue && ((o) => (o ? renderValue(o) : placeholder))}
    />
  );
}

function ShortSelectMenu<V extends string>({
  open,
  onOpenChange,
  value,
  chosen,
  onValueChange,
  options,
  disabled,
  align,
  listLabel,
  ariaLabel,
  contentId,
  triggerRef,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: V | undefined;
  chosen: SelectOption<V> | undefined;
  onValueChange: (value: V) => void;
  options: SelectOption<V>[];
  disabled?: boolean;
  align: "start" | "end";
  listLabel?: string;
  ariaLabel?: string;
  contentId: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  let offset = 0;
  return (
    <RSelect.Root
      open={open}
      onOpenChange={onOpenChange}
      // A value none of the options has (a list still loading, an option gone) is nothing chosen to Radix ("", its
      // placeholder): passed as it is, Radix shows that value with no item to draw it, an empty box.
      value={chosen ? toRadix(chosen.value) : value === undefined ? undefined : ""}
      onValueChange={(v) => onValueChange((v === EMPTY_VALUE ? "" : v) as V)}
      disabled={disabled}
    >
      {/* Hidden anchor matching the trigger's box so the trigger DOM node stays stable when Radix mounts lazily. */}
      <RSelect.Trigger
        asChild
        role="presentation"
        aria-hidden="true"
        aria-expanded={undefined}
        aria-controls={undefined}
        tabIndex={-1}
      >
        <span style={{ position: "absolute", inset: 0, pointerEvents: "none", opacity: 0 }} />
      </RSelect.Trigger>
      <RSelect.Portal>
        <RSelect.Content
          id={contentId}
          className="ac-menu ac-menu--select"
          position="popper"
          sideOffset={4}
          collisionPadding={EDGE_ROOM}
          align={align}
          aria-label={listLabel ?? ariaLabel}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event);
            if (!event.defaultPrevented) {
              event.preventDefault();
              triggerRef.current?.focus({ preventScroll: true });
            }
          }}
        >
          <RSelect.Viewport>
            {groupOptions(options).map(([group, items]) => {
              const start = offset;
              offset += items.length;
              return group ? (
                <RSelect.Group key={group}>
                  <RSelect.Label className="ac-menu__heading">{group}</RSelect.Label>
                  {renderItems(items, options, start)}
                </RSelect.Group>
              ) : (
                renderItems(items, options, start)
              );
            })}
          </RSelect.Viewport>
        </RSelect.Content>
      </RSelect.Portal>
    </RSelect.Root>
  );
}

/** A short list, on Radix Select for keyboard, focus and screen readers. */
function ShortSelect<V extends string = string>({
  value,
  onValueChange,
  options,
  id,
  placeholder,
  size = "md",
  disabled,
  className,
  listLabel,
  renderValue,
  align = "start",
  onCloseAutoFocus,
  ...rest
}: SelectProps<V>) {
  const wiring = useFieldControl({ id });
  const contentId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pointerTypeRef = useRef("");
  const [open, setOpen] = useState(false);
  const [everOpened, setEverOpened] = useState(false);
  const chosen = options.find((o) => o.value === value);
  const openMenu = () => {
    if (disabled || triggerRef.current?.matches(":disabled")) return;
    if (!everOpened) setEverOpened(true);
    setOpen(true);
  };
  return (
    <div className={cx("ac-select", size === "sm" && "ac-select--sm", className)}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-autocomplete="none"
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        dir="ltr"
        data-state={open ? "open" : "closed"}
        disabled={disabled}
        data-disabled={disabled ? "" : undefined}
        data-placeholder={!chosen ? "" : undefined}
        className="ac-select__trigger"
        id={wiring.id}
        aria-label={rest["aria-label"]}
        aria-describedby={[wiring["aria-describedby"], rest["aria-describedby"]].filter(Boolean).join(" ") || undefined}
        aria-invalid={wiring["aria-invalid"]}
        onPointerDown={(e) => {
          pointerTypeRef.current = e.pointerType;
          if (e.button === 0 && !e.ctrlKey && e.pointerType === "mouse") {
            e.preventDefault();
            openMenu();
          }
        }}
        onClick={(e) => {
          e.currentTarget.focus();
          if (pointerTypeRef.current !== "mouse") openMenu();
          pointerTypeRef.current = "";
        }}
        onKeyDown={(e) => {
          if (open || ![" ", "Enter", "ArrowUp", "ArrowDown"].includes(e.key)) return;
          e.preventDefault();
          openMenu();
        }}
      >
        <span className="ac-select__value">
          {/* In elements of ours, never bare text nor Radix's portal of the chosen item's text: a browser translating
              the page replaces text nodes, and React then fails removing them when the value or the page changes. */}
          <span style={{ pointerEvents: "none" }}>
            <Fragment key={chosen ? "value" : "placeholder"}>
              {chosen
                ? (renderValue?.(chosen) ?? <ChosenValue option={chosen} />)
                : placeholder && <span className="ac-select__text">{placeholder}</span>}
            </Fragment>
          </span>
        </span>
        <svg className="ac-select__chev" viewBox="0 0 20 20" aria-hidden="true">
          <path d="m6 8 4 4 4-4" />
        </svg>
      </button>
      {everOpened && (
        <ShortSelectMenu
          open={open}
          onOpenChange={setOpen}
          value={value}
          chosen={chosen}
          onValueChange={onValueChange}
          options={options}
          disabled={disabled}
          align={align}
          listLabel={listLabel}
          ariaLabel={rest["aria-label"]}
          contentId={contentId}
          triggerRef={triggerRef}
          onCloseAutoFocus={onCloseAutoFocus}
        />
      )}
    </div>
  );
}
