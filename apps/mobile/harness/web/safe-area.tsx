/**
 * react-native-safe-area-context for the screen harness (harness/README.md): the library itself, with the provider
 * giving an iPhone's insets (the mockups' frame: a 52-point status bar, the 34-point home bar) instead of the desktop
 * browser's zero. `?top=47` sets another top, `?bottom=0` another bottom (an iPhone SE: `?top=20&bottom=0`), `?left=` and `?right=` the sides (an iPhone Duo open,
 * its camera at one side). Never
 * in a build (metro.config.js `HARNESS_WEB`).
 */
import { type ReactNode, useMemo } from "react";
import { Dimensions } from "react-native";
// Resolved to the library itself: the alias skips what is imported from harness/.
import {
  SafeAreaCornerAdaptedInsetsContext,
  SafeAreaFrameContext,
  SafeAreaInsetsContext,
} from "react-native-safe-area-context";

export * from "react-native-safe-area-context";

const query = typeof location === "undefined" ? null : new URLSearchParams(location.search);
const asked = query ? Number(query.get("top")) : null;
const bottom = query?.get("bottom") ?? null;
export const HARNESS_INSETS = {
  top: asked && asked > 0 ? asked : 52,
  bottom: bottom !== null && Number(bottom) >= 0 ? Number(bottom) : 34,
  left: Number(query?.get("left")) || 0,
  right: Number(query?.get("right")) || 0,
};

const HARNESS_CORNER_INSETS = { vertical: HARNESS_INSETS, horizontal: HARNESS_INSETS };

export function SafeAreaProvider({ children }: { children?: ReactNode }) {
  const { width, height } = Dimensions.get("window");
  const frame = useMemo(() => ({ x: 0, y: 0, width, height }), [width, height]);
  return (
    <SafeAreaFrameContext.Provider value={frame}>
      <SafeAreaInsetsContext.Provider value={HARNESS_INSETS}>
        <SafeAreaCornerAdaptedInsetsContext.Provider value={HARNESS_CORNER_INSETS}>
          {children}
        </SafeAreaCornerAdaptedInsetsContext.Provider>
      </SafeAreaInsetsContext.Provider>
    </SafeAreaFrameContext.Provider>
  );
}

export const initialWindowMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: HARNESS_INSETS,
};
