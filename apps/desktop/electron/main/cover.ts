/**
 * The main window's cover: a page of the app itself (`cover.html`, local) over the server's page, so the window is
 * never blank. It shows when the app opens (at least 0.6 s), whenever the page loads whole again (⌘R, the system ending
 * the page, switching servers) and while the server can't be reached; it goes when the page says it painted
 * (`page_ready`). The cover only asks the server open now whether it answers, to tell offline from down, and may only
 * ask to load the page again or to step aside (`COVER_COMMANDS`).
 *
 * It is a `WebContentsView` laid over the site's own web contents, as large as the window, with the `cover` preload,
 * and it is *closed* once it has faded: its page, its timers and its process memory go until the next whole load
 * (`show` makes it again).
 *
 * A page that never paints while its server answers (seen on macOS: the web cache left it stuck, and only clearing it
 * brought the site back) is never left as a blank window: the cover loads it again, then again with that cache cleared
 * (`clearCache`: cookies and the site's storage stay: no one is signed out, nothing typed is lost), and then says it
 * didn't open. An opening that never painted clears that cache on the next one, and each step is written to the
 * window's log (`window.log` in the app's log folder).
 *
 * A page that shows but never says so is never hidden behind the cover either: a navigation that the cover covered but
 * that left the page as it was (a download, a link the window refused, a load aborted) lifts it at once when that page
 * had painted (`loadSettled`), and before each of those steps the cover asks whether the server's page is on screen
 * after all (`cover_check_page`, from the first check on): the app drawn, or the site's own error box. Only `page_ready` clears the opening's
 * marker, so a page lifted this way still counts as unpainted for the graphics card's fallback.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WebContentsView } from "electron";
import { api } from "./api";
import { GPU_LOADED, GPU_LOADING, marker, PENDING_FILE } from "./graphics";
import { register } from "./ipc";
import { answersWithin, isHere } from "./local-server";
import { mainFocused, mainWindow } from "./main-ref";
import { appConfigDir, appLogDir, appRoot, inspectorBuild } from "./paths";
import { appPage, SCHEME } from "./protocol";
import * as servers from "./servers";
import { appVersion } from "./version";
import { registerPage, unregisterPage } from "./windows";

export const LABEL = "main-cover";

/** The splash when the app opens stays at least this long, even when the site is ready sooner: the intro's length (the tile's pop and the start of the Doug's walk, packages/ui motion/doug-walk.ts) and a beat; a page ready sooner sends him flying into his place (`FADE_LONG_MS`). */
export const OPENING_MS = 600;
/** The cover fades out (`WALK.exit`, 260 ms in packages/ui motion/doug-walk.ts) before it is closed. */
export const FADE_MS = 260;
/** Its way out when the Doug may still be walking (the opening, a workspace switch): he flies into his place first (`WALK.fly` + `WALK.exit`, rounded up). */
export const FADE_LONG_MS = 600;
/** A workspace switch's words count for the page load that follows them within this. */
export const NOTE_FRESH_MS = 10_000;
/** The DougBot ground (`--db-palco`, packages/ui dougbot-tokens.css), before the cover's page paints. */
export const SKY = "#0a0a0a";
/** The person's theme in DougBot ("light", "dark" or "system"), as the site said it the last time it painted (`page_ready`): the window's ground and the cover follow it from the next opening, not only the system's. */
export const THEME_FILE = "theme";
export { PENDING_FILE };

export interface Note {
  title: string;
  line: string;
}

interface Shown {
  /** Since when it covers the site (ms), and for how long at least; null when hidden. */
  since: { at: number; min: number } | null;
  /** Each showing gets a new one: a late hide meant for an earlier showing does nothing. */
  generation: number;
  /** The words of a workspace switch the site said is loading (`note`), for the next showing. */
  note: { words: Note; at: number } | null;
  /** This showing plays the Doug walking (the opening, a switch): its way out is `FADE_LONG_MS`. */
  longExit: boolean;
  /** `hide` told the cover's page to fade and its timers are stopped: the page is on its way out and inert until `show` wakes it again. */
  fading: boolean;
}

const shown: Shown = { since: null, generation: 0, note: null, longExit: false, fading: false };
/** The document on screen now said it painted (`pageReady`); a new document (`newDocument`) hasn't yet. */
let documentPainted = false;
let view: WebContentsView | null = null;
let followSize: (() => void) | null = null;

// ───────────────────────────── the theme ─────────────────────────────

export type Theme = "light" | "dark";

/** The person's own light or dark (`THEME_FILE`); null when they follow the system's, or the site never said. */
export function savedTheme(dir: string = appConfigDir()): Theme | null {
  try {
    const text = readFileSync(join(dir, THEME_FILE), "utf8").trim();
    return text === "light" || text === "dark" ? text : null;
  } catch {
    return null;
  }
}

/** Keeps the theme the site painted with ("light", "dark" or "system"; anything else is ignored), written only when it changed. */
export function rememberTheme(theme: unknown, dir: string = appConfigDir()): void {
  if (theme !== "light" && theme !== "dark" && theme !== "system") return;
  const path = join(dir, THEME_FILE);
  try {
    if (readFileSync(path, "utf8").trim() === theme) return;
  } catch {
    // Not kept yet.
  }
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, theme);
  } catch {
    // The folder is read-only: the theme isn't kept.
  }
}

/** The window's ground before a page paints: the site's own background, never the web view's white. */
export const backdrop = (dark: boolean): string => (dark ? "#0a0a09" : "#f8f8f6");

/** The ground for the person's theme, else the system's. */
export function ground(systemDark: boolean, dir?: string): string {
  const own = savedTheme(dir);
  return backdrop(own ? own === "dark" : systemDark);
}

/**
 * The script that sets the cover's `data-theme` before it paints. It runs where `<html>` doesn't exist yet and sets it
 * once parsed; where it exists already, at once. (The packed pages get it from `protocol.ts` `withTheme` before a byte
 * is parsed; this is for a page served any other way, the development server's.)
 */
export const themeScript = (name: Theme): string =>
  `(() => { const set = () => document.documentElement && document.documentElement.setAttribute("data-theme", ${JSON.stringify(name)}); if (document.documentElement) set(); else document.addEventListener("DOMContentLoaded", set, { once: true }); })();`;

// ───────────────────────────── the log and the marker ─────────────────────────────

/** One line in the window's log: what the cover did to bring a stuck page back, to learn why it got stuck. */
export function logLine(what: string): void {
  try {
    const dir = appLogDir();
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "window.log"), `${Math.floor(Date.now() / 1000)} ${appVersion()} ${what}\n`);
  } catch {
    // No log folder to write to.
  }
}

const pendingPath = (): string => join(appConfigDir(), PENDING_FILE);

/** The page's HTTP status as the engine received it says the site's page arrived: an error status is a page too (a proxy's 502 for a server that is down), but never the site's, so it never paints. */
export const arrived = (status: number | null | undefined): boolean =>
  typeof status === "number" && status >= 200 && status <= 399;

/**
 * The site's page finished loading (on Linux, on the graphics card, before it painted): when the engine's own answer for
 * it is the page, the opening's marker says it arrived, so a window that then stays black falls back at the next opening
 * (graphics.ts `decide`). A load that failed (offline, the server down, a proxy's error page) leaves it as it was.
 */
export function siteLoaded(status: number | null | undefined, path: string = pendingPath()): void {
  try {
    if (readFileSync(path, "utf8") !== GPU_LOADING) return;
    if (arrived(status)) writeFileSync(path, GPU_LOADED);
  } catch {
    // No marker: nothing to say.
  }
}

/** This opening's page arrived on the graphics card and never painted: its window may be black. */
export function unpaintedOnGpu(path: string = pendingPath()): boolean {
  try {
    return readFileSync(path, "utf8") === GPU_LOADED;
  } catch {
    return false;
  }
}

/** What the window's Copy details says: the system details line, the server, the last lines of `window.log`. */
export function windowDetails(details: string, server: string, log: string): string {
  const lines = log.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const tail = lines.slice(Math.max(0, lines.length - 40)).join("\n");
  return `${details}\nserver: ${server}\n\nwindow.log:\n${tail}\n`;
}

// ───────────────────────────── the page ─────────────────────────────

const site = (): URL | null => servers.current();

/** The site, from its server again (a first load that never arrived leaves nothing to reload). */
export function loadAgain(): void {
  const window = mainWindow();
  const target = site();
  if (window && target) void window.webContents.loadURL(target.href).catch(() => {});
}

/**
 * Empties the web cache (on disk and in memory) and the service worker's copies of the site's files (Cache Storage:
 * apps/web `sw.js` keeps the built files there in the app, out of reach of `clearCache`), never the cookies or the
 * sites' other storage, then runs `then`.
 */
export function clearHttpCache(then: () => void): void {
  const session = api().session.defaultSession;
  void Promise.all([
    session.clearCache().catch(() => {}),
    session.clearStorageData({ storages: ["cachestorage"] }).catch(() => {}),
  ]).then(then);
}

/** The main window was just made: when the last opening never painted, its web cache goes first (the site is asked for again once it is gone), and this opening is marked until the site paints. */
export function opening(): void {
  const path = pendingPath();
  if (existsSync(path)) {
    logLine("the last opening never painted: clearing the web cache");
    clearHttpCache(loadAgain);
  }
  try {
    mkdirSync(appConfigDir(), { recursive: true });
    writeFileSync(path, marker());
  } catch {
    // The folder is read-only: no marker.
  }
}

/** The site, once it painted its first screen (apps/web `pageReady`). */
export function pageReady(theme: unknown): void {
  rememberTheme(theme);
  documentPainted = true;
  const path = pendingPath();
  if (existsSync(path)) rmSync(path, { force: true });
  hide();
}

/** A new document took the window (a whole page committed): it hasn't painted until it says so. */
export function newDocument(): void {
  documentPainted = false;
}

/**
 * The window stopped loading. A navigation the cover covered that never brought a new document (a download, a load
 * the window refused or that was aborted) leaves the page that had painted as it was, and that page will never say so
 * again: the cover lifts.
 */
export function loadSettled(): void {
  if (!documentPainted || !shown.since || shown.fading) return;
  logLine("a load left the painted page as it was: the cover lifts");
  hide();
}

/**
 * What `cover_check_page` asks the site's page: whether it shows (its app drawn in `#root`, or its own error box,
 * apps/web index.html), and, for the window's log, whether it sees the app (`__agentesDesktop`) and the bridge its
 * `page_ready` goes through: a page that shows and never said so tells why.
 */
export const PAGE_LOOK_SCRIPT =
  '(() => { const root = document.getElementById("root"); const bridge = window.__TAURI_INTERNALS__; return { shows: Boolean(document.querySelector(".boot__box") || (root && root.childElementCount > 0)), app: Boolean(window.__agentesDesktop), bridge: Boolean(bridge && typeof bridge.invoke === "function") }; })()';
/** A page whose script doesn't answer in this long is stuck, not showing. */
export const PAGE_CHECK_MS = 2000;

export interface PageLook {
  shows: boolean;
  app: boolean;
  bridge: boolean;
}

/** What the server's own page (never another site's) answers to `PAGE_LOOK_SCRIPT` in time; null for no answer. */
export async function pageLook(
  page: { getURL(): string; executeJavaScript(code: string): Promise<unknown> } | null,
  server: URL | null,
  waitMs: number = PAGE_CHECK_MS,
): Promise<PageLook | null> {
  if (!page || !server) return null;
  let origin = "";
  try {
    origin = new URL(page.getURL()).origin;
  } catch {
    return null;
  }
  if (origin !== server.origin) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  try {
    const answer = await Promise.race([page.executeJavaScript(PAGE_LOOK_SCRIPT).catch(() => null), late]);
    if (!answer || typeof answer !== "object") return null;
    const { shows, app, bridge } = answer as Record<string, unknown>;
    return { shows: shows === true, app: app === true, bridge: bridge === true };
  } finally {
    clearTimeout(timer);
  }
}

/** The window log's line for a page that shows and never said so: how long, and what it saw of the app. */
export function liftedLine(look: PageLook, waited: number | null): string {
  const after = waited === null ? "" : ` after ${waited} s`;
  return `the page shows but never said it painted${after} (app ${look.app ? "seen" : "unseen"}, bridge ${look.bridge ? "seen" : "unseen"}): the cover lifts`;
}

// ───────────────────────────── the cover's view ─────────────────────────────

function setBackdrop(target: WebContentsView, transparent: boolean): void {
  const { nativeTheme } = api();
  // Transparent only while fading out so raw macOS vibrancy never bleeds through at startup and transparent Skia views don't smear during SVG animations.
  target.setBackgroundColor(
    transparent && process.platform !== "win32" ? "#00000000" : ground(nativeTheme.shouldUseDarkColors),
  );
}

function makeView(): WebContentsView | null {
  const window = mainWindow();
  if (!window || window.isDestroyed()) return null;
  const { WebContentsView } = api();
  const made = new WebContentsView({
    webPreferences: {
      preload: join(appRoot(), "out", "preload", "cover.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: inspectorBuild(),
      backgroundThrottling: false,
    },
  });
  setBackdrop(made, false);
  registerPage(LABEL, made.webContents);
  made.webContents.on("will-navigate", (event, url) => {
    if (!isCoverPage(url)) event.preventDefault();
  });
  made.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const own = savedTheme();
  if (own)
    made.webContents.on("dom-ready", () => void made.webContents.executeJavaScript(themeScript(own)).catch(() => {}));
  window.contentView.addChildView(made);
  const fit = () => {
    if (window.isDestroyed() || made.webContents.isDestroyed()) return;
    const [width, height] = window.getContentSize();
    made.setBounds({ x: 0, y: 0, width: width ?? 0, height: height ?? 0 });
  };
  fit();
  const fitEvents = ["resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen", "show"] as const;
  for (const event of fitEvents) window.on(event as "resize", fit);
  followSize = () => {
    for (const event of fitEvents) window.removeListener(event as "resize", fit);
  };
  void made.webContents.loadURL(appPage("cover.html")).catch(() => {});
  view = made;
  return made;
}

const isCoverPage = (url: string): boolean =>
  url === appPage("cover.html") || url.startsWith(`${SCHEME}://app/cover.html`);

/** Takes the view away and frees its page, its timers and its process memory. */
function closeView(): void {
  const closing = view;
  view = null;
  shown.fading = false;
  followSize?.();
  followSize = null;
  if (!closing) return;
  const window = mainWindow();
  // Return focus to the site before detaching the overlay view so AppKit/Chromium never dispatches focus to a dying view.
  if (window && !window.isDestroyed() && mainFocused() && !window.webContents.isDestroyed()) {
    try {
      window.webContents.focus();
    } catch {
      // Window closing.
    }
  }
  try {
    closing.setVisible(false);
    closing.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  } catch {
    // Already torn down.
  }
  try {
    if (window && !window.isDestroyed()) {
      const children = window.contentView.children;
      if (!Array.isArray(children) || children.includes(closing)) {
        window.contentView.removeChildView(closing);
      }
    }
  } catch {
    // Already off the window.
  }
  unregisterPage(LABEL, closing.webContents);
  if (!closing.webContents.isDestroyed()) {
    try {
      closing.webContents.stop?.();
    } catch {
      // Ignore stop errors while closing.
    }
    // Defer WebContents destruction by one tick so AppKit finishes focus/layout unwinding first.
    setImmediate(() => {
      if (!closing.webContents.isDestroyed()) {
        try {
          closing.webContents.close();
        } catch {
          // Already closed.
        }
      }
    });
  }
}

/** Tears down any live cover view when the main window closes or the app quits. */
export function dispose(): void {
  shown.since = null;
  shown.generation += 1;
  closeView();
}

/** Adds the cover to the freshly made main window, showing (the splash), and settles once cover.html finishes loading (or after a short fallback). */
export function attach(): Promise<void> {
  const current = view && !view.webContents.isDestroyed() ? view : makeView();
  shown.since = { at: Date.now(), min: OPENING_MS };
  shown.generation += 1;
  shown.longExit = true;
  shown.fading = false;
  const generation = shown.generation;
  if (!current || current.webContents.isDestroyed() || !current.webContents.isLoading()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      current.webContents.removeListener?.("did-finish-load", onLoaded);
      current.webContents.removeListener?.("did-fail-load", done);
      resolve();
    };
    const onLoaded = () => {
      // Start the minimum intro window once cover.html has actually painted/loaded frame 1.
      if (shown.generation === generation && shown.since && !shown.fading) {
        shown.since.at = Date.now();
      }
      done();
    };
    const timer = setTimeout(done, 250);
    timer.unref?.();
    current.webContents.once("did-finish-load", onLoaded);
    current.webContents.once("did-fail-load", done);
  });
}

/** Keeps the cover sized to the main window's current content area (e.g. right after maximize before show). */
export function syncBounds(): void {
  const window = mainWindow();
  if (!view || view.webContents.isDestroyed() || !window || window.isDestroyed()) return;
  const [width, height] = window.getContentSize();
  view.setBounds({ x: 0, y: 0, width: width ?? 0, height: height ?? 0 });
}

/** Syncs the opening animation clock to the instant the main window becomes visible. */
export function revealed(): void {
  if (!shown.since || shown.fading) return;
  shown.since.at = Date.now();
  const current = view;
  if (!current || current.webContents.isDestroyed()) return;
  const run = () => void current.webContents.executeJavaScript("window.__coverStart?.()").catch(() => {});
  if (current.webContents.isLoading()) current.webContents.once("dom-ready", run);
  else run();
}

/** The site says a workspace switch loads next (`this_mac` `coverNote`): the cover that shows over that load says these words ("Switching workspace", where to) and plays the switch. */
export function note(title: string, line: string): void {
  shown.note = { words: { title, line }, at: Date.now() };
}

/** Covers the site now (it is loading a whole page again), for at least `minMs`. Already covering (the splash, when the first load starts), it keeps whatever minimum is left. */
export function show(minMs: number): void {
  const now = Date.now();
  const left = shown.since ? Math.max(0, shown.since.min - (now - shown.since.at)) : 0;
  const was = shown.since !== null;
  // Shown again while it was fading out (a reload, a navigation): its page is faded and its timers are stopped, so it
  // needs `__coverShown` as much as a cover that was never there; `generation` already cancels the pending close.
  const wasFading = shown.fading;
  shown.fading = false;
  shown.generation += 1;
  shown.since = { at: now, min: Math.max(minMs, left) };
  // A switch's words count once, for a load soon after the site said them.
  const words = shown.note && now - shown.note.at < NOTE_FRESH_MS ? shown.note.words : null;
  shown.note = null;
  if (!was || wasFading) shown.longExit = words !== null;
  const current = view && !view.webContents.isDestroyed() ? view : makeView();
  if (!current) return;
  setBackdrop(current, false);
  if (!was || wasFading) {
    // The words as JSON: data for the cover's page, never script. A page still loading takes them once it has.
    const call = `window.__coverShown?.(${JSON.stringify(words)})`;
    const run = () => void current.webContents.executeJavaScript(call).catch(() => {});
    if (current.webContents.isLoading()) current.webContents.once("dom-ready", run);
    else run();
  }
  // Whatever became of its size while it was hidden, it shows as large as the window.
  const window = mainWindow();
  if (window) {
    const [width, height] = window.getContentSize();
    current.setBounds({ x: 0, y: 0, width: width ?? 0, height: height ?? 0 });
  }
  current.setVisible(true);
  // Typing goes to what shows, not to the page loading behind it.
  if (mainFocused()) current.webContents.focus();
}

/** The site painted: the cover fades, then closes its web contents to reclaim the memory. */
export function hide(): void {
  const current = shown.since;
  if (!current) return;
  const fade = shown.longExit ? FADE_LONG_MS : FADE_MS;
  const wait = Math.max(0, current.min - (Date.now() - current.at));
  const generation = shown.generation;
  setTimeout(() => {
    if (shown.generation !== generation) return;
    const closing = view;
    if (closing && !closing.webContents.isDestroyed()) {
      shown.fading = true;
      setBackdrop(closing, true);
      void closing.webContents.executeJavaScript("window.__coverFade?.()").catch(() => {});
    }
    setTimeout(
      () => {
        if (shown.generation !== generation) return; // shown again meanwhile
        shown.since = null;
        closeView();
      },
      closing ? fade : 0,
    );
  }, wait);
}

/**
 * The server here answers now at the address the window opens (local-server.ts: it came up, or Tailscale shares it
 * again). The window opens with the app, before that server is up: its first load was refused and left nothing to
 * reload, and the cover's own checks then find the server up and wait for a page that never comes, so while the site
 * hasn't painted, the window asks for it again.
 */
export async function serverHereReady(): Promise<void> {
  if (!shown.since) return; // the site painted already
  const target = site();
  if (!target) return;
  const origin = target.origin;
  if (!isHere(origin) || !(await answersWithin(origin, 0))) return;
  loadAgain();
}

/** The server here can't start while a page of it is on screen: the cover comes back over it (Try again, Copy details), and loads the page again once it answers. */
export function overServerHere(): void {
  const target = site();
  if (target && isHere(target.origin)) show(0);
}

/** Whether the cover is on screen (a test, the fit). */
export const covering = (): boolean => shown.since !== null;

// ───────────────────────────── the cover's commands ─────────────────────────────

/** Registers the cover's own commands, which answer the cover alone. */
export function registerCommands(details: () => string): void {
  const only = [LABEL] as const;
  register(
    "cover_retry",
    async (args) => {
      const window = mainWindow();
      if (!window) throw "no site";
      // A first load that never arrived leaves nothing to reload: go to the server again.
      const target = site();
      if (!target) throw "no server chosen";
      const fresh = args.fresh === true;
      const why = typeof args.why === "string" && args.why.length <= 80 ? args.why : null;
      if (why) logLine(`${why}: loading again${fresh ? " with the web cache cleared" : ""}`);
      if (fresh) {
        clearHttpCache(loadAgain);
        return;
      }
      await window.webContents.loadURL(target.href).catch((error: unknown) => {
        // A load that a newer one replaced is not a failure.
        if (!/ERR_ABORTED/.test(String(error))) throw error instanceof Error ? error.message : String(error);
      });
    },
    only,
  );
  // Before it loads the page again or says it didn't open: a page that shows but never said so (it painted, and its
  // signal was lost) is shown, never loaded again nor hidden. True when the cover lifts.
  register(
    "cover_check_page",
    async (args) => {
      const window = mainWindow();
      const page = window && !window.isDestroyed() ? window.webContents : null;
      const look = await pageLook(page, site());
      if (!look?.shows) return false;
      const waited = typeof args.waited === "number" && Number.isFinite(args.waited) ? Math.round(args.waited) : null;
      logLine(liftedLine(look, waited));
      hide();
      return true;
    },
    only,
  );
  register("cover_server", () => site()?.origin ?? null, only);
  register(
    "cover_details",
    () => {
      let log = "";
      try {
        log = readFileSync(join(appLogDir(), "window.log"), "utf8");
      } catch {
        log = "";
      }
      return windowDetails(details(), site()?.origin ?? "", log);
    },
    only,
  );
  // The person chose to see the page as it is ("Mostrar assim mesmo"), after it didn't open.
  register(
    "cover_hide",
    () => {
      logLine("the page never painted: shown as it is, by hand");
      hide();
    },
    only,
  );
}

/** For tests. */
export function resetCover(): void {
  documentPainted = false;
  shown.since = null;
  shown.generation = 0;
  shown.note = null;
  shown.longExit = false;
  shown.fading = false;
  view = null;
  followSize = null;
}
