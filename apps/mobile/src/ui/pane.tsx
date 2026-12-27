import { createContext, type ReactNode, useContext, useMemo, useSyncExternalStore } from "react";
import { Dimensions, type ScaledSize, StyleSheet, View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { type Form, sideOf } from "./pane-layout";

/**
 * The room a screen has (docs/adr/doug-0237-big-screens.md): on a phone the window, on a big screen the part of it the
 * screen stands in. A screen lays itself out by this, never by the window (`test/big-screens.test.ts` holds it).
 */
export interface Pane {
  width: number;
  height: number;
  fontScale: number;
  scale: number;
  /** How the app stands on this device (`pane-layout.ts`). */
  form: Form;
  /** Which part this is: the page, or the column beside it (an iPad's conversations, an iPhone Duo's left page). */
  part: "page" | "column";
  /** A column stands beside this page. */
  beside: boolean;
  /** Its left edge in the window, for what a modal draws over it (a menu). */
  x: number;
  /** The place's own list has its room beside this page, on show or put away: the page starts with its own content. */
  home: boolean;
  /** What the system keeps for itself at its right, already out of `width`: only the ground goes under it. */
  side: number;
}

type Given = Omit<Pane, "fontScale" | "scale">;

const PaneContext = createContext<Given | null>(null);

let windowSnap: ScaledSize | null = null;
let windowSub: ReturnType<typeof Dimensions.addEventListener> | null = null;
const windowListeners = new Set<() => void>();

function sameWindow(a: ScaledSize, b: ScaledSize): boolean {
  return a.width === b.width && a.height === b.height && a.scale === b.scale && a.fontScale === b.fontScale;
}

function readWindowSnapshot(): ScaledSize {
  if (windowSnap === null) {
    windowSnap = Dimensions.get("window");
    return windowSnap;
  }
  if (windowListeners.size === 0) {
    const latest = Dimensions.get("window");
    if (!sameWindow(windowSnap, latest)) windowSnap = latest;
  }
  return windowSnap;
}

function subscribeWindow(notify: () => void): () => void {
  if (windowListeners.size === 0) {
    const latest = Dimensions.get("window");
    if (windowSnap === null || !sameWindow(windowSnap, latest)) windowSnap = latest;
    windowSub = Dimensions.addEventListener(
      "change",
      ({ window: next }: { window: ScaledSize; screen: ScaledSize }) => {
        if (windowSnap !== null && sameWindow(windowSnap, next)) return;
        windowSnap = next;
        for (const listener of windowListeners) listener();
      },
    );
  }
  windowListeners.add(notify);
  return () => {
    windowListeners.delete(notify);
    if (windowListeners.size === 0) {
      windowSub?.remove();
      windowSub = null;
    }
  };
}

/** Single shared `Dimensions` subscription across all `usePane()` and `PaneWidth` callers. */
function useSharedWindowDimensions(): ScaledSize {
  return useSyncExternalStore(subscribeWindow, readWindowSnapshot, readWindowSnapshot);
}

export function usePane(): Pane {
  const window = useSharedWindowDimensions();
  const pane = useContext(PaneContext);
  const w = pane ? pane.width : window.width;
  const h = pane ? pane.height : window.height;
  return useMemo<Pane>(
    () =>
      pane
        ? { ...pane, fontScale: window.fontScale, scale: window.scale }
        : {
            width: w,
            height: h,
            fontScale: window.fontScale,
            scale: window.scale,
            form: "phone",
            part: "page",
            beside: false,
            x: 0,
            home: false,
            side: 0,
          },
    [pane, w, h, window.fontScale, window.scale],
  );
}

/** The device's form, without following the size: for what only shows or hides. */
export const useForm = () => useContext(PaneContext)?.form ?? "phone";
export const usePanePart = () => useContext(PaneContext)?.part ?? "page";

interface RoomProps {
  width: number;
  height: number;
  form: Form;
  part?: Pane["part"];
  beside?: boolean;
  x?: number;
  home?: boolean;
  /** It touches the window's left or right edge, and keeps that side's safe area. */
  left?: boolean;
  right?: boolean;
  /** The most it keeps at the top, when nothing of the system's stands over it. */
  topMost?: number;
  children?: ReactNode;
}

/** Gives what is inside its room and the safe area of the sides it touches. */
export function PaneRoom({
  width,
  height,
  form,
  part = "page",
  beside = false,
  x = 0,
  home = beside,
  left = true,
  right = true,
  topMost = Number.POSITIVE_INFINITY,
  children,
}: RoomProps) {
  const insets = useSafeAreaInsets();
  const pane = useMemo(
    () => ({ width, height, form, part, beside, x, home, side: 0 }),
    [width, height, form, part, beside, x, home],
  );
  const safe = useMemo(
    () => ({
      top: Math.min(insets.top, topMost),
      bottom: insets.bottom,
      left: left ? insets.left : 0,
      right: right ? insets.right : 0,
    }),
    [insets.top, insets.bottom, insets.left, insets.right, left, right, topMost],
  );
  return (
    <PaneContext.Provider value={pane}>
      <SafeAreaInsetsContext.Provider value={safe}>{children}</SafeAreaInsetsContext.Provider>
    </PaneContext.Provider>
  );
}

/** The same room, narrower (a centred column, a sheet), starting `inset` further in: its safe area stays. */
export function PaneWidth({ width, inset = 0, children }: { width: number; inset?: number; children?: ReactNode }) {
  const window = useSharedWindowDimensions();
  const pane = useContext(PaneContext);
  const value = useMemo(
    () => ({
      height: pane?.height ?? window.height,
      form: pane?.form ?? ("phone" as const),
      part: pane?.part ?? ("page" as const),
      beside: pane?.beside ?? false,
      home: pane?.home ?? false,
      x: (pane?.x ?? 0) + inset,
      side: pane?.side ?? 0,
      width,
    }),
    [pane, window.height, width, inset],
  );
  return <PaneContext.Provider value={value}>{children}</PaneContext.Provider>;
}

/**
 * A page left of the column iOS keeps down the right of a closed iPhone Duo (its camera, the clock, the screen's own
 * buttons): what is inside has the room that is left. Always the same view, so unfolding never starts the page again.
 */
export function ClearSide({ children }: { children?: ReactNode }) {
  const pane = usePane();
  const insets = useSafeAreaInsets();
  const side = sideOf(pane.form, pane.width, pane.height, insets.right);
  const { form, part, beside, home, height, x } = pane;
  const width = pane.width - side;
  const value = useMemo(
    () => ({ form, part, beside, home, height, x, width, side }),
    [form, part, beside, home, height, x, width, side],
  );
  const { top, bottom, left, right } = insets;
  const safe = useMemo(() => ({ top, bottom, left, right: side ? 0 : right }), [top, bottom, left, right, side]);
  return (
    <PaneContext.Provider value={value}>
      <SafeAreaInsetsContext.Provider value={safe}>
        <View style={[styles.fill, side ? { paddingRight: side } : null]}>{children}</View>
      </SafeAreaInsetsContext.Provider>
    </PaneContext.Provider>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
