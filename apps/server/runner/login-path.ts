import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path, { win32 } from "node:path";
import { envValue } from "./executors";
import { spawnSync } from "./spawn";

/**
 * An app opened from Finder (or by launchd at login) gets macOS's bare PATH
 * (`/usr/bin:/bin:/usr/sbin:/sbin`), so `claude`, `codex`, `node`, `bun` and
 * the person's build tools aren't found, neither when we detect them nor when
 * a task runs them. In app mode the runner takes the PATH the person's login
 * shell builds (`$SHELL -ilc`), plus the usual install folders, before
 * anything else starts.
 */
const MARK = "__DOUGBOT_PATH__";

/** Common install folders, in the order a shell would usually have them. */
export function usualDirs(home = os.homedir()): string[] {
  return [
    path.join(home, ".local", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".cargo", "bin"),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
  ];
}

/** The PATH printed by the login shell, or null (no shell, timeout, nothing between the marks). */
export function loginShellPath(shell = process.env.SHELL || "/bin/zsh"): string | null {
  try {
    const r = spawnSync(shell, ["-ilc", `printf '${MARK}%s${MARK}' "$PATH"`], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const out = `${r.stdout ?? ""}`;
    const start = out.indexOf(MARK);
    const end = out.indexOf(MARK, start + MARK.length);
    if (start < 0 || end < 0) return null;
    const value = out.slice(start + MARK.length, end).trim();
    return value || null;
  } catch {
    return null;
  }
}

/** Joins PATH lists, first wins, dropping empty and repeated entries. */
export function mergePath(...lists: (string | null | undefined)[]): string {
  return mergePathWith(path.delimiter, ...lists);
}

/** `mergePath` with its delimiter given (Windows' `;` wherever this runs); Windows' folders compare without case. */
export function mergePathWith(delimiter: string, ...lists: (string | null | undefined)[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const dir of (list ?? "").split(delimiter)) {
      const key = delimiter === ";" ? dir.toLowerCase().replace(/[\\/]+$/, "") : dir;
      if (!dir || seen.has(key)) continue;
      seen.add(key);
      out.push(dir);
    }
  }
  return out.join(delimiter);
}

/** Where the usual installers put a CLI on Windows: Claude Code's own, npm's global launchers, Bun's. */
export function usualWindowsDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = envValue(env, "USERPROFILE", "win32") || os.homedir();
  const appData = envValue(env, "APPDATA", "win32") || win32.join(home, "AppData", "Roaming");
  return [win32.join(home, ".local", "bin"), win32.join(appData, "npm"), win32.join(home, ".bun", "bin")];
}

/** `%NAME%` in a registry value (a `REG_EXPAND_SZ` keeps them) expanded from `env`; one it doesn't know stays. */
const expandPercent = (data: string, env: NodeJS.ProcessEnv) =>
  data.replace(/%([^%;]+)%/g, (all, name: string) => envValue(env, name, "win32") ?? all);

/**
 * `reg query`'s answer for one `Path` value: its data, `%NAME%` expanded from `env` (a `REG_EXPAND_SZ` keeps them),
 * or null when it has none. Only for a text already decoded (`reg query` prints in the console's own code page, not
 * UTF-8, so a folder with an accent in it is read from `registryExportValue` instead; this one is the way back).
 */
export function registryPathValue(output: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const data = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(output)?.[1]?.trim();
  if (!data) return null;
  return expandPercent(data, env);
}

const UTF16LE = new TextDecoder("utf-16le");
const REG_LINE_CONT = /\\\r?\n\s*/g;
const REG_LINE_SPLIT = /\r?\n/;
const REG_HEX_PATH = /^"Path"=hex\((?:1|2|7)\):([0-9a-fA-F,\s]*)$/i;
const REG_PLAIN_PATH = /^"Path"="(.*)"$/;
const REG_TRAILING_NUL = /\0+$/;
const REG_UNESCAPE = /\\(["\\])/g;

function hexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
}

/** Single-pass decoder for comma-separated hex bytes from `.reg` exports. */
function decodeHexBytes(raw: string): Uint8Array {
  const len = raw.length;
  const buf = new Uint8Array((len + 1) >> 1);
  let count = 0;
  let i = 0;
  while (i < len) {
    let c = raw.charCodeAt(i);
    while (i < len && (c === 44 || c <= 32)) {
      i++;
      if (i < len) c = raw.charCodeAt(i);
    }
    if (i >= len) break;
    let val = 0;
    let hasDigits = false;
    let d = hexDigit(c);
    while (d >= 0) {
      val = (val << 4) | d;
      hasDigits = true;
      i++;
      if (i >= len) break;
      d = hexDigit(raw.charCodeAt(i));
    }
    if (hasDigits) buf[count++] = val & 0xff;
    while (i < len && raw.charCodeAt(i) !== 44) i++;
    if (i < len) i++;
  }
  return buf.subarray(0, count);
}

/**
 * The `Path` value of a `.reg` file written by `reg export` (a key's values as Windows keeps them): UTF-16 text in
 * every language of Windows, so a folder named with accents or another script comes out right, which `reg query`'s
 * answer in the console's code page (CP850, CP932, CP1251...) never does. A `REG_SZ` is a quoted string, a
 * `REG_EXPAND_SZ` a list of hex bytes (UTF-16 as well), continued over lines with a trailing `\`. Null when it has none.
 */
export function registryExportValue(file: Uint8Array, env: NodeJS.ProcessEnv = process.env): string | null {
  const decoded = UTF16LE.decode(file);
  const text = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  const lines = text.replace(REG_LINE_CONT, "").split(REG_LINE_SPLIT);
  for (const line of lines) {
    if (line.length < 8 || line.charCodeAt(0) !== 34 || (line.charCodeAt(1) | 32) !== 112) continue;
    const hex = REG_HEX_PATH.exec(line);
    if (hex) {
      const data = UTF16LE.decode(decodeHexBytes(hex[1] ?? ""))
        .replace(REG_TRAILING_NUL, "")
        .trim();
      return data ? expandPercent(data, env) : null;
    }
    const plain = REG_PLAIN_PATH.exec(line);
    if (plain) {
      const data = (plain[1] ?? "").replace(REG_UNESCAPE, "$1").trim();
      return data ? expandPercent(data, env) : null;
    }
  }
  return null;
}

/**
 * The user's and the machine's `Path` as Windows keeps them now (`HKCU\Environment`, then the machine's): an app
 * keeps the PATH it started with, so a folder an installer added since is in the registry only. `reg.exe` by its full
 * path, as a bare name is looked for in the current folder first. Read with `reg export`, a UTF-16 file, because
 * `reg query` prints in the console's code page; where the export fails, `reg query`'s text is read as UTF-8 and the
 * folders that don't decode (a replacement character) are left out rather than kept wrong.
 */
export function windowsRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
  const reg = win32.join(envValue(env, "SystemRoot", "win32") || "C:\\Windows", "System32", "reg.exe");
  const exported = (key: string) => {
    let dir: string | null = null;
    try {
      dir = mkdtempSync(path.join(os.tmpdir(), "dougbot-reg-"));
      const file = path.join(dir, "key.reg");
      const r = spawnSync(reg, ["export", key, file, "/y"], {
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore"],
      });
      return r.status === 0 ? registryExportValue(readFileSync(file), env) : null;
    } catch {
      return null;
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  };
  const queried = (key: string) => {
    try {
      const r = spawnSync(reg, ["query", key, "/v", "Path"], {
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const value = registryPathValue(new TextDecoder("utf-8").decode(r.stdout ?? new Uint8Array()), env);
      return value === null
        ? null
        : value
            .split(";")
            .filter((dir) => !dir.includes("\uFFFD"))
            .join(";");
    } catch {
      return null;
    }
  };
  const read = (key: string) => exported(key) ?? queried(key);
  return mergePathWith(
    ";",
    read("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
    read("HKCU\\Environment"),
  );
}

/**
 * Windows: what we had first (so nothing that ran keeps running something else), then the registry's `Path` and the
 * usual folders that exist. Each look for the coding CLIs runs it again, not only the start.
 */
export function adoptWindowsPath(
  env: NodeJS.ProcessEnv = process.env,
  registry: () => string = () => windowsRegistryPath(env),
  exists: (dir: string) => boolean = existsSync,
): void {
  const usual = usualWindowsDirs(env).filter((d) => exists(d));
  env.PATH = mergePathWith(";", envValue(env, "PATH", "win32"), registry(), usual.join(";"));
}

/** Sets `process.env.PATH` to the login shell's PATH + the usual folders that exist + what we had. */
export function adoptLoginPath(log: (line: string) => void = () => {}): void {
  if (process.platform === "win32") {
    adoptWindowsPath();
    return;
  }
  const shell = loginShellPath();
  const usual = usualDirs()
    .filter((d) => existsSync(d))
    .join(path.delimiter);
  process.env.PATH = mergePath(shell, usual, process.env.PATH);
  log(shell ? "PATH taken from the login shell" : "PATH: the login shell gave nothing; using the usual folders");
}
