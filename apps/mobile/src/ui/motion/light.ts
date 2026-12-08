import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState } from "react-native";
import {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import { entranceDelay, entranceIsNew, LIGHT } from "./light-logic";

/**
 * Light motion on the phone (docs/adr/doug-0147-mobile-stability-first.md, addendum 2026-12-07): the few animations
 * that run while the app otherwise keeps still (`CALM`). Each one says `ReduceMotion.Never` to Reanimated, which
 * `CALM`'s `ReducedMotionConfig` would otherwise end at once, and asks `useLightMotion` itself instead, which reads the
 * system's own Reduce Motion (the theme's `reducedMotion` is always on while `CALM`).
 */

const EASE = Easing.bezier(...LIGHT.ease);
/** Every light animation's timing: Reanimated's own reduced-motion default is `CALM`'s, never this. */
const timing = (duration: number) => ({ duration, easing: EASE, reduceMotion: ReduceMotion.Never });

// The system's Reduce Motion, read once for the whole app.
let systemReduce = false;
const reduceListeners = new Set<() => void>();
let reduceWatch: { remove: () => void } | null = null;
function subscribeReduce(listener: () => void) {
  reduceListeners.add(listener);
  if (!reduceWatch) {
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on) => setSystemReduce(on))
      .catch(() => {});
    reduceWatch = AccessibilityInfo.addEventListener("reduceMotionChanged", setSystemReduce);
  }
  return () => {
    reduceListeners.delete(listener);
    if (reduceListeners.size === 0) {
      reduceWatch?.remove();
      reduceWatch = null;
    }
  };
}
function setSystemReduce(on: boolean) {
  if (on === systemReduce) return;
  systemReduce = on;
  for (const listener of reduceListeners) listener();
}

/** Whether light motion moves: unless the person turned on Reduce Motion in the system's settings. */
export function useLightMotion(): boolean {
  return !useSyncExternalStore(subscribeReduce, () => systemReduce);
}

// Whether the app is active, read once for the whole app. "Inactive" counts as away (see `loopRuns`).
let appState: string | null | undefined = AppState.currentState;
const appListeners = new Set<() => void>();
let appWatch: { remove: () => void } | null = null;
function subscribeApp(listener: () => void) {
  appListeners.add(listener);
  if (!appWatch) {
    appState = AppState.currentState;
    appWatch = AppState.addEventListener("change", (next) => {
      if (next === appState) return;
      appState = next;
      for (const notify of appListeners) notify();
    });
  }
  return () => {
    appListeners.delete(listener);
    if (appListeners.size === 0) {
      appWatch?.remove();
      appWatch = null;
    }
  };
}

/** Whether the app is in front and active: every light loop stops the moment it isn't. */
export function useAppInFront(): boolean {
  return useSyncExternalStore(subscribeApp, () => appState === "active");
}

/** A light loop's timing and repeat options: `ReduceMotion.Never`, since `loopRuns` already asked. */
export const LOOP_TIMING = { easing: Easing.linear, reduceMotion: ReduceMotion.Never } as const;

// Entrances: the splash leaving and a workspace switch ask for one; every tab root on show comes in.
let entranceTick = 0;
let entranceAt = 0;
const entranceListeners = new Set<() => void>();

/** Asks every screen root on show to come in (the app opening, a workspace switch). Twice at once is once. */
export function playEntrance(): void {
  const now = Date.now();
  if (!entranceIsNew(entranceAt, now)) return;
  entranceAt = now;
  entranceTick += 1;
  for (const listener of entranceListeners) listener();
}

function subscribeEntrance(listener: () => void) {
  entranceListeners.add(listener);
  return () => void entranceListeners.delete(listener);
}

/**
 * A block of a screen root coming in: opacity and a small rise, `index` blocks after the first. Before the app's first
 * entrance (under the launch splash) it waits hidden; a screen first shown later is simply there, and so is one not on
 * show (`onShow` false) when an entrance is asked for.
 */
export function useEntranceStyle(index: number, onShow = true) {
  const light = useLightMotion();
  const tick = useSyncExternalStore(subscribeEntrance, () => entranceTick);
  const shown = useSharedValue(entranceTick > 0 ? 1 : 0);
  const seen = useRef(entranceTick);
  useEffect(() => {
    if (tick === seen.current && tick > 0) return;
    if (tick === 0) {
      // Never asked for (the splash broke): shown anyway after a while, never kept hidden.
      const timer = setTimeout(() => {
        shown.value = withTiming(1, timing(LIGHT.fadeMs));
      }, LIGHT.hiddenAtMostMs);
      return () => clearTimeout(timer);
    }
    seen.current = tick;
    cancelAnimation(shown);
    if (!onShow) {
      shown.value = 1;
      return;
    }
    shown.value = 0;
    shown.value = light
      ? withDelay(entranceDelay(index), withTiming(1, timing(LIGHT.enterMs)), ReduceMotion.Never)
      : withTiming(1, timing(LIGHT.fadeMs));
  }, [tick, light, index, shown, onShow]);
  return useAnimatedStyle(() => ({
    opacity: shown.value,
    transform: [{ translateY: light ? (1 - shown.value) * LIGHT.rise : 0 }],
  }));
}

/**
 * The header logo waking when the person comes back to the app from the background: a small scale up to its size,
 * once. Nothing while it stays in front, and nothing for a moment away that never reached the background.
 */
export function useWakeStyle() {
  const light = useLightMotion();
  const scale = useSharedValue(1);
  const [wakes, setWakes] = useState(0);
  useEffect(() => {
    let away = false;
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "background") away = true;
      if (next === "active" && away) {
        away = false;
        setWakes((n) => n + 1);
      }
    });
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (wakes === 0 || !light) return;
    cancelAnimation(scale);
    scale.value = LIGHT.wakeFrom;
    scale.value = withTiming(1, timing(LIGHT.wakeMs));
  }, [wakes, light, scale]);
  return useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
}
