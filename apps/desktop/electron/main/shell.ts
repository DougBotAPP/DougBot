/**
 * The window layer, wired: what the modules of the main process ask of the windows (`registerHooks`), the commands that
 * are about a window (`register`), the main window's own channels, and the few things the app does when the system asks
 * (a click on the Dock icon, a second launch). `installShell` is called once, by the entry, before the app is ready;
 * `openFirstWindows` once it is, with what the computer's side learned at start.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { api } from "./api";
import * as appIcon from "./app-icon";
import { bootInfo, precompute } from "./boot-info";
import * as cover from "./cover";
import { openUrl } from "./external";
import * as graphics from "./graphics";
import * as homeWidgets from "./home-widgets";
import type { BootResult } from "./hooks";
import { type AppHooks, registerHooks, type WindowName } from "./hooks";
import { register } from "./ipc";
import * as island from "./island";
import { type AppExit, beginQuit, reopen } from "./lifecycle";
import * as localApps from "./local-apps";
import * as local from "./local-server";
import { allServerWindows, openServerOrigins } from "./main-ref";
import * as main from "./main-window";
import * as menuActions from "./menu-actions";
import * as menus from "./menus";
import * as notch from "./notch";
import { takeNoticeClick } from "./notify";
import { appConfigDir, inspectorBuild, isMac } from "./paths";
import * as pointer from "./pointer";
import { hardenSession, installProtocol } from "./protocol";
import { runners } from "./runners";
import { writePrivate } from "./server-folder";
import * as servers from "./servers";
import * as sessions from "./sessions";
import * as tray from "./tray";
import * as ui from "./ui-windows";
import * as windowState from "./window-state";

interface ShellPrefs {
  trayVisible?: boolean;
  notchOn?: boolean;
  notchSpot?: notch.IslandSpot;
}

const VALID_SPOTS: readonly notch.IslandSpot[] = ["bar", "below", "left", "right"];
let cachedShellPrefs: ShellPrefs | null = null;

function shellPrefsFile(): string {
  return join(appConfigDir(), "shell-prefs.json");
}

function readShellPrefs(): ShellPrefs {
  if (cachedShellPrefs) return cachedShellPrefs;
  try {
    const raw = JSON.parse(readFileSync(shellPrefsFile(), "utf8")) as Record<string, unknown>;
    const prefs: ShellPrefs = {};
    if (typeof raw.trayVisible === "boolean") prefs.trayVisible = raw.trayVisible;
    if (typeof raw.notchOn === "boolean") prefs.notchOn = raw.notchOn;
    if (typeof raw.notchSpot === "string" && (VALID_SPOTS as readonly string[]).includes(raw.notchSpot)) {
      prefs.notchSpot = raw.notchSpot as notch.IslandSpot;
    }
    cachedShellPrefs = prefs;
    return prefs;
  } catch {
    cachedShellPrefs = {};
    return cachedShellPrefs;
  }
}

function saveShellPrefs(patch: Partial<ShellPrefs>): void {
  const prev = readShellPrefs();
  const next: ShellPrefs = { ...prev, ...patch };
  if (prev.trayVisible === next.trayVisible && prev.notchOn === next.notchOn && prev.notchSpot === next.notchSpot) {
    return;
  }
  cachedShellPrefs = next;
  try {
    mkdirSync(appConfigDir(), { recursive: true });
    writePrivate(shellPrefsFile(), JSON.stringify(next), true);
  } catch {
    // Non-fatal: defaults still apply on next boot.
  }
}

/** For tests. */
export function resetShellPrefs(): void {
  cachedShellPrefs = null;
}

/** How long after a start at login an activation of the app is the system's own, not a click on its icon. */
const LOGIN_ACTIVATION_MS = 3000;
let startedInBackground = false;
let openedAt = 0;

/** The hooks the modules of the main process call. */
export function windowHooks(): Partial<AppHooks> {
  return {
    ready: (started) => openFirstWindows(started),
    resizePage: ui.resizePage,
    mainPageUrl: main.pageUrl,
    openOwnerLink: openUrl,
    showUrl: (url, options) => main.showUrl(url, options),
    openOrigins: () => [...openServerOrigins()],
    serverMoved: main.serverMoved,
    serverRemoved: main.serverRemoved,
    openLocalApp: (orgId, appId) => localApps.openLocalAppWindow({ orgId, appId }),
    openMain: (page) => {
      if (page) {
        try {
          return main.open(new URL(page));
        } catch {
          // Not an address: the app opens as it does for a click on its icon.
        }
      }
      return main.openApp();
    },
    hideMain: main.hideMain,
    followMove: main.followMove,
    present: (name: WindowName) => {
      if (name === "notch" || name === "pointer") throw `unknown window: ${name}`;
      ui.present(name);
    },
    prepareToLeave: () => {
      // Every server window's place is kept and every window hides at once; the children then stop in peace.
      cover.dispose();
      const shown = allServerWindows();
      for (const entry of shown) windowState.remember(entry.window, false, Date.now(), entry.serverOrigin);
      windowState.flushNow();
      main.setLeaving();
      ui.setLeaving();
      for (const entry of shown) entry.window.hide();
      notch.window()?.hide();
      pointer.uninstallShortcuts();
      pointer.hide();
      ui.hideAll();
      localApps.closeAllLocalAppWindows();
      homeWidgets.shutdownHomeWidgets();
    },
    details: graphics.details,
    welcomeHidden: ui.welcomeHidden,
    destroyWelcome: ui.destroyWelcome,
    coverOverServerHere: cover.overServerHere,
    coverServerHereReady: (recovered) => void cover.serverHereReady(recovered).catch(() => {}),
    refreshTray: () => {
      // The Mac's menu bar has the server here's state and Stop or Start; the other systems' tray has its own menu.
      if (isMac()) {
        menus.hereChanged();
        if (readShellPrefs().trayVisible === undefined && (runners.anyPaired() || local.runs())) {
          tray.setVisible(true);
        }
      } else tray.refresh();
    },
    serversChanged: menus.serversChanged,
    menuLabels: menus.labels,
    workspaceNotice: main.workspaceNotice,
    islandTell: (before, after) => void island.tell(before, after).catch(() => {}),
  };
}

/**
 * The commands that are about a window: showing and hiding them, the tray, the menus, the notch and its island, the main
 * window's bridge and the cover. Each answers the windows `shared/commands.ts` lists it for, and the ones that check
 * their caller say which (`register`'s third argument). No Electron here: `exit` is how the app leaves and opens again.
 */
export function registerWindowCommands(exit: AppExit): void {
  ui.registerCommands(() => void beginQuit(exit));
  main.registerCommands();
  cover.registerCommands(graphics.details);
  notch.registerCommands();
  island.registerCommands(main.open, main.openApp);
  pointer.registerCommands(main.open);
  register("set_tray_state", (args) => tray.setState(args.state));
  register(
    "tray_visible",
    (args) => {
      const show = args.show === true;
      saveShellPrefs({ trayVisible: show });
      tray.setVisible(show);
    },
    ["popover", "prefs"],
  );
  register("app_menu_set", (args) => menus.setLabels(args.labels), ["popover"]);
  register("compat_get", () => graphics.compatGet(), ["prefs"]);
  register("compat_set", (args) => graphics.compatSet(args.on === true), ["prefs"]);
  // Preferences' Reopen now: a setting that only takes effect when the app starts (Compatibility mode).
  register("app_reopen", () => void reopen(exit));
}

/** Registers the window layer's hooks, commands and channels. Once, before the app is ready. */
export function installShell(): void {
  const { app } = api();
  registerHooks(windowHooks());

  menus.setChooser(menuActions.onEvent);
  menus.setOnChanged(() => tray.refresh());
  tray.setActions({ choose: menuActions.onEvent, clicked: () => ui.togglePopover() });
  ui.setAnchor(tray.bounds);
  ui.setPopoverClosedHook(() => main.setNotListening());
  ui.setPopoverBusyCheck(() => main.hasWaitingThisMac());
  main.setPopoverReadyHook(() => ui.markPopoverReady());
  notch.setConfigChangedHook((on, spot) => saveShellPrefs({ notchOn: on, notchSpot: spot }));

  registerWindowCommands(app);
  main.installChannels();
  localApps.installLocalAppIpc();

  // Nothing but the app's own code attaches a web view to a window, and every page it opens is one it made.
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => event.preventDefault());
    // A test build (never a release) opens the page's developer tools with F12 or ⌘⌥I / Ctrl+Shift+I.
    if (inspectorBuild()) {
      contents.on("before-input-event", (event, input) => {
        const letter = input.key.toLowerCase() === "i";
        const chord = (input.meta && input.alt && letter) || (input.control && input.shift && letter);
        if (input.type === "keyDown" && (input.key === "F12" || chord)) {
          event.preventDefault();
          contents.toggleDevTools();
        }
      });
    }
  });
  // A click on the Dock icon: bring the app's window back.
  app.on("activate", () => {
    // The system may say the app is activated as a login item starts it in the background: that is no click.
    if (startedInBackground && Date.now() - openedAt < LOGIN_ACTIVATION_MS) return;
    // A click on a notification of the server here brings the app forward: the popover, which says why.
    if (takeNoticeClick()) ui.present("popover");
    else void main.openApp();
  });
}

/** Once the app is ready: the sessions' policy, the pages' scheme, the facts the server windows' pages read, and what they show first. */
export function prepareSession(): void {
  installProtocol({ theme: () => cover.savedTheme() });
  const isServerPage = (url: string) => {
    try {
      return servers.get().servers.includes(new URL(url).origin);
    } catch {
      return false;
    }
  };
  // Every session a server window loads in gets the same policy and downloads: the default one now, a server's own
  // partition when its first window is made (docs/adr/doug-0156-desktop-multi-server-windows.md).
  sessions.setSessionPreparer((target) => {
    hardenSession(isServerPage, target);
    main.wireDownloads(target);
  });
  sessions.prepare(sessions.DEFAULT_PARTITION);
  graphics.publishFacts();
  precompute();
  // The main window's page may ask for them the moment it starts: in memory, no disk and no program.
  void bootInfo;
}

/**
 * What opens first, as the computer's side learned at start: the main window (with its cover) at once, the first run's
 * window while there is no server, the setup a macOS "Quit & Reopen" interrupted, and the menu bar's popover made
 * (hidden) shortly after.
 */
export function openFirstWindows(started: BootResult): void {
  const { atLogin, resume } = started;
  startedInBackground = atLogin;
  openedAt = Date.now();
  menus.seedDefaultLabels();
  tray.create();
  menus.removeMenuBar();
  if (isMac()) {
    const prefs = readShellPrefs();
    const showTray = prefs.trayVisible ?? (runners.anyPaired() || local.runs());
    if (showTray) tray.setVisible(true);
    if (prefs.notchOn !== false) void notch.setEnabled(true, prefs.notchSpot ?? "bar").catch(() => {});
  }
  // Started at login: in the background (the popover, the tray). Opened by hand: the main window on the server open
  // now, or the first run while there is none. Opened again by macOS in the middle of a setup (the "Quit & Reopen"
  // after a permission): the main window on the page it showed, and the setup's window over it.
  if (servers.current() === null) {
    ui.present("welcome");
  } else if (!atLogin) {
    let page: URL | null = null;
    try {
      page = resume?.page ? new URL(resume.page) : null;
    } catch {
      page = null;
    }
    // Every server that had a window at the last quit opens again, side by side; the one last chosen in front.
    void main.openAtStart(page).catch(() => {});
  }
  if (resume) ui.present(resume.window);
  // The last opening with the graphics card never painted: this one draws without it, and Preferences says so (when it
  // next opens, after a start at login).
  if (graphics.fallBack() && !atLogin) ui.present("prefs");
  // The app icon picked on this computer (ADR 0179).
  appIcon.show();
  ui.prewarmPopover();
  pointer.installShortcuts();
  if (!atLogin && !resume && servers.current() !== null && pointer.needsSetup()) {
    pointer.requestSetup();
    ui.present("welcome");
  }
}
