import { useEffect, useRef, useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState } from "react-native";
import {
  cancelAnimation,
  Easing,
  FadeIn,
  FadeInDown,
  FadeInRight,
  FadeOut,
  FadeOutRight,
  LinearTransition,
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

const getSystemReduce = () => systemReduce;

/** Whether light motion moves: unless the person turned on Reduce Motion in the system's settings. */
export function useLightMotion(): boolean {
  return !useSyncExternalStore(subscribeReduce, getSystemReduce, getSystemReduce);
}

// Whether the app is active, read once for the whole app. "Inactive" counts as away (see `loopRuns`).
let appState: string | null | undefined = AppState.currentState;
let wasBackground = appState === "background";
const appListeners = new Set<() => void>();
const wakeListeners = new Set<() => void>();
let appWatch: { remove: () => void } | null = null;
function ensureAppWatch() {
  if (appWatch) return;
  appState = AppState.currentState;
  wasBackground = appState === "background";
  appWatch = AppState.addEventListener("change", (next) => {
    if (next === appState) return;
    appState = next;
    if (next === "background") {
      wasBackground = true;
    } else if (next === "active" && wasBackground) {
      wasBackground = false;
      for (const wake of wakeListeners) wake();
    }
    for (const notify of appListeners) notify();
  });
}
function releaseAppWatch() {
  if (appListeners.size === 0 && wakeListeners.size === 0) {
    appWatch?.remove();
    appWatch = null;
  }
}
function subscribeApp(listener: () => void) {
  appListeners.add(listener);
  ensureAppWatch();
  return () => {
    appListeners.delete(listener);
    releaseAppWatch();
  };
}
function subscribeWake(listener: () => void) {
  wakeListeners.add(listener);
  ensureAppWatch();
  return () => {
    wakeListeners.delete(listener);
    releaseAppWatch();
  };
}
const getAppInFront = () => appState === "active";

/** Whether the app is in front and active: every light loop stops the moment it isn't. */
export function useAppInFront(): boolean {
  return useSyncExternalStore(subscribeApp, getAppInFront, getAppInFront);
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

const getEntranceTick = () => entranceTick;

/**
 * A block of a screen root coming in: opacity and a small rise, `index` blocks after the first. Before the app's first
 * entrance (under the launch splash) it waits hidden; a screen first shown later is simply there, and so is one not on
 * show (`onShow` false) when an entrance is asked for.
 */
export function useEntranceStyle(index: number, onShow = true) {
  const light = useLightMotion();
  const tick = useSyncExternalStore(subscribeEntrance, getEntranceTick, getEntranceTick);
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

// Opening and closing (doug-0147's addendum 2026-12-09). Built once: each says `ReduceMotion.Never`, since
// `useOpenMotion` already asked the system.
const NEVER = ReduceMotion.Never;
const { openInMs, openOutMs, openSpring } = LIGHT;
const OPEN = {
  /** What a tap shows: a fade. */
  in: FadeIn.duration(openInMs).easing(EASE).reduceMotion(NEVER),
  /** What a tap hides: a shorter fade, so the next thing is never waited for. */
  out: FadeOut.duration(openOutMs).easing(EASE).reduceMotion(NEVER),
  /** A list over the composer (mentions, channels): a fade and the light rise. */
  rise: FadeInDown.duration(openInMs)
    .easing(EASE)
    .withInitialValues({ opacity: 0, transform: [{ translateY: LIGHT.rise }] })
    .reduceMotion(NEVER),
  /** Controls that come in at a row's end (a field's actions): a fade from the end, and back out to it. */
  fromEnd: FadeInRight.duration(openInMs)
    .easing(EASE)
    .withInitialValues({ opacity: 0, transform: [{ translateX: LIGHT.rise }] })
    .reduceMotion(NEVER),
  toEnd: FadeOutRight.duration(openOutMs).easing(EASE).reduceMotion(NEVER),
  /** Whatever moves or grows to make room: the one spring. */
  slide: LinearTransition.springify()
    .damping(openSpring.damping)
    .stiffness(openSpring.stiffness)
    .mass(openSpring.mass)
    .reduceMotion(NEVER),
};
/** The same spring for a value a tap turns (a chevron, a switch's knob): `withSpring(to, OPEN_SPRING)`, when `useLightMotion`. */
export const OPEN_SPRING = { ...openSpring, reduceMotion: NEVER };
export type OpenMotion = { [K in keyof typeof OPEN]: (typeof OPEN)[K] | undefined };
const STILL: OpenMotion = {
  in: undefined,
  out: undefined,
  rise: undefined,
  fromEnd: undefined,
  toEnd: undefined,
  slide: undefined,
};

/**
 * What a tap opens or closes (a section, a list over the composer, a long message, a row's details): the
 * `entering`, `exiting` and `layout` it moves with, or none while the system's Reduce Motion is on. One-shot, on the UI
 * thread, opacity, a short rise and the layout's own spring: never a blur, a shader or a loop. Every open and close of
 * the app takes its motion from here, so the whole app shares one rhythm.
 */
export function useOpenMotion(): OpenMotion {
  return useLightMotion() ? OPEN : STILL;
}

/**
 * The header logo waking when the person comes back to the app from the background: a small scale up to its size,
 * once. Nothing while it stays in front, and nothing for a moment away that never reached the background.
 */
export function useWakeStyle() {
  const light = useLightMotion();
  const lightRef = useRef(light);
  lightRef.current = light;
  const scale = useSharedValue(1);
  useEffect(
    () =>
      subscribeWake(() => {
        if (!lightRef.current) return;
        cancelAnimation(scale);
        scale.value = LIGHT.wakeFrom;
        scale.value = withTiming(1, timing(LIGHT.wakeMs));
      }),
    [scale],
  );
  return useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
}
