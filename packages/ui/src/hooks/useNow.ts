import { useCallback, useRef, useSyncExternalStore } from "react";
import { onSight, type Sight, sight } from "../sight";

interface Clock {
  ms: number;
  now: number;
  timer: ReturnType<typeof setInterval> | null;
  listeners: Set<() => void>;
}

const clocks = new Map<number, Clock>();
let sightOff: (() => void) | null = null;
let totalListeners = 0;

const isPaused = (s: Sight = sight()) => s === "away" || s === "hidden";

function startTimer(clock: Clock) {
  if (clock.timer !== null || clock.listeners.size === 0 || isPaused()) return;
  clock.timer = setInterval(() => {
    clock.now = Date.now();
    for (const listener of [...clock.listeners]) listener();
  }, clock.ms);
}

function stopTimer(clock: Clock) {
  if (clock.timer !== null) {
    clearInterval(clock.timer);
    clock.timer = null;
  }
}

function handleSight(next: Sight) {
  if (isPaused(next)) {
    for (const clock of clocks.values()) stopTimer(clock);
    return;
  }
  const now = Date.now();
  for (const clock of clocks.values()) {
    if (clock.listeners.size === 0) continue;
    clock.now = now;
    startTimer(clock);
    for (const listener of [...clock.listeners]) listener();
  }
}

function getClock(ms: number): Clock {
  let clock = clocks.get(ms);
  if (!clock) {
    clock = { ms, now: Date.now(), timer: null, listeners: new Set() };
    clocks.set(ms, clock);
  }
  return clock;
}

const noopSubscribe = () => () => {};

/**
 * The time now, moving on every `every` ms (a countdown, the minutes a request has left); `false`: still. A
 * function picks the pace from the time it last read (a countdown repaints faster near its end). Pauses while nobody
 * looks (`away` or `hidden`) and refreshes once sight returns (ADR 0228).
 */
export function useNow(every: number | false | ((now: number) => number | false)) {
  const lastRef = useRef<number | null>(null);
  if (lastRef.current === null) lastRef.current = Date.now();
  const ms = typeof every === "function" ? every(lastRef.current) : every;
  const prevMsRef = useRef<number | false>(ms);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (ms === false) return () => {};
      const resumed = prevMsRef.current !== ms;
      prevMsRef.current = ms;
      const clock = getClock(ms);
      clock.listeners.add(listener);
      totalListeners++;
      if (!sightOff) sightOff = onSight(handleSight);
      if (!isPaused()) {
        if (resumed) {
          const now = Date.now();
          if (now > (lastRef.current as number)) lastRef.current = now;
        }
        startTimer(clock);
      }
      return () => {
        clock.listeners.delete(listener);
        totalListeners--;
        if (clock.listeners.size === 0) {
          stopTimer(clock);
          clocks.delete(ms);
        }
        if (totalListeners === 0 && sightOff) {
          sightOff();
          sightOff = null;
        }
      };
    },
    [ms],
  );

  const getSnapshot = () => {
    if (ms === false) {
      prevMsRef.current = false;
      return lastRef.current as number;
    }
    const clock = clocks.get(ms);
    if (clock && clock.now > (lastRef.current as number)) lastRef.current = clock.now;
    return lastRef.current as number;
  };

  return useSyncExternalStore(ms === false ? noopSubscribe : subscribe, getSnapshot, getSnapshot);
}
