/**
 * Single shared UI-thread clock for all live bot avatars on the phone (docs/adr/doug-0083-bot-alive.md).
 *
 * One `useFrameCallback` (guarded by `apps/mobile/src/lib/ui-guard.ts` at app launch) advances a single Reanimated
 * `SharedValue<number>` in seconds, and runs ONLY while at least one live bot is mounted on a focused screen and the
 * app is in the foreground. Zero JS-thread work per frame, zero Fabric commits.
 */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import { type SharedValue, useFrameCallback, useSharedValue } from "react-native-reanimated";
import { botClockRuns } from "@/ui/calm";

interface BotClockContextValue {
  time: SharedValue<number>;
  retain: () => () => void;
}

const BotClockContext = createContext<BotClockContextValue | null>(null);

export function BotClockProvider({ children }: { children: ReactNode }) {
  const time = useSharedValue(0);
  const countRef = useRef(0);
  const [hasActive, setHasActive] = useState(false);
  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");

  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      setAppActive(state === "active");
    });
    return () => sub.remove();
  }, []);

  const retain = useCallback(() => {
    countRef.current += 1;
    if (countRef.current === 1) setHasActive(true);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      countRef.current = Math.max(0, countRef.current - 1);
      if (countRef.current === 0) setHasActive(false);
    };
  }, []);

  const running = botClockRuns(hasActive, appActive);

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

  useEffect(() => {
    frame.setActive(running);
  }, [frame, running]);

  const value = useMemo(() => ({ time, retain }), [time, retain]);
  return <BotClockContext.Provider value={value}>{children}</BotClockContext.Provider>;
}

/**
 * Returns the shared UI-thread time (in seconds) and retains the clock while `active` is true.
 * Outside `BotClockProvider` (isolated tests/previews), returns a still local shared value.
 */
export function useBotClock(active: boolean): SharedValue<number> {
  const ctx = useContext(BotClockContext);
  const fallback = useSharedValue(0);

  useEffect(() => {
    if (!ctx || !active) return;
    return ctx.retain();
  }, [ctx, active]);

  return ctx ? ctx.time : fallback;
}
