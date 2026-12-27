import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Programs the server runs beside itself (ffmpeg, `agent-browser`, `firecrawl-local`) on every system it runs on:
 * the image (Linux, from the PATH or `/usr/local/bin`), the native package (its `bin/`, next to `runtime/bun`), and
 * the desktop app's server, whose Bun is the app's runner binary inside the app's own `bin/` folder.
 */

export interface SidecarSources {
  platform?: NodeJS.Platform;
  /** The running program (`process.execPath`). */
  execPath?: string;
  /** The entry it runs (`process.argv[1]`). */
  argv1?: string | undefined;
}

/** `name` as the system names a program: `.exe` on Windows. */
export const exeName = (name: string, platform: NodeJS.Platform = process.platform) =>
  platform === "win32" && !name.toLowerCase().endsWith(".exe") ? `${name}.exe` : name;

/**
 * The folders a bundled program may sit in, nearest first: the running program's own folder (the desktop app's
 * `bin/`), a `bin/` beside it, and the package's `bin/` one up from it or from the entry (`runtime/bun`,
 * `server/native.js`).
 */
export function sidecarDirs(sources: SidecarSources = {}): string[] {
  const platform = sources.platform ?? process.platform;
  const p = platform === "win32" ? path.win32 : path.posix;
  const execPath = sources.execPath ?? process.execPath;
  const argv1 = "argv1" in sources ? sources.argv1 : process.argv[1];
  const dirs: string[] = [];
  for (const from of [execPath, argv1]) {
    if (!from) continue;
    const here = p.dirname(from);
    dirs.push(here, p.join(here, "bin"), p.join(here, "..", "bin"));
  }
  return [...new Set(dirs)];
}

/** `name` in one of `sidecarDirs`, or null. */
export function findSidecar(
  name: string,
  sources: SidecarSources & { exists?: (file: string) => boolean } = {},
): string | null {
  const platform = sources.platform ?? process.platform;
  const p = platform === "win32" ? path.win32 : path.posix;
  const exists = sources.exists ?? existsSync;
  const file = exeName(name, platform);
  for (const dir of sidecarDirs(sources)) {
    const candidate = p.join(dir, file);
    if (exists(candidate)) return candidate;
  }
  return null;
}

export interface FindFfmpegOptions extends SidecarSources {
  env?: NodeJS.ProcessEnv;
  exists?: (file: string) => boolean;
  which?: (name: string) => string | null;
}

interface BinaryCacheEntry {
  platform: NodeJS.Platform;
  ffmpegPath: string;
  pathEnv: string;
  execPath: string;
  argv1: string;
  whichRef: typeof Bun.which;
  programData: string;
  localAppData: string;
  result: string | null;
}

let ffmpegCache: BinaryCacheEntry | null = null;
let ffprobeCache: BinaryCacheEntry | null = null;

function isDefaultFindOptions(options: FindFfmpegOptions | undefined): boolean {
  return (
    options === undefined ||
    (options.platform === undefined &&
      options.execPath === undefined &&
      !("argv1" in options) &&
      options.env === undefined &&
      options.exists === undefined &&
      options.which === undefined)
  );
}

function resolveFfmpeg(options: FindFfmpegOptions): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  // Read on each call, so a test's spy on Bun.which is seen.
  const which = options.which ?? ((name: string) => Bun.which(name));
  if (env.FFMPEG_PATH && exists(env.FFMPEG_PATH)) return env.FFMPEG_PATH;
  const named = which("ffmpeg") ?? (platform === "win32" ? which("ffmpeg.exe") : null);
  if (named) return named;
  const bundled = findSidecar("ffmpeg", { ...options, platform, exists });
  if (bundled) return bundled;
  const programData = env.PROGRAMDATA ?? env.ProgramData;
  const at = (dir: string | undefined, ...rest: string[]) => (dir ? [path.win32.join(dir, ...rest)] : []);
  const places =
    platform === "darwin"
      ? ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]
      : platform === "win32"
        ? [
            ...at(programData, "chocolatey", "bin", "ffmpeg.exe"),
            ...at(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
          ]
        : ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"];
  return places.find((p) => exists(p)) ?? null;
}

function resolveFfprobe(options: FindFfmpegOptions): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const which = options.which ?? ((name: string) => Bun.which(name));
  const p = platform === "win32" ? path.win32 : path.posix;
  if (env.FFMPEG_PATH) {
    const beside = p.join(p.dirname(env.FFMPEG_PATH), exeName("ffprobe", platform));
    if (exists(beside)) return beside;
  }
  const named = which("ffprobe") ?? (platform === "win32" ? which("ffprobe.exe") : null);
  if (named) return named;
  const bundled = findSidecar("ffprobe", { ...options, platform, exists });
  if (bundled) return bundled;
  const programData = env.PROGRAMDATA ?? env.ProgramData;
  const at = (dir: string | undefined, ...rest: string[]) => (dir ? [path.win32.join(dir, ...rest)] : []);
  const places =
    platform === "darwin"
      ? ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe"]
      : platform === "win32"
        ? [
            ...at(programData, "chocolatey", "bin", "ffprobe.exe"),
            ...at(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "ffprobe.exe"),
          ]
        : ["/usr/bin/ffprobe", "/usr/local/bin/ffprobe"];
  return places.find((file) => exists(file)) ?? null;
}

/**
 * ffmpeg on this machine, or null: `FFMPEG_PATH`, the PATH, a bundled copy (`sidecarDirs`), then where Homebrew,
 * the distributions, Chocolatey and WinGet put it.
 */
export function findFfmpeg(options?: FindFfmpegOptions): string | null {
  if (isDefaultFindOptions(options)) {
    const whichRef = Bun.which;
    // Bypass memoization whenever Bun.which is spied/mocked in tests.
    if (typeof whichRef === "function" && !("mock" in whichRef)) {
      const platform = process.platform;
      const ffmpegPath = process.env.FFMPEG_PATH ?? "";
      const pathEnv = process.env.PATH ?? "";
      const execPath = process.execPath;
      const argv1 = process.argv[1] ?? "";
      const programData = platform === "win32" ? (process.env.PROGRAMDATA ?? process.env.ProgramData ?? "") : "";
      const localAppData = platform === "win32" ? (process.env.LOCALAPPDATA ?? "") : "";
      if (
        ffmpegCache !== null &&
        ffmpegCache.platform === platform &&
        ffmpegCache.ffmpegPath === ffmpegPath &&
        ffmpegCache.pathEnv === pathEnv &&
        ffmpegCache.execPath === execPath &&
        ffmpegCache.argv1 === argv1 &&
        ffmpegCache.whichRef === whichRef &&
        ffmpegCache.programData === programData &&
        ffmpegCache.localAppData === localAppData
      ) {
        return ffmpegCache.result;
      }
      const result = resolveFfmpeg({});
      ffmpegCache = { platform, ffmpegPath, pathEnv, execPath, argv1, whichRef, programData, localAppData, result };
      return result;
    }
  }
  return resolveFfmpeg(options ?? {});
}

/**
 * ffprobe on this machine, or null: beside `FFMPEG_PATH` (every build ships the two together, so no variable of its
 * own), the PATH, a bundled copy (`sidecarDirs`), then where Homebrew, the distributions, Chocolatey and WinGet put it.
 */
export function findFfprobe(options?: FindFfmpegOptions): string | null {
  if (isDefaultFindOptions(options)) {
    const whichRef = Bun.which;
    // Bypass memoization whenever Bun.which is spied/mocked in tests.
    if (typeof whichRef === "function" && !("mock" in whichRef)) {
      const platform = process.platform;
      const ffmpegPath = process.env.FFMPEG_PATH ?? "";
      const pathEnv = process.env.PATH ?? "";
      const execPath = process.execPath;
      const argv1 = process.argv[1] ?? "";
      const programData = platform === "win32" ? (process.env.PROGRAMDATA ?? process.env.ProgramData ?? "") : "";
      const localAppData = platform === "win32" ? (process.env.LOCALAPPDATA ?? "") : "";
      if (
        ffprobeCache !== null &&
        ffprobeCache.platform === platform &&
        ffprobeCache.ffmpegPath === ffmpegPath &&
        ffprobeCache.pathEnv === pathEnv &&
        ffprobeCache.execPath === execPath &&
        ffprobeCache.argv1 === argv1 &&
        ffprobeCache.whichRef === whichRef &&
        ffprobeCache.programData === programData &&
        ffprobeCache.localAppData === localAppData
      ) {
        return ffprobeCache.result;
      }
      const result = resolveFfprobe({});
      ffprobeCache = { platform, ffmpegPath, pathEnv, execPath, argv1, whichRef, programData, localAppData, result };
      return result;
    }
  }
  return resolveFfprobe(options ?? {});
}
