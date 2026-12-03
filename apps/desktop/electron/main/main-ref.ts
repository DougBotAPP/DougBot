/**
 * Where the main window is, for the modules that act on it without owning it (the cover over it, the menus, the
 * Dock's badge, the island). `main-window.ts` makes it and says so here; nothing else sets it.
 */
import type { BrowserWindow } from "electron";

let main: BrowserWindow | null = null;

/** The main window, or null while there is none (not made yet, or closed for good). */
export const mainWindow = (): BrowserWindow | null => (main && !main.isDestroyed() ? main : null);

export function setMainWindow(window: BrowserWindow | null): void {
  main = window;
}

/** The main window is the one in front (focus moves only inside it, never brings it forward). */
export const mainFocused = (): boolean => mainWindow()?.isFocused() ?? false;
