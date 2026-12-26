import { Dialog as RDialog } from "radix-ui";
import { memo, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cx } from "../cx";
import { DougSeek } from "./DougScenes";
import { Kbd } from "./Kbd";

export interface PaletteItem {
  key: string;
  /** "Ir para", "Pedir a um agente". Consecutive items share the heading. */
  group: string;
  label: string;
  /** "canal", "agente · PM", "configurações". */
  sub?: string;
  /** A small leading mark (an avatar, an icon). */
  mark?: ReactNode;
  /** Extra words to match ("settings", the handle). */
  keywords?: string;
  /** Shown only for a typed query (an agent's tabs, a setting's options): the open palette stays short. */
  searchOnly?: boolean;
  onSelect: () => void;
}

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

interface IndexedPaletteItem {
  item: PaletteItem;
  hay: string;
}

const indexedCache = new WeakMap<readonly PaletteItem[], IndexedPaletteItem[]>();
const EMPTY_INDEXED: IndexedPaletteItem[] = [];
const EMPTY_ITEMS: PaletteItem[] = [];
const MAX_RENDERED = 80;

function getIndexed(items: readonly PaletteItem[]): IndexedPaletteItem[] {
  let cached = indexedCache.get(items);
  if (!cached) {
    cached = items.map((item) => ({
      item,
      hay: fold(`${item.label} ${item.sub ?? ""} ${item.keywords ?? ""}`),
    }));
    indexedCache.set(items, cached);
  }
  return cached;
}

function filterIndexed(
  items: readonly PaletteItem[],
  indexed: readonly IndexedPaletteItem[],
  query: string,
  limit = Number.POSITIVE_INFINITY,
): PaletteItem[] {
  if (limit <= 0) return [];
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    if (!Number.isFinite(limit)) return items.filter((i) => !i.searchOnly);
    const out: PaletteItem[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as PaletteItem;
      if (!item.searchOnly) {
        out.push(item);
        if (out.length >= limit) break;
      }
    }
    return out;
  }
  const out: PaletteItem[] = [];
  for (let i = 0; i < indexed.length; i++) {
    const entry = indexed[i] as IndexedPaletteItem;
    let ok = true;
    for (let w = 0; w < words.length; w++) {
      if (!entry.hay.includes(words[w] as string)) {
        ok = false;
        break;
      }
    }
    if (ok) {
      out.push(entry.item);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/**
 * Items whose label, sub or keywords contain every word of the query (accents and case ignored).
 * With no query, everything but the `searchOnly` ones.
 */
export function filterPalette(items: PaletteItem[], query: string): PaletteItem[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return items.filter((i) => !i.searchOnly);
  return filterIndexed(items, getIndexed(items), query);
}

const OptionRow = memo(function OptionRow({
  id,
  index,
  item,
  heading,
  active,
  onHover,
  onChoose,
}: {
  id: string;
  index: number;
  item: PaletteItem;
  heading: boolean;
  active: boolean;
  onHover: (index: number) => void;
  onChoose: (item: PaletteItem) => void;
}) {
  return (
    <div role="presentation">
      {heading && (
        <div className="ac-menu__heading" role="presentation">
          {item.group}
        </div>
      )}
      <div
        id={id}
        role="option"
        tabIndex={-1}
        aria-selected={active}
        data-active={active || undefined}
        className={cx("ac-menu__item", "ac-palette__item")}
        onPointerMove={() => onHover(index)}
        onClick={() => onChoose(item)}
        onKeyDown={() => {}}
      >
        <span className="ac-menu__leading ac-palette__mark">{item.mark}</span>
        <span className="ac-palette__label">{item.label}</span>
        {item.sub && <span className="ac-palette__sub">{item.sub}</span>}
        {active && <Kbd className="ac-palette__enter">↵</Kbd>}
      </div>
    </div>
  );
});

/**
 * ⌘K: go anywhere or ask an agent. Glass over the app; type to filter,
 * arrows to move, Enter to go, Esc to close. `extra(q)` adds items built from
 * the query ("Pedir à Ada: …"), after the filtered ones.
 */
export function CommandPalette({
  open,
  onOpenChange,
  items,
  extra,
  label,
  placeholder,
  listLabel,
  emptyText,
  closeHint = "esc",
  maxRendered = MAX_RENDERED,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: PaletteItem[];
  extra?: (query: string) => PaletteItem[];
  label: string;
  placeholder: string;
  listLabel: string;
  emptyText: (query: string) => ReactNode;
  closeHint?: string;
  maxRendered?: number;
}) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  // The Doug in the field looks at what is typed, or at the row chosen with the arrows (docs/adr/doug-0060-animations.md).
  const [arrows, setArrows] = useState(false);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const viaKey = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  useLayoutEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  }, [onOpenChange]);
  useEffect(() => {
    if (open) {
      setQ("");
      setActive(0);
      setArrows(false);
      viaKey.current = false;
    }
  }, [open]);
  const indexed = useMemo(() => (open ? getIndexed(items) : EMPTY_INDEXED), [open, items]);
  const shown = useMemo(() => {
    if (!open) return EMPTY_ITEMS;
    const extraItems = extra ? extra(q) : EMPTY_ITEMS;
    const limit = Math.max(0, maxRendered - extraItems.length);
    const matched = filterIndexed(items, indexed, q, limit);
    return extraItems.length > 0 ? [...matched, ...extraItems] : matched;
  }, [open, items, indexed, extra, q, maxRendered]);
  const current = Math.min(active, Math.max(0, shown.length - 1));
  const onHover = useCallback((i: number) => setActive(i), []);
  const choose = useCallback((item: PaletteItem | undefined) => {
    if (!item) return;
    onOpenChangeRef.current(false);
    item.onSelect();
  }, []);
  const optionId = (i: number) => `${listId}-${i}`;
  useEffect(() => {
    if (!open || !viaKey.current) return;
    viaKey.current = false;
    document.getElementById(`${listId}-${current}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, current, listId]);
  return (
    <RDialog.Root open={open} onOpenChange={onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="ac-palette__scrim" />
        <RDialog.Content
          className="ac-palette ac-glass"
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            input.current?.focus();
          }}
        >
          <RDialog.Title className="ac-visually-hidden">{label}</RDialog.Title>
          <div className="ac-palette__q">
            <DougSeek
              typing={q ? Math.min(1, q.length / 28) : null}
              choosing={arrows && shown.length > 1 ? current / (shown.length - 1) : arrows ? 0 : null}
            />
            <input
              ref={input}
              role="combobox"
              aria-label={label}
              aria-expanded={shown.length > 0}
              aria-controls={listId}
              aria-activedescendant={shown.length > 0 ? optionId(current) : undefined}
              aria-autocomplete="list"
              placeholder={placeholder}
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setActive(0);
                setArrows(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  if (shown.length === 0) return;
                  const step = e.key === "ArrowDown" ? 1 : -1;
                  viaKey.current = true;
                  setActive((current + step + shown.length) % shown.length);
                  setArrows(true);
                } else if (e.key === "Home" || e.key === "End") {
                  if (shown.length === 0) return;
                  e.preventDefault();
                  viaKey.current = true;
                  setActive(e.key === "Home" ? 0 : shown.length - 1);
                  setArrows(true);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  choose(shown[current]);
                }
              }}
            />
            <Kbd>{closeHint}</Kbd>
          </div>
          <div className="ac-palette__list" role="listbox" id={listId} aria-label={listLabel}>
            {shown.length === 0 ? (
              <p className="ac-palette__empty">{emptyText(q)}</p>
            ) : (
              shown.map((item, i) => (
                <OptionRow
                  key={item.key}
                  id={optionId(i)}
                  index={i}
                  item={item}
                  heading={item.group !== shown[i - 1]?.group}
                  active={i === current}
                  onHover={onHover}
                  onChoose={choose}
                />
              ))
            )}
          </div>
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}
