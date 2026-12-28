import {
  accessSync,
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Fetch } from "./api";
import { CliError } from "./errors";

/**
 * Where `doug` lives on a computer (docs/adr/doug-0220-local-folder-and-cli.md): one file in a folder of its own and a
 * launcher the shell finds. The launcher enters that folder before starting the program, so a Bun never reads the
 * `.env` or `bunfig.toml` of the project the person is in, and says where they were in `DOUG_CWD`.
 */

type Env = Record<string, string | undefined>;

/** In every launcher and profile line of ours: what lets them be replaced and removed, and nobody else's. */
const MARK = "doug: DougBot from the terminal";
const FILE = "doug.js";
const windows = process.platform === "win32";

export const programDir = (env: Env = process.env) =>
  windows
    ? join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Programs", "doug")
    : join(env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share"), "doug");

const MARK_HEAD_BYTES = 512;

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};
const readHead = (path: string) => {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.allocUnsafe(MARK_HEAD_BYTES);
    const bytes = readSync(fd, buf, 0, MARK_HEAD_BYTES, 0);
    return buf.toString("utf8", 0, bytes);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};
const ours = (path: string) => readHead(path)?.includes(MARK) === true;

const writable = (dir: string) => {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

const quoted = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
/** A place that is gone once the app closes: an AppImage's, or a Mac app opened from where it was downloaded. */
const passing = (path: string) => /\/(\.mount_[^/]+|AppTranslocation)\//.test(path);
/** The runner's program is a Bun when told so, which is how the desktop app runs its own server. */
const isRunner = (runtime: string) => /^(dougbot|agentes)-runner(\.exe)?$/i.test(basename(runtime));

export function shellLauncher(dir: string, runtime: string, runner?: string): string {
  return `#!/bin/sh
# ${MARK} (docs/adr/doug-0220-local-folder-and-cli.md). Remove it with: doug uninstall
DOUG_CWD=$(pwd)
export DOUG_CWD
${runner ? `DOUG_RUNNER=${quoted(runner)}\nexport DOUG_RUNNER\n` : ""}cd ${quoted(dir)} || exit 1
if [ -x ${quoted(runtime)} ]; then
  ${isRunner(runtime) ? "BUN_BE_BUN=1 " : ""}exec ${quoted(runtime)} ${quoted(join(dir, FILE))} "$@"
fi
for R in node bun; do
  if command -v "$R" >/dev/null 2>&1; then exec "$R" ${quoted(join(dir, FILE))} "$@"; fi
done
echo "doug: Node.js 18+ is needed (https://nodejs.org)" >&2
exit 127
`;
}

/** A path as cmd.exe reads it whatever its code page: the person's folders by their variables. */
function cmdPath(path: string, env: Env): string {
  for (const name of ["LOCALAPPDATA", "APPDATA", "USERPROFILE", "ProgramFiles"]) {
    const value = env[name];
    if (value && path.toLowerCase().startsWith(`${value.toLowerCase()}\\`))
      return `%${name}%${path.slice(value.length).replace(/%/g, "%%")}`;
  }
  return path.replace(/%/g, "%%");
}

export function cmdLauncher(dir: string, runtime: string, runner: string | undefined, env: Env): string {
  return [
    "@echo off",
    `rem ${MARK}`,
    "setlocal",
    'set "DOUG_CWD=%CD%"',
    ...(isRunner(runtime) ? ['set "BUN_BE_BUN=1"'] : []),
    ...(runner ? [`set "DOUG_RUNNER=${cmdPath(runner, env)}"`] : []),
    `cd /d "${cmdPath(dir, env)}"`,
    `"${cmdPath(runtime, env)}" "${cmdPath(`${dir}\\${FILE}`, env)}" %*`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

/** The folders a new terminal looks for commands in, as far as this program can tell. */
function searched(env: Env): string[] {
  const path = (env.PATH ?? env.Path ?? "").split(delimiter);
  // An app opened from the Finder has no shell's PATH: a Mac's terminals start from these.
  const mac = process.platform === "darwin" ? [...(read("/etc/paths") ?? "").split("\n"), "/opt/homebrew/bin"] : [];
  return [...path, ...mac].filter(Boolean);
}

export interface Installed {
  path: string;
  /** Terminals already open find it. */
  onPath: boolean;
}

export interface InstallOptions {
  env?: Env;
  /** The Node.js or Bun that runs it (default: the one running now). */
  runtime?: string;
  /** This computer's DougBot, which allows folders (the desktop app's own program). */
  runner?: string;
  /** The bundled program (default: this very file). */
  source?: string;
}

export function install(o: InstallOptions = {}): Installed | { foreign: string } {
  const env = o.env ?? process.env;
  const home = env.HOME || homedir();
  const dir = programDir(env);
  const name = windows ? "doug.cmd" : "doug";
  const places = windows
    ? [join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Microsoft", "WindowsApps")]
    : [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const paths = searched(env);
  // Another program of that name anywhere a terminal looks is left alone: ours beside it would hide one of the two.
  const foreign = [...new Set([...paths, ...places])].map((d) => join(d, name)).find((p) => existsSync(p) && !ours(p));
  if (foreign) return { foreign };

  const found = windows ? places[0] : places.find((d) => paths.includes(d) && existsSync(d) && writable(d));
  const bin = found ?? (places[0] as string);
  mkdirSync(dir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const source = o.source ?? fileURLToPath(import.meta.url);
  if (source !== join(dir, FILE)) replace(join(dir, FILE), readFileSync(source));

  let runtime = o.runtime ?? process.execPath;
  if (passing(runtime)) {
    const kept = join(dir, basename(runtime));
    copyFileSync(runtime, `${kept}.new`);
    chmodSync(`${kept}.new`, 0o755);
    renameSync(`${kept}.new`, kept);
    runtime = kept;
  }
  const runner = o.runner && passing(o.runner) ? runtime : o.runner;
  const path = join(bin, name);
  replace(path, windows ? cmdLauncher(dir, runtime, runner, env) : shellLauncher(dir, runtime, runner));
  if (!windows) chmodSync(path, 0o755);
  const onPath = paths.includes(bin);
  if (!onPath && !windows) addToPath(home, env);
  return { path, onPath };
}

function replace(path: string, content: string | Uint8Array) {
  const temp = `${path}.${process.pid}.new`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

const PATH_LINE = `export PATH="$HOME/.local/bin:$PATH" # ${MARK}`;
const profiles = (home: string) => [".zshrc", ".bashrc", ".bash_profile", ".profile"].map((f) => join(home, f));
const fishFile = (home: string, env: Env) =>
  join(env.XDG_CONFIG_HOME || join(home, ".config"), "fish", "conf.d", "doug.fish");

/** `~/.local/bin` for the next terminals, in the file the person's shell reads. */
function addToPath(home: string, env: Env) {
  const shell = basename(env.SHELL ?? "");
  if (shell === "fish") {
    const file = fishFile(home, env);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `fish_add_path "$HOME/.local/bin" # ${MARK}\n`);
    return;
  }
  const [zsh, bashrc, bashProfile, profile] = profiles(home) as [string, string, string, string];
  // A Mac's terminals open bash as a login shell, which reads its profile alone.
  const bash = process.platform === "darwin" ? bashProfile : bashrc;
  const file = shell === "zsh" ? zsh : shell === "bash" ? bash : profile;
  if (!read(file)?.includes(MARK)) appendFileSync(file, `\n${PATH_LINE}\n`);
}

/** Whether `doug` is installed here, and where. */
export function installedAt(env: Env = process.env): string | null {
  const home = env.HOME || homedir();
  const places = windows
    ? [join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Microsoft", "WindowsApps", "doug.cmd")]
    : [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"].map((d) => join(d, "doug"));
  return places.find(ours) ?? null;
}

export function uninstall(env: Env = process.env): boolean {
  const home = env.HOME || homedir();
  const at = installedAt(env);
  if (at) rmSync(at, { force: true });
  rmSync(programDir(env), { recursive: true, force: true });
  if (!windows) {
    for (const file of profiles(home)) {
      const text = read(file);
      if (text?.includes(PATH_LINE)) writeFileSync(file, text.replace(`\n${PATH_LINE}\n`, ""));
    }
    if (ours(fishFile(home, env))) rmSync(fishFile(home, env));
  }
  return at !== null;
}

/** The program the server serves, in place of the one here. True when it was another. */
export async function update(server: string, fetcher: Fetch, env: Env = process.env): Promise<boolean> {
  let body: string;
  try {
    const res = await fetcher(`${server}/install/doug.js`, { signal: AbortSignal.timeout(60_000) });
    body = res.ok ? await res.text() : "";
  } catch {
    throw new CliError("cli.unreachable", server);
  }
  if (!body.startsWith("#!/usr/bin/env node") || !body.includes(MARK)) throw new CliError("cli.not_dougbot", server);
  const file = join(programDir(env), FILE);
  if (read(file) === body) return false;
  mkdirSync(dirname(file), { recursive: true });
  replace(file, body);
  return true;
}
