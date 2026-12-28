/**
 * Single shared UI-thread clock for all live bot avatars on the phone (docs/adr/doug-0083-bot-alive.md).
 *
 * One `useFrameCallback` (guarded by `apps/mobile/src/lib/ui-guard.ts` at app launch) advances a single Reanimated
 * `SharedValue<number>` in seconds, and runs ONLY while at least one live bot is mounted on a focused screen and the
 * app is in the foreground. Zero JS-thread work per frame, zero Fabric commits, and zero root React re-renders when
 * live bots mount/unmount or AppState transitions.
 */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { AppState } from "react-native";
import { makeMutable, type SharedValue, useFrameCallback, useSharedValue } from "react-native-reanimated";
import { CALM } from "@/ui/calm";

interface BotClockContextValue {
  time: SharedValue<number>;
  retain: () => () => void;
}

const BotClockContext = createContext<BotClockContextValue | null>(null);

let stillFallbackClock: SharedValue<number> | null = null;

/** Lazily allocates a single still clock only for isolated callers rendered outside `BotClockProvider`. */
function getStillFallbackClock(): SharedValue<number> {
  if (!stillFallbackClock) {
    stillFallbackClock =
      typeof makeMutable === "function"
        ? makeMutable(0)
        : ({
            value: 0,
            get: () => 0,
            set: () => {},
            addListener: () => {},
            removeListener: () => {},
            modify: () => {},
          } as SharedValue<number>);
  }
  return stillFallbackClock;
}

export function BotClockProvider({ children }: { children: ReactNode }) {
  const time = useSharedValue(0);
  const countRef = useRef(0);
  const appActiveRef = useRef(AppState.currentState === "active");
  const runningRef = useRef(false);

  // One frame callback for the entire app, guarded by `ui-guard.ts` (`_frameCallbackRegistry`).
  const frame = useFrameCallback((info) => {
    "worklet";
    const dt = info.timeSincePreviousFrame;
    if (dt !== null && Number.isFinite(dt) && dt > 0) {
      const step = dt > 100 ? 0.1 : dt / 1000;
      const next = time.value + step;
      time.value = Number.isFinite(next) ? next : 0;
    }
  }, false);
  const frameRef = useRef(frame);
  frameRef.current = frame;

  const syncActive = useCallback(() => {
    const next = countRef.current > 0 && appActiveRef.current && !CALM;
    if (next === runningRef.current) return;
    runningRef.current = next;
    frameRef.current.setActive(next);
  }, []);

  useEffect(() => {
    syncActive();
    const sub = AppState.addEventListener("change", (state) => {
      appActiveRef.current = state === "active";
      syncActive();
    });
    return () => {
      sub.remove();
      runningRef.current = false;
      frameRef.current.setActive(false);
    };
  }, [syncActive]);

  const retain = useCallback(() => {
    countRef.current += 1;
    if (countRef.current === 1) syncActive();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      countRef.current = Math.max(0, countRef.current - 1);
      if (countRef.current === 0) syncActive();
    };
  }, [syncActive]);

  const value = useMemo(() => ({ time, retain }), [time, retain]);
  return <BotClockContext.Provider value={value}>{children}</BotClockContext.Provider>;
}

/**
 * Returns the shared UI-thread time (in seconds) and retains the clock while `active` is true.
 * Outside `BotClockProvider` (isolated tests/previews), lazily returns a shared still fallback without allocating
 * dead JSI `SharedValue` instances for every mounted bot inside the app.
 */
export function useBotClock(active: boolean): SharedValue<number> {
  const ctx = useContext(BotClockContext);

  useEffect(() => {
    if (!ctx || !active) return;
    return ctx.retain();
  }, [ctx, active]);

  return ctx ? ctx.time : getStillFallbackClock();
}
