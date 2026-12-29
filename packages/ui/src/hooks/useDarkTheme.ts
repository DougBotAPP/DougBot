import { useSyncExternalStore } from "react";
import { onThemeChange } from "../theme";

/**
 * The page's theme as drawn (`data-theme` on <html>), for drawings that pick colors in script: the chat's charts,
 * widgets and their dither tiles.
 */
export function useDarkTheme(): boolean {
  return useSyncExternalStore(
    onThemeChange,
    () => (typeof document !== "undefined" ? document.documentElement.dataset.theme === "dark" : false),
    () => false,
  );
}
