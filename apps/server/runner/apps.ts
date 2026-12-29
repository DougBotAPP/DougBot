import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AGENT_DESKTOP_SHA256,
  AGENT_DESKTOP_VERSION,
  type AgentDesktopTarget,
  type AgentScope,
  APPS_LIMITS,
  type AppsCommand,
  type AppsRunReply,
  agentDesktopUrl,
  isAppsCommand,
  isProtectedAppElement,
  type OsPermission,
  type RunnerTerminalInfo,
} from "@dougbot/adapters/machine-protocol";
import type { ControlAppUse, ControlTarget } from "@dougbot/adapters/runner-control";
import { RunnerError } from "./errors";
import { killTree } from "./exec";
import { LinuxAppIdentity, type NativeIdentity, nativeControls } from "./linux-app-identity";
import { spawn } from "./spawn";

/**
 * The person's own apps, for agents (ADR 0258): the pinned `agent-desktop` CLI reads an app's accessibility tree
 * and acts on its elements by ref through the accessibility API.
 * Agents never reach the CLI: the server sends one command at a time (`apps.run`) and this adds the flags that
 * matter and refuses the rest:
 *
 * - Only `APPS_COMMANDS`, only the flags in `FLAGS`: never caller-supplied `--headed`, coordinates, `--force`, a window
 *   by id, `--activate`, sessions, the clipboard.
 * - DougBot (and agentes.chat) is never read or acted on (an agent must never click its own approval): an app named so
 *   is refused, and so is the person's web browser, where DougBot runs signed in as them (agents browse in their own
 *   browser). A snapshot of either is dropped, and so is one whose window shows DougBot or agentes.chat.
 * - A ref acts only when this agent's own snapshot of an allowed app gave it.
 * - Text to type goes on the CLI's stdin, never in its arguments. Nothing it prints is logged.
 * - Each agent has a private state root for its snapshots, on session tmpfs where available.
 * - Binary: the desktop app's sidecar next to the runner (signed with the app, so macOS credits Accessibility to
 *   DougBot), else the pinned release archive in `<runner home>/bin/`, checked against its SHA-256 first.
 */

const FLAGS: Partial<Record<AppsCommand, readonly string[]>> = {
  "list-apps": ["--app"],
  "list-windows": ["--app"],
  snapshot: ["--app", "--root", "--surface", "-i", "--compact", "--skeleton", "--max-depth"],
  find: ["--app", "--root", "--surface", "--role", "--name", "--value", "--text", "--exact", "--first", "--limit"],
  get: ["--property"],
  is: ["--property"],
  scroll: ["--direction", "--amount"],
  press: ["--app"],
};
const BARE_FLAGS = new Set(["-i", "--compact", "--skeleton", "--exact", "--first"]);
const APP_SURFACES = new Set(["window", "focused", "menu", "menubar", "sheet", "popover", "alert", "toolbar"]);

/** What each command takes before its flags: a ref, an app's name, or a word (an option, a key). */
const POSITIONAL: Readonly<Record<AppsCommand, readonly ("ref" | "app" | "word")[]>> = {
  "list-apps": [],
  "list-windows": [],
  snapshot: [],
  find: [],
  get: ["ref"],
  is: ["ref"],
  hover: ["ref"],
  click: ["ref"],
  "double-click": ["ref"],
  "right-click": ["ref"],
  type: ["ref"],
  "set-value": ["ref"],
  clear: ["ref"],
  focus: ["ref"],
  select: ["ref", "word"],
  toggle: ["ref"],
  check: ["ref"],
  uncheck: ["ref"],
  expand: ["ref"],
  collapse: ["ref"],
  scroll: ["ref"],
  "scroll-to": ["ref"],
  press: ["word"],
  launch: ["app"],
  "close-app": ["app"],
};

/** Commands that name their app with `--app`, which they need: without it the CLI reads whatever is in front. */
const NEEDS_APP: ReadonlySet<AppsCommand> = new Set(["snapshot", "find", "press"]);
/** Commands whose text goes on stdin. */
const TAKES_TEXT: ReadonlySet<AppsCommand> = new Set(["type", "set-value"]);
/** Commands that only read: they don't mark the agent as using the app. */
const READS: ReadonlySet<AppsCommand> = new Set(["list-apps", "list-windows", "snapshot", "find", "get", "is"]);

/** DougBot itself (and agentes.chat), by display name, bundle id (`app.dougbot.desktop`) or executable. */
const OURS = /dougbot|agentes/i;
/**
 * The person's web browsers, by the names `list-apps` and `launch` take (macOS, Windows, Linux) and bundle ids. Our web
 * app runs in them signed in as the person, and its tab titles don't name us ("#general · Acme"), so a window title
 * can't tell it apart.
 */
const BROWSERS =
  /chrome|chromium|safari|firefox|microsoft[ .-]*edge|\bedge\b|msedge|edgemac|\bbrave\b|\bopera\b|vivaldi|\barc\b|thebrowser|\borion\b|zen browser|app\.zen|duckduckgo|yandex|tor browser|waterfox|librewolf|floorp|thorium|sidekick|sigmaos|epiphany|falkon|midori|konqueror|\bcomet\b|chatgpt atlas|iexplore|internet explorer/i;
/** A window showing our web app where its title still names us (the default tab title, a page's own). */
const OUR_WINDOW = /dougbot|agentes\.chat/i;
const REF = /^@([a-z0-9]{1,40}):e\d{1,6}$/;
const ACT_TIMEOUT_MS = 60_000;
const POINT_TIMEOUT_MS = 1000;
/** `launch` waits up to 30 s for the app on its own. */
const LAUNCH_TIMEOUT_MS = 45_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const RETRY_FAILURE_MS = 10 * 60_000;
/** Most of what one command may print (a big app's snapshot). */
const MAX_OUTPUT = 8 << 20;
/** Snapshots kept per agent: refs of older ones are refused (the CLI prunes them too). */
const SNAPSHOTS_KEPT = 50;
/** An app counts as in use this long after the agent's last command in it. */
export const APPS_USE_MS = 5 * 60_000;
/** The menu bar's Stop refuses that agent's commands in the person's apps this long. */
export const APPS_STOP_MS = 10 * 60_000;

export function agentDesktopTarget(
  platform: string = process.platform,
  arch: string = process.arch,
): AgentDesktopTarget | null {
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : null;
  if (!cpu) return null;
  if (platform === "darwin") return `${cpu}-apple-darwin`;
  if (platform === "win32") return `${cpu}-pc-windows-msvc`;
  if (platform === "linux") return `${cpu}-unknown-linux-gnu`;
  return null;
}

const exeName = (platform: string) => `agent-desktop${platform === "win32" ? ".exe" : ""}`;

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && v) return v;
  }
  return undefined;
}

/**
 * Unpack command for `.tar.gz`: Windows's own `System32\tar.exe` (bsdtar) run in `into` with a relative archive name,
 * because GNU tar on Git Bash treats `C:\...` as a remote host.
 */
export function unpackTarGzCommand(
  archive: string,
  into: string,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[]; cwd?: string } {
  if (platform === "win32") {
    const tar = path.win32.join(envValue(env, "SystemRoot") || "C:\\Windows", "System32", "tar.exe");
    return { file: tar, args: ["-xzf", path.win32.basename(archive)], cwd: into };
  }
  return { file: "tar", args: ["-xzf", archive, "-C", into] };
}

function rounded(frame: ControlTarget) {
  return { ...frame, x: Math.round(frame.x), y: Math.round(frame.y) };
}

export interface AppControlOptions {
  /** The runner's home: `bin/` for the download, `apps/<agent>/` when session storage is unavailable. */
  home: string;
  log: (line: string) => void;
  /** Each agent works as its own OS user here: the person's session isn't theirs to drive. */
  systemMode?: boolean;
  /** The DougBot app runs this runner: a missing OS permission becomes a wait the app asks the person for. */
  needs?: (permission: OsPermission, trigger: string, agentId: string) => void;
  /** Whether Accessibility is already granted (prevents an unnecessary wait if something else returned PERM_DENIED). */
  accessibility?: () => Promise<boolean | null>;
  /** The apps in use changed (the menu bar's line). */
  onChange?: () => void;
  onPointed?: (target?: ControlTarget) => void;
  aim?: (ref: string, target: ControlTarget, preview: boolean) => Promise<boolean>;
  onActed?: (action: "click" | "work", target?: ControlTarget) => void;
  /** Tests: how to start `agent-desktop` (default: the sidecar or the downloaded binary). */
  command?: string[];
  /** The runner's executable (the sidecar sits next to it). */
  execPath?: string;
  platform?: string;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => number;
}

type PointFrames = Map<string, { x: number; y: number; width: number; height: number }>;

interface AgentState {
  storage?: Promise<string>;
  storageDir?: string;
  stop: AbortController;
  revision: number;
  point?: { snapshot: string; expires: number; frames: PointFrames };
  snapshots: Map<
    string,
    {
      app: string;
      refs: Map<string, string | undefined>;
      controls?: Map<string, NativeIdentity>;
      clickTargets?: Map<string, string>;
      windowKey?: string;
      window?: { id: string; title: string };
    }
  >;
  use?: { app: string; at: number };
}

const stopped = () =>
  new RunnerError(
    "not_allowed",
    "The person at this computer stopped you from using their apps. Don't try again unless they ask you to.",
  );

function interruption(signal: AbortSignal) {
  return signal.reason instanceof RunnerError ? signal.reason : new RunnerError("internal", "Canceled");
}

function checkActive(signal: AbortSignal) {
  if (signal.aborted) throw interruption(signal);
}

function interruptible<T>(work: Promise<T>, signal: AbortSignal, cancel?: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      cancel?.();
      reject(interruption(signal));
    };
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export class AppControl {
  private readonly identities?: LinuxAppIdentity;
  private readonly agents = new Map<string, AgentState>();
  private readonly stoppedUntil = new Map<string, number>();
  private readonly platform: string;
  private readonly now: () => number;
  private binary: string | null = null;
  private ready: { controller: AbortController; binary: Promise<string>; waiting: number } | null = null;
  private failure: { reason: string; at: number } | null = null;

  constructor(private readonly opts: AppControlOptions) {
    this.platform = opts.platform ?? process.platform;
    this.now = opts.now ?? Date.now;
    if (this.platform === "linux" && !opts.systemMode) this.identities = new LinuxAppIdentity(opts.env ?? process.env);
  }

  get wayland() {
    const env = this.opts.env ?? process.env;
    return this.platform === "linux" && (!!env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland");
  }

  /** `hello.apps`: whether agents can use the person's apps here (cheap: nothing is started). */
  info(): RunnerTerminalInfo {
    if (this.opts.systemMode) {
      return {
        available: false,
        code: "apps_own_users",
        reason: "Agents work as their own users on this computer, so the person's apps aren't theirs to use",
      };
    }
    const env = this.opts.env ?? process.env;
    if (this.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
      return { available: false, code: "apps_no_display", reason: "This computer has no graphical session" };
    }
    if (!this.opts.command && !this.bundled() && !agentDesktopTarget(this.platform, this.opts.arch)) {
      return { available: false, code: "apps_unsupported", reason: `Not on this system (${this.platform})` };
    }
    const recent = this.recentFailure();
    if (recent) return { available: false, code: "apps_download", reason: recent.reason };
    return { available: true };
  }

  /** The agents using the person's apps lately, for the menu bar. */
  using(): ControlAppUse[] {
    const out: ControlAppUse[] = [];
    for (const [agentId, s] of this.agents) {
      if (s.use && this.now() - s.use.at < APPS_USE_MS) {
        out.push({ agentId, app: s.use.app, actedAt: new Date(s.use.at).toISOString() });
      }
    }
    return out;
  }

  /** The menu bar's Stop: the agent's commands in the person's apps are refused for a while. */
  stop(agentId: string): { stopped: boolean } {
    this.stoppedUntil.set(agentId, this.now() + APPS_STOP_MS);
    const state = this.agents.get(agentId);
    this.agents.delete(agentId);
    state?.stop.abort(stopped());
    if (state?.use) this.opts.onChange?.();
    return { stopped: true };
  }

  stopAll(): void {
    const states = [...this.agents.values()];
    this.agents.clear();
    this.identities?.dispose();
    for (const state of states) state.stop.abort(stopped());
    if (states.some((state) => state.use)) this.opts.onChange?.();
  }

  /** Start the AT-SPI helper before speech, without reading any window. */
  warmNavigation() {
    this.identities?.prepare();
    this.readyBinary();
  }

  /** `apps.run`: one command for `agent`, after the checks. A failure the CLI reports is an answer, not a throw. */
  async run(
    agent: AgentScope,
    req: {
      command: unknown;
      args: unknown;
      text?: unknown;
      buttonLookup?: true;
      buttonName?: string | Promise<string | undefined>;
      localNavigation?: () => boolean;
    },
    signal?: AbortSignal,
  ): Promise<AppsRunReply> {
    if (signal) checkActive(signal);
    const agentId = agent.id;
    if (typeof agentId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(agentId)) {
      throw new RunnerError("bad_request", "agent.id is invalid");
    }
    if (this.now() < (this.stoppedUntil.get(agentId) ?? 0)) throw stopped();
    this.stoppedUntil.delete(agentId);
    const info = this.info();
    if (!info.available) throw new RunnerError("unsupported", info.reason ?? "Agents can't use apps here");
    const s = this.state(agentId);
    const active = signal ? AbortSignal.any([signal, s.stop.signal]) : s.stop.signal;
    const { command, args, text, app, root } = this.checked(s, req);
    if (req.localNavigation) {
      const ref = args[0] ?? "";
      const id = REF.exec(ref)?.[1];
      const saved = id ? s.snapshots.get(id) : undefined;
      if (
        !this.opts.aim ||
        !req.localNavigation() ||
        !saved?.window ||
        !saved.controls?.get(ref)?.navigation ||
        s.point?.snapshot !== id ||
        !s.point?.frames.has(ref) ||
        s.point.expires <= this.now() ||
        (command !== "click" && command !== "hover")
      )
        throw new RunnerError("not_allowed", "The local navigation target could not be verified.");
    }
    const point = command === "hover" ? s.point : undefined;
    const frame = s.point && s.point.expires > this.now() ? s.point.frames.get(args[0] ?? "") : undefined;
    const acted =
      this.opts.onActed &&
      ((target?: ControlTarget) => {
        if (active.aborted) return;
        // A broken local notification cannot turn an already executed action into a retry.
        try {
          this.opts.onActed?.(
            command === "click" || command === "double-click" || command === "right-click" ? "click" : "work",
            target,
          );
        } catch {}
      });
    if (
      command === "hover" &&
      (!point || point.expires <= this.now() || point.snapshot !== REF.exec(args[0] ?? "")?.[1])
    ) {
      throw new RunnerError("not_allowed", "Read the app again before pointing to a control.");
    }
    const reading = command === "snapshot" || command === "find";
    if (!READS.has(command) || reading) {
      delete s.point;
      s.revision++;
    }
    if (point && this.wayland)
      return {
        ok: false,
        error: {
          code: "ACTION_NOT_SUPPORTED",
          message: "Wayland does not allow this pointer movement. Describe the control without clicking.",
          retry: "unsafe",
        },
      };
    const revision = s.revision;
    const argv = [command, ...args, ...(text !== undefined ? ["--stdin"] : [])];
    // Linux retrieves only the matching button through AT-SPI when its name is known.
    if (
      command === "snapshot" &&
      (this.platform === "win32" ||
        req.buttonLookup !== true ||
        (this.platform !== "linux" && !!(acted || this.opts.aim)) ||
        (this.opts.aim && !req.buttonName)) &&
      (this.platform === "win32" || this.opts.onPointed || acted || this.opts.aim) &&
      !this.wayland
    )
      argv.push("--include-bounds");
    if (point) argv.push("--headed", "--timeout-ms", this.platform === "linux" ? "0" : String(POINT_TIMEOUT_MS));
    else if (!READS.has(command) && POSITIONAL[command][0] === "ref") argv.push("--timeout-ms", "0");
    const prepareIdentity = (command === "snapshot" && !root) || command === "list-apps" || command === "list-windows";
    // Yield even with a warm binary so a concurrent snapshot can supersede this point before spawn.
    const bin = await this.ensureReady(active);
    checkActive(active);
    if (prepareIdentity) this.identities?.prepare();
    const state = s.storageDir ?? (await interruptible(this.storageFor(s, agentId), active));
    checkActive(active);
    if (!READS.has(command) && app) this.used(s, app);
    if (app && !READS.has(command) && POSITIONAL[command][0] === "ref") {
      const snapshot = REF.exec(args[0] ?? "")?.[1];
      const saved = snapshot ? s.snapshots.get(snapshot) : undefined;
      if (!snapshot || !saved?.refs.has(args[0] ?? "")) throw new RunnerError("not_allowed", "Read the app again.");
      const isClick = command === "click" || command === "double-click" || command === "right-click";
      if (isClick && this.opts.aim && !frame && !this.wayland)
        throw new RunnerError("not_allowed", "Read the button position before clicking.");
      if (this.platform === "win32" && isClick && (!saved.window || !saved.clickTargets?.has(args[0] ?? "")))
        throw new RunnerError("not_allowed", "Read the full app again to verify this control before clicking.");
      const aimed = isClick && frame && this.opts.aim ? rounded(frame) : undefined;
      if (aimed && this.opts.aim) {
        const arrived = await interruptible(this.opts.aim(args[0] ?? "", aimed, false), active);
        checkActive(active);
        if (!arrived || revision !== s.revision || saved !== s.snapshots.get(snapshot))
          throw new RunnerError("not_allowed", "The pointer could not reach the control. Read the app again.");
      }
      const expected = saved.window;
      if (expected) {
        const ref = args[0] ?? "";
        const identity = saved.controls?.get(ref);
        let verified = false;
        if (identity?.navigation && command === "click" && this.identities && !this.wayland) {
          // A timeout may mean the app already handled the click. Never retry
          // through the CLI, even if the accessibility bus went away.
          const current = () =>
            revision === s.revision &&
            saved === s.snapshots.get(snapshot) &&
            (!req.localNavigation || req.localNavigation());
          const sent = await this.identities.clickNavigation(
            app,
            expected,
            identity,
            ref,
            active,
            current,
            acted,
            aimed,
          );
          checkActive(active);
          if (current()) s.snapshots.delete(snapshot);
          if (!sent)
            return {
              ok: false,
              error: {
                code: "STALE_REF",
                message: "The navigation click could not be confirmed. Check the app before trying again.",
                retry: "unsafe",
              },
            };
          return { ok: true, data: { app, ref, action: "click" } };
        }
        if (identity) {
          const current = await this.identities?.probe(app, expected, [{ ...identity, ref }], active);
          checkActive(active);
          verified = current?.controls.get(ref)?.key === identity.key;
        } else if (saved.windowKey) {
          const current = await this.identities?.probe(app, expected, [], active);
          checkActive(active);
          verified = current?.windowKey === saved.windowKey;
        } else {
          const probe = await this.spawn(
            [...bin, "list-windows", "--app", app],
            { AGENT_DESKTOP_HOME: state },
            undefined,
            POINT_TIMEOUT_MS,
            active,
          );
          checkActive(active);
          const response = parseEnvelope(probe.stdout, probe.code, "list-windows");
          const data = response.ok ? response.data : null;
          const windows = isRecord(data) ? data.windows : data;
          const matches = Array.isArray(windows)
            ? windows.filter((entry) => isRecord(entry) && entry.id === expected.id)
            : [];
          const current = matches[0];
          verified =
            matches.length === 1 &&
            isRecord(current) &&
            current.minimized !== true &&
            current.visible !== false &&
            this.matchesTarget(current, app) &&
            current.title === expected.title;
        }
        if (
          verified &&
          isClick &&
          this.platform === "win32" &&
          revision === s.revision &&
          saved === s.snapshots.get(snapshot)
        ) {
          // A stable window title is insufficient when controls move during approval.
          // Re-read the original ref, never substitute a new target from the probe.
          const ref = args[0] ?? "";
          const probe = await this.spawn(
            [...bin, "snapshot", "--app", app, "--root", ref, "--include-bounds"],
            { AGENT_DESKTOP_HOME: state },
            undefined,
            ACT_TIMEOUT_MS,
            active,
          );
          checkActive(active);
          const response = parseEnvelope(probe.stdout, probe.code, "snapshot");
          const data = response.ok ? response.data : null;
          const previous = saved.clickTargets?.get(ref);
          verified =
            !!previous &&
            isRecord(data) &&
            data.complete === true &&
            data.snapshot_id === snapshot &&
            this.matchesTarget(data, app) &&
            typeof data.app === "string" &&
            isRecord(data.window) &&
            data.window.id === expected.id &&
            data.window.title === expected.title &&
            isRecord(data.tree) &&
            windowsClickTarget(data.tree) === previous;
        }
        if (!verified || revision !== s.revision || saved !== s.snapshots.get(snapshot)) {
          if (saved === s.snapshots.get(snapshot)) s.snapshots.delete(snapshot);
          return {
            ok: false,
            error: {
              code: "STALE_REF",
              message:
                this.platform === "win32" && isClick
                  ? "The window or control changed. Read the app again before clicking."
                  : "The original window could not be verified. Read the app again.",
              retry: "unsafe",
            },
          };
        }
      }
    }
    if (req.localNavigation && (!point || !req.localNavigation()))
      throw new RunnerError("not_allowed", "Local control is unavailable.");
    if (point && (point.expires <= this.now() || revision !== s.revision))
      throw new RunnerError("not_allowed", "Read the app again before pointing.");
    const out = await this.spawn(
      [...bin, ...argv],
      { AGENT_DESKTOP_HOME: state },
      text,
      point ? POINT_TIMEOUT_MS + 500 : command === "launch" ? LAUNCH_TIMEOUT_MS : ACT_TIMEOUT_MS,
      active,
    );
    checkActive(active);
    const reply = parseEnvelope(out.stdout, out.code, command);
    if (!reply.ok) {
      if (reply.error.code === "PERM_DENIED") {
        const accessOn = this.opts.accessibility
          ? await interruptible(
              this.opts.accessibility().catch(() => null),
              active,
            )
          : null;
        checkActive(active);
        if (accessOn !== true) this.opts.needs?.("accessibility", `agent-desktop ${command}`, agentId);
      }
      return reply;
    }
    if (command === "list-apps" || command === "list-windows") return filterOwnEntries(reply, command);
    if (reading) {
      // Overlap the private refmap read with local recognition. No reference is
      // published or previewed until the transcript and revision both match.
      const id = isRecord(reply.data) ? reply.data.snapshot_id : undefined;
      const paths =
        req.buttonName instanceof Promise &&
        this.identities &&
        command === "snapshot" &&
        !root &&
        typeof id === "string" &&
        /^[a-z0-9]{1,40}$/.test(id)
          ? readRefPaths(state, id)
          : undefined;
      const name = req.buttonName instanceof Promise ? await interruptible(req.buttonName, active) : req.buttonName;
      checkActive(active);
      if (req.buttonName instanceof Promise && !name) return invalidReply();
      if (revision !== s.revision)
        throw new RunnerError("not_allowed", "The app was used again during this read. Read it again.");
      return this.keepSnapshot(s, reply, command, active, state, app, root, req.buttonLookup === true, name, paths);
    }
    if (!isRecord(reply.data) || !this.matchesTarget(reply.data, app)) return invalidReply();
    if (POSITIONAL[command][0] === "ref") {
      const target = isRecord(reply.data.target) ? reply.data.target : {};
      for (const ref of [reply.data.ref, reply.data.ref_id, target.ref, target.ref_id]) {
        if (typeof ref === "string" && ref.startsWith("@") && ref !== args[0]) return invalidReply();
      }
    }
    if (!point && !READS.has(command) && revision === s.revision) acted?.(frame && rounded(frame));
    if (point && revision === s.revision) {
      const { x, y } = reply.data;
      const frame = point.frames.get(args[0] ?? "");
      this.opts.onPointed?.(
        typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)
          ? {
              x: Math.round(x),
              y: Math.round(y),
              ...(frame && Math.hypot(frame.x - x, frame.y - y) <= 1.5
                ? { width: frame.width, height: frame.height }
                : {}),
            }
          : undefined,
      );
    }
    return reply;
  }

  // ── Checks ─────────────────────────────────────────────────────────────────

  private checked(s: AgentState, req: { command: unknown; args: unknown; text?: unknown }) {
    if (!isAppsCommand(req.command)) throw new RunnerError("bad_request", "Not a command agents may run in apps");
    const command = req.command;
    const raw = req.args;
    if (!Array.isArray(raw) || raw.length > APPS_LIMITS.args || raw.some((a) => typeof a !== "string")) {
      throw new RunnerError("bad_request", "`args` must be a short list of strings");
    }
    const args = raw as string[];
    if (args.some((a) => a.length > APPS_LIMITS.arg || a.includes("\0"))) {
      throw new RunnerError("bad_request", "An argument is too long");
    }
    let text: string | undefined;
    if (req.text !== undefined) {
      if (!TAKES_TEXT.has(command) || typeof req.text !== "string" || req.text.length > APPS_LIMITS.text) {
        throw new RunnerError("bad_request", "Only `type` and `set-value` take text, up to 4,000 characters");
      }
      text = req.text;
    } else if (TAKES_TEXT.has(command)) {
      throw new RunnerError("bad_request", "`type` and `set-value` need `text`");
    }
    let app: string | undefined;
    let root: string | undefined;
    const positional = POSITIONAL[command];
    for (const [index, kind] of positional.entries()) {
      const value = args[index];
      if (!value?.trim() || value.trimStart().startsWith("-")) {
        throw new RunnerError("bad_request", `${command} needs its ${kind}`);
      }
      if (kind === "ref") app = this.refApp(s, value);
      if (kind === "app") app = this.allowedApp(value);
    }
    const seen = new Set<string>();
    for (let index = positional.length; index < args.length; index++) {
      const flag = args[index] as string;
      if (!FLAGS[command]?.includes(flag) || seen.has(flag)) {
        throw new RunnerError("not_allowed", `${flag} isn't allowed here`);
      }
      seen.add(flag);
      if (BARE_FLAGS.has(flag)) continue;
      const value = args[++index];
      if (!value?.trim()) throw new RunnerError("bad_request", `${flag} needs a value`);
      if (value.trimStart().startsWith("-")) throw new RunnerError("not_allowed", `${flag} cannot take another flag`);
      if (flag === "--app") app = this.allowedApp(value);
      if (flag === "--root") root = value;
      if (flag === "--surface" && !APP_SURFACES.has(value)) {
        throw new RunnerError("not_allowed", "Only a surface of the named app may be read");
      }
      if (flag === "--direction" && !["up", "down", "left", "right"].includes(value)) {
        throw new RunnerError("bad_request", "Unknown scroll direction");
      }
      if (flag === "--amount" && !/^([1-9]|[1-4]\d|50)$/.test(value)) {
        throw new RunnerError("bad_request", "Scroll amount must be between 1 and 50");
      }
    }
    if (NEEDS_APP.has(command) && !app) {
      throw new RunnerError("bad_request", `${command} needs --app: the app to read or act in`);
    }
    if (root && (seen.has("--surface") || !app || !this.sameApp(this.refApp(s, root), app))) {
      throw new RunnerError("not_allowed", "The root must be a ref from the named app, without another surface");
    }
    return { command, args, text, app, root };
  }

  private sameApp(first: string, second: string): boolean {
    const key = (name: string) => (this.platform === "win32" ? name.replace(/\.exe$/i, "") : name).toLowerCase();
    return key(first) === key(second);
  }

  private matchesTarget(data: Record<string, unknown>, app?: string): boolean {
    for (const target of [data, data.window, data.target]) {
      if (!isRecord(target)) continue;
      if (blockedApp(target)) return false;
      for (const name of [target.app, target.app_name]) {
        if (name != null && (typeof name !== "string" || !app || !this.sameApp(name, app))) return false;
      }
    }
    return !isRecord(data.window) || !ourWindow(data.window.title);
  }

  private allowedApp(name: string): string {
    if (OURS.test(name)) throw new RunnerError("not_allowed", "DougBot itself is never used by agents");
    if (BROWSERS.test(name)) {
      throw new RunnerError(
        "not_allowed",
        "Native app control (apps_*) cannot drive web browsers. For the person's personal browser tab, use person_browser_* via the DougBot Chrome extension side panel (ask them to open the panel in Chrome if it's disconnected). For independent web browsing, use your own browser (browser_do).",
      );
    }
    // A path would start any program: commands are run_code's.
    if (name !== name.trim() || /[/\\:\p{Cc}]/u.test(name)) {
      throw new RunnerError("not_allowed", "Name the app as list-apps does, not a path");
    }
    return name;
  }

  /** The app of the snapshot `ref` came from; refused unless this agent's own snapshot gave it. */
  private refApp(s: AgentState, ref: string): string {
    const snapshot = REF.exec(ref)?.[1];
    const saved = snapshot ? s.snapshots.get(snapshot) : undefined;
    if (!saved?.refs.has(ref)) {
      throw new RunnerError(
        "not_allowed",
        `${ref} isn't from one of your snapshots here: take a snapshot of the app and use its refs`,
      );
    }
    return saved.app;
  }

  /** A snapshot of an allowed app: its refs may act. One of DougBot (or a window showing it) never leaves. */
  private async keepSnapshot(
    state: AgentState,
    reply: Extract<AppsRunReply, { ok: true }>,
    command: "snapshot" | "find",
    active: AbortSignal,
    stateDir: string,
    app?: string,
    root?: string,
    buttonLookup = false,
    buttonName?: string,
    paths?: ReturnType<typeof readRefPaths>,
  ): Promise<AppsRunReply> {
    const data = reply.data;
    if (!app || !isRecord(data) || typeof data.snapshot_id !== "string" || !/^[a-z0-9]{1,40}$/.test(data.snapshot_id)) {
      return invalidReply();
    }
    const id = data.snapshot_id;
    const previous = state.snapshots.get(id);
    state.snapshots.delete(id);
    const frames: PointFrames = new Map();
    const lookup =
      buttonLookup &&
      this.opts.aim &&
      !root &&
      data.complete === true &&
      typeof buttonName === "string" &&
      buttonName.length <= 100
        ? { name: buttonName.normalize("NFC").toLowerCase(), refs: [] as string[] }
        : undefined;
    const clickTargets = this.platform === "win32" && command === "snapshot" ? new Map<string, string>() : undefined;
    const issued = snapshotRefs(data, command, id, frames, root, lookup, clickTargets);
    if (
      !issued ||
      !this.matchesTarget(data, app) ||
      (command === "snapshot" && typeof data.app !== "string") ||
      (previous && !this.sameApp(previous.app, app))
    ) {
      return {
        ok: false,
        error: {
          code: "NOT_ALLOWED",
          message: "That window isn't a permitted target of this app read",
          retry: "safe",
        },
      };
    }
    let refs = issued;
    if (root && previous) {
      if (!previous.refs.has(root)) return invalidReply();
      refs = new Map();
      const replaced = new Set([root]);
      for (const [ref, parent] of previous.refs) {
        if (command === "snapshot" && parent && replaced.has(parent)) replaced.add(ref);
        else refs.set(ref, parent);
      }
      for (const [ref, parent] of issued) if (!refs.has(ref)) refs.set(ref, parent);
    }
    if (refs.size) {
      const window =
        isRecord(data.window) &&
        typeof data.window.id === "string" &&
        data.window.id &&
        typeof data.window.title === "string"
          ? { id: data.window.id, title: data.window.title }
          : undefined;
      if (
        root &&
        previous?.window &&
        window &&
        (window.id !== previous.window.id || window.title !== previous.window.title)
      )
        return invalidReply();
      const aimRef = lookup?.refs.length === 1 ? lookup.refs[0] : undefined;
      const preview = (target: ControlTarget) => {
        if (aimRef) void this.opts.aim?.(aimRef, rounded(target), true).catch(() => {});
      };
      const target = aimRef && frames.get(aimRef);
      if (target) preview(target);
      const revision = state.revision;
      let controls = root ? previous?.controls : undefined;
      let windowKey = root ? previous?.windowKey : undefined;
      if (window && command === "snapshot" && !root && this.identities) {
        const refPaths = await (paths ?? readRefPaths(stateDir, id));
        checkActive(active);
        const candidates = nativeControls(data.tree, refPaths, buttonLookup);
        const selected = aimRef && candidates.find((c) => c.ref === aimRef);
        // The only usable voice target is this unique button. Avoid reading geometry for the full tree.
        const probed = await this.identities.probe(
          app,
          window,
          selected ? [selected] : candidates,
          active,
          !!selected && !target,
        );
        if (!target && aimRef && probed.frame?.width && probed.frame.height && state.revision === revision) {
          const { x, y, width, height } = probed.frame;
          frames.set(aimRef, { x, y, width, height });
          preview(probed.frame);
        }
        controls = probed.controls;
        windowKey = probed.windowKey;
      }
      checkActive(active);
      if (state.revision !== revision)
        throw new RunnerError("not_allowed", "The app changed during verification. Read it again.");
      state.snapshots.set(id, {
        app,
        refs,
        clickTargets,
        controls,
        windowKey,
        window: window ?? (root ? previous?.window : undefined),
      });
      state.point = { frames, snapshot: id, expires: this.now() + APPS_LIMITS.pointMs };
      while (state.snapshots.size > SNAPSHOTS_KEPT) {
        state.snapshots.delete(state.snapshots.keys().next().value as string);
      }
    }
    return reply;
  }

  private storageFor(s: AgentState, agentId: string): Promise<string> {
    if (!s.storage) {
      s.storage = this.storage(agentId, s.stop.signal)
        .then((dir) => {
          s.storageDir = dir;
          return dir;
        })
        .catch((error) => {
          s.storage = undefined;
          throw error;
        });
    }
    return s.storage;
  }

  private async storage(agentId: string, stopped: AbortSignal) {
    const runtime = (this.opts.env ?? process.env).XDG_RUNTIME_DIR;
    if (this.platform === "linux" && process.platform === "linux" && runtime && path.isAbsolute(runtime)) {
      const directory = await privateRuntimeStorage(runtime);
      if (directory) {
        const cleanup = () => {
          void rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() =>
            this.opts.log("Could not remove temporary app references"),
          );
        };
        if (stopped.aborted) cleanup();
        else stopped.addEventListener("abort", cleanup, { once: true });
        return directory;
      }
    }
    const directory = path.join(this.opts.home, "apps", agentId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // POSIX mode bits do not make a Windows ACL private. Let the driver create
    // and validate its own leaf, including on upgrades with a pre-existing parent.
    // Never relax its ACL checks or move old references between stores.
    if (this.platform === "win32") return path.join(directory, "private-refs-v1");
    return directory;
  }

  private state(agentId: string): AgentState {
    let s = this.agents.get(agentId);
    if (!s) {
      s = { snapshots: new Map(), stop: new AbortController(), revision: 0 };
      this.agents.set(agentId, s);
    }
    return s;
  }

  private used(s: AgentState, app: string) {
    const changed = s.use?.app !== app || this.now() - (s.use?.at ?? 0) >= APPS_USE_MS;
    s.use = { app, at: this.now() };
    if (changed) this.opts.onChange?.();
  }

  // ── Binary ─────────────────────────────────────────────────────────────────

  /** The desktop app's sidecar next to the runner, if there is one. */
  private bundled(): string | null {
    const file = path.join(path.dirname(this.opts.execPath ?? process.execPath), exeName(this.platform));
    return existsSync(file) ? file : null;
  }

  private readyBinary(): string[] | null {
    if (this.opts.command) return this.opts.command;
    if (this.binary) return [this.binary];
    const here = this.bundled();
    if (here) {
      this.binary = here;
      return [here];
    }
    return null;
  }

  private async ensureReady(signal: AbortSignal): Promise<string[]> {
    const readyBin = this.readyBinary();
    if (readyBin) return readyBin;
    if (!this.ready) {
      const controller = new AbortController();
      const binary = this.prepare(controller.signal).finally(() => {
        if (this.ready?.controller === controller) this.ready = null;
      });
      this.ready = { controller, binary, waiting: 0 };
    }
    const ready = this.ready;
    ready.waiting++;
    const bin = await interruptible(ready.binary, signal, () => {
      if (--ready.waiting === 0 && this.ready === ready) {
        this.ready = null;
        ready.controller.abort();
      }
    });
    return [bin];
  }

  private async prepare(signal: AbortSignal): Promise<string> {
    const here = this.bundled();
    if (here) {
      this.binary = here;
      return here;
    }
    const target = agentDesktopTarget(this.platform, this.opts.arch);
    if (!target) throw this.fail(`agent-desktop doesn't run on this system (${this.platform})`);
    const dir = path.join(this.opts.home, "bin", `agent-desktop-${AGENT_DESKTOP_VERSION}`);
    const file = path.join(dir, exeName(this.platform));
    // The folder appears only by a rename after the archive matched its hash and unpacked.
    if (!existsSync(file)) await this.download(target, dir, signal);
    checkActive(signal);
    this.binary = file;
    return file;
  }

  private async download(target: AgentDesktopTarget, dir: string, signal: AbortSignal) {
    const url = agentDesktopUrl(target);
    const want = AGENT_DESKTOP_SHA256[target];
    this.opts.log(`downloading agent-desktop ${AGENT_DESKTOP_VERSION} (${target})`);
    let bytes: Buffer;
    try {
      const res = await (this.opts.fetch ?? fetch)(url, {
        redirect: "follow",
        signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      bytes = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      checkActive(signal);
      throw this.fail(`Couldn't download agent-desktop: ${err instanceof Error ? err.message : String(err)}`);
    }
    checkActive(signal);
    if (createHash("sha256").update(bytes).digest("hex") !== want) {
      throw this.fail("The agent-desktop download didn't match its checksum, so it was not used");
    }
    await mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(`${dir}.`);
    try {
      checkActive(signal);
      const archive = path.join(staging, "agent-desktop.tar.gz");
      await writeFile(archive, bytes);
      const cmd = unpackTarGzCommand(archive, staging, this.platform, this.opts.env);
      const unpacked = await this.spawn([cmd.file, ...cmd.args], {}, undefined, DOWNLOAD_TIMEOUT_MS, signal, cmd.cwd);
      if (unpacked.code !== 0) throw new Error(`tar exited with ${unpacked.code}`);
      await rm(archive, { force: true });
      checkActive(signal);
      await rename(staging, dir);
    } catch (err) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      checkActive(signal);
      throw this.fail(`Couldn't unpack agent-desktop: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private fail(reason: string) {
    this.failure = { reason: reason.slice(0, 400), at: this.now() };
    return new RunnerError("unsupported", this.failure.reason);
  }

  private recentFailure() {
    return this.failure && this.now() - this.failure.at < RETRY_FAILURE_MS ? this.failure : null;
  }

  // ── Process ────────────────────────────────────────────────────────────────

  /** Runs it with `text` on stdin; what it prints stays here (customer content: never logged). */
  private spawn(
    argv: string[],
    env: Record<string, string>,
    text: string | undefined,
    timeoutMs: number,
    signal: AbortSignal,
    cwd?: string,
  ): Promise<{ stdout: string; code: number | null }> {
    checkActive(signal);
    const [file, ...args] = argv as [string, ...string[]];
    return new Promise((resolve, reject) => {
      const child = spawn(file, args, {
        ...(cwd ? { cwd } : {}),
        env: { ...withoutOwnVars(this.opts.env ?? process.env), ...env },
        stdio: [text !== undefined ? "pipe" : "ignore", "pipe", "ignore"],
        detached: true,
        windowsHide: true,
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = () => {
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      };
      const abort = () => {
        if (done) return;
        finish();
        killTree(child, "SIGKILL");
        if (signal.aborted) reject(interruption(signal));
        else resolve({ stdout: "", code: null });
      };
      const timer = setTimeout(abort, timeoutMs);
      signal.addEventListener("abort", abort, { once: true });
      child.stdout?.on("data", (chunk: Buffer) => {
        if (done) return;
        size += chunk.length;
        if (size <= MAX_OUTPUT) chunks.push(chunk);
        else abort();
      });
      // Through EventEmitter: some @types/node versions lose ChildProcess's event methods.
      const events = child as unknown as EventEmitter;
      events.on("error", (err: Error) => {
        if (done) return;
        finish();
        reject(new RunnerError("unsupported", `agent-desktop didn't start: ${err.message}`.slice(0, 400)));
      });
      events.on("close", (code: number | null) => {
        if (done) return;
        finish();
        resolve({ stdout: Buffer.concat(chunks).toString("utf8"), code });
      });
      if (text !== undefined) {
        child.stdin?.on("error", () => undefined);
        if (signal.aborted) abort();
        else child.stdin?.end(text);
      } else if (signal.aborted) {
        abort();
      }
    });
  }
}

/** Reads exact native child-index paths written by `agent-desktop` for this snapshot, when present. */
async function readRefPaths(stateDir: string, snapshotId: string): Promise<Map<string, number[]> | undefined> {
  const file = path.join(stateDir, "snapshots", snapshotId, "refmap.json");
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return undefined;
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!isRecord(parsed) || !isRecord(parsed.inner)) return undefined;
    const out = new Map<string, number[]>();
    for (const [key, entry] of Object.entries(parsed.inner)) {
      if (!/^@e\d{1,6}$/.test(key) || !isRecord(entry) || !Array.isArray(entry.path)) continue;
      if (entry.path.length > 10 || !entry.path.every((step) => Number.isSafeInteger(step) && step >= 0)) continue;
      out.set(`@${snapshotId}:${key.slice(1)}`, entry.path as number[]);
    }
    return out.size ? out : undefined;
  } catch {
    return undefined;
  }
}

/** The driver synchronizes every reference map. On Linux the login session can keep them on private tmpfs. */
async function privateRuntimeStorage(runtime: string) {
  try {
    const directory = path.resolve(runtime);
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) return null;
    if ((await realpath(directory)) !== directory) return null;
    const volume = await statfs(directory);
    const tmpfsMagic = 0x01021994;
    if (volume.type !== tmpfsMagic || volume.bavail * volume.bsize < 64 * 1024 * 1024) return null;
    return await mkdtemp(path.join(directory, "doug-apps-"));
  } catch {
    return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalidReply = (): AppsRunReply => ({
  ok: false,
  error: { code: "INTERNAL", message: "agent-desktop returned an unexpected answer" },
});

const ourWindow = (title: unknown) => typeof title === "string" && OUR_WINDOW.test(title);

const DISABLED_STATE = /^(disabled|unavailable|hidden|invisible|insensitive)$/i;
const WINDOW_STEP = /^window:/i;
const SNAPSHOT_ID = /^[a-z0-9]{1,40}$/;

function isBlockedAppField(field: unknown, safe?: Set<string>): boolean {
  if (typeof field !== "string") return false;
  if (safe?.has(field)) return false;
  if (OURS.test(field) || BROWSERS.test(field)) return true;
  safe?.add(field);
  return false;
}

function blockedApp(entry: Record<string, unknown>, name?: unknown, safe?: Set<string>) {
  return (
    isBlockedAppField(name, safe) ||
    isBlockedAppField(entry.app, safe) ||
    isBlockedAppField(entry.app_name, safe) ||
    isBlockedAppField(entry.bundle_id, safe) ||
    isBlockedAppField(entry.executable, safe)
  );
}

/** Keeps DougBot (and any window showing it) out of `list-apps` and `list-windows` replies too. */
function filterOwnEntries(
  reply: Extract<AppsRunReply, { ok: true }>,
  command: "list-apps" | "list-windows",
): AppsRunReply {
  const key = command === "list-apps" ? "apps" : "windows";
  const items = isRecord(reply.data) ? reply.data[key] : reply.data;
  if (!Array.isArray(items)) return invalidReply();
  const allowed: Record<string, unknown>[] = [];
  for (const entry of items) {
    if (!isRecord(entry) || blockedApp(entry, entry.name) || ourWindow(entry.title)) continue;
    const name = key === "apps" ? entry.name : (entry.app_name ?? entry.app);
    if (typeof name !== "string" || !name.trim()) continue;
    allowed.push(key === "windows" ? { ...entry, app: name } : entry);
  }
  return { ok: true, data: { [key]: allowed } };
}

function windowsClickTarget(node: Record<string, unknown>, checked = false) {
  const b = node.bounds;
  if (
    !isRecord(b) ||
    !Number.isFinite(b.x) ||
    !Number.isFinite(b.y) ||
    !Number.isFinite(b.width) ||
    !Number.isFinite(b.height) ||
    (b.width as number) <= 0 ||
    (b.height as number) <= 0 ||
    (!checked && (isProtectedAppElement(node) || blockedApp(node))) ||
    node.disabled === true ||
    node.enabled === false ||
    node.visible === false ||
    node.hidden === true
  )
    return;
  if (Array.isArray(node.states)) {
    for (let i = 0; i < node.states.length; i++) {
      const s = node.states[i];
      if (typeof s === "string" && DISABLED_STATE.test(s)) return;
    }
  }
  const native = isRecord(node.native_id) ? node.native_id : null;
  // Compared only in-memory against a re-probe of the same ref, so the serialized tuple needs no SHA-256.
  return JSON.stringify([native?.kind, native?.value, node.role, node.name, b.x, b.y, b.width, b.height]);
}

function matchesSnapshotRef(ref: string, refPrefix: string, idValid: boolean): boolean {
  if (!idValid || !ref.startsWith(refPrefix)) return false;
  const digits = ref.length - refPrefix.length;
  if (digits < 1 || digits > 6) return false;
  for (let i = refPrefix.length; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

function snapshotRefs(
  data: Record<string, unknown>,
  command: "snapshot" | "find",
  id: string,
  frames: PointFrames,
  root?: string,
  lookup?: { name: string; refs: string[] },
  clickTargets?: Map<string, string>,
) {
  const refs = new Map<string, string | undefined>();
  const pending: { node: unknown; parent?: string }[] = [];
  if (command === "snapshot") {
    if (data.matches || data.match) return null;
    pending.push({ node: data.tree, parent: root });
  } else {
    if (data.tree || (data.matches && data.match)) return null;
    if (Array.isArray(data.matches)) {
      for (const node of data.matches) pending.push({ node, parent: root });
    } else if (isRecord(data.match)) pending.push({ node: data.match, parent: root });
    else if (data.match !== null) return null;
  }
  const safeAppNames = new Set<string>();
  const idValid = SNAPSHOT_ID.test(id);
  const refPrefix = `@${id}:e`;
  while (pending.length) {
    const item = pending.pop();
    if (!item || !isRecord(item.node)) return null;
    const { node } = item;
    const role = node.role;
    if (typeof role !== "string" || blockedApp(node, undefined, safeAppNames) || isProtectedAppElement(node))
      return null;
    if (
      role.length === 6 &&
      (role === "window" || ((role.charCodeAt(0) | 32) === 119 && role.toLowerCase() === "window")) &&
      ourWindow(node.name)
    )
      return null;
    if (Array.isArray(node.path)) {
      for (let i = 0; i < node.path.length; i++) {
        const step = node.path[i];
        if (
          typeof step === "string" &&
          step.length >= 7 &&
          (step.charCodeAt(0) | 32) === 119 &&
          WINDOW_STEP.test(step) &&
          ourWindow(step)
        )
          return null;
      }
    }
    let parent = item.parent;
    const ref = node.ref_id;
    if (clickTargets && typeof ref === "string") {
      const target = windowsClickTarget(node, true);
      if (target) clickTargets.set(ref, target);
    }
    const rect = node.bounds;
    delete node.bounds;
    if (ref != null) {
      if (typeof ref !== "string" || !matchesSnapshotRef(ref, refPrefix, idValid) || refs.has(ref)) return null;
      if (isRecord(rect)) {
        const { x, y, width, height } = rect;
        if (
          typeof x === "number" &&
          typeof y === "number" &&
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          typeof width === "number" &&
          width > 0 &&
          width <= 4096 &&
          typeof height === "number" &&
          height > 0 &&
          height <= 2048
        ) {
          frames.set(ref, { x: x + width / 2, y: y + height / 2, width, height });
        }
      }
      if (
        lookup &&
        role === "button" &&
        typeof node.name === "string" &&
        node.name.normalize("NFC").toLowerCase() === lookup.name
      )
        lookup.refs.push(ref);
      refs.set(ref, parent);
      parent = ref;
    }
    if (command === "snapshot" && Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) pending.push({ node: node.children[i], parent });
    }
  }
  return refs;
}

/** The CLI's own variables (a session, an agent id, another state root, a helper) come only from here. */
const withoutOwnVars = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !k.toUpperCase().startsWith("AGENT_DESKTOP_")));

export function parseEnvelope(stdout: string, code: number | null, command?: AppsCommand): AppsRunReply {
  let envelope: unknown;
  try {
    envelope = JSON.parse(command ? stdout : (stdout.trim().split("\n").at(-1) ?? ""));
  } catch {
    return { ok: false, error: { code: "INTERNAL", message: `agent-desktop exited with ${code} and no answer` } };
  }
  if (
    !isRecord(envelope) ||
    code === null ||
    (command && (envelope.command !== command || envelope.version !== "2.6"))
  ) {
    return invalidReply();
  }
  if (envelope.ok === true && code === 0 && "data" in envelope && !("error" in envelope)) {
    return { ok: true, data: envelope.data };
  }
  if (code === 0 || envelope.ok !== false || !isRecord(envelope.error) || "data" in envelope) return invalidReply();
  const error = envelope.error;
  const retry = isRecord(error.disposition) ? error.disposition.retry : undefined;
  return {
    ok: false,
    error: {
      code: typeof error.code === "string" ? error.code.slice(0, 40) : "INTERNAL",
      message: typeof error.message === "string" ? error.message.slice(0, 1000) : "agent-desktop failed",
      ...(retry === "safe" || retry === "unsafe" || retry === "unknown" ? { retry } : {}),
    },
  };
}
