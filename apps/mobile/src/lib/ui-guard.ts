/**
 * What keeps a worklet's mistake from closing the app (ADR 0104's addendum of 2026-11-30). On the UI thread an
 * exception nobody catches leaves Hermes for Objective-C, where nothing catches it: `std::terminate`, `SIGABRT`, the
 * app gone mid-scroll or on a tab's first frame (TestFlight builds 57 and 58). Reanimated and worklets give no handler
 * for it, so the UI runtime is guarded from inside, at the three places its own loop runs our code every frame:
 *
 *  - **mappers** (`useAnimatedStyle`, `useDerivedValue`, `useAnimatedReaction`): each one Reanimated registers through
 *    `global.__mapperRegistry.start` is wrapped, so one that throws is skipped for that frame and the others still run;
 *  - **frame callbacks** (`useFrameCallback`): each one registered with `global._frameCallbackRegistry` is wrapped, so
 *    the registry's loop never stops halfway;
 *  - **`requestAnimationFrame`** (an animation's step, anything else queued for a frame): each callback is wrapped.
 *
 * What is caught goes to `caught`, which reports it (`ui-thread-errors.ts`). This is the last net, never the fix: a
 * worklet that throws is still a bug, found by the guard tests (`test/worklets-invariants.test.ts`). Pure worklets
 * with no imports, so the tests run them as the UI thread does.
 */

type Caught = (where: string, error: unknown) => void;
// biome-ignore lint/suspicious/noExplicitAny: the UI runtime's globals are Reanimated's private ones.
type UiGlobal = Record<string, any>;

/**
 * `fn`, made unable to throw: an exception goes to `caught` and the call returns undefined.
 * Passing `arity` (`0` for mappers, `1` for frame callbacks and `requestAnimationFrame`) avoids allocating
 * a rest-parameter `args` array on every 60–120 fps UI-thread frame.
 */
export function guarded<T extends (...args: never[]) => unknown>(
  where: string,
  fn: T,
  caught: Caught,
  arity?: 0 | 1,
): T {
  "worklet";
  if (typeof fn !== "function") return fn;
  if (arity === 0) {
    const safe0 = () => {
      try {
        return (fn as () => unknown)();
      } catch (error) {
        caught(where, error);
        return undefined;
      }
    };
    return safe0 as unknown as T;
  }
  if (arity === 1) {
    const safe1 = (arg: unknown) => {
      try {
        return (fn as unknown as (a: unknown) => unknown)(arg);
      } catch (error) {
        caught(where, error);
        return undefined;
      }
    };
    return safe1 as unknown as T;
  }
  const safe = (...args: never[]) => {
    try {
      return fn(...args);
    } catch (error) {
      caught(where, error);
      return undefined;
    }
  };
  return safe as unknown as T;
}

/** Installs the guards on the runtime whose globals are `g` (the UI runtime's `globalThis`). Once per runtime. */
export function guardUiRuntime(g: UiGlobal, caught: Caught): boolean {
  "worklet";
  if (g.__dougUiGuard === true) return false;
  g.__dougUiGuard = true;

  // Mappers: the registry is made the first time a mapper starts, so its arrival is watched for.
  const guardMappers = (registry: UiGlobal | undefined) => {
    if (!registry || registry.__dougGuarded === true || typeof registry.start !== "function") return registry;
    const start = registry.start;
    registry.start = (id: number, worklet: () => void, inputs: unknown, outputs: unknown) =>
      start(id, guarded("mapper", worklet, caught, 0), inputs, outputs);
    registry.__dougGuarded = true;
    return registry;
  };
  let mappers = guardMappers(g.__mapperRegistry);
  Object.defineProperty(g, "__mapperRegistry", {
    configurable: true,
    enumerable: true,
    get: () => mappers,
    set: (next: UiGlobal | undefined) => {
      mappers = guardMappers(next);
    },
  });

  // Frame callbacks: the registry is usually there already (Reanimated makes it as it starts); watched for otherwise.
  const guardFrames = (registry: UiGlobal | undefined) => {
    if (!registry || registry.__dougGuarded === true || typeof registry.registerFrameCallback !== "function")
      return registry;
    const register = registry.registerFrameCallback.bind(registry);
    registry.registerFrameCallback = (callback: (info: unknown) => void, id: number) =>
      register(guarded("frame_callback", callback, caught, 1), id);
    registry.__dougGuarded = true;
    return registry;
  };
  let frames = guardFrames(g._frameCallbackRegistry);
  Object.defineProperty(g, "_frameCallbackRegistry", {
    configurable: true,
    enumerable: true,
    get: () => frames,
    set: (next: UiGlobal | undefined) => {
      frames = guardFrames(next);
    },
  });

  // A frame's callbacks: an animation's next step, the frame-callback registry's loop.
  const raf = g.requestAnimationFrame;
  if (typeof raf === "function")
    g.requestAnimationFrame = (callback: (timestamp: number) => void) => raf(guarded("frame", callback, caught, 1));

  // The frame's microtasks (where the mappers' run is queued): Hermes takes a job off its queue before running it, so
  // after one throws the drain goes on with the rest instead of leaving the frame with the exception.
  const drain = g.__drainMicrotasks;
  if (typeof drain === "function")
    g.__drainMicrotasks = () => {
      for (let attempt = 0; attempt < 64; attempt++) {
        try {
          drain();
          return;
        } catch (error) {
          caught("microtask", error);
        }
      }
    };
  return true;
}

/**
 * Whether a caught error is worth a report now: the same place and message at most once in `windowMs` (a mapper that
 * throws throws every frame, and one report says it). `seen` is the runtime's own map, kept on its globals.
 */
export function shouldReport(seen: Map<string, number>, key: string, now: number, windowMs: number): boolean {
  "worklet";
  const last = seen.get(key);
  if (last !== undefined && now - last < windowMs) return false;
  if (seen.size > 200) seen.clear();
  seen.set(key, now);
  return true;
}
