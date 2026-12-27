/**
 * Where the app keeps and finds things. Most folders are the ones the app has always used, so people who update keep
 * their server list, their server here's record, their window's place and their settings: the app's own folder named
 * after its identifier in the system's per-user data place, which the config and data folders both are on a Mac and
 * Windows (Linux splits them as the XDG folders do). The server here and the runners' homes are DougBot's own,
 * `~/.dougbot` and `~/.dougbot-runner/orgs`: the agentes.chat app keeps its server in `~/.agentes` and its homes in
 * `~/.agentes-runner/orgs`, and with both apps on one computer each ran, and migrated, the other's
 * (docs/adr/doug-0206-own-folders.md; `server-folder-move.ts` and `runner-move.ts` bring DougBot's out).
 * Everything is computed from the environment, not from Electron, so the tests set it.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeDataFolder } from "../../../../scripts/native-package-data";

/** The app's identifier, the folder's name (`electron-builder.yml` `appId`). */
export const APP_ID = "app.dougbot.desktop";

/** The server here's data folder, under the person's home. */
export const SERVER_FOLDER = ".dougbot";
/**
 * The server here's folder before it was DougBot's own, which the agentes.chat app keeps its server in too: the app's
 * own server moves out of it once (`server-folder-move.ts`).
 */
export const LEGACY_SERVER_FOLDER = ".agentes";
/** The runners' state folder, under the person's home. */
export const RUNNER_FOLDER = ".dougbot-runner";
/**
 * The runners' folder the app shared with the agentes.chat app, which still reads it: DougBot's homes move out of it
 * once (`runner-move.ts`), and a terminal install on a Mac keeps its own there.
 */
export const SHARED_RUNNER_FOLDER = ".agentes-runner";
/** The agentes.chat app's identifier, its config folder's name: whether it is on this computer, and the servers it opens. */
export const AGENTES_APP_ID = "chat.agentes.desktop";

export interface PathSources {
  home: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** `process.resourcesPath` when the app is packaged; null while it runs from the source. */
  resources: string | null;
  /** The app's own folder in the source tree (where `resources/` is, in development). */
  appRoot: string;
}

const DEFAULT_FROM = dirname(fileURLToPath(import.meta.url));
const DEFAULT_HOME = homedir();
const DEFAULT_PLATFORM = process.platform;
const DEFAULT_PACKAGED = process.defaultApp !== true && typeof process.resourcesPath === "string";
const DEFAULT_RESOURCES = DEFAULT_PACKAGED ? process.resourcesPath : null;

const DEFAULT_OWN_SERVER_FOLDER = join(DEFAULT_HOME, SERVER_FOLDER);
const DEFAULT_LEGACY_SERVER_FOLDER = join(DEFAULT_HOME, LEGACY_SERVER_FOLDER);
const DEFAULT_RUNNER_ROOT = join(DEFAULT_HOME, RUNNER_FOLDER);
const DEFAULT_ORGS_ROOT = join(DEFAULT_RUNNER_ROOT, "orgs");
const DEFAULT_SHARED_ORGS_ROOT = join(DEFAULT_HOME, SHARED_RUNNER_FOLDER, "orgs");
const DEFAULT_HOST_SHARED_ORGS = join(DEFAULT_HOME, SHARED_RUNNER_FOLDER, "host", "orgs");
const DEFAULT_HOST_OWN_ORGS = join(DEFAULT_RUNNER_ROOT, "host", "orgs");
const DEFAULT_CONFIG_FALLBACK =
  DEFAULT_PLATFORM === "darwin"
    ? join(DEFAULT_HOME, "Library", "Application Support")
    : DEFAULT_PLATFORM === "win32"
      ? join(DEFAULT_HOME, "AppData", "Roaming")
      : join(DEFAULT_HOME, ".config");
const DEFAULT_DATA_FALLBACK =
  DEFAULT_PLATFORM === "darwin" || DEFAULT_PLATFORM === "win32"
    ? DEFAULT_CONFIG_FALLBACK
    : join(DEFAULT_HOME, ".local", "share");
const DEFAULT_LOG_FALLBACK =
  DEFAULT_PLATFORM === "darwin"
    ? join(DEFAULT_HOME, "Library", "Logs", APP_ID)
    : DEFAULT_PLATFORM === "win32"
      ? join(DEFAULT_HOME, "AppData", "Local")
      : "";

let override: Partial<PathSources> | null = null;
let defaultAppRoot: string | null = null;
let defaultResourcesDir: string | null = null;
let defaultBinDir: string | null = null;
let defaultNativeBundleDir: string | null = null;
let cachedInspectorFile: boolean | null = null;

let cachedCfgEnv: string | undefined;
let cachedAppConfigDir: string | null = null;
let cachedAgentesCfgEnv: string | undefined;
let cachedAgentesConfigDir: string | null = null;
let cachedDataEnv: string | undefined;
let cachedAppDataDir: string | null = null;
let cachedLogEnv: string | undefined;
let cachedAppLogDir: string | null = null;

/** The app's own folder: the one up from this file (`out/main/chunks`, `electron/main`) that holds the app's `package.json`. */
function findAppRoot(from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    try {
      const name = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown }).name;
      if (name === "@dougbot/desktop") return dir;
    } catch {
      // Not this folder.
    }
    if (dirname(dir) === dir) return from;
  }
}

function getDefaultAppRoot(): string {
  if (defaultAppRoot === null) defaultAppRoot = findAppRoot(DEFAULT_FROM);
  return defaultAppRoot;
}

const getPlatform = (): NodeJS.Platform => override?.platform ?? DEFAULT_PLATFORM;
const getHome = (): string => override?.home ?? DEFAULT_HOME;
const getEnv = (): NodeJS.ProcessEnv => override?.env ?? process.env;
const getResources = (): string | null =>
  override !== null && "resources" in override ? (override.resources ?? null) : DEFAULT_RESOURCES;
const getAppRoot = (): string => override?.appRoot ?? getDefaultAppRoot();

/** Tests set where everything is read from; null puts the process's own back. */
export function configurePaths(next: Partial<PathSources> | null): void {
  override = next;
  cachedInspectorFile = null;
}

export const homeDir = (): string => getHome();

/** The app's own folder in the source tree (`out/main/..` when built). */
export const appRoot = (): string => getAppRoot();

/** The system's per-user config place: `~/Library/Application Support`, `%APPDATA%` or `$XDG_CONFIG_HOME`. */
function configRoot(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string {
  if (platform === "darwin") return join(home, "Library", "Application Support");
  if (platform === "win32") return env.APPDATA || join(home, "AppData", "Roaming");
  return env.XDG_CONFIG_HOME || join(home, ".config");
}

/** The system's per-user data place (the same as the config one on a Mac and Windows). */
function dataRoot(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string {
  if (platform === "darwin" || platform === "win32") return configRoot(platform, home, env);
  return env.XDG_DATA_HOME || join(home, ".local", "share");
}

/** Where the app's settings are: `servers.json`, `local-server.json`, `window.json`, `theme`, `compatibility-mode`. */
export function appConfigDir(): string {
  if (override === null) {
    if (DEFAULT_PLATFORM === "darwin") {
      if (cachedAppConfigDir === null) cachedAppConfigDir = join(DEFAULT_CONFIG_FALLBACK, APP_ID);
      return cachedAppConfigDir;
    }
    const envVal = DEFAULT_PLATFORM === "win32" ? process.env.APPDATA : process.env.XDG_CONFIG_HOME;
    if (cachedAppConfigDir === null || envVal !== cachedCfgEnv) {
      cachedCfgEnv = envVal;
      cachedAppConfigDir = join(envVal || DEFAULT_CONFIG_FALLBACK, APP_ID);
    }
    return cachedAppConfigDir;
  }
  return join(configRoot(getPlatform(), getHome(), getEnv()), APP_ID);
}

/** Where the app's data is: `setup.json`, `background-service.json`. Electron's own `userData` is this folder too. */
export function appDataDir(): string {
  if (override === null) {
    if (DEFAULT_PLATFORM === "darwin") {
      if (cachedAppDataDir === null) cachedAppDataDir = join(DEFAULT_DATA_FALLBACK, APP_ID);
      return cachedAppDataDir;
    }
    const envVal = DEFAULT_PLATFORM === "win32" ? process.env.APPDATA : process.env.XDG_DATA_HOME;
    if (cachedAppDataDir === null || envVal !== cachedDataEnv) {
      cachedDataEnv = envVal;
      cachedAppDataDir = join(envVal || DEFAULT_DATA_FALLBACK, APP_ID);
    }
    return cachedAppDataDir;
  }
  return join(dataRoot(getPlatform(), getHome(), getEnv()), APP_ID);
}

/** The app's log folder as Tauri named it (`window.log`): `~/Library/Logs/<id>`, `%LOCALAPPDATA%\<id>\logs` or `<data>/<id>/logs`. */
export function appLogDir(): string {
  if (override === null) {
    if (DEFAULT_PLATFORM === "darwin") return DEFAULT_LOG_FALLBACK;
    if (DEFAULT_PLATFORM === "win32") {
      const envVal = process.env.LOCALAPPDATA;
      if (cachedAppLogDir === null || envVal !== cachedLogEnv) {
        cachedLogEnv = envVal;
        cachedAppLogDir = join(envVal || DEFAULT_LOG_FALLBACK, APP_ID, "logs");
      }
      return cachedAppLogDir;
    }
    const envVal = process.env.XDG_DATA_HOME;
    if (cachedAppLogDir === null || envVal !== cachedLogEnv) {
      cachedLogEnv = envVal;
      cachedAppLogDir = join(envVal || DEFAULT_DATA_FALLBACK, APP_ID, "logs");
    }
    return cachedAppLogDir;
  }
  const platform = getPlatform();
  const home = getHome();
  const env = getEnv();
  if (platform === "darwin") return join(home, "Library", "Logs", APP_ID);
  if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), APP_ID, "logs");
  return join(dataRoot(platform, home, env), APP_ID, "logs");
}

/** The agentes.chat app's config folder (its `servers.json`), where that app keeps it. */
export function agentesAppConfigDir(): string {
  if (override === null) {
    if (DEFAULT_PLATFORM === "darwin") {
      if (cachedAgentesConfigDir === null) cachedAgentesConfigDir = join(DEFAULT_CONFIG_FALLBACK, AGENTES_APP_ID);
      return cachedAgentesConfigDir;
    }
    const envVal = DEFAULT_PLATFORM === "win32" ? process.env.APPDATA : process.env.XDG_CONFIG_HOME;
    if (cachedAgentesConfigDir === null || envVal !== cachedAgentesCfgEnv) {
      cachedAgentesCfgEnv = envVal;
      cachedAgentesConfigDir = join(envVal || DEFAULT_CONFIG_FALLBACK, AGENTES_APP_ID);
    }
    return cachedAgentesConfigDir;
  }
  return join(configRoot(getPlatform(), getHome(), getEnv()), AGENTES_APP_ID);
}

/** The server here or an identified legacy terminal installation. */
export const ownServerFolder = (): string =>
  override === null ? DEFAULT_OWN_SERVER_FOLDER : join(getHome(), SERVER_FOLDER);
export const serverFolder = (home = getHome()): string => nativeDataFolder(home);

/** `~/.agentes`, the folder the server here shared with the agentes.chat app: read only to move DougBot's out. */
export const legacyServerFolder = (): string =>
  override === null ? DEFAULT_LEGACY_SERVER_FOLDER : join(getHome(), LEGACY_SERVER_FOLDER);

/** `~/.dougbot-runner`, the runners' state. */
export const runnerRoot = (): string => (override === null ? DEFAULT_RUNNER_ROOT : join(getHome(), RUNNER_FOLDER));

/** One home per organization the app's runners serve. */
export const orgsRoot = (): string => (override === null ? DEFAULT_ORGS_ROOT : join(runnerRoot(), "orgs"));

/** `~/.agentes-runner/orgs`, the homes the app shared with the agentes.chat app: read only to move DougBot's out. */
export const sharedOrgsRoot = (): string =>
  override === null ? DEFAULT_SHARED_ORGS_ROOT : join(getHome(), SHARED_RUNNER_FOLDER, "orgs");

/**
 * Where the homes a terminal install's host wrote may be (the app only reads them): on a Mac its runner keeps the
 * older name's folder, `~/.agentes-runner/host`, and one installed under DougBot's names `~/.dougbot-runner/host`.
 */
export const hostOrgsRoots = (): string[] =>
  override === null
    ? [DEFAULT_HOST_SHARED_ORGS, DEFAULT_HOST_OWN_ORGS]
    : [join(getHome(), SHARED_RUNNER_FOLDER, "host", "orgs"), join(runnerRoot(), "host", "orgs")];

/** The app's resources: the packaged app's `Resources` folder, or `resources/` of the source tree (what CI fills in). */
export function resourcesDir(): string {
  if (override === null) {
    if (defaultResourcesDir === null) defaultResourcesDir = DEFAULT_RESOURCES ?? join(getDefaultAppRoot(), "resources");
    return defaultResourcesDir;
  }
  return getResources() ?? join(getAppRoot(), "resources");
}

/** The programs the app ships (the runner, which also runs the server as a Bun, and `agent-browser`). */
export function binDir(): string {
  if (override === null) {
    if (defaultBinDir === null) {
      defaultBinDir = DEFAULT_RESOURCES
        ? join(DEFAULT_RESOURCES, "bin")
        : join(getDefaultAppRoot(), "resources", "binaries");
    }
    return defaultBinDir;
  }
  const resources = getResources();
  return resources ? join(resources, "bin") : join(getAppRoot(), "resources", "binaries");
}

/** The server's files (`server/native.js`) and the web app (`web/`) as the app carries them. */
export function nativeBundleDir(): string {
  if (override === null) {
    if (defaultNativeBundleDir === null) {
      defaultNativeBundleDir = DEFAULT_RESOURCES ?? join(getDefaultAppRoot(), "resources", "native");
    }
    return defaultNativeBundleDir;
  }
  return getResources() ?? join(getAppRoot(), "resources", "native");
}

/** `name` (with `.exe` on Windows) among the app's programs; null when this build doesn't carry it. */
function shippedBinary(name: string): string | null {
  const path = join(binDir(), `${name}${getPlatform() === "win32" ? ".exe" : ""}`);
  return existsSync(path) ? path : null;
}

/** `dougbot-runner` or the original packaged name (with `.exe` on Windows) among the app's programs; null when this build doesn't carry it. */
export const runnerBinary = (): string | null => shippedBinary("dougbot-runner") ?? shippedBinary("agentes-runner");

/** `agent-browser`, the Doug's browser on the server here (docs/adr/doug-0062-doug-server-browser.md), when it ships. */
export const agentBrowserBinary = (): string | null => shippedBinary("agent-browser");

/** `firecrawl-local` (docs/adr/doug-0113-firecrawl-local.md), when this build carries it. */
export const firecrawlLocalBinary = (): string | null => shippedBinary("firecrawl-local");

/** The OS name as Rust named it, which the pages read (`app_info`). */
export function osName(): "macos" | "windows" | "linux" {
  const platform = getPlatform();
  return platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux";
}

/** The CPU as Rust named it (`aarch64`, `x86_64`), which the pages read. */
export function archName(): string {
  return process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
}

/** The platform as the site names it (`window.__agentesDesktop.platform`). */
export function sitePlatform(): "mac" | "windows" | "linux" {
  const platform = getPlatform();
  return platform === "darwin" ? "mac" : platform === "win32" ? "windows" : "linux";
}

export const isMac = (): boolean => getPlatform() === "darwin";
export const isWindows = (): boolean => getPlatform() === "win32";
export const isLinux = (): boolean => {
  const p = getPlatform();
  return p !== "darwin" && p !== "win32";
};

/**
 * Whether this build lets its pages open Chromium's developer tools: a test build (the Desktop workflow's `inspector`
 * input puts an `inspector` file among the resources) or a run with `DOUGBOT_INSPECTOR=1`. Never a release's.
 */
export function inspectorBuild(): boolean {
  if (override !== null) {
    return getEnv().DOUGBOT_INSPECTOR === "1" || existsSync(join(resourcesDir(), "inspector"));
  }
  if (process.env.DOUGBOT_INSPECTOR === "1") return true;
  if (cachedInspectorFile === null) cachedInspectorFile = existsSync(join(resourcesDir(), "inspector"));
  return cachedInspectorFile;
}
