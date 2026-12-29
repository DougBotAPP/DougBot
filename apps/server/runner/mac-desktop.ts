import type { EventEmitter } from "node:events";
import { accessSync, constants, lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import {
  type AgentScope,
  DESKTOP_LIMITS,
  type DesktopAction,
  type DesktopLookReply,
  type DesktopPoint,
  type DesktopRegion,
  MAX_FRAME_BYTES,
  type MachineReplies,
  type RunnerDesktopUseInfo,
} from "@dougbot/adapters/machine-protocol";
import { redactCommon } from "@dougbot/adapters/redact";
import { type DesktopWhere, parseAction } from "./desktop";
import { quote, screenText } from "./desktop-tree";
import { errnoCode, RunnerError } from "./errors";
import { readLines } from "./lines";
import { hiddenIn, resolveForAgent } from "./paths";
import { KeyedQueue } from "./queue";
import { type ChildProcessWithoutNullStreams, spawn as runnerSpawn } from "./spawn";

type ScreenSize = { width: number; height: number };
type MacCapture = ScreenSize & { data: string; screen?: ScreenSize };
type MacBox = DesktopRegion & { role: string; name: string; token?: string };
type MacGuard = { inputAgeMs: number; observation?: string };

export interface MacAxNode {
  role: string;
  name: string;
  value?: string;
  depth: number;
  enabled?: boolean;
  focused?: boolean;
  checked?: boolean;
  token?: string;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface MacLookRaw {
  app: string;
  title: string;
  observation?: string;
  isDialog?: boolean;
  screen: { width: number; height: number };
  nodes: MacAxNode[];
  idleSeconds?: number;
}

export interface MacDesktopHelper {
  guardsPhysicalInput?: boolean;
  check(): Promise<{ accessibility: boolean; screen: boolean; screenSize: { width: number; height: number } }>;
  idleSeconds(): Promise<number>;
  look(guard: MacGuard): Promise<MacLookRaw>;
  act(cmd: Record<string, unknown>, guard: MacGuard): Promise<void>;
  actAndLook?(cmd: Record<string, unknown>, guard: MacGuard): Promise<MacLookRaw>;
  capture(region: DesktopRegion | undefined, guard: MacGuard): Promise<MacCapture>;
  apps(guard: MacGuard): Promise<{ id: string; name: string }[]>;
  close(): void;
}

export interface MacDesktopSession {
  active: boolean;
  agentId: string;
  agentName: string;
  startedAt: string;
}

export interface MacDesktopOptions {
  platform?: NodeJS.Platform;
  home?: string;
  execPath?: string;
  /** Override helper (used in unit tests without macOS / Swift). */
  helper?: MacDesktopHelper;
  /** Override availability probe (tests). */
  available?: () => RunnerDesktopUseInfo;
  /** Clock override (tests). */
  now?: () => number;
  /** Idle timeout after which an unused session automatically releases the screen lock (default 5 min). */
  sessionIdleMs?: number;
  /** Called when the active macOS desktop session starts or stops (drives Notch indicator). */
  onSessionChange?: (session: MacDesktopSession | null) => void;
  log?: (line: string) => void;
}

/** Normalized AX role → ScreenSurface role compatible with `packages/engine/src/screen/observation.ts`. */
const AX_ROLES: Record<string, string> = {
  AXButton: "button",
  AXCheckBox: "checkbox",
  AXRadioButton: "radio",
  AXTextField: "textbox",
  AXTextArea: "textbox",
  AXSearchField: "searchbox",
  AXStaticText: "text",
  AXLink: "link",
  AXMenuItem: "menuitem",
  AXMenuButton: "button",
  AXPopUpButton: "combobox",
  AXComboBox: "combobox",
  AXTab: "tab",
  AXWindow: "window",
  AXSheet: "dialog",
  AXRow: "row",
  AXCell: "cell",
  AXOutline: "tree",
  AXList: "list",
  AXSlider: "slider",
};

const INTERACTIVE_ROLES = new Set([
  "button",
  "checkbox",
  "radio",
  "textbox",
  "searchbox",
  "link",
  "menuitem",
  "combobox",
  "tab",
  "slider",
  "row",
  "cell",
  "window",
]);

/** Session-ending targets refused even during an approved Mac Computer Use session. */
const SESSION_ENDING = new Set([
  "log out",
  "logout",
  "shut down",
  "shutdown",
  "restart",
  "reboot",
  "sleep",
  "lock screen",
  "switch user",
  "force quit",
  "sair",
  "encerrar sessao",
  "finalizar sessao",
  "desligar",
  "reiniciar",
  "repouso",
  "entrar em repouso",
  "bloquear tela",
  "trocar usuario",
]);

const plain = (input: string) =>
  input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[.…]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

const INDENTS = ["", "  ", "    ", "      ", "        ", "          ", "            "] as const;
const UNKNOWN_ROLE_CACHE = new Map<string, string>();
const UNKNOWN_ROLE_CACHE_MAX = 256;

const mapRole = (axRole: string) => {
  if (Object.hasOwn(AX_ROLES, axRole)) return AX_ROLES[axRole] as string;
  const cached = UNKNOWN_ROLE_CACHE.get(axRole);
  if (cached !== undefined) return cached;
  const normalized = axRole
    .replace(/^AX/i, "")
    .replace(/[^a-z]/gi, "")
    .toLowerCase();
  if (UNKNOWN_ROLE_CACHE.size < UNKNOWN_ROLE_CACHE_MAX) UNKNOWN_ROLE_CACHE.set(axRole, normalized);
  return normalized;
};

const labelOf = (text: string) => (text ? screenText(redactCommon(text)) : "");

/** Formats raw AX nodes into `[ref=eN]` lines compatible with `observeSnapshot` (`packages/engine/src/screen/observation.ts`). */
export function formatMacLook(
  raw: MacLookRaw,
  nextRef: () => string,
): {
  reply: DesktopLookReply;
  boxes: Map<string, MacBox>;
} {
  const refs: Record<string, { role: string; name: string }> = {};
  const boxes = new Map<string, MacBox>();
  const lines: string[] = [];

  for (const node of raw.nodes) {
    const role = mapRole(node.role);
    const name = node.name ? labelOf(node.name) : "";
    const value = node.value ? labelOf(node.value) : "";
    const interactive = INTERACTIVE_ROLES.has(role);
    if (!interactive && !name && !value) continue;
    const indent = INDENTS[node.depth > 0 ? (node.depth >= 6 ? 6 : node.depth | 0) : 0] ?? "";
    let refTag = "";
    const bounds = node.bounds;
    if (interactive && node.enabled !== false && bounds && bounds.width > 0 && bounds.height > 0) {
      const ref = nextRef();
      refs[ref] = { role, name };
      boxes.set(
        ref,
        node.token
          ? { role, name, x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, token: node.token }
          : { role, name, x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
      );
      refTag = ` [ref=${ref}]`;
    }
    const label = name ? ` ${quote(name)}` : "";
    let attrText = "";
    if (node.focused || node.checked !== undefined || node.enabled === false) {
      let attrs = "";
      if (node.focused) attrs = "focused";
      if (node.checked !== undefined) {
        const state = node.checked ? "checked" : "unchecked";
        attrs = attrs ? `${attrs}, ${state}` : state;
      }
      if (node.enabled === false) attrs = attrs ? `${attrs}, disabled` : "disabled";
      attrText = ` (${attrs})`;
    }
    const valText = value && value !== name ? `: ${value}` : "";
    lines.push(`${indent}- ${role}${label}${refTag}${attrText}${valText}`);
  }

  const appSlug = raw.app.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "desktop";
  return {
    reply: {
      snapshot: lines.join("\n"),
      refs,
      address: `desktop://${appSlug}/${raw.isDialog ? "dialog" : "main"}`,
      title: labelOf(raw.title),
      screen: raw.screen,
    },
    boxes,
  };
}

const interrupted = () =>
  new RunnerError(
    "user_interrupted",
    "Screen control was stopped on this Mac. Only the person at the Mac can resume it.",
  );
const unavailable = () => new RunnerError("desktop_unavailable", "The macOS desktop helper stopped responding.");
const invalid = (message: string) => new RunnerError("bad_request", message);
const changed = () => new RunnerError("not_found", "The Mac target cannot be verified. Read the screen again.");
const PLAN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function executable(file: string) {
  try {
    accessSync(file, constants.X_OK);
    return lstatSync(file).isFile();
  } catch {
    return false;
  }
}

function helperCommand(execPath: string): [string, ...string[]] | null {
  const binary = path.join(path.dirname(execPath), "mac-desktop-helper");
  if (executable(binary)) return [binary];
  const script = path.join(import.meta.dir, "mac-desktop-helper.swift");
  if (/^bun(?:-debug)?$/.test(path.basename(execPath)) && lstatSync(script, { throwIfNoEntry: false })?.isFile()) {
    return executable("/usr/bin/swift") ? ["/usr/bin/swift", script] : null;
  }
  return null;
}

class SwiftMacHelper implements MacDesktopHelper {
  readonly guardsPhysicalInput = true;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pending: ((line: string | null) => void) | null = null;

  constructor(private readonly command: [string, ...string[]]) {}

  private ensure(): ChildProcessWithoutNullStreams {
    if (this.proc) return this.proc;
    const [file, ...args] = this.command;
    const proc = runnerSpawn(file, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    });
    this.proc = proc;
    const failed = () => {
      if (this.proc === proc) this.close();
    };
    const events = proc as unknown as EventEmitter;
    events.once("error", failed);
    events.once("exit", failed);
    proc.stdin.on("error", failed);
    proc.stdout.on("error", failed);
    proc.stderr.resume();
    readLines(
      proc.stdout,
      MAX_FRAME_BYTES,
      (line) => {
        if (this.proc !== proc) return;
        if (!this.pending) return failed();
        this.pending(line);
      },
      failed,
    );
    return proc;
  }

  private async call<T>(payload: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    if (this.pending) throw unavailable();
    const proc = this.ensure();
    const line = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => this.close(), timeoutMs);
      this.pending = (raw) => {
        clearTimeout(timer);
        this.pending = null;
        if (raw === null) reject(unavailable());
        else resolve(raw);
      };
      try {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch {
        this.close();
      }
    });
    let reply: { ok: boolean; data?: T; error?: string; code?: string };
    try {
      reply = JSON.parse(line);
    } catch {
      throw unavailable();
    }
    if (reply?.ok === true && reply.data != null) return reply.data;
    switch (reply?.code) {
      case "user_interrupted":
        throw interrupted();
      case "not_allowed":
      case "bad_request":
      case "not_found":
      case "too_large":
      case "unsupported":
        throw new RunnerError(reply.code, reply.error || "macOS refused this request.");
      default:
        throw unavailable();
    }
  }

  check() {
    return this.call<{ accessibility: boolean; screen: boolean; screenSize: ScreenSize }>({ cmd: "check" });
  }

  async idleSeconds() {
    return (await this.call<{ idleSeconds: number }>({ cmd: "idle" }, 5000)).idleSeconds;
  }

  look(guard: MacGuard) {
    return this.call<MacLookRaw>({ ...guard, cmd: "look" });
  }

  async act(cmd: Record<string, unknown>, guard: MacGuard) {
    const result = await this.call<{ done: boolean }>({ ...cmd, ...guard, cmd: "act", settle: false });
    if (result.done !== true) throw unavailable();
  }

  async actAndLook(cmd: Record<string, unknown>, guard: MacGuard) {
    const result = await this.call<{ done: boolean; look: MacLookRaw }>({ ...cmd, ...guard, cmd: "act", settle: true });
    if (result.done !== true || !result.look) throw unavailable();
    return result.look;
  }

  capture(region: DesktopRegion | undefined, guard: MacGuard) {
    return this.call<MacCapture>({ ...guard, cmd: "capture", region });
  }

  async apps(guard: MacGuard) {
    return (await this.call<{ apps: { id: string; name: string }[] }>({ ...guard, cmd: "apps" })).apps;
  }

  close() {
    const proc = this.proc;
    this.proc = null;
    this.pending?.(null);
    if (proc && !proc.killed && proc.exitCode === null) proc.kill("SIGKILL");
  }
}

const MODIFIERS = new Map([
  ["command", "cmd"],
  ["cmd", "cmd"],
  ["meta", "cmd"],
  ["super", "cmd"],
  ["ctrl", "ctrl"],
  ["control", "ctrl"],
  ["alt", "opt"],
  ["option", "opt"],
  ["opt", "opt"],
  ["shift", "shift"],
]);

function macKey(key: string) {
  if (typeof key !== "string" || key.length > DESKTOP_LIMITS.key || /[\r\n]/.test(key)) throw invalid("Invalid key.");
  const parts = key
    .toLowerCase()
    .split("+")
    .map((part) => part.trim());
  const main = parts.pop() ?? "";
  const modifiers = new Set<string>();
  for (const part of parts) {
    const modifier = MODIFIERS.get(part);
    if (!modifier || modifiers.has(modifier)) throw invalid("Invalid key modifier.");
    modifiers.add(modifier);
  }
  if (
    main === "power" ||
    main === "eject" ||
    ((main === "esc" || main === "escape") && modifiers.has("cmd") && modifiers.has("opt")) ||
    (main === "q" && modifiers.has("cmd") && (modifiers.has("ctrl") || modifiers.has("shift")))
  ) {
    throw new RunnerError("not_allowed", "Agents may not force quit, lock, log out or shut down this Mac.");
  }
  if (
    !/^(?:[a-z0-9,./;'`=[\]\\-]|f(?:[1-9]|1[0-9]|20)|return|enter|tab|space|backspace|delete|escape|esc|home|end|pageup|pagedown|(?:arrow)?(?:up|down|left|right))$/.test(
      main,
    )
  ) {
    throw invalid("Unsupported macOS key.");
  }
  return [...modifiers, main].join("+");
}

function macAction(input: DesktopAction): DesktopAction {
  if (input?.kind === "press") return { kind: "press", key: macKey(input.key) };
  if (input?.kind === "launch" || input?.kind === "open_file") {
    const value = input.kind === "launch" ? input.app : input.path;
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.length > DESKTOP_LIMITS.path ||
      value.includes("\0") ||
      /[\r\n]|^\s*(?:-|[a-z][a-z0-9+.-]*:)/i.test(value) ||
      value.split(/[/\\]/).includes("..")
    ) {
      throw invalid("Expected an app id or a local document path.");
    }
    if (input.kind === "launch") {
      if (/[/\\:]/.test(value) || value.startsWith(".")) throw invalid("Use an app id from desktop.apps.");
      return { kind: "launch", app: value };
    }
  }
  const action = parseAction(input);
  if ((action.kind === "type" || action.kind === "fill") && action.text.includes("\0")) throw invalid("Invalid text.");
  if (action.kind === "select" && (!action.value.trim() || action.value.includes("\0")))
    throw invalid("Invalid option.");
  return action;
}

async function documentPath(input: string, where?: DesktopWhere) {
  if (!where) throw new RunnerError("not_allowed", "No folder was granted for this document.");
  const found = await resolveForAgent(where.folder, where.grants, input);
  if (!found.exists) throw new RunnerError("not_found", "The document does not exist.");
  const stat = await lstat(found.abs);
  if (
    hiddenIn(found.root ?? where.folder, found.abs) ||
    !stat.isFile() ||
    (stat.mode & 0o111) !== 0 ||
    !/\.(?:txt|md|rtf|pdf|csv|tsv|json|docx?|xlsx?|pptx?|od[stp]|pages|key|numbers|png|jpe?g|gif|webp|heic|tiff?|mov|mp[34]|m4[av]|wav)$/i.test(
      found.abs,
    )
  ) {
    throw new RunnerError(
      "not_allowed",
      "Only a regular, non-executable document, picture or media file can be opened.",
    );
  }
  return found.abs;
}

function validateRegion(region: DesktopRegion, screen?: ScreenSize) {
  if (
    !region ||
    ![region.x, region.y, region.width, region.height].every(Number.isSafeInteger) ||
    region.x < 0 ||
    region.y < 0 ||
    region.width < 1 ||
    region.height < 1 ||
    region.x + region.width > (screen?.width ?? 65536) ||
    region.y + region.height > (screen?.height ?? 65536)
  ) {
    throw invalid("The region must be a positive rectangle entirely inside the main display.");
  }
  return { x: region.x, y: region.y, width: region.width, height: region.height };
}

function checkTarget(name: string) {
  const target = plain(name);
  if (SESSION_ENDING.has(target) || /^(?:log out|finalizar sessao|encerrar sessao) /.test(target)) {
    throw new RunnerError("not_allowed", "Agents may not log out, lock, sleep, or shut down this Mac.");
  }
}

interface Session {
  agentId: string;
  agentName: string;
  started: number;
  lastActiveAt: number;
  controller: AbortController;
  queue: KeyedQueue;
  boxes: Map<string, MacBox>;
  screen?: ScreenSize;
  observation?: string;
  planId?: string;
  inputSince?: number;
  acted: boolean;
  plans: Set<string>;
}

export class MacDesktopManager {
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private readonly stopFile?: string;
  private helper: MacDesktopHelper | null;
  private refCounter = 0;
  private session: Session | null = null;
  private stoppedByUser = false;

  constructor(private readonly opts: MacDesktopOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.now = opts.now ?? Date.now;
    this.monotonic = opts.now ?? (() => performance.now());
    this.helper = opts.helper ?? null;
    if (opts.home) {
      this.stopFile = path.join(opts.home, "mac-desktop.paused");
      try {
        this.stoppedByUser = !!lstatSync(this.stopFile, { throwIfNoEntry: false });
      } catch {
        this.stoppedByUser = true;
      }
    }
  }

  get paused(): boolean {
    return this.stoppedByUser;
  }

  get activeSession(): MacDesktopSession | null {
    const session = this.session;
    if (!session) return null;
    if (this.now() - session.lastActiveAt >= (this.opts.sessionIdleMs ?? 5 * 60_000)) {
      this.clearSession();
      return null;
    }
    return {
      active: true,
      agentId: session.agentId,
      agentName: session.agentName,
      startedAt: new Date(session.started).toISOString(),
    };
  }

  info(): RunnerDesktopUseInfo {
    if (this.paused)
      return { available: false, reason: "Screen control is paused. Only the owner can resume it on this Mac." };
    if (this.opts.available) return this.opts.available();
    if (this.platform !== "darwin") return { available: false, reason: "Screen control requires macOS." };
    if (this.helper || helperCommand(this.opts.execPath ?? process.execPath)) return { available: true };
    return { available: false, reason: "The macOS desktop helper is missing or not executable." };
  }

  private getHelper(): MacDesktopHelper {
    if (this.platform !== "darwin") throw new RunnerError("desktop_unavailable", "Screen control requires macOS.");
    if (this.helper) return this.helper;
    const command = helperCommand(this.opts.execPath ?? process.execPath);
    if (!command) throw unavailable();
    this.helper = new SwiftMacHelper(command);
    return this.helper;
  }

  private claimSession(agent: AgentScope): Session {
    if (this.paused) throw interrupted();
    if (!agent?.id) throw invalid("Screen control requires an agent.");
    const active = this.activeSession;
    if (active && active.agentId !== agent.id) {
      throw new RunnerError("desktop_busy", "This Mac's screen is currently in use by another agent.");
    }
    const now = this.now();
    if (this.session) {
      this.session.lastActiveAt = now;
      return this.session;
    }
    const session: Session = {
      agentId: agent.id,
      agentName: agent.name || agent.handle || "Agent",
      started: now,
      lastActiveAt: now,
      controller: new AbortController(),
      queue: new KeyedQueue(),
      boxes: new Map(),
      acted: false,
      plans: new Set(),
    };
    this.session = session;
    this.opts.onSessionChange?.(this.activeSession);
    return session;
  }

  private clearSession() {
    const session = this.session;
    this.session = null;
    session?.controller.abort(interrupted());
    session?.boxes.clear();
    this.helper?.close();
    if (session) this.opts.onSessionChange?.(null);
  }

  stopSession(): boolean {
    const active = !!this.session;
    const notify = !active && !this.paused;
    this.stoppedByUser = true;
    this.clearSession();
    if (notify) this.opts.onSessionChange?.(null);
    if (this.stopFile) {
      try {
        writeFileSync(this.stopFile, "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (errnoCode(error) !== "EEXIST") {
          this.opts.log?.("Failed to persist the Mac screen control pause; screen control remains paused.");
          throw new RunnerError("internal", "Screen control stopped, but the pause could not be saved.");
        }
      }
    }
    this.opts.log?.("macOS Computer Use stopped by the person");
    return active;
  }

  resumeSession(): void {
    if (!this.paused) return;
    if (this.stopFile) {
      try {
        unlinkSync(this.stopFile);
      } catch (error) {
        if (errnoCode(error) !== "ENOENT") throw new RunnerError("internal", "Could not resume Mac screen control.");
      }
    }
    this.stoppedByUser = false;
    this.opts.onSessionChange?.(null);
  }

  release(agentId: string): boolean {
    if (this.session?.agentId !== agentId) return false;
    this.clearSession();
    return true;
  }

  stopInput(agentId: string) {
    if (this.session?.agentId === agentId) this.stopSession();
  }

  stopAll() {
    this.clearSession();
  }

  private async run<T>(
    agent: AgentScope,
    planId: string | undefined,
    action: boolean,
    work: (session: Session, helper: MacDesktopHelper, guard: () => MacGuard) => Promise<T>,
  ): Promise<T> {
    if (this.paused) throw interrupted();
    if (planId !== undefined && (typeof planId !== "string" || !PLAN_ID.test(planId)))
      throw invalid("Invalid desktop plan id.");
    const plan = planId?.toLowerCase();
    const submitted = this.monotonic();
    const helper = this.getHelper();
    const session = this.claimSession(agent);
    const { signal } = session.controller;
    return session.queue.run(agent.id, async () => {
      signal.throwIfAborted();
      if (action && !plan && session.plans.size) throw changed();
      if (session.planId !== plan) {
        if (plan && session.plans.has(plan)) throw changed();
        if (plan) session.plans.add(plan);
        session.planId = plan;
        session.inputSince = undefined;
        session.acted = false;
      }
      if (plan || action) session.inputSince ??= submitted;
      const since = session.inputSince ?? submitted;
      const guard = (): MacGuard => ({ inputAgeMs: Math.max(0, Math.floor(this.monotonic() - since)) });
      const cancel = new Promise<never>((_resolve, reject) => {
        signal.onabort = () => reject(signal.reason);
      });
      try {
        const checkInput = async () => {
          const elapsed = guard().inputAgeMs / 1000;
          if (elapsed > 0) {
            const idle = await helper.idleSeconds();
            signal.throwIfAborted();
            if (!Number.isFinite(idle) || idle < elapsed) throw interrupted();
          }
        };
        const execute = async () => {
          if (!helper.guardsPhysicalInput) await checkInput();
          signal.throwIfAborted();
          const result = await work(session, helper, guard);
          signal.throwIfAborted();
          if (!helper.guardsPhysicalInput) await checkInput();
          return result;
        };
        const result = await Promise.race([execute(), cancel]);
        signal.throwIfAborted();
        session.lastActiveAt = this.now();
        return result;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof RunnerError && error.code === "user_interrupted") this.stopSession();
        else if (!(error instanceof RunnerError) || error.code === "desktop_unavailable") this.clearSession();
        throw error;
      } finally {
        signal.onabort = null;
      }
    });
  }

  private resolvePoint(session: Session, at: DesktopPoint) {
    const box = "ref" in at ? session.boxes.get(at.ref) : null;
    const point = box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : at;
    if (!("x" in point)) throw changed();
    const x = Math.floor(point.x);
    const y = Math.floor(point.y);
    validateRegion({ x, y, width: 1, height: 1 }, session.screen);
    if (box) checkTarget(box.name);
    let bound = box;
    for (const item of session.boxes.values()) {
      if (x < item.x || y < item.y || x >= item.x + item.width || y >= item.y + item.height) continue;
      checkTarget(item.name);
      if (!box && item.role !== "window") {
        if (bound) throw changed();
        bound = item;
      }
    }
    if (!bound?.token) throw changed();
    return { x, y, token: bound.token, ...(!box ? { exact: true } : {}) };
  }

  private remember(session: Session, raw: MacLookRaw) {
    session.controller.signal.throwIfAborted();
    const { reply, boxes } = formatMacLook(raw, () => `e${++this.refCounter}`);
    session.boxes = boxes;
    session.screen = raw.screen;
    session.observation = raw.observation;
    return reply;
  }

  async look(agent: AgentScope, planId?: string): Promise<DesktopLookReply> {
    return this.run(agent, planId, false, async (session, helper, guard) => {
      const observation = planId && !session.acted ? session.observation : undefined;
      return this.remember(session, await helper.look({ ...guard(), observation }));
    });
  }

  private async command(
    session: Session,
    action: DesktopAction,
    where?: DesktopWhere,
  ): Promise<Record<string, unknown>> {
    const { kind } = action;
    switch (kind) {
      case "click":
      case "double_click":
      case "right_click":
      case "hover":
      case "focus":
      case "check":
      case "uncheck":
        return { kind, ...this.resolvePoint(session, action.at) };
      case "drag": {
        const from = this.resolvePoint(session, action.from);
        const to = this.resolvePoint(session, action.to);
        return {
          kind,
          fromX: from.x,
          fromY: from.y,
          toX: to.x,
          toY: to.y,
          fromToken: from.token,
          toToken: to.token,
          ...(from.exact ? { fromExact: true } : {}),
          ...(to.exact ? { toExact: true } : {}),
        };
      }
      case "fill":
      case "type":
        return { kind, text: action.text, ...(action.at ? this.resolvePoint(session, action.at) : {}) };
      case "press":
      case "pause":
        return { ...action };
      case "scroll": {
        const delta = Math.min(2000, action.pixels);
        const dy = action.direction === "up" ? delta : action.direction === "down" ? -delta : 0;
        const dx = action.direction === "left" ? delta : action.direction === "right" ? -delta : 0;
        return { kind, dx, dy, ...(action.at ? this.resolvePoint(session, action.at) : {}) };
      }
      case "launch":
        checkTarget(action.app);
        return { kind, target: action.app };
      case "open_file":
        return { kind, target: await documentPath(action.path, where) };
      case "select":
        checkTarget(action.value);
        return { kind, value: action.value, ...this.resolvePoint(session, action.at) };
    }
  }

  async act(
    agent: AgentScope,
    input: DesktopAction,
    settle = true,
    where?: DesktopWhere,
    planId?: string,
  ): Promise<MachineReplies["desktop.act"]> {
    if (this.paused) throw interrupted();
    const action = macAction(input);
    const observation = this.session?.observation;
    return this.run(agent, planId, true, async (session, helper, guard) => {
      if (!session.screen && (action.kind === "drag" || ("at" in action && action.at && "x" in action.at))) {
        session.screen = (await helper.check()).screenSize;
        session.controller.signal.throwIfAborted();
      }
      const cmd = await this.command(session, action, where);
      session.controller.signal.throwIfAborted();
      const targeted = action.kind !== "launch" && action.kind !== "open_file" && action.kind !== "pause";
      if (targeted && (!observation || observation !== session.observation)) throw changed();
      const context = { ...guard(), observation: targeted ? observation : undefined };
      if (settle && helper.actAndLook) {
        const look = await helper.actAndLook(cmd, context);
        session.acted = true;
        return { look: this.remember(session, look) };
      }
      await helper.act(cmd, context);
      session.controller.signal.throwIfAborted();
      session.acted = true;
      if (!targeted && action.kind !== "pause") {
        session.boxes.clear();
        session.observation = undefined;
      }
      if (!settle) return {};
      return { look: this.remember(session, await helper.look(guard())) };
    });
  }

  async capture(agent: AgentScope, input?: DesktopRegion, planId?: string): Promise<MachineReplies["desktop.capture"]> {
    if (this.paused) throw interrupted();
    const region = input === undefined ? undefined : validateRegion(input);
    return this.run(agent, planId, false, async (session, helper, guard) => {
      if (region) {
        session.screen ??= (await helper.check()).screenSize;
        session.controller.signal.throwIfAborted();
        validateRegion(region, session.screen);
      }
      const shot = await helper.capture(region, { ...guard(), observation: planId ? session.observation : undefined });
      session.controller.signal.throwIfAborted();
      const screen = shot.screen ?? session.screen ?? { width: shot.width, height: shot.height };
      if (region) validateRegion(region, screen);
      if (shot.width !== (region ?? screen).width || shot.height !== (region ?? screen).height || !shot.data)
        throw unavailable();
      session.screen = screen;
      return { data: shot.data, width: shot.width, height: shot.height, screen, region: region ?? null, marks: [] };
    });
  }

  async apps(agent: AgentScope, planId?: string): Promise<MachineReplies["desktop.apps"]> {
    return this.run(agent, planId, false, async (_session, helper, guard) => ({ apps: await helper.apps(guard()) }));
  }
}
