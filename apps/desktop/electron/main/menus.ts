/**
 * The app's menus: the menu bar (with the servers it opens), the tray's own menu on Windows and Linux (tray.ts), and the
 * site's right-click menu when the person chose the system's look. The popover sends every label in the app's language
 * (`app_menu_set`, the pairing dialog's too); the site sends what its right-click menu has (`context_menu`) and the
 * system draws it. What the site handles goes back to it through `window.__agentesMenu(action)` and
 * `window.__agentesContextMenu(token, id)`, a call into the page, never a command the page can make; the rest stays here
 * (servers, Preferences, updates, zoom, quit).
 *
 * This file holds the rules (what a menu has, what it checks, the labels and the zoom the menus show) and builds the
 * menus as Electron's templates; what a choice does is `menu-actions.ts`, which the entry hands to `setChooser`.
 */
import type { MenuItemConstructorOptions } from "electron";
import { api } from "./api";
import { isHere, phase } from "./local-server";
import { systemNotify } from "./notify";
import { isMac } from "./paths";
import { runners } from "./runners";
import * as servers from "./servers";
import { serverName } from "./workspaces";

/** Menu bar items the site handles, with their shortcut (the site's own keys win: it handles them first). */
export const SITE_ACTIONS: ReadonlyArray<readonly [string, string | null]> = [
  ["newChannel", "CmdOrCtrl+Shift+N"],
  ["newAgent", null],
  ["search", "CmdOrCtrl+K"],
  ["back", "CmdOrCtrl+["],
  ["forward", "CmdOrCtrl+]"],
  ["toggleSidebar", "CmdOrCtrl+\\"],
  ["goHome", "CmdOrCtrl+1"],
  ["goWaiting", "CmdOrCtrl+2"],
  ["goTasks", "CmdOrCtrl+3"],
  ["goWiki", "CmdOrCtrl+4"],
  ["goDrive", "CmdOrCtrl+5"],
  ["orgSettings", "CmdOrCtrl+Shift+,"],
];

/** Zoom steps of the main window (⌘+ / ⌘− / ⌘0). */
export const ZOOM_STEPS: readonly number[] = [0.67, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75];
const BASE_ZOOM = ZOOM_STEPS.indexOf(1.0);

export const MAX_LABEL = 120;
export const MAX_LABELS = 100;
export const MAX_LABEL_KEY = 40;
export const MAX_ITEMS = 60;

// ───────────────────────────── state the menus show ─────────────────────────────

let zoomAt: number | null = null;
let labelsNow: Record<string, string> = {};
let orgsNow: Array<[string, string]> = [];

/** What a choice does (`menu-actions.ts`); nothing until the entry says. */
let choose: (id: string) => void = () => {};
export function setChooser(next: (id: string) => void): void {
  choose = next;
}

/** What changed in the menus: the tray lists the same labels and servers. */
let onChanged: () => void = () => {};
export function setOnChanged(next: () => void): void {
  onChanged = next;
}

const labelListeners: Array<(next: Record<string, string>) => void> = [];
/** Called with each new set of labels, for what waits on the app's language (a system dialog). */
export function onLabels(listener: (next: Record<string, string>) => void): void {
  labelListeners.push(listener);
}

/** The labels the popover sent last (empty before it did). */
export const labels = (): Record<string, string> => ({ ...labelsNow });

/** An organization's name from the site's last list (the Go menu's). */
export const orgName = (id: string): string | null => orgsNow.find(([org]) => org === id)?.[1] ?? null;

/** The zoom kept from last time (window-state.ts): applied when the window is made. */
export function restoreZoom(step: number): number {
  const at = Math.min(Math.max(0, Math.floor(step)), ZOOM_STEPS.length - 1);
  zoomAt = at;
  return ZOOM_STEPS[at] ?? 1;
}

export const currentZoom = (): number => ZOOM_STEPS[zoomAt ?? BASE_ZOOM] ?? 1;

/** One step in or out (`by` ±1), or back to 100% (`by` 0). Returns the new scale. */
export function stepZoom(by: number): number {
  const next = by === 0 ? BASE_ZOOM : Math.min(Math.max((zoomAt ?? BASE_ZOOM) + by, 0), ZOOM_STEPS.length - 1);
  zoomAt = next;
  return ZOOM_STEPS[next] ?? 1;
}

/** The page's own call for `fn` (a fixed id, its arguments quoted as JSON): a script, never a command the page can make. */
export function siteCall(fn: string, args: readonly string[]): string {
  return `window.${fn}?.(${args.map((a) => JSON.stringify(a)).join(",")})`;
}

// ───────────────────────────── the popover's labels ─────────────────────────────

/** The popover's labels for the menu bar (it knows the app's language); only the popover sets them. */
export function setLabels(next: unknown): void {
  if (typeof next !== "object" || next === null || Array.isArray(next)) throw "bad labels";
  const entries = Object.entries(next as Record<string, unknown>);
  if (
    entries.length > MAX_LABELS ||
    entries.some(
      ([key, value]) => key.length > MAX_LABEL_KEY || typeof value !== "string" || Array.from(value).length > MAX_LABEL,
    )
  ) {
    throw "bad labels";
  }
  labelsNow = Object.fromEntries(entries as Array<[string, string]>);
  onChanged();
  for (const listener of labelListeners) listener(labels());
  rebuild();
}

/** The site's organizations (`this_mac` `orgs`, already checked), for the Go menu; whether they changed. */
export function setOrgs(orgs: ReadonlyArray<{ id: string; name: string }>): boolean {
  const next = orgs.map((o): [string, string] => [o.id, o.name]);
  if (JSON.stringify(next) === JSON.stringify(orgsNow)) return false;
  orgsNow = next;
  rebuild();
  return true;
}

/** A download finished: a notification with its name, in the app's language. */
export function downloaded(name: string): void {
  void systemNotify(labelsNow.downloaded ?? "Download", name);
}

/** The server list changed (chosen, removed): the menus that list them. */
export function serversChanged(): void {
  rebuild();
  onChanged();
}

// ───────────────────────────── the menus' templates ─────────────────────────────

type Template = MenuItemConstructorOptions;
type Say = (key: string) => string;

const say =
  (labelsIn: Record<string, string>): Say =>
  (key) =>
    labelsIn[key] ?? key;

const item = (id: string, label: string, accelerator?: string | null, extra: Template = {}): Template => ({
  label,
  ...(accelerator ? { accelerator } : {}),
  click: () => choose(id),
  ...extra,
});

/** What the server here's submenu says of it: its state, and whether Stop (running or on its way) or Start fits. */
export function hereState(now: string): { state: string; up: boolean } {
  switch (now) {
    case "running":
      return { state: "serverRunning", up: true };
    case "starting":
    case "updating":
    case "restarting":
      return { state: "serverStarting", up: true };
    case "failing":
      return { state: "serverFailing", up: false };
    default:
      return { state: "serverStopped", up: false };
  }
}

/**
 * "Servers › DougBot on this Mac ›" (ADR 0158): its state, Open (✓ when the window is on it), then Restart, Stop for an
 * hour and Stop until Start, or Start now.
 */
function hereMenu(l: Say, name: string, n: number, current: boolean): Template {
  const { state, up } = hereState(phase());
  const submenu: Template[] = [
    { label: l(state), enabled: false },
    { label: l("serverOpen"), type: "checkbox", checked: current, click: () => choose(`server:${n}`) },
    { type: "separator" },
  ];
  if (up) {
    submenu.push(
      item("app:hereRestart", l("serverRestart")),
      item("app:hereStop1h", l("serverStop1h")),
      item("app:hereStop", l("serverStopHeld")),
    );
  } else {
    submenu.push(item("app:hereStart", l("serverStartNow")));
  }
  return { label: name, submenu };
}

/** "Servers ›": the servers this app opens (✓ the one open now), then Add a server… and Manage servers…. */
export function serversMenu(l: Say = say(labelsNow)): Template {
  const file = servers.get();
  const submenu: Template[] = [];
  file.servers.forEach((server, n) => {
    // Named as everywhere else in the app: DougBot, the server here by what it is, any other by its host.
    const here = isHere(server) ? l("serverTitle") : null;
    const name = serverName(server, "DougBot", here);
    const current = file.current === server;
    if (here !== null) {
      submenu.push(hereMenu(l, name, n, current));
      return;
    }
    submenu.push({ label: name, type: "checkbox", checked: current, click: () => choose(`server:${n}`) });
  });
  if (file.servers.length > 0) submenu.push({ type: "separator" });
  submenu.push(item("app:serversAdd", l("serversAdd")), item("app:servers", l("serversManage")));
  return { label: l("servers"), submenu };
}

/** The menu bar, with the popover's labels (a missing one falls back to the key, never empty). */
export function appMenuTemplate(
  labelsIn: Record<string, string>,
  orgs: ReadonlyArray<readonly [string, string]>,
  agentsWork: boolean,
  appName = "DougBot",
): Template[] {
  const l = say(labelsIn);
  const site = (key: string): Template => {
    const shortcut = SITE_ACTIONS.find(([action]) => action === key)?.[1] ?? null;
    return item(`app:${key}`, l(key), shortcut);
  };
  const own = (key: string, shortcut: string | null = null): Template => item(`app:${key}`, l(key), shortcut);
  const sep: Template = { type: "separator" };
  const app: Template = {
    label: appName,
    submenu: [
      { role: "about", label: l("about") },
      own("updates"),
      sep,
      own("prefs", "CmdOrCtrl+,"),
      serversMenu(l),
      site("orgSettings"),
      sep,
      { role: "services", label: l("services") },
      sep,
      { role: "hide", label: l("hide") },
      { role: "hideOthers", label: l("hideOthers") },
      { role: "unhide", label: l("showAll") },
      sep,
      own("quit", "CmdOrCtrl+Q"),
    ],
  };
  const file: Template = {
    label: l("file"),
    submenu: [
      site("newChannel"),
      site("newAgent"),
      sep,
      site("search"),
      sep,
      own("print", "CmdOrCtrl+P"),
      sep,
      { role: "close", label: l("closeWindow") },
    ],
  };
  const edit: Template = {
    label: l("edit"),
    submenu: [
      { role: "undo", label: l("undo") },
      { role: "redo", label: l("redo") },
      sep,
      { role: "cut", label: l("cut") },
      { role: "copy", label: l("copy") },
      { role: "paste", label: l("paste") },
      { role: "selectAll", label: l("selectAll") },
    ],
  };
  const view: Template = {
    label: l("view"),
    submenu: [
      site("back"),
      site("forward"),
      own("reload", "CmdOrCtrl+R"),
      sep,
      site("toggleSidebar"),
      sep,
      own("zoomIn", "CmdOrCtrl+="),
      own("zoomOut", "CmdOrCtrl+-"),
      own("zoomReset", "CmdOrCtrl+0"),
      sep,
      { role: "togglefullscreen", label: l("fullscreen") },
    ],
  };
  const goItems: Template[] = [site("goHome"), site("goWaiting"), site("goTasks"), site("goWiki"), site("goDrive")];
  // The person's organizations, ⌘⌥1–9 for the first nine (Slack's ⌘1–9 for workspaces; ⌘1–5 are sections).
  if (orgs.length > 0) {
    goItems.push(sep);
    orgs.forEach(([id, name], n) => {
      goItems.push({
        label: name,
        ...(n < 9 ? { accelerator: `CmdOrCtrl+Alt+${n + 1}` } : {}),
        click: () => choose(`org:${id}`),
      });
    });
  }
  const go: Template = { label: l("go"), submenu: goItems };
  const windowItems: Template[] = [{ role: "minimize", label: l("minimize") }, { role: "zoom", label: l("zoom") }, sep];
  // This computer's own items only while agents work on it.
  if (agentsWork) windowItems.push(own("thisMac"), own("requests"), sep);
  windowItems.push({ role: "front", label: l("bringAllToFront") });
  const window: Template = { label: l("window"), role: "window", submenu: windowItems };
  // Empty on purpose: the Mac puts its search of every menu item there.
  const help: Template = { label: l("help"), role: "help", submenu: [] };
  return [app, file, edit, view, go, window, help];
}

/** The menu bar again, with the labels, servers and organizations it has now. The Mac's only. */
export function rebuild(): void {
  // Windows and Linux would show it inside every window, the popover too: the menu bar is the Mac's.
  if (!isMac()) return;
  if (Object.keys(labelsNow).length === 0) return; // the popover hasn't sent them yet
  const { Menu, app } = api();
  app.setAboutPanelOptions({
    applicationName: app.getName(),
    applicationVersion: app.getVersion(),
    // The license's required attribution (NOTICE, AGPL-3.0 section 7(b)); never removed.
    copyright:
      "Based on agentes.chat by Codari Global, LLC\nCopyright © 2026 Codari Global, LLC and contributors\nAGPL-3.0-only, with no warranty",
  });
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(appMenuTemplate(labelsNow, orgsNow, runners.anyPaired(), app.getName())),
  );
}

/** The server here changed phase: the Mac's menu bar says so (rebuilt only when what it shows changed). */
let shown: string | null = null;
export function hereChanged(): void {
  const now = JSON.stringify(hereState(phase()));
  if (shown === now) return;
  shown = now;
  rebuild();
}

/** Windows and Linux show no menu bar of the app. At start. */
export function removeMenuBar(): void {
  if (isMac()) return;
  api().Menu.setApplicationMenu(null);
}

// ───────────────────────────── the site's right-click menu ─────────────────────────────

/** One choice of the site's right-click menu. */
export type ContextItem =
  | { type: "item"; id: string; label: string; disabled?: boolean }
  | { type: "header"; label: string }
  | { type: "separator" }
  | { type: "submenu"; label: string; items: ContextItem[] };

export const validId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 64 && /^[A-Za-z0-9._-]+$/.test(id);

const labelOk = (label: unknown, empty: boolean): label is string =>
  typeof label === "string" && (empty || label.length > 0) && Array.from(label).length <= MAX_LABEL;

/** The menu checked: few items, short labels, plain ids, one level of submenus. Throws the word. */
export function check(items: unknown, depth = 0, count: { n: number } = { n: 0 }): ContextItem[] {
  if (!Array.isArray(items)) throw "bad item";
  const out: ContextItem[] = [];
  for (const raw of items as unknown[]) {
    count.n += 1;
    if (count.n > MAX_ITEMS) throw "too many items";
    if (typeof raw !== "object" || raw === null) throw "bad item";
    const entry = raw as Record<string, unknown>;
    switch (entry.type) {
      case "item":
        if (!validId(entry.id) || !labelOk(entry.label, false)) throw "bad item";
        out.push({ type: "item", id: entry.id, label: entry.label as string, disabled: entry.disabled === true });
        break;
      case "header":
        if (!labelOk(entry.label, true)) throw "bad header";
        out.push({ type: "header", label: entry.label as string });
        break;
      case "separator":
        out.push({ type: "separator" });
        break;
      case "submenu":
        if (depth > 0 || !labelOk(entry.label, false)) throw "bad submenu";
        out.push({ type: "submenu", label: entry.label as string, items: check(entry.items, depth + 1, count) });
        break;
      default:
        throw "bad item";
    }
  }
  return out;
}

/** The right-click menu as Electron's template: each choice is `ctx:<token>:<id>`. */
export function contextTemplate(token: number, items: readonly ContextItem[]): Template[] {
  return items.map((entry): Template => {
    if (entry.type === "item") {
      return { label: entry.label, enabled: !entry.disabled, click: () => choose(`ctx:${token}:${entry.id}`) };
    }
    if (entry.type === "header") return { label: entry.label, enabled: false };
    if (entry.type === "submenu") return { label: entry.label, submenu: contextTemplate(token, entry.items) };
    return { type: "separator" };
  });
}

/** The token the page chose for one menu: a whole number. */
export const goodToken = (token: unknown): token is number =>
  typeof token === "number" && Number.isInteger(token) && token >= 0 && token <= 4_294_967_295;

/** For tests. */
export function resetMenus(): void {
  zoomAt = null;
  labelsNow = {};
  orgsNow = [];
  shown = null;
  choose = () => {};
  onChanged = () => {};
}
