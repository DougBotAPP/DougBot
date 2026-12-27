import { type ReactNode, useLayoutEffect, useRef } from "react";
import { cx } from "../cx";
import { useStripScroll } from "../hooks/useStripScroll";
import { CountChip } from "./Chip";
import { useFieldControl } from "./Field";

type MeasureFn = () => void;

const segCallbacks = new WeakMap<Element, MeasureFn>();
const allSegCallbacks = new Set<MeasureFn>();
let sharedSegRo: ResizeObserver | null = null;
let sharedSegRoCtor: typeof ResizeObserver | null = null;
let segObservedCount = 0;

function getSegmentedResizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  if (sharedSegRo && sharedSegRoCtor === ResizeObserver) return sharedSegRo;
  sharedSegRo?.disconnect();
  sharedSegRoCtor = ResizeObserver;
  sharedSegRo = new ResizeObserver((entries) => {
    if (!entries || entries.length === 0) {
      for (const cb of allSegCallbacks) cb();
      return;
    }
    const notified = new Set<MeasureFn>();
    for (const entry of entries) {
      const cb = segCallbacks.get(entry.target);
      if (cb && !notified.has(cb)) {
        notified.add(cb);
        cb();
      }
    }
  });
  return sharedSegRo;
}

function observeSegmented(ro: ResizeObserver, el: Element, cb: MeasureFn) {
  if (!segCallbacks.has(el)) segObservedCount++;
  segCallbacks.set(el, cb);
  ro.observe(el);
}

function unobserveSegmented(ro: ResizeObserver, el: Element, cb: MeasureFn) {
  if (segCallbacks.get(el) !== cb) return;
  segCallbacks.delete(el);
  ro.unobserve(el);
  segObservedCount = Math.max(0, segObservedCount - 1);
  if (segObservedCount === 0 && sharedSegRo === ro) {
    ro.disconnect();
    sharedSegRo = null;
    sharedSegRoCtor = null;
  }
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
  const track = useRef<HTMLDivElement>(null);
  useStripScroll(track);
  const pill = useRef<HTMLSpanElement>(null);
  const chosen = options.findIndex((o) => o.value === value);
  const index = Math.max(0, chosen);
  const chosenRef = useRef(chosen);
  chosenRef.current = chosen;
  const lastMeasure = useRef<{ plate: HTMLSpanElement | null; x: number; w: number }>({
    plate: null,
    x: -1,
    w: -1,
  });
  const measureRef = useRef<MeasureFn>(() => {
    const el = refs.current[chosenRef.current];
    const list = track.current;
    const plate = pill.current;
    if (!el || !list || !plate) return;
    const x = el.offsetLeft;
    const w = el.offsetWidth;
    const left = list.scrollLeft;
    const right = left + list.clientWidth;
    const prev = lastMeasure.current;
    if (prev.plate !== plate || prev.x !== x) {
      plate.style.setProperty("--x", `${x}px`);
      prev.x = x;
    }
    if (prev.plate !== plate || prev.w !== w) {
      plate.style.setProperty("--w", `${w}px`);
      prev.w = w;
    }
    prev.plate = plate;
    if (x < left) list.scrollLeft = x;
    else if (x + w > right) list.scrollLeft = left + x + w - right;
  });
  // Counts, labels and fonts can move the selection even when its own size is unchanged.
  let keys = "";
  for (let i = 0; i < options.length; i++) {
    if (i > 0) keys += "\0";
    keys += options[i]?.value ?? "";
  }
  // Keep ResizeObserver subscriptions stable across `chosen` changes; only re-subscribe when option buttons change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a replaced button needs its own observation
  useLayoutEffect(() => {
    refs.current.length = options.length;
    const list = track.current;
    if (!list) return;
    const ro = getSegmentedResizeObserver();
    if (!ro) return;
    const cb = measureRef.current;
    const watched: Element[] = [list];
    for (let i = 0; i < refs.current.length; i++) {
      const button = refs.current[i];
      if (button) watched.push(button);
    }
    allSegCallbacks.add(cb);
    for (const el of watched) observeSegmented(ro, el, cb);
    return () => {
      allSegCallbacks.delete(cb);
      for (const el of watched) unobserveSegmented(ro, el, cb);
    };
  }, [keys]);
  // Re-measure the pill position on selection or option-set changes without tearing down ResizeObserver.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when chosen option or option list changes
  useLayoutEffect(() => {
    measureRef.current();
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
