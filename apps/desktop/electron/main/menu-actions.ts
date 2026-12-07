/**
 * What a choice in a menu does: the menu bar's, the tray's own menu on Windows and Linux, and the site's right-click
 * menu. The menus (`menus.ts`, `tray.ts`) build their items with an id each and hand every choice here:
 *
 *  - `ctx:<token>:<id>`: one choice of the site's right-click menu, back to the page (`window.__agentesContextMenu`);
 *  - `org:<id>`: the Go menu's workspace; `server:<n>`: a server of the list, by its place in it;
 *  - `cu:<home>:<agent>`: the tray's Stop on one agent's use of the screen or a browser (`computer-use.ts`);
 *  - `app:<action>`: a fixed action, one of the site's (`SITE_ACTIONS`, a call into the page) or the app's own.
 *
 * A call into the page is a script made of fixed names and JSON-quoted strings (`siteCall`), never a command the page
 * can make; what the page does not handle stays here (servers, Preferences, updates, zoom, quit).
 */
import { stopChoiceOf } from "./computer-use";
import * as local from "./local-server";
import { mainWindow } from "./main-ref";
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

/** A choice for the site. From the menu bar it also brings the window forward (⌘K from Preferences lands in the window, not in a hidden page). */
function toSite(js: string): void {
  const win = mainWindow();
  if (win) {
    void win.webContents.executeJavaScript(js).catch(() => {});
    void main.open(null).catch(() => {});
  } else {
    // Nothing open to act on: the window comes, the person asks again from it.
    void main.open(null).catch(() => {});
  }
}

/** A menu bar, tray or right-click choice. */
export function onEvent(id: string): void {
  if (id.startsWith("ctx:")) {
    const rest = id.slice(4);
    const at = rest.indexOf(":");
    const win = mainWindow();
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
  if (id.startsWith("server:")) {
    const n = Number(id.slice(7));
    const server = Number.isInteger(n) ? servers.get().servers[n] : undefined;
    if (server) void main.showUrl(server).catch(() => {});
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
  if (POPOVER_ACTIONS.includes(action)) {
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
      mainWindow()?.webContents.print();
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
      if (SITE_ACTIONS.some(([name]) => name === action)) toSite(siteCall("__agentesMenu", [action]));
  }
}
