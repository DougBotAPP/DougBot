/**
 * Events the desktop app dispatches into the page it shows (its window loads the site itself, ADR 0036): the window
 * hidden or shown, maximized or restored, and the server here answering again. Their names are DougBot's
 * (`dougbot:…`); the desktop app and the site ship apart, so each side also speaks the names they had before
 * (`agentes:…`, docs/adr/doug-0209-dougbot-wire-names.md):
 *
 * - the desktop app dispatches `dougbot:<name>` as a cancelable event, and `agentes:<name>` only when no listener
 *   took the first (a site that knows only the older name): `desktopEventScript`;
 * - the site listens to both and takes the first (`onDesktopEvent`), so one change is heard once.
 */
/**
 * The tabs of the desktop app's Preferences a page may open: the one list the site's buttons are typed by and the app
 * checks a request against. Two lists let the site offer "Open Servers" while the app refused it (0.8.20 to 0.8.46).
 */
export const PREFS_TABS = ["folders", "tools", "updates", "servers"] as const;
export type PrefsTab = (typeof PREFS_TABS)[number];

export type DesktopEventName = "window-visibility" | "window-maximized" | "server-recovered";

export const desktopEvent = (name: DesktopEventName) => `dougbot:${name}`;
/** The same event under its name before doug-0209, from desktop apps not yet updated. */
export const legacyDesktopEvent = (name: DesktopEventName) => `agentes:${name}`;

/** The script the desktop app runs in a page to tell it `name` (one line, no quotes of its own). */
export const desktopEventScript = (name: DesktopEventName) =>
  `if(window.dispatchEvent(new Event('${desktopEvent(name)}',{cancelable:true})))window.dispatchEvent(new Event('${legacyDesktopEvent(name)}'));`;

/** Calls `fn` on the desktop app's `name`, whichever name it came by; returns the way to stop. */
export function onDesktopEvent(target: Window, name: DesktopEventName, fn: () => void): () => void {
  const current = (e: Event) => {
    // Taken: a desktop app that knows both names sends no older one after it.
    e.preventDefault();
    fn();
  };
  target.addEventListener(desktopEvent(name), current);
  target.addEventListener(legacyDesktopEvent(name), fn);
  return () => {
    target.removeEventListener(desktopEvent(name), current);
    target.removeEventListener(legacyDesktopEvent(name), fn);
  };
}
