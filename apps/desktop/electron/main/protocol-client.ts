/**
 * Making this copy of the app the one the system opens `dougbot://` links with, where the package doesn't do it or
 * macOS Launch Services still points to another copy. A `.deb` registers the scheme via its own desktop entry; these
 * copies claim it explicitly:
 *  - an AppImage, which installs nothing: its link handler is a launcher in the person's own applications folder,
 *    pointing at the AppImage file itself (never at its temporary mount, which is gone when the app quits) and written
 *    again when the file moves;
 *  - a copy run from the source (`electron .`), which the system knows by `process.execPath` and the app's folder;
 *  - a packaged Mac app (`DougBot.app`): Info.plist declares the scheme, and `setAsDefaultProtocolClient` reclaims
 *    it on startup so a previously run dev `Electron.app` cannot hijack Google/provider sign-in callbacks;
 *  - the Windows app: electron-builder's NSIS installer ignores `protocols`, so without this no browser could hand a
 *    connector's sign-in back to the app (it stayed on the provider's "connected" page and the app's window waited).
 *    The installer writes the key too (build/installer/installer.nsh), and every start writes it again: a key left
 *    by the Tauri app named an exe the move to Electron removed.
 * A copy a `.deb` installed is left to the `.deb`'s own launcher: this one never takes the scheme from it.
 *
 * agentes.chat's `agenteschat://` is that app's own (docs/adr/doug-0207-dougbot-link-scheme.md): this app no longer
 * claims it, and gives back what an earlier version of it took (`releaseLegacyScheme`), only where it still names
 * this app, so agentes.chat's own claim is never touched. A link on that scheme that reaches the app is still read.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { api } from "./api";
import { LEGACY_SCHEME, SCHEME } from "./deep-link";
import { appRoot, homeDir } from "./paths";

/** The launcher's file name (in `~/.local/share/applications`). */
export const ENTRY_NAME = "dougbot-appimage.desktop";
/** The launcher the `.deb` installs: while it exists, it is the handler. */
export const PACKAGE_ENTRY = "/usr/share/applications/dougbot.desktop";

/** The launchers of this app an earlier version may have made the default for `agenteschat://` (doug-0207). */
const OWN_ENTRIES = [ENTRY_NAME, "dougbot.desktop"];

/**
 * One word of an `Exec=` line. Left bare when nothing in it needs quoting: `xdg-open`'s own fallback (a desktop it
 * doesn't know) reads the program from the line's first word and can't run one that is quoted, which is what broke
 * the older shell's links. Otherwise quoted as the desktop entry spec asks: `"`, `` ` ``, `$` and `\` escaped, `%` doubled.
 */
export function execWord(word: string): string {
  if (/^[A-Za-z0-9_./+:@,=-]+$/.test(word)) return word;
  const escaped = word
    .replace(/\\/g, "\\\\\\\\")
    .replace(/(["`$])/g, "\\$1")
    .replace(/%/g, "%%");
  return `"${escaped}"`;
}

/** The launcher's text: starts `command` with the link as its argument (`%U`). */
export function entryText(command: readonly string[]): string {
  const exec = `${command.map(execWord).join(" ")} %U`;
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=DougBot",
    "Comment=DougBot, where people and AI agents work together.",
    `Exec=${exec}`,
    "Icon=dougbot",
    "Terminal=false",
    "NoDisplay=true",
    "StartupWMClass=DougBot",
    "Categories=Network;Chat;",
    `MimeType=x-scheme-handler/${SCHEME};`,
    "",
  ].join("\n");
}

/** What starts this copy when a link opens it, or null where the package already says (or nothing here can). */
export function launchCommand(
  env: NodeJS.ProcessEnv,
  defaultApp: boolean,
  execPath: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): string[] | null {
  if (env.APPIMAGE) return [env.APPIMAGE];
  if (defaultApp) return [execPath, resolve(root)];
  // The installed Windows app: its own exe (`"<exe>" "%1"`, as the installer writes it).
  if (platform === "win32") return [execPath];
  return null;
}

export interface Disk {
  read(path: string): string | null;
  write(path: string, text: string): void;
  exists(path: string): boolean;
}

const realDisk: Disk = {
  read: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
  write: (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: 0o644 });
  },
  exists: existsSync,
};

/**
 * Writes the launcher when it is missing or out of date. True when it changed (the system's tables need telling).
 * Nothing is written while the `.deb`'s launcher is there.
 */
export function writeEntry(
  command: readonly string[],
  dataHome: string,
  disk: Disk = realDisk,
  packageEntry = PACKAGE_ENTRY,
): boolean {
  if (disk.exists(packageEntry)) return false;
  const path = join(dataHome, "applications", ENTRY_NAME);
  const text = entryText(command);
  if (disk.read(path) === text) return false;
  disk.write(path, text);
  return true;
}

/** Tells the desktop about the launcher: the mime tables and the default for its scheme. Best effort, never in the way. */
function announce(dataHome: string): void {
  const run = (cmd: string, args: string[]) => {
    try {
      spawn(cmd, args, { stdio: "ignore", detached: true })
        .on("error", () => {})
        .unref();
    } catch {
      // The tool isn't there: the desktop reads the folder by itself at its next start.
    }
  };
  run("update-desktop-database", [join(dataHome, "applications")]);
  run("xdg-mime", ["default", ENTRY_NAME, `x-scheme-handler/${SCHEME}`]);
}

const LEGACY_MIME_KEY = `x-scheme-handler/${LEGACY_SCHEME}`;

/**
 * `mimeapps.list` without this app's launchers for `agenteschat://` (an earlier version made itself its default
 * there); null when nothing in it is ours. Every other entry, agentes.chat's own included, stays as it was.
 */
export function withoutLegacyDefault(text: string, own: readonly string[] = OWN_ENTRIES): string | null {
  if (!text.includes(LEGACY_MIME_KEY)) return null;
  let changed = false;
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq < 0 || line.slice(0, eq).trim() !== LEGACY_MIME_KEY) {
      lines.push(line);
      continue;
    }
    const entries = line
      .slice(eq + 1)
      .split(";")
      .map((e) => e.trim())
      .filter(Boolean);
    const kept = entries.filter((e) => !own.includes(e));
    if (kept.length === entries.length) {
      lines.push(line);
      continue;
    }
    changed = true;
    if (kept.length > 0) lines.push(`${LEGACY_MIME_KEY}=${kept.join(";")};`);
  }
  return changed ? lines.join("\n") : null;
}

/** The person's `mimeapps.list` files (the current place, and the older one under the applications folder). */
function mimeLists(): string[] {
  const config = process.env.XDG_CONFIG_HOME || join(homeDir(), ".config");
  const data = process.env.XDG_DATA_HOME || join(homeDir(), ".local", "share");
  return [join(config, "mimeapps.list"), join(data, "applications", "mimeapps.list")];
}

/** On Linux: this app's launchers taken out of the defaults for `agenteschat://`. Best effort, never in the way. */
export function releaseLegacyLinux(paths: readonly string[] = mimeLists(), disk: Disk = realDisk): void {
  for (const path of paths) {
    try {
      const text = disk.read(path);
      const next = text === null ? null : withoutLegacyDefault(text);
      if (next !== null) disk.write(path, next);
    } catch {
      // A file it can't write stays as it is: the launcher no longer lists the scheme anyway.
    }
  }
}

type ProtocolApp = {
  isDefaultProtocolClient?: (scheme: string, path?: string, args?: string[]) => boolean;
  removeAsDefaultProtocolClient?: (scheme: string, path?: string, args?: string[]) => boolean;
};

/**
 * `agenteschat://` given back where this app is still its handler, on a Mac (by bundle id) or Windows (the key that
 * names this exe; Electron removes only that one). Another app's claim is left alone.
 */
export function releaseLegacyScheme(app: ProtocolApp, command: readonly string[] | null): void {
  const path = command?.[0];
  const args = command?.slice(1);
  try {
    const ours =
      path === undefined
        ? app.isDefaultProtocolClient?.(LEGACY_SCHEME)
        : app.isDefaultProtocolClient?.(LEGACY_SCHEME, path, args);
    if (ours !== true) return;
    if (path === undefined) app.removeAsDefaultProtocolClient?.(LEGACY_SCHEME);
    else app.removeAsDefaultProtocolClient?.(LEGACY_SCHEME, path, args);
  } catch {
    // The system refused: the package no longer declares the scheme either way.
  }
}

/** Once the app is ready. */
export function registerLinkHandler(
  platform: NodeJS.Platform = process.platform,
  defaultApp: boolean = process.defaultApp === true,
): void {
  const { app } = api();
  const command = launchCommand(process.env, defaultApp, process.execPath, appRoot(), platform);
  const protocolApp = app as ProtocolApp;
  const checker = protocolApp.isDefaultProtocolClient;
  if (platform === "linux") {
    releaseLegacyLinux();
    if (!command) return;
    const dataHome = process.env.XDG_DATA_HOME || join(homeDir(), ".local", "share");
    if (writeEntry(command, dataHome)) announce(dataHome);
    return;
  }
  if (platform === "darwin" || platform === "win32") releaseLegacyScheme(protocolApp, command);
  if (!command) {
    // Packaged macOS: Info.plist declares our scheme, but Launch Services keeps whichever app claimed it
    // earlier (e.g. a dev Electron.app) until we explicitly claim it by bundle identifier.
    if (platform === "darwin" && !defaultApp) {
      if (!(typeof checker === "function" && checker.call(app, SCHEME))) app.setAsDefaultProtocolClient(SCHEME);
    }
    return;
  }
  // From the source on a Mac or Windows, and the installed Windows app: the system is told the program (and the
  // source's folder). On Windows this writes `HKCU\Software\Classes\<scheme>`, so skip rewriting when already bound.
  if (typeof checker === "function" && checker.call(app, SCHEME, command[0], command.slice(1))) return;
  app.setAsDefaultProtocolClient(SCHEME, command[0], command.slice(1));
}
