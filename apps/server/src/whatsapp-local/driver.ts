import { existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { exeName, findSidecar, type SidecarSources } from "@dougbot/adapters";
import { freePort, killTree } from "../firecrawl-local/driver";

/**
 * Local WhatsApp Web gateway (`dougbot-whatsapp`, built from `deploy/whatsapp-local/`): run by this process on
 * loopback whenever no external `WHATSAPP_GATEWAY_URL` is configured. It receives an isolated environment with no
 * server secrets, persists its sessions in `dataDir`, restarts automatically on crash, and stops with this process.
 */

const START_MS = 10_000;
const HEALTH_EVERY_MS = 100;
const HEALTH_CALL_MS = 2000;
const RESTART_MS = { first: 500, longest: 30_000 };
const STEADY_MS = 60_000;
const STOP_MS = 3000;

type Log = {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
};

export interface WhatsAppLocal {
  /** Where it answers now: read on each call because a restart may pick another port. */
  readonly url: string;
  /** The per-process `GLOBAL_API_KEY` shared only with this child on loopback. */
  readonly apiKey: string;
  /** Where it stores its SQLite session database (`whatsapp.db`). */
  readonly dataDir: string;
  healthy(): Promise<boolean>;
  close(): Promise<void>;
}

export interface WhatsAppLocalOptions {
  bin: string;
  dataDir: string;
  apiKey: string;
  /** 0: a free loopback port at each start. */
  port: number;
  log: Log;
}

/**
 * Where `dougbot-whatsapp` is: the explicit override alone when set, else the PATH, a copy bundled beside the running
 * program (the desktop app's `bin/`, the native package's), then `/usr/local/bin/dougbot-whatsapp` on Unix.
 */
export function findWhatsAppLocal(
  override?: string,
  sources: SidecarSources & {
    exists?: (file: string) => boolean;
    which?: (name: string) => string | null;
  } = {},
): string | null {
  const platform = sources.platform ?? process.platform;
  const exists = sources.exists ?? existsSync;
  const which = sources.which ?? ((name: string) => Bun.which(name));
  if (override) return exists(override) ? override : null;
  const found =
    which("dougbot-whatsapp") ?? (platform === "win32" ? which(exeName("dougbot-whatsapp", platform)) : null);
  if (found) return found;
  const bundled = findSidecar("dougbot-whatsapp", { ...sources, platform, exists });
  if (bundled) return bundled;
  if (platform !== "win32" && exists("/usr/local/bin/dougbot-whatsapp")) return "/usr/local/bin/dougbot-whatsapp";
  return null;
}

/** Windows' own variables a child process needs to start at all: none holds server secrets. */
const WINDOWS_SYSTEM_ENV = ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"] as const;

/** All the child process receives: no database URLs, no server secrets, no provider keys. */
export function whatsappLocalEnv(
  options: { port: number; apiKey: string; dataDir: string },
  system: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; tmp?: string } = {},
): Record<string, string> {
  const platform = system.platform ?? process.platform;
  const source = system.env ?? process.env;
  const tmp = system.tmp ?? os.tmpdir();
  const env: Record<string, string> = {
    PATH: source.PATH ?? source.Path ?? (platform === "win32" ? "" : "/usr/local/bin:/usr/bin:/bin"),
    HOME: options.dataDir,
    TMPDIR: tmp,
    HOST: "127.0.0.1",
    PORT: String(options.port),
    GLOBAL_API_KEY: options.apiKey,
    DATA_DIR: options.dataDir,
    OS_NAME: "DougBot",
    CONNECT_ON_STARTUP: "true",
  };
  if (platform !== "win32") return env;
  Object.assign(env, { USERPROFILE: options.dataDir, TEMP: tmp, TMP: tmp });
  const upper = new Map(Object.entries(source).map(([k, v]) => [k.toUpperCase(), v]));
  for (const key of WINDOWS_SYSTEM_ENV) {
    const value = upper.get(key);
    if (value) env[key] = value;
  }
  return env;
}

/** Starts `dougbot-whatsapp` and waits until `/health` answers 200; throws on failure with nothing left running. */
export async function createWhatsAppLocal(options: WhatsAppLocalOptions): Promise<WhatsAppLocal> {
  const { log, dataDir, apiKey } = options;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const windows = process.platform === "win32";
  let url = "";
  let child: Bun.Subprocess | null = null;
  let closed = false;
  let ready = false;
  let restart: ReturnType<typeof setTimeout> | null = null;
  let wait = RESTART_MS.first;

  const killGroup = (pid: number) => {
    if (!windows) killTree(pid);
  };
  const onExit = () => {
    if (!child) return;
    if (windows) stopNow(child);
    else killGroup(child.pid);
  };
  process.once("exit", onExit);

  const answers = async (): Promise<boolean> => {
    if (!url) return false;
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(HEALTH_CALL_MS) });
      await res.body?.cancel();
      return res.status === 200;
    } catch {
      return false;
    }
  };

  async function start(): Promise<boolean> {
    const port = await freePort(options.port);
    if (closed) return false;
    url = `http://127.0.0.1:${port}`;
    const env = whatsappLocalEnv({ port, apiKey, dataDir });
    const at = Date.now();
    const started = Bun.spawn([options.bin], {
      cwd: dataDir,
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ...(windows ? { windowsHide: true } : { detached: true }),
    });
    child = started;
    let ended = false;
    void started.exited.then((code) => {
      ended = true;
      killGroup(started.pid);
      if (child === started) child = null;
      if (closed || !ready) return;
      if (Date.now() - at > STEADY_MS) wait = RESTART_MS.first;
      log.warn("whatsapp local stopped: starting it again", { code, inMs: wait });
      later();
    });
    while (!ended && !closed && Date.now() - at < START_MS) {
      if (await answers()) return !ended;
      await Bun.sleep(HEALTH_EVERY_MS);
    }
    return false;
  }

  function later() {
    restart = setTimeout(() => {
      start()
        .then((up) => {
          if (up) log.info("whatsapp local on again", { url });
          else if (child) stopNow(child);
        })
        .catch((error: unknown) => {
          log.warn("whatsapp local didn't start", { error: String(error) });
          if (!closed) later();
        });
    }, wait);
    wait = Math.min(wait * 2, RESTART_MS.longest);
  }

  const stopNow = (p: Bun.Subprocess) => {
    if (windows && p.exitCode === null) killTree(p.pid);
    p.kill("SIGKILL");
  };

  const close = async () => {
    closed = true;
    if (restart) clearTimeout(restart);
    const p = child;
    if (p && windows) {
      stopNow(p);
      await p.exited;
    } else if (p) {
      p.kill("SIGTERM");
      const over = await Promise.race([p.exited.then(() => true), Bun.sleep(STOP_MS).then(() => false)]);
      if (!over) {
        stopNow(p);
        await p.exited;
      }
      killGroup(p.pid);
    }
    process.removeListener("exit", onExit);
  };

  try {
    if (!(await start())) throw new Error(`${path.basename(options.bin)} never answered on ${url}`);
  } catch (error) {
    await close();
    throw error;
  }
  ready = true;
  if (!child) later();

  return {
    get url() {
      return url;
    },
    apiKey,
    dataDir,
    healthy: answers,
    close,
  };
}
