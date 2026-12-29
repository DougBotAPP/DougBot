import { type ComponentType, lazy } from "react";

// biome-ignore lint/suspicious/noExplicitAny: a component of any props, as React's own `lazy` takes
type View = ComponentType<any>;
type Loaded<T extends View> = { default: T };

/** Keep the literal import at the call site for code splitting, retaining the selected component's props. */
export function lazyNamed<K extends string, M extends Record<K, View>>(load: () => Promise<M>, name: K) {
  return lazy<M[K]>(() => load().then((module) => ({ default: module[name] })));
}

/**
 * `lazy`, for the parts of the first screen: once its file arrived (`ready()`), it draws in the same render instead of
 * through its boundary's skeleton. React holds a skeleton it has shown for 300 ms before it puts the next thing in its
 * place, so a page whose code was already here still opened 300 ms late.
 */
export function readyLazy<T extends View>(load: () => Promise<Loaded<T>>) {
  let loaded: Loaded<T> | null = null;
  const component = lazy<T>(() => {
    // A file that didn't load is asked for again, and its boundary says so.
    if (!loaded) return load();
    const here = loaded;
    // Answered at once, `lazy` never waits.
    // biome-ignore lint/suspicious/noThenProperty: a promise answers a step later, which is what costs the skeleton
    return { then: (done: (m: Loaded<T>) => void) => done(here) } as Promise<Loaded<T>>;
  });
  /** Its file here, or null when it is already. Never rejects. */
  const ready = (): Promise<void> | null =>
    loaded
      ? null
      : load().then(
          (m) => {
            loaded = m;
          },
          () => {},
        );
  return Object.assign(component, { ready });
}

/** How long an opening waits for its page's file before it shows the skeleton: less than the 300 ms that one costs. */
export const PAGE_WAIT_MS = 150;

/** All of them here, or `PAGE_WAIT_MS` passed; null when there is nothing to wait for. */
export function allReady(parts: readonly (Promise<void> | null)[], wait = PAGE_WAIT_MS): Promise<void> | null {
  const missing = parts.filter((p) => p !== null);
  if (!missing.length) return null;
  return Promise.race([Promise.all(missing).then(() => {}), new Promise<void>((done) => setTimeout(done, wait))]);
}
