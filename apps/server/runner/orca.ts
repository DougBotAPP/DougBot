import type { EventEmitter } from "node:events";
import path from "node:path";
import {
  DEV_BRIDGE_LIMITS,
  type DevBridgeOrcaAgent,
  type DevBridgeOrcaWorktree,
  type DevBridgeSession,
  type DevBridgeSessionState,
  type DevBridgeToolStatus,
  isDevBridgeOrcaAgent,
} from "@dougbot/adapters/machine-protocol";
import { redactCommon } from "@dougbot/adapters/redact";
import { withoutSignIns } from "./accounts";
import { RunnerError } from "./errors";
import { isExecutable, resolveCommand } from "./executors";
import { spawn } from "./spawn";

/**
 * Orca CLI bridge (docs/adr/doug-0218-orca-t3-dev-bridge.md): attaches passively to the user's running Orca runtime
 * through an allowlisted set of argv-only commands (`--json`, no shell, stripped env, bounded output). Never installs
 * Orca, never starts `orca serve`, and never leaks `<repoId>::<path>` or host paths to the browser.
 */

const ORCA_TIMEOUT_MS = 30_000;
const ORCA_MAX_BYTES = 2 * 1024 * 1024;
const ORCA_ENV_STRIP = ["ORCA_ENVIRONMENT", "ORCA_PAIRING_CODE", "ORCA_TERMINAL_HANDLE", "ORCA_CALLER_TOKEN"] as const;

export const ORCA_ALLOWED_COMMANDS = [
  "status",
  "repo list",
  "repo add",
  "worktree show",
  "worktree list",
  "worktree activate",
  "agent installed",
  "agent list",
  "agent show",
  "agent read",
  "agent launch",
  "agent send",
  "orchestration run-list",
  "orchestration worker-list",
  "orchestration worker-read",
  "orchestration worker-stop",
] as const;

export interface OrcaExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface OrcaBridgeDeps {
  /** Override binary discovery in tests. */
  findBinary?: () => string | null;
  /** Override argv execution in tests. */
  exec?: (bin: string, args: string[], signal?: AbortSignal) => Promise<OrcaExecResult>;
  /** Override containment/system-mode detection in tests. */
  mode?: () => "user" | "boxed" | "system";
  log?: (line: string) => void;
}

function defaultMode(): "user" | "boxed" | "system" {
  if (process.env.DOUGBOT_RUNNER_CONTAINED === "1") return "boxed";
  return "user";
}

/** On Linux, `orca-ide` comes first so we never mistake GNOME's `/usr/bin/orca` screen reader for Orca IDE. */
export function findOrcaBinary(platform: NodeJS.Platform = process.platform): string | null {
  const override = process.env.ORCA_BIN?.trim();
  if (override && isExecutable(override)) return override;
  const names = platform === "linux" ? ["orca-ide", "orca"] : ["orca"];
  for (const name of names) {
    const resolved = resolveCommand(name);
    if (resolved) return resolved;
  }
  return null;
}

function commandKey(args: readonly string[]): string {
  const first = args[0] ?? "";
  if (first === "status") return "status";
  const second = args[1] ?? "";
  return `${first} ${second}`;
}

export function isAllowedOrcaCommand(args: readonly string[]): boolean {
  const key = commandKey(args);
  return (ORCA_ALLOWED_COMMANDS as readonly string[]).includes(key);
}

function cleanEnv(): NodeJS.ProcessEnv {
  const base = withoutSignIns({ ...process.env });
  for (const k of ORCA_ENV_STRIP) delete base[k];
  return base;
}

function defaultExec(bin: string, args: string[], signal?: AbortSignal): Promise<OrcaExecResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "aborted", timedOut: false });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, {
        env: cleanEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: err instanceof Error ? err.message : String(err), timedOut: false });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const kill = () => {
      try {
        child.kill("SIGKILL");
      } catch {}
    };
    const onAbort = () => kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, ORCA_TIMEOUT_MS);
    timer.unref?.();
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const stdout = Buffer.concat(chunks).subarray(0, ORCA_MAX_BYTES).toString("utf8");
      resolve({ code, stdout, stderr, timedOut });
    };
    child.stdout?.on("data", (d: Buffer) => {
      if (size >= ORCA_MAX_BYTES) return;
      chunks.push(d);
      size += d.length;
      if (size >= ORCA_MAX_BYTES) kill();
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-16_000);
    });
    const events = child as unknown as EventEmitter;
    events.on("error", (err: NodeJS.ErrnoException) => {
      stderr = err.message;
      done(null);
    });
    events.on("close", (code: number | null) => done(code));
  });
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function asIsoTime(v: unknown): string | undefined {
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return new Date(v).toISOString();
  }
  return undefined;
}

function parseEnvelope(raw: string): { ok: true; result: unknown } | { ok: false; error: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Some CLI builds may print multiple JSON lines; try the last JSON object line.
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
    const last = lines.at(-1);
    if (!last) return null;
    try {
      parsed = JSON.parse(last);
    } catch {
      return null;
    }
  }
  const obj = asObj(parsed);
  if (!obj || typeof obj.ok !== "boolean") return null;
  if (obj.ok) return { ok: true, result: obj.result };
  const errObj = asObj(obj.error);
  const msg = asStr(errObj?.message) ?? asStr(obj.error) ?? asStr(obj.message) ?? "Orca command failed";
  return { ok: false, error: msg };
}

/** Strips `<repoId>::<path>` handles, absolute paths, and common secret patterns before anything leaves the runner. */
export function scrubOrcaText(text: string, canonicalPaths: readonly string[] = []): string {
  let out = redactCommon(text);
  out = out.replace(/[A-Za-z0-9_-]{3,80}::(?:\/[^\s"'`,)]+|[A-Za-z]:\\[^\s"'`,)]+)/g, "<worktree>");
  for (const p of canonicalPaths) {
    if (p && p.length > 1) out = out.replaceAll(p, "<worktree>");
  }
  out = out.replace(/(?:\/(?:home|Users|var|tmp|opt|srv|private)\/[^\s"'`,)]+)/g, "<path>");
  return out;
}

function normPath(p: string): string {
  const cleaned = path.resolve(p);
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function mapOrcaState(raw: unknown): DevBridgeSessionState {
  const s = typeof raw === "string" ? raw.toLowerCase() : "";
  if (s === "working" || s === "running" || s === "in_progress" || s === "dispatched" || s === "active") {
    return "working";
  }
  if (s === "waiting" || s === "blocked" || s === "needs_approval" || s === "approval") return "waiting";
  if (s === "idle" || s === "ready" || s === "open") return "idle";
  if (s === "done" || s === "completed" || s === "succeeded" || s === "exited") return "done";
  if (s === "failed" || s === "error" || s === "crashed") return "failed";
  return "unknown";
}

function safeId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > DEV_BRIDGE_LIMITS.id) return null;
  if (s.includes("::") || s.includes("/") || s.includes("\\")) return null;
  return s;
}

export interface OrcaInspectResult {
  status: DevBridgeToolStatus;
  worktree: DevBridgeOrcaWorktree;
  sessions: DevBridgeSession[];
  agents: DevBridgeOrcaAgent[];
}

export class OrcaBridge {
  constructor(private readonly deps: OrcaBridgeDeps = {}) {}

  private mode() {
    return this.deps.mode ? this.deps.mode() : defaultMode();
  }

  private findBin() {
    return this.deps.findBinary ? this.deps.findBinary() : findOrcaBinary();
  }

  private async runJson(
    args: string[],
    signal?: AbortSignal,
  ): Promise<{ ok: true; result: unknown } | { ok: false; code: DevBridgeToolStatus["state"]; why: string }> {
    if (!isAllowedOrcaCommand(args)) {
      throw new RunnerError("bad_request", `Orca command "${commandKey(args)}" is not allowed`);
    }
    const mode = this.mode();
    if (mode === "system") {
      return { ok: false, code: "system_mode", why: "Isolated agent mode cannot attach to a personal Orca runtime" };
    }
    if (mode === "boxed") {
      return { ok: false, code: "unreachable_boxed", why: "Contained runner cannot reach the host Orca runtime" };
    }
    const bin = this.findBin();
    if (!bin) {
      return { ok: false, code: "not_installed", why: "Orca CLI is not installed on this computer" };
    }
    const exec = this.deps.exec ?? defaultExec;
    const res = await exec(bin, [...args, "--json"], signal);
    if (res.timedOut) {
      return { ok: false, code: "error", why: "Orca command timed out" };
    }
    const env = parseEnvelope(res.stdout);
    if (!env) {
      // Distinguish GNOME screen reader or non-Orca binary from stopped runtime.
      const stderr = scrubOrcaText(res.stderr || "").slice(0, 200);
      if (/gnome|screen reader|speech-dispatcher|atk/i.test(res.stdout + res.stderr)) {
        return { ok: false, code: "not_installed", why: "Orca IDE CLI was not found on PATH" };
      }
      if (/not running|econnrefused|enoent.*sock|runtime.*unavailable|cannot connect/i.test(stderr)) {
        return { ok: false, code: "not_running", why: "Orca is installed but not running" };
      }
      return {
        ok: false,
        code: res.code === 0 ? "error" : "not_running",
        why: stderr || "Orca did not return a valid status",
      };
    }
    if (!env.ok) {
      const clean = scrubOrcaText(env.error).slice(0, 240);
      if (/not running|cannot connect|runtime.*unreachable|econnrefused|not started/i.test(clean)) {
        return { ok: false, code: "not_running", why: "Orca is installed but not running" };
      }
      return { ok: false, code: "error", why: clean };
    }
    return env;
  }

  /** Passive status check (`orca status --json` + optional `orca agent installed --json`). Zero writes, never starts Orca. */
  async status(signal?: AbortSignal): Promise<{ status: DevBridgeToolStatus; agents: DevBridgeOrcaAgent[] }> {
    const res = await this.runJson(["status"], signal);
    if (!res.ok) {
      return { status: { state: res.code, why: res.why }, agents: [] };
    }
    const obj = asObj(res.result);
    const runtime = asObj(obj?.runtime);
    const reachable =
      runtime?.reachable === true ||
      obj?.reachable === true ||
      obj?.running === true ||
      (runtime !== null && runtime.reachable !== false);
    const version =
      asStr(runtime?.appVersion) ?? asStr(obj?.version) ?? asStr(asObj(obj?.app)?.version) ?? asStr(runtime?.version);
    if (!reachable) {
      return {
        status: {
          state: "not_running",
          ...(version ? { version } : {}),
          why: "Orca is installed but its runtime is not running",
        },
        agents: [],
      };
    }
    const installed = await this.runJson(["agent", "installed"], signal);
    const agents: DevBridgeOrcaAgent[] = [];
    if (installed.ok) {
      const list = Array.isArray(installed.result)
        ? installed.result
        : Array.isArray(asObj(installed.result)?.agents)
          ? (asObj(installed.result)?.agents as unknown[])
          : [];
      for (const item of list) {
        const id = typeof item === "string" ? item : asStr(asObj(item)?.id);
        if (isDevBridgeOrcaAgent(id) && !agents.includes(id)) agents.push(id);
      }
    }
    return {
      status: { state: "ready", running: true, ...(version ? { version } : {}) },
      agents,
    };
  }

  /** Passive mission-folder inspection: worktree link + agents + orchestration workers filtered strictly to `worktreePath`. */
  async inspect(worktreePath: string, signal?: AbortSignal): Promise<OrcaInspectResult> {
    const { status, agents } = await this.status(signal);
    if (status.state !== "ready") {
      return { status, worktree: { linked: false, canActivate: false }, sessions: [], agents };
    }
    const canonical = normPath(worktreePath);
    // Stage 1: fetch worktree link, standalone agents, and orchestration runs in parallel.
    const [wtRes, agentRes, runsRes] = await Promise.all([
      this.runJson(["worktree", "show", "--worktree", `path:${worktreePath}`], signal),
      this.runJson(["agent", "list", "--worktree", `path:${worktreePath}`], signal),
      this.runJson(["orchestration", "run-list", "--limit", "10"], signal),
    ]);
    let linked = false;
    let linkedWorktreeId: string | undefined;
    let branch: string | undefined;
    let canActivate = false;
    if (wtRes.ok) {
      const wtObj = asObj(asObj(wtRes.result)?.worktree) ?? asObj(wtRes.result);
      const git = asObj(wtObj?.git);
      const wtPath = asStr(git?.path) ?? asStr(wtObj?.path);
      const hostId = asStr(wtObj?.hostId) ?? "local";
      if (wtPath && normPath(wtPath) === canonical && hostId === "local") {
        linked = true;
        linkedWorktreeId = asStr(wtObj?.id);
        branch = asStr(git?.branch) ?? asStr(wtObj?.branch);
        canActivate = asStr(wtObj?.kind) !== "folder" && asStr(wtObj?.workspaceKind) !== "folder-workspace";
      }
    }

    const sessions: DevBridgeSession[] = [];
    const seen = new Set<string>();
    if (agentRes.ok) {
      const list = Array.isArray(agentRes.result)
        ? agentRes.result
        : Array.isArray(asObj(agentRes.result)?.agents)
          ? (asObj(agentRes.result)?.agents as unknown[])
          : Array.isArray(asObj(agentRes.result)?.sessions)
            ? (asObj(agentRes.result)?.sessions as unknown[])
            : [];
      for (const raw of list) {
        const item = asObj(raw);
        if (!item) continue;
        const itemPath = asStr(item.worktreePath) ?? asStr(item.cwd) ?? asStr(asObj(item.worktree)?.path);
        if (itemPath && normPath(itemPath) !== canonical) continue;
        const itemWtId = asStr(item.worktreeId);
        if (linkedWorktreeId && itemWtId && itemWtId !== linkedWorktreeId) continue;
        const id = safeId(item.orcaSessionId ?? item.sessionId ?? item.id);
        if (!id || seen.has(`agent:${id}`)) continue;
        seen.add(`agent:${id}`);
        // Real Orca `AgentConversationRow` uses `kind: "chat" | "terminal"` (`agent send` only accepts chat).
        const kindOrSurface = (asStr(item.kind) ?? asStr(item.surface))?.toLowerCase();
        const agentName = asStr(item.agent) ?? asStr(item.agentId) ?? asStr(item.provider);
        const title = scrubOrcaText(
          asStr(item.title) ?? asStr(item.lastPrompt) ?? asStr(item.name) ?? agentName ?? "Orca agent",
          [worktreePath],
        ).slice(0, DEV_BRIDGE_LIMITS.title);
        const summary = asStr(item.lastAssistantMessage) ?? asStr(item.lastMessage) ?? asStr(item.summary);
        const updatedAt = asIsoTime(item.updatedAt);
        sessions.push({
          id,
          tool: "orca",
          kind: "agent",
          title,
          state: mapOrcaState(item.state ?? item.status),
          ...(asStr(item.model) ? { model: asStr(item.model)?.slice(0, 120) } : {}),
          ...(agentName ? { agent: agentName.slice(0, 60) } : {}),
          ...(updatedAt ? { updatedAt } : {}),
          ...(summary ? { summary: scrubOrcaText(summary, [worktreePath]).slice(0, DEV_BRIDGE_LIMITS.summary) } : {}),
          // Only native chat sessions accept `orca agent send`; terminal sessions must not pretend to support it.
          canSend: kindOrSurface !== "terminal",
          // Standalone Orca agents have no verified per-session stop operation.
          canStop: false,
        });
        if (sessions.length >= DEV_BRIDGE_LIMITS.sessions) break;
      }
    }

    // Stage 2: orchestration workers across up to 5 runs in parallel (failure here never fails overall inspection).
    if (runsRes.ok && sessions.length < DEV_BRIDGE_LIMITS.sessions) {
      const runs = Array.isArray(runsRes.result)
        ? runsRes.result
        : Array.isArray(asObj(runsRes.result)?.runs)
          ? (asObj(runsRes.result)?.runs as unknown[])
          : [];
      const targetRuns = runs.slice(0, 5).flatMap((rawRun) => {
        const runObj = asObj(rawRun);
        const runId = safeId(runObj?.runId ?? runObj?.id);
        return runId ? [{ runObj, runId }] : [];
      });
      const workerLists = await Promise.all(
        targetRuns.map(({ runId }) => this.runJson(["orchestration", "worker-list", "--run", runId], signal)),
      );
      for (let idx = 0; idx < targetRuns.length; idx++) {
        const { runObj } = targetRuns[idx] as { runObj: Record<string, unknown> | null; runId: string };
        const workersRes = workerLists[idx];
        if (!workersRes?.ok) continue;
        const workers = Array.isArray(workersRes.result)
          ? workersRes.result
          : Array.isArray(asObj(workersRes.result)?.workers)
            ? (asObj(workersRes.result)?.workers as unknown[])
            : [];
        for (const rawWorker of workers) {
          const w = asObj(rawWorker);
          if (!w) continue;
          const wsObj = asObj(w.workspace);
          const proj = asObj(w.projection);
          const resObj = asObj(w.resource);
          const wPath = asStr(wsObj?.path) ?? asStr(w.worktreePath) ?? asStr(w.cwd);
          const wWtId = asStr(resObj?.worktreeId) ?? asStr(asObj(proj?.workspace)?.id) ?? asStr(w.worktreeId);
          const matchesPath = Boolean(wPath && normPath(wPath) === canonical);
          const matchesWorktreeId = Boolean(linkedWorktreeId && wWtId && wWtId === linkedWorktreeId);
          if (!matchesPath && !matchesWorktreeId) continue;
          const dispatchId = safeId(w.dispatchId ?? w.id);
          if (!dispatchId || seen.has(`worker:${dispatchId}`)) continue;
          seen.add(`worker:${dispatchId}`);
          const projStage = asObj(proj?.stage);
          const state = mapOrcaState(projStage?.activity ?? w.workerState ?? w.dispatchStatus ?? w.state ?? w.status);
          const projProvider = asObj(proj?.provider);
          const agentName = asStr(projProvider?.id) ?? asStr(w.agent) ?? asStr(w.agentId);
          const modelName = asStr(projProvider?.model) ?? asStr(w.model);
          const title = scrubOrcaText(
            asStr(w.taskTitle) ?? asStr(w.title) ?? asStr(runObj?.objective) ?? "Orca worker",
            [worktreePath],
          ).slice(0, DEV_BRIDGE_LIMITS.title);
          const note = asStr(w.note) ?? asStr(w.summary);
          const updatedAt = asIsoTime(asObj(proj?.evidence)?.lastObservedAt ?? w.updatedAt);
          sessions.push({
            id: dispatchId,
            tool: "orca",
            kind: "worker",
            title,
            state,
            ...(modelName ? { model: modelName.slice(0, 120) } : {}),
            ...(agentName ? { agent: agentName.slice(0, 60) } : {}),
            ...(updatedAt ? { updatedAt } : {}),
            ...(note ? { summary: scrubOrcaText(note, [worktreePath]).slice(0, DEV_BRIDGE_LIMITS.summary) } : {}),
            canSend: false,
            canStop: state === "working" || state === "waiting",
          });
          if (sessions.length >= DEV_BRIDGE_LIMITS.sessions) break;
        }
        if (sessions.length >= DEV_BRIDGE_LIMITS.sessions) break;
      }
    }

    return {
      status,
      worktree: { linked, ...(branch ? { branch } : {}), canActivate },
      sessions,
      agents,
    };
  }

  /** Registers the repository root in Orca (`orca repo add --path <repoPath> --kind git --json`). */
  async connectRepo(repoPath: string, signal?: AbortSignal): Promise<{ ok: boolean; why?: string }> {
    const res = await this.runJson(["repo", "add", "--path", repoPath, "--kind", "git"], signal);
    if (!res.ok) return { ok: false, why: res.why };
    return { ok: true };
  }

  /** Opens/focuses this worktree in the pairer's local Orca desktop window. */
  async activateWorktree(worktreePath: string, signal?: AbortSignal): Promise<{ ok: boolean; why?: string }> {
    const res = await this.runJson(["worktree", "activate", "--worktree", `path:${worktreePath}`], signal);
    if (!res.ok) return { ok: false, why: res.why };
    return { ok: true };
  }

  /** Launches an allowlisted agent inside `worktreePath` with server-constructed argv prompt data. */
  async launchAgent(
    worktreePath: string,
    opts: { agent: DevBridgeOrcaAgent; prompt: string; model?: string },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; id?: string; why?: string }> {
    if (!isDevBridgeOrcaAgent(opts.agent)) {
      throw new RunnerError("bad_request", `Unsupported Orca agent "${String(opts.agent)}"`);
    }
    const args = [
      "agent",
      "launch",
      "--agent",
      opts.agent,
      "--worktree",
      `path:${worktreePath}`,
      "--prompt",
      opts.prompt.slice(0, DEV_BRIDGE_LIMITS.prompt),
    ];
    if (opts.model && /^[\w.:/-]{1,120}$/.test(opts.model)) {
      args.push("--model", opts.model);
    }
    const res = await this.runJson(args, signal);
    if (!res.ok) return { ok: false, why: res.why };
    const obj = asObj(res.result);
    const id =
      safeId(
        obj?.orcaSessionId ?? obj?.sessionId ?? asObj(obj?.outcome)?.sessionId ?? asObj(obj?.session)?.id ?? obj?.id,
      ) ?? undefined;
    return { ok: true, ...(id ? { id } : {}) };
  }

  /** Reads bounded, redacted transcript for a verified Orca agent or orchestration worker. */
  async readSession(
    worktreePath: string,
    session: Pick<DevBridgeSession, "id" | "kind">,
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ text: string; truncated: boolean }> {
    const capped = Math.min(DEV_BRIDGE_LIMITS.readLimit, Math.max(1, Math.round(limit)));
    const args =
      session.kind === "worker"
        ? ["orchestration", "worker-read", "--dispatch", session.id, "--limit", String(capped)]
        : ["agent", "read", session.id, "--limit", String(capped)];
    const res = await this.runJson(args, signal);
    if (!res.ok) throw new RunnerError("bad_request", res.why);
    const raw = formatOrcaTranscript(res.result);
    const scrubbed = scrubOrcaText(raw, [worktreePath]);
    if (scrubbed.length <= DEV_BRIDGE_LIMITS.transcript) {
      return { text: scrubbed, truncated: false };
    }
    return {
      text: `${scrubbed.slice(0, DEV_BRIDGE_LIMITS.transcript - 12)}\n[truncated]`,
      truncated: true,
    };
  }

  /** Sends a follow-up message to a verified Orca chat agent (`orca agent send <id> <text> --json`). */
  async sendToAgent(sessionId: string, message: string, signal?: AbortSignal): Promise<{ ok: boolean; why?: string }> {
    const res = await this.runJson(["agent", "send", sessionId, message.slice(0, DEV_BRIDGE_LIMITS.message)], signal);
    if (!res.ok) return { ok: false, why: res.why };
    return { ok: true };
  }

  /** Stops a verified Orca orchestration worker dispatch (`orca orchestration worker-stop --dispatch <id> --json`). */
  async stopWorker(dispatchId: string, signal?: AbortSignal): Promise<{ ok: boolean; why?: string }> {
    const res = await this.runJson(["orchestration", "worker-stop", "--dispatch", dispatchId], signal);
    if (!res.ok) return { ok: false, why: res.why };
    return { ok: true };
  }
}

function formatOrcaTranscript(result: unknown): string {
  if (typeof result === "string") return result;
  const obj = asObj(result);
  if (!obj) return JSON.stringify(result, null, 2);
  const entries =
    (Array.isArray(obj.messages) ? obj.messages : null) ??
    (Array.isArray(obj.entries) ? obj.entries : null) ??
    (Array.isArray(obj.output) ? obj.output : null) ??
    (Array.isArray(obj.lines) ? obj.lines : null);
  if (entries) {
    const lines = entries.map((entry) => {
      if (typeof entry === "string") return entry;
      const e = asObj(entry);
      if (!e) return String(entry);
      const kind = asStr(e.kind);
      if (kind === "tool") {
        const name = asStr(e.name) ?? "tool";
        const state = asStr(e.state);
        return `[tool ${name}${state ? `: ${state}` : ""}]`;
      }
      const role = asStr(e.role) ?? kind ?? asStr(e.type) ?? "";
      const body = asStr(e.text) ?? asStr(e.content) ?? asStr(e.body) ?? asStr(e.message) ?? "";
      const tools = Array.isArray(e.tools)
        ? e.tools
            .map((t) => {
              const to = asObj(t);
              const n = asStr(to?.name);
              const s = asStr(to?.state);
              return n ? `[tool ${n}${s ? `: ${s}` : ""}]` : "";
            })
            .filter(Boolean)
            .join(" ")
        : "";
      const combined = [body, tools].filter(Boolean).join("\n");
      if (!combined) return "";
      return role ? `[${role}] ${combined}` : combined;
    });
    return lines.filter(Boolean).join("\n\n");
  }
  const text = asStr(obj.text) ?? asStr(obj.transcript) ?? asStr(obj.tail);
  if (text) return text;
  return JSON.stringify(obj, null, 2);
}
