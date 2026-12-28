/**
 * What a choice in a menu does: the menu bar's, the tray's own menu on Windows and Linux, and the site's right-click
 * menu. The menus (`menus.ts`, `tray.ts`) build their items with an id each and hand every choice here:
 *
 *  - `ctx@<window>:<token>:<id>`: one choice of the site's right-click menu, back to the page of that window that asked
 *    (`window.__agentesContextMenu`); `ctx:<token>:<id>` without one goes to the window in front;
 *  - `org:<id>`: the Go menu's workspace; `server:<n>`: a server of the list, by its place in it (its window comes
 *    forward when one shows it); `serverNew:<n>`: that server in a window of its own, beside the others;
 *  - `cu:<home>:<agent>`: the tray's Stop on one agent's use of the screen or a browser (`computer-use.ts`);
 *  - `app:<action>`: a fixed action, one of the site's (`SITE_ACTIONS`, a call into the page) or the app's own.
 *
 * A call into the page is a script made of fixed names and JSON-quoted strings (`siteCall`), never a command the page
 * can make; what the page does not handle stays here (servers, Preferences, updates, zoom, quit). A choice for a page
 * goes to the server window in front (or the last one to come forward), never to every window
 * (docs/adr/doug-0156-desktop-multi-server-windows.md).
 */
import { stopChoiceOf } from "./computer-use";
import * as local from "./local-server";
import { currentServerWindow, serverWindowFor } from "./main-ref";
import * as main from "./main-window";
import { SITE_ACTIONS, siteCall } from "./menus";
import { runners } from "./runners";
import * as servers from "./servers";
import { refreshComputerUse } from "./tray";
import * as ui from "./ui-windows";
import { emitTo } from "./windows";

/** The actions the popover owns: updates, quitting (it asks first while agents are working), access requests, the Servers tab and pausing. */
export const POPOVER_ACTIONS: readonly string[] = [
  "updates",
  "quit",
  "requests",
  "thisMac",
  "servers",
  "pause1h",
  "pauseTomorrow",
  "pauseManual",
  "resume",
  "hereRestart",
];

const POPOVER_ACTION_SET = new Set(POPOVER_ACTIONS);
const OWNED_CTX_RE = /^ctx@(\d+):/;
let siteActionSet: Set<string> | null = null;

/** The server window a choice acts on: the one in front, else the last to come forward. */
const target = () => currentServerWindow();

/** A choice for the site. From the menu bar it also brings its window forward (⌘K from Preferences lands in the window, not in a hidden page). */
function toSite(js: string): void {
  const entry = target();
  if (entry) {
    void entry.window.webContents.executeJavaScript(js).catch(() => {});
    main.front(entry.window);
  } else {
    // Nothing open to act on: the window comes, the person asks again from it.
    void main.open(null).catch(() => {});
  }
}

/** A menu bar, tray or right-click choice. */
export function onEvent(id: string): void {
  // `ctx@<window>:…`: the page that asked, by its window; plain `ctx:…`: the window in front.
  const owned = OWNED_CTX_RE.exec(id);
  if (owned || id.startsWith("ctx:")) {
    const rest = owned ? id.slice(owned[0].length) : id.slice(4);
    const at = rest.indexOf(":");
    const win = owned ? serverWindowFor({ id: Number(owned[1]) })?.window : target()?.window;
    if (at > 0 && win) {
      void win.webContents
        .executeJavaScript(siteCall("__agentesContextMenu", [rest.slice(0, at), rest.slice(at + 1)]))
        .catch(() => {});
    }
    return;
  }
  if (id.startsWith("org:")) {
    toSite(siteCall("__agentesMenu", ["org", id.slice(4)]));
    return;
  }
  if (id.startsWith("server:") || id.startsWith("serverNew:")) {
    const fresh = id.startsWith("serverNew:");
    const n = Number(id.slice(fresh ? 10 : 7));
    const server = Number.isInteger(n) ? servers.get().servers[n] : undefined;
    if (server) void main.showUrl(server, { newWindow: fresh }).catch(() => {});
    return;
  }
  const stop = stopChoiceOf(id);
  if (stop) {
    // Nothing to say on failure: an older or busy runner keeps working as before, and the menu looks again.
    void runners
      .stopComputerUse(stop.homeId, stop.agentId)
      .catch(() => false)
      .then(() => refreshComputerUse());
    return;
  }
  if (!id.startsWith("app:")) return;
  const action = id.slice(4);
  if (POPOVER_ACTION_SET.has(action)) {
    // The popover is where these are answered: made (hidden) if it isn't there yet.
    ui.ensurePopover();
    emitTo("popover", "menu://action", action);
    return;
  }
  switch (action) {
    case "prefs":
      ui.present("prefs");
      return;
    case "serversAdd":
      ui.present("welcome");
      return;
    case "open":
      void main.openApp();
      return;
    // File › New window: another window on the server in front, beside it.
    case "newWindow":
      void main.openNewWindow(null).catch(() => {});
      return;
    // The tray's line for the server here (Windows and Linux).
    case "hereStart":
      local.startByHand();
      return;
    case "hereStop":
      void local.holdStopped(null);
      return;
    // The Mac's Servers › this computer's server (ADR 0158): an hour, then it starts again by itself.
    case "hereStop1h":
      void local.holdStopped(60);
      return;
    case "reload":
      toSite("location.reload()");
      return;
    case "print":
      target()?.window.webContents.print();
      return;
    case "zoomIn":
      main.applyZoom(1);
      return;
    case "zoomOut":
      main.applyZoom(-1);
      return;
    case "zoomReset":
      main.applyZoom(0);
      return;
    default:
      siteActionSet ??= new Set(SITE_ACTIONS.map(([name]) => name));
      if (siteActionSet.has(action)) toSite(siteCall("__agentesMenu", [action]));
  }
}
