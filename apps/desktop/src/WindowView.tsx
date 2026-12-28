import { lazy, Suspense, useEffect } from "react";
import type { WindowName } from "./host/types";

export { WindowError } from "./WindowError";

const LazyNotch = lazy(() => import("./windows/Notch").then((m) => ({ default: m.Notch })));
const LazyPointer = lazy(() => import("./windows/Pointer").then((m) => ({ default: m.Pointer })));
const LazyPopover = lazy(() => import("./windows/Popover").then((m) => ({ default: m.Popover })));
const LazyPrefs = lazy(() => import("./windows/Prefs").then((m) => ({ default: m.Prefs })));
const LazyWelcome = lazy(() => import("./windows/Welcome").then((m) => ({ default: m.Welcome })));

/** One bundle, five windows: every window lazy-loads so Popover/Prefs/Notch never parse unused setup or overlay code. */
export function WindowView({ name }: { name: WindowName }) {
  useEffect(() => {
    document.body.dataset.window = name;
  }, [name]);
  if (name === "welcome") {
    return (
      <Suspense fallback={null}>
        <LazyWelcome />
      </Suspense>
    );
  }
  if (name === "prefs") {
    return (
      <Suspense fallback={null}>
        <LazyPrefs />
      </Suspense>
    );
  }
  if (name === "notch") {
    return (
      <Suspense fallback={null}>
        <LazyNotch />
      </Suspense>
    );
  }
  if (name === "pointer") {
    return (
      <Suspense fallback={null}>
        <LazyPointer />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={null}>
      <LazyPopover />
    </Suspense>
  );
}
