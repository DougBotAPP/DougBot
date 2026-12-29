/**
 * Tailscale on this computer, through its own command-line tool: whether it is connected (Connect's discovery, the
 * reach card), and sharing the server here on the person's tailnet (`tailscale serve`, HTTPS inside the tailnet only;
 * never Funnel). The tool is looked up at the places it installs itself, never at a path from a page.
 */
import { existsSync, statSync } from "node:fs";
import type { ServeError, Tailnet } from "../shared/types";
import { isMac, isWindows } from "./paths";
import { runProgram, runWatched, STOP, WAIT, type Watch } from "./process";

/** `status` gets this long to answer. */
const STATUS_WAIT_MS = 2000;
/** `serve` gets this long when it asks for nothing. */
const SERVE_WAIT_MS = 20_000;
/**
 * Once `serve` asks for HTTPS to be allowed in the tailnet's admin page, it waits there for the person: this long in
 * all, unless they stop waiting.
 */
const APPROVE_WAIT_MS = 180_000;

/** Tailscale's Mac app, which "Open Tailscale" opens. */
export const MAC_APP = "/Applications/Tailscale.app";

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * Where the tool may be: the places it installs itself, then the folders of this computer's own PATH (Windows'
 * installer adds its folder there, also when Program Files is on another drive or Tailscale went to a folder of its
 * own). `env` is this process's environment, never a page's.
 */
export function cliPlaces(windows: boolean, mac: boolean, env: NodeJS.ProcessEnv): string[] {
  const sep = windows ? "\\" : "/";
  const fixed = mac
    ? [
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/usr/local/bin/tailscale",
        "/opt/homebrew/bin/tailscale",
      ]
    : windows
      ? [env.ProgramW6432, env.ProgramFiles, "C:\\Program Files"]
          .filter((dir): dir is string => !!dir)
          .map((dir) => `${dir.replace(/[\\/]+$/, "")}\\Tailscale\\tailscale.exe`)
      : ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/usr/sbin/tailscale"];
  // Windows names it Path, and splits it with ";".
  const path = (windows ? (env.Path ?? env.PATH) : env.PATH) ?? "";
  const onPath = path
    .split(windows ? ";" : ":")
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    // Only absolute folders: a relative one would find a tool by the app's working folder.
    .filter((dir) => (windows ? /^[a-z]:[\\/]/i.test(dir) : dir.startsWith("/")))
    .map((dir) => `${dir.replace(/[\\/]+$/, "")}${sep}${windows ? "tailscale.exe" : "tailscale"}`);
  const all = [...fixed, ...onPath];
  return all.filter((place, i) => all.indexOf(place) === i);
}

const CLI_CACHE_TTL_MS = 60_000;
let cachedCli: { path: string | null; at: number } | null = null;

/** The tool at the places it installs itself, else on this computer's PATH (cached 60 s). */
export function cli(): string | null {
  const now = Date.now();
  if (cachedCli && now - cachedCli.at < CLI_CACHE_TTL_MS) return cachedCli.path;
  const found = cliPlaces(isWindows(), isMac(), process.env).find(isFile) ?? null;
  cachedCli = { path: found, at: now };
  return found;
}

/**
 * The environment the tool is started with. On a Mac, its app binary decides between being the command-line tool and
 * opening the app's own window by its environment: told nothing (and with no terminal), it opens the window, prints
 * that it couldn't run the command and still ends with code 0, so `status --json` isn't JSON. `term`: whether this
 * process has a `TERM` of its own to pass on.
 */
export function cliEnv(macos: boolean, term: boolean): Array<[string, string]> {
  if (!macos) return [];
  const env: Array<[string, string]> = [["TAILSCALE_BE_CLI", "1"]];
  if (!term) env.push(["TERM", "dumb"]);
  return env;
}

const envFor = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const [key, value] of cliEnv(isMac(), process.env.TERM !== undefined)) env[key] = value;
  return env;
};

/** Runs the tool with `args`: whether it ended well, and what it printed (stdout, then stderr); null when it isn't there or couldn't start. */
async function run(args: readonly string[], waitMs: number): Promise<{ ok: boolean; out: string } | null> {
  const tool = cli();
  if (!tool) return null;
  try {
    const ran = await runProgram(tool, args, waitMs, () => false, { env: envFor() });
    return { ok: ran.code === 0, out: ran.out + ran.err };
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "ENOENT") cachedCli = null;
    return null;
  }
}

/** `tailscale status --json`, or null when the tool isn't there, fails or takes too long. */
export async function statusJson(): Promise<Record<string, unknown> | null> {
  const ran = await run(["status", "--json"], STATUS_WAIT_MS);
  if (!ran?.ok) return null;
  try {
    const parsed: unknown = JSON.parse(ran.out);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** What `status --json` says about this device; `app`: whether Tailscale's Mac app is there. */
export function tailnetOf(status: Record<string, unknown> | null, installed: boolean, app: boolean): Tailnet {
  if (!status) return installed ? { state: "off", app } : { state: "missing" };
  const running = status.BackendState === "Running";
  const self = status.Self as { DNSName?: unknown } | undefined;
  const dns = typeof self?.DNSName === "string" ? self.DNSName.replace(/\.+$/, "").toLowerCase() : "";
  const device = dns && /^[a-z0-9.-]+$/.test(dns) ? dns : null;
  return running && device ? { state: "on", device } : { state: "off", app };
}

export async function tailnet(): Promise<Tailnet> {
  const macApp = isMac() && existsSync(MAC_APP) && statSync(MAC_APP).isDirectory();
  return tailnetOf(await statusJson(), cli() !== null, macApp);
}

/** The HTTPS port to share on: 443, unless this device already shares something else there. */
export function httpsPort(serve: Record<string, unknown> | null, device: string, target: string): 443 | 8443 {
  const web = serve?.Web as Record<string, unknown> | undefined;
  const handlers = web?.[`${device}:443`];
  const taken = handlers !== undefined && handlers !== null && !JSON.stringify(handlers).includes(target);
  return taken ? 8443 : 443;
}

const ADMIN_URL_PREFIX = "https://login.tailscale.com/";

/** The tailnet's admin page `serve` named, where HTTPS (or Serve) is allowed. */
export function adminUrl(out: string): string | null {
  let from = 0;
  while (true) {
    const at = out.indexOf(ADMIN_URL_PREFIX, from);
    if (at < 0) return null;
    if (at === 0 || /\s/.test(out[at - 1] as string)) {
      let end = at + ADMIN_URL_PREFIX.length;
      while (end < out.length && !/\s/.test(out[end] as string)) end++;
      return out.slice(at, end).replace(/[.,)]+$/, "");
    }
    from = at + 1;
  }
}

/** Why `serve` failed, from what it printed. */
export function serveError(out: string): ServeError {
  const lower = out.toLowerCase();
  const url = adminUrl(out);
  if (url !== null || (lower.includes("https") && (lower.includes("not enabled") || lower.includes("certificate")))) {
    return { reason: "https", url };
  }
  if (lower.includes("access denied") || lower.includes("operator")) return { reason: "operator" };
  return { reason: "serve" };
}

/**
 * Shares `http://127.0.0.1:<port>` on the tailnet over HTTPS; the address it answers at. When HTTPS isn't allowed in
 * the tailnet yet, Tailscale names its admin page and waits there until it is: `asks` gets that page at once, and
 * `serve` goes on by itself once the person allowed it (up to 180 s), unless `stopped`. Rejects with a `ServeError`.
 */
export async function serve(port: number, asks: (url: string) => void, stopped: () => boolean): Promise<string> {
  const here = await tailnet();
  if (here.state === "off") throw { reason: "notConnected", app: here.app } satisfies ServeError;
  if (here.state === "missing") throw { reason: "serve" } satisfies ServeError;
  const device = here.device;
  const target = `http://127.0.0.1:${port}`;
  const current = await run(["serve", "status", "--json"], STATUS_WAIT_MS);
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = current ? (JSON.parse(current.out) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }
  const https = httpsPort(parsed, device, target);
  const tool = cli();
  if (!tool) throw { reason: "serve" } satisfies ServeError;
  let asked = false;
  const watch = (soFar: string): Watch => {
    if (stopped()) return STOP;
    if (!asked) {
      const url = adminUrl(soFar);
      if (url) {
        asked = true;
        asks(url);
      }
    }
    return asked ? { kind: "waitUpTo", ms: APPROVE_WAIT_MS } : WAIT;
  };
  let ran: Awaited<ReturnType<typeof runWatched>>;
  try {
    ran = await runWatched(tool, ["serve", "--bg", `--https=${https}`, target], SERVE_WAIT_MS, watch, {
      env: envFor(),
    });
  } catch {
    throw { reason: "serve" } satisfies ServeError;
  }
  if (ran.cut === "stopped") throw { reason: "stopped" } satisfies ServeError;
  if (ran.code === 0) return https === 443 ? `https://${device}` : `https://${device}:${https}`;
  throw serveError(ran.out + ran.err);
}

/** Stops sharing the server's address (either HTTPS port the app may have used). */
export async function unserve(publicUrl: string): Promise<void> {
  const port = publicUrl.slice(publicUrl.lastIndexOf(":") + 1) === "8443" ? 8443 : 443;
  await run(["serve", `--https=${port}`, "off"], SERVE_WAIT_MS);
}
