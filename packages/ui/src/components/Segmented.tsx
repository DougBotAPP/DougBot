import { type ReactNode, useLayoutEffect, useRef } from "react";
import { cx } from "../cx";
import { useStripScroll } from "../hooks/useStripScroll";
import { CountChip } from "./Chip";
import { useFieldControl } from "./Field";

interface SegmentedMeasure {
  read: () => { x: number; w: number; scrollLeft: number | null } | null;
  write: (next: { x: number; w: number; scrollLeft: number | null }) => void;
}

const segmentedByTarget = new WeakMap<Element, Set<SegmentedMeasure>>();
const allSegmented = new Set<SegmentedMeasure>();
let sharedSegmentedObserver: ResizeObserver | null = null;
let sharedSegmentedCtor: typeof ResizeObserver | null = null;

function flushSegmented(items: Iterable<SegmentedMeasure>) {
  // Batch all layout reads before DOM/style writes to avoid read-after-write thrash across large grids (e.g. ToolReview).
  const writes: Array<[SegmentedMeasure, { x: number; w: number; scrollLeft: number | null }]> = [];
  for (const item of items) {
    const next = item.read();
    if (next) writes.push([item, next]);
  }
  for (const [item, next] of writes) item.write(next);
}

function getSharedSegmentedObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  if (!sharedSegmentedObserver || sharedSegmentedCtor !== ResizeObserver) {
    sharedSegmentedCtor = ResizeObserver;
    sharedSegmentedObserver = new ResizeObserver((entries) => {
      if (!entries || entries.length === 0) {
        flushSegmented(allSegmented);
        return;
      }
      const dirty = new Set<SegmentedMeasure>();
      for (const entry of entries) {
        const set = segmentedByTarget.get(entry.target);
        if (!set) continue;
        for (const item of set) dirty.add(item);
      }
      if (dirty.size > 0) flushSegmented(dirty);
    });
  }
  return sharedSegmentedObserver;
}

export interface SegmentedOption<V extends string> {
  value: V;
  label: ReactNode;
  /** A small neutral count chip after the label (e.g. Missões 1); hidden when 0 or absent. */
  count?: number;
  /** A small mark before the label (a level's pixel swatch). */
  mark?: ReactNode;
  /** Hover text (e.g. what the option means). */
  title?: string;
  /** A quiet number after the label, no chip (filters: "Tudo 14"); shown as given, hidden when absent. */
  hint?: number | string;
  /** This one can't be chosen (the rest can): faded alone, so the chosen one still reads as chosen. */
  disabled?: boolean;
}

/**
 * A segmented control: one choice of a few, a raised pill slides (spring)
 * under the chosen one. Radio semantics (`radiogroup` / `radio`), arrows move.
 * A value no option has (several things that differ) shows no choice, and Tab
 * reaches the first option. Inside a `Field` (with `group`) it takes the field's full width and label.
 */
export function Segmented<V extends string>({
  value,
  onValueChange,
  options,
  label,
  size = "md",
  disabled = false,
  block = false,
  className,
}: {
  value: V;
  onValueChange: (value: V) => void;
  options: SegmentedOption<V>[];
  label: string;
  size?: "md" | "sm";
  /** Shown, not changed (a member reading an admin's setting, a setting this server can't use). */
  disabled?: boolean;
  /** Fills its row, outside a form's column too (beside a section's heading, in a side panel). */
  block?: boolean;
  className?: string;
}) {
  const field = useFieldControl({});
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  refs.current.length = options.length;
  const track = useRef<HTMLDivElement>(null);
  useStripScroll(track);
  const pill = useRef<HTMLSpanElement>(null);
  const chosen = options.findIndex((o) => o.value === value);
  const index = Math.max(0, chosen);
  // Counts, labels and fonts can move the selection even when its own size is unchanged.
  let keys = "";
  for (let i = 0; i < options.length; i++) {
    if (i > 0) keys += "\0";
    keys += options[i]?.value ?? "";
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: a replaced button needs its own observation
  useLayoutEffect(() => {
    const el = refs.current[chosen];
    const list = track.current;
    const plate = pill.current;
    if (!el || !list || !plate) return;
    const item: SegmentedMeasure = {
      read: () => {
        const x = el.offsetLeft;
        const w = el.offsetWidth;
        const left = list.scrollLeft;
        const right = left + list.clientWidth;
        const scrollLeft = x < left ? x : x + w > right ? left + x + w - right : null;
        return { x, w, scrollLeft };
      },
      write: ({ x, w, scrollLeft }) => {
        plate.style.setProperty("--x", `${x}px`);
        plate.style.setProperty("--w", `${w}px`);
        if (scrollLeft !== null) list.scrollLeft = scrollLeft;
      },
    };
    const ro = getSharedSegmentedObserver();
    if (!ro) {
      const next = item.read();
      if (next) item.write(next);
      return;
    }
    allSegmented.add(item);
    const watched: Element[] = [list];
    for (const button of refs.current) if (button) watched.push(button);
    for (const target of watched) {
      let set = segmentedByTarget.get(target);
      if (!set) {
        set = new Set();
        segmentedByTarget.set(target, set);
      }
      if (set.size === 0) ro.observe(target);
      set.add(item);
    }
    return () => {
      allSegmented.delete(item);
      for (const target of watched) {
        const set = segmentedByTarget.get(target);
        if (!set) continue;
        set.delete(item);
        if (set.size === 0) {
          segmentedByTarget.delete(target);
          ro.unobserve(target);
        }
      }
    };
  }, [chosen, keys]);
  const move = (step: number) => {
    if (disabled) return;
    for (let k = 1; k < options.length; k++) {
      const i = (index + step * k + options.length * k) % options.length;
      const next = options[i];
      if (!next || next.disabled) continue;
      onValueChange(next.value);
      refs.current[i]?.focus();
      return;
    }
  };
  return (
    <div
      ref={track}
      role="radiogroup"
      {...(field.labelledBy ? { "aria-labelledby": field.labelledBy } : { "aria-label": label })}
      aria-describedby={field["aria-describedby"]}
      aria-disabled={disabled || undefined}
      className={cx("ac-seg", size === "sm" && "ac-seg--sm", block && "ac-seg--block", className)}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowDown") {
          e.preventDefault();
          move(1);
        } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
          e.preventDefault();
          move(-1);
        }
      }}
    >
      {chosen >= 0 && <span ref={pill} className="ac-seg__pill" aria-hidden="true" />}
      {options.map((o, i) => (
        // biome-ignore lint/a11y/useSemanticElements: a roving-focus radio group of buttons (arrow keys), styled as a segmented control
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={i === index ? 0 : -1}
          className="ac-seg__item"
          data-on={o.value === value || undefined}
          title={o.title}
          disabled={disabled || o.disabled}
          onClick={() => onValueChange(o.value)}
        >
          {o.mark}
          {o.label}
          {o.hint != null && o.hint !== "" ? <span className="ac-seg__hint">{o.hint}</span> : null}
          {o.count ? <CountChip size={size === "sm" ? "sm" : undefined}>{o.count}</CountChip> : null}
        </button>
      ))}
    </div>
  );
}
