import { Popover as RPopover } from "radix-ui";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { cx } from "../cx";
import { composes } from "../device";
import { EDGE_ROOM } from "../floating";
import { wordMatcher } from "../search";
import { ComboboxList, useListOpen } from "./ComboboxList";
import { useFieldControl } from "./Field";
import { Token, type TokenProps } from "./Token";

/** A token in the field: what `Token` shows, by its key. */
export interface ChipFieldToken extends Omit<TokenProps, "children" | "onRemove" | "size"> {
  key: string;
  label: ReactNode;
}

/** A row of the field's list. */
export interface ChipFieldOption {
  value: string;
  label: string;
  leading?: ReactNode;
  description?: ReactNode;
  /** Consecutive rows with the same group get its heading. */
  group?: string;
  /** Shown, never picked (it says why in its description). */
  disabled?: boolean;
  /** In the field already: its check shows, and choosing it again takes it out. */
  picked?: boolean;
  /** Not picked here: choosing it goes somewhere else (`onPick` decides where), a chevron says so. */
  goes?: boolean;
  /** More words a search finds it by (its description's, as plain text). */
  words?: string;
}

export interface ChipFieldProps {
  /** The input's id; inside a `Field`, the field's. */
  id?: string;
  tokens: readonly ChipFieldToken[];
  /** A token's ✕, or Backspace in an empty input (the last one that isn't fixed). */
  onRemove: (key: string) => void;
  placeholder: string;
  /** Once there are tokens ("Mais e-mails…"). */
  morePlaceholder?: string;
  /** What's typed and not a token yet, for a screen that counts it. Uncontrolled without it. */
  draft?: string;
  onDraftChange?: (draft: string) => void;
  /**
   * Typed words become tokens: Enter, a comma, a semicolon, Tab or leaving the input hands them over, and a pasted
   * list goes at once. Without it, typing searches `options`.
   */
  onCommit?: (text: string) => void;
  /** The list under the field, filtered by what's typed: Enter, Tab or a click picks the row in focus. */
  options?: readonly ChipFieldOption[];
  onPick?: (option: ChipFieldOption) => void;
  /** The list's accessible name. */
  listLabel?: string;
  /** What the list says when nothing matches what's typed. */
  empty?: (query: string) => ReactNode;
  /** A group's heading; default: the group as given. */
  groupLabel?: (group: string) => string;
  /** Enter with nothing typed and no list open. */
  onEnterEmpty?: () => void;
  /** The list opened or closed: what it shows may load only once it's wanted. */
  onOpenChange?: (open: boolean) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  inputMode?: "email" | "text";
  disabled?: boolean;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  className?: string;
}

/** What a paste must hold to become tokens at once: more than one word, or an address with its name. */
const LIST = /[\s,;<]/;

/**
 * Tokens in a field-like box, an input after the last one (the invite dialog's Para, Canais and Agentes). It grows
 * with its tokens and never scrolls inside. Typed text becomes tokens (`onCommit`), or searches a list that floats
 * under the field at its width (`options`), so nothing below moves. Backspace in an empty input takes the last
 * removable token back. Combobox semantics: arrows move through the list, Enter or Tab picks, Esc closes it, the focus
 * staying in the input.
 */
export function ChipField({
  id,
  tokens,
  onRemove,
  placeholder,
  morePlaceholder,
  draft: given,
  onDraftChange,
  onCommit,
  options,
  onPick,
  listLabel,
  empty,
  groupLabel = (group) => group,
  onEnterEmpty,
  onOpenChange,
  inputRef,
  inputMode = "text",
  disabled = false,
  className,
  ...rest
}: ChipFieldProps) {
  const wiring = useFieldControl({
    id,
    "aria-describedby": rest["aria-describedby"],
    "aria-invalid": rest["aria-invalid"],
  });
  const listId = useId();
  const { open, setOpen, off } = useListOpen(disabled);
  const [own, setOwn] = useState("");
  const draft = given ?? own;
  const setDraft = (value: string) => {
    setOwn(value);
    onDraftChange?.(value);
  };
  const ownInput = useRef<HTMLInputElement>(null);
  const input = inputRef ?? ownInput;
  const box = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(0);
  const listed = options !== undefined;
  const shown = listed && open;
  const query = onCommit ? "" : draft.trim();
  const rows = useMemo(() => {
    if (!options || !query) return options ?? [];
    const match = wordMatcher(query);
    return options.filter((o) => match(`${o.label} ${o.words ?? ""} ${o.group ?? ""}`));
  }, [options, query]);
  const current = Math.min(active, rows.length - 1);
  const optionId = (i: number) => `${listId}-o${i}`;

  // Typing goes back to the first match; the row in focus stays in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the query changes
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    if (shown && current >= 0) document.getElementById(optionId(current))?.scrollIntoView?.({ block: "nearest" });
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: told when it changes, not when the callback does
  useEffect(() => {
    onOpenChange?.(shown);
  }, [shown]);

  const commit = (text: string) => {
    if (text.trim()) onCommit?.(text);
    setDraft("");
  };
  const choose = (o: ChipFieldOption | undefined) => {
    if (off || !o || o.disabled) return;
    onPick?.(o);
    if (o.goes) setOpen(false);
    else setDraft("");
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (off || composes(e.nativeEvent)) return;
    const last = rows.length - 1;
    if (listed && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      if (!shown) return setOpen(true);
      if (last >= 0) setActive(e.key === "ArrowDown" ? Math.min(last, current + 1) : Math.max(0, current - 1));
    } else if (e.key === "Enter") {
      if (shown && rows[current]) {
        e.preventDefault();
        choose(rows[current]);
      } else if (onCommit && draft.trim()) {
        e.preventDefault();
        commit(draft);
      } else if (!draft.trim() && onEnterEmpty) {
        e.preventDefault();
        onEnterEmpty();
      }
    } else if (onCommit && (e.key === "," || e.key === ";")) {
      e.preventDefault();
      commit(draft);
    } else if (e.key === "Tab" && draft.trim()) {
      // The focus still moves on: what was typed goes in on the way.
      if (onCommit) commit(draft);
      else if (shown) choose(rows[current]);
    } else if (e.key === "Backspace" && !draft) {
      const removable = [...tokens].reverse().find((t) => !t.fixed);
      if (removable) onRemove(removable.key);
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    if (!onCommit) return;
    const text = e.clipboardData.getData("text");
    if (!LIST.test(text.trim())) return;
    e.preventDefault();
    commit(`${draft} ${text}`);
  };

  return (
    <RPopover.Root open={shown} onOpenChange={(o) => !o && setOpen(false)}>
      <RPopover.Anchor asChild>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: the box's empty room focuses its input */}
        {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: `role="group"` is set beside the label, below */}
        <div
          ref={box}
          className={cx("ac-chipfield", className)}
          data-focus={focused || undefined}
          // In a `Field group`, the label names the field itself (the tokens and the box are one group).
          role={wiring.labelledBy ? "group" : undefined}
          aria-labelledby={wiring.labelledBy}
          aria-invalid={wiring["aria-invalid"]}
          aria-disabled={off || undefined}
          onMouseDown={(e) => {
            if (off || (e.target instanceof Element && e.target.closest("button"))) return;
            if (e.target !== input.current) e.preventDefault();
            input.current?.focus();
            if (listed) setOpen(true);
          }}
        >
          {tokens.map(({ key, label, ...token }) => (
            <Token key={key} {...token} onRemove={() => onRemove(key)}>
              {label}
            </Token>
          ))}
          <input
            ref={input}
            id={wiring.id}
            className="ac-chipfield__input"
            type="text"
            inputMode={inputMode}
            autoComplete="off"
            spellCheck={false}
            disabled={off}
            value={draft}
            placeholder={tokens.length && morePlaceholder ? morePlaceholder : placeholder}
            aria-describedby={wiring["aria-describedby"]}
            aria-invalid={wiring["aria-invalid"]}
            {...(listed
              ? {
                  role: "combobox",
                  "aria-expanded": shown,
                  "aria-controls": listId,
                  "aria-autocomplete": "list" as const,
                  "aria-activedescendant": shown && rows.length ? optionId(current) : undefined,
                }
              : {})}
            onChange={(e) => {
              setDraft(e.target.value);
              if (listed) setOpen(true);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false);
              setOpen(false);
              if (onCommit) commit(draft);
            }}
          />
        </div>
      </RPopover.Anchor>
      {listed && (
        <RPopover.Portal>
          <RPopover.Content
            className="ac-menu ac-tz__menu ac-chipfield__menu"
            align="start"
            sideOffset={4}
            collisionPadding={EDGE_ROOM}
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
            onPointerDownOutside={(e) => {
              if (e.target instanceof Node && box.current?.contains(e.target)) e.preventDefault();
            }}
            onFocusOutside={(e) => {
              if (e.target instanceof Node && box.current?.contains(e.target)) e.preventDefault();
            }}
            // The focus stays in the input: a press on a row picks it without taking it.
            onMouseDown={(e) => e.preventDefault()}
          >
            <ComboboxList
              rows={rows}
              id={listId}
              label={listLabel}
              active={current}
              onActive={setActive}
              onPick={choose}
              groupLabel={groupLabel}
              multiple
              empty={() => empty?.(query)}
            />
          </RPopover.Content>
        </RPopover.Portal>
      )}
    </RPopover.Root>
  );
}
