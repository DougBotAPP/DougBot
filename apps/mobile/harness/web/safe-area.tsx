/**
 * react-native-safe-area-context for the screen harness (harness/README.md): the library itself, with the provider
 * giving an iPhone's insets (the mockups' frame: a 52-point status bar, the 34-point home bar) instead of the desktop
 * browser's zero. `?top=47` sets another top. Never in a build (metro.config.js `HARNESS_WEB`).
 */
import type { ReactNode } from "react";
import { Dimensions } from "react-native";
// Resolved to the library itself: the alias skips what is imported from harness/.
import {
  SafeAreaCornerAdaptedInsetsContext,
  SafeAreaFrameContext,
  SafeAreaInsetsContext,
} from "react-native-safe-area-context";

export * from "react-native-safe-area-context";

const asked = typeof location === "undefined" ? null : Number(new URLSearchParams(location.search).get("top"));
export const HARNESS_INSETS = { top: asked && asked > 0 ? asked : 52, bottom: 34, left: 0, right: 0 };

export function SafeAreaProvider({ children }: { children?: ReactNode }) {
  const { width, height } = Dimensions.get("window");
  return (
    <SafeAreaFrameContext.Provider value={{ x: 0, y: 0, width, height }}>
      <SafeAreaInsetsContext.Provider value={HARNESS_INSETS}>
        <SafeAreaCornerAdaptedInsetsContext.Provider value={{ vertical: HARNESS_INSETS, horizontal: HARNESS_INSETS }}>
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
