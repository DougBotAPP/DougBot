import type { EventEmitter } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { type AgentUser, networkPrefix, systemLauncher } from "./agent-users";
import { bindCheckArgs, POLICY_NOT_IN_FORCE_EXIT, PolicyNotInForce } from "./browser-bind-check";
import { browserBand, browserPortsForUid, checkEphemeralRange, EPHEMERAL_RANGE_FILE } from "./browser-ports";
import { agentSlice, agentTmp, type RunCommand, systemdBooted } from "./service";
import { type ChildProcess, spawn, spawnSync } from "./spawn";

export type RunCommandAsync = (file: string, args: string[]) => Promise<{ code: number; output: string }>;

/**
 * A systemd unit property or a loaded table is only a claim until a process in the slice proves what the kernel
 * does. The probe waits up to 5 s for its own listener and 2 s on each of root's when refusals are drops.
 */
const runBounded: RunCommand = (file, args) => {
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 30_000 });
  if (result.error) return { code: 127, output: result.error.message };
  return { code: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
};

const runBoundedAsync: RunCommandAsync = (file, args) =>
  new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: 127, output: err instanceof Error ? err.message : String(err) });
      return;
    }
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (d: Buffer) => chunks.push(d));
    child.stderr?.on("data", (d: Buffer) => chunks.push(d));
    let settled = false;
    const finish = (code: number, output: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, output });
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      finish(1, Buffer.concat(chunks).toString("utf8").trim());
    }, 30_000);
    const emitter = child as unknown as EventEmitter;
    emitter.once("error", (err: Error) => finish(127, err.message));
    emitter.once("close", (code: number | null) => finish(code ?? 1, Buffer.concat(chunks).toString("utf8").trim()));
  });

/** A listener on an assigned browser port must belong to that port's agent (`ss -Htln -e` output). */
export function conflictingBrowserPorts(ssOutput: string, uidRange: [number, number]): number[] {
  const [first, last] = browserBand(uidRange);
  const conflicts = new Set<number>();
  const bucket = Math.floor(uidRange[0] / 10_000) * 10_000;
  for (const line of ssOutput.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== "LISTEN" || !cols[3]) continue;
    const port = Number(cols[3].slice(cols[3].lastIndexOf(":") + 1));
    if (!Number.isInteger(port) || port < first || port > last) continue;
    const owner = bucket + Math.floor((port - 10_000) / 2);
    const actual = Number(/\buid:(\d+)\b/.exec(line)?.[1] ?? 0);
    if (actual !== owner) conflicts.add(port);
  }
  return [...conflicts].sort((a, b) => a - b);
}

/** Root's own listeners on 127.0.0.1 and ::1, for the probe to be refused by. */
export interface Decoys {
  ports: [number, number];
  close(): void;
}

/**
 * Bound before `Bun.listen` returns. While root waits on the probe its event loop is blocked, but the kernel still
 * completes handshakes into the backlog: a rule that let the agent in shows as a completed connect.
 */
export function rootDecoys(): Decoys {
  if (typeof Bun === "undefined") throw new Error("System mode runs the runner on Bun");
  const open = (hostname: string) => Bun.listen({ hostname, port: 0, socket: { data() {} } });
  const v4 = open("127.0.0.1");
  try {
    const v6 = open("::1");
    return {
      ports: [v4.port, v6.port],
      close: () => {
        v4.stop(true);
        v6.stop(true);
      },
    };
  } catch (err) {
    v4.stop(true);
    throw err;
  }
}

export interface BindPolicyOptions {
  /** The computer's agent uid range: its browser pairs are the band no agent binds in but on its own pair. */
  uidRange: [number, number];
  /** Root's loopback guard (`LoopbackGuard.reconcile`): maps the slice systemd just made before the probe. */
  refresh?: () => void;
  run?: RunCommand;
  /** Async runner used by `ensureBrowserBindPolicyAsync` / `prepareAgentsAsync`. */
  runAsync?: RunCommandAsync;
  /** Tests: the computer. */
  systemd?: boolean;
  ephemeralRange?: () => string;
  decoys?: () => Decoys;
  /** `<device>:<inode>` of a folder, or null. */
  folderId?: (dir: string) => string | null;
  /** Batch mode: slice already started & policy applied in Loop 1, skip re-applying in Loop 2. */
  skipApply?: boolean;
  /** Batch mode: slice already started in batch, skip per-agent `systemctl start` + `refresh()`. */
  skipStart?: boolean;
  /** Batch mode: `systemd`, `systemctl --version` and `ephemeralRange` already checked once for the batch. */
  hostChecked?: boolean;
  /** Concurrent probes: ports currently reserved by in-flight probes so parallel checks never collide on `below`/`above`. */
  reservedPorts?: Set<number>;
}

const activeBatch = new WeakMap<
  BindPolicyOptions,
  { skipApply: boolean; hostChecked: boolean; reservedPorts?: Set<number> }
>();

const PREPARE_CONCURRENCY = 8;

const folderId = (dir: string) => {
  try {
    const st = statSync(dir, { bigint: true });
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
};

/** Without it systemd ignores `SocketBindAllow=`/`SocketBindDeny=`, and an agent could bind any browser port. */
const BPF_FRAMEWORK = /\+BPF_FRAMEWORK\b/;

function setPropertyArgs(user: AgentUser, band: [number, number]): string[] {
  const { cdp, stream } = browserPortsForUid(user.uid);
  const slice = agentSlice(user.uid);
  return [
    "set-property",
    "--runtime",
    slice,
    "SocketBindAllow=",
    `SocketBindAllow=tcp:${cdp}-${stream}`,
    "SocketBindDeny=",
    `SocketBindDeny=tcp:${band[0]}-${band[1]}`,
  ];
}

function checkHostPrerequisites(opts: BindPolicyOptions): [number, number] {
  if (!(opts.systemd ?? systemdBooted())) {
    throw new Error("System agent browsers require systemd cgroup socket-bind enforcement");
  }
  const run = opts.run ?? runBounded;
  if (!BPF_FRAMEWORK.test(run("systemctl", ["--version"]).output)) {
    throw new Error(
      "System mode needs systemd built with BPF_FRAMEWORK (systemctl --version shows +BPF_FRAMEWORK, as on Debian 13; Ubuntu's isn't): without it an agent could bind another agent's browser ports",
    );
  }
  const band = browserBand(opts.uidRange);
  checkEphemeralRange((opts.ephemeralRange ?? (() => readFileSync(EPHEMERAL_RANGE_FILE, "utf8")))(), band);
  return band;
}

async function checkHostPrerequisitesAsync(
  opts: BindPolicyOptions,
  runAsync: RunCommandAsync,
): Promise<[number, number]> {
  if (!(opts.systemd ?? systemdBooted())) {
    throw new Error("System agent browsers require systemd cgroup socket-bind enforcement");
  }
  const ver = await runAsync("systemctl", ["--version"]);
  if (!BPF_FRAMEWORK.test(ver.output)) {
    throw new Error(
      "System mode needs systemd built with BPF_FRAMEWORK (systemctl --version shows +BPF_FRAMEWORK, as on Debian 13; Ubuntu's isn't): without it an agent could bind another agent's browser ports",
    );
  }
  const band = browserBand(opts.uidRange);
  checkEphemeralRange((opts.ephemeralRange ?? (() => readFileSync(EPHEMERAL_RANGE_FILE, "utf8")))(), band);
  return band;
}

function selectProbePorts(socketsOutput: string, user: AgentUser, band: [number, number], reserved?: Set<number>) {
  const { cdp, stream } = browserPortsForUid(user.uid);
  const wrongOwner = conflictingBrowserPorts(socketsOutput, [user.uid, user.uid]);
  if (wrongOwner.length)
    throw new Error(`Agent ${user.uid}'s browser ports have the wrong listener owner: ${wrongOwner.join(", ")}`);
  const occupied = new Set<number>();
  for (const line of socketsOutput.split("\n")) {
    const local = line.trim().split(/\s+/)[3];
    if (line.trim().startsWith("LISTEN") && local) {
      const port = Number(local.slice(local.lastIndexOf(":") + 1));
      if (Number.isInteger(port)) occupied.add(port);
    }
  }
  // Another agent's port at each end of the band, and one on each side of it: a policy left from before a change
  // of the band (wider, narrower, or the earlier runner's deny of every port) gets one of them wrong.
  const freeOther = (port: number) => port !== cdp && port !== stream && !occupied.has(port) && !reserved?.has(port);
  let first = band[0];
  while (first <= band[1] && !freeOther(first)) first++;
  let last = band[1];
  while (last >= band[0] && !freeOther(last)) last--;
  if (first > band[1]) throw new Error("No free reserved port for browser bind policy self-check");
  let below = 3000;
  while (below < band[0] && (occupied.has(below) || reserved?.has(below))) below++;
  if (below >= band[0]) throw new Error("No free development port for browser bind policy self-check");
  let above = band[1] + 1;
  while (above <= 65_535 && (occupied.has(above) || reserved?.has(above))) above++;
  if (above > 65_535) throw new Error("No free port above the band for browser bind policy self-check");
  const allowedCdp = occupied.has(cdp) ? 0 : cdp;
  const allowedStream = occupied.has(stream) ? 0 : stream;
  return { first, last, allowedCdp, allowedStream, below, above };
}

function checkProbeResult(
  user: AgentUser,
  slice: string,
  verified: { code: number; output: string },
  opts: BindPolicyOptions,
) {
  if (verified.code === POLICY_NOT_IN_FORCE_EXIT) {
    throw new PolicyNotInForce(
      `Agent ${user.uid}'s isolation doesn't hold in ${slice}: ${verified.output.slice(0, 300)} (systemd still enforces an earlier bind policy there, until systemctl daemon-reexec or a restart)`,
    );
  }
  if (verified.code !== 0) {
    throw new Error(`Agent ${user.uid}'s isolation doesn't hold in ${slice}: ${verified.output.slice(0, 300)}`);
  }
  const seen = /^tmp (\d+:\d+)$/m.exec(verified.output)?.[1];
  const own = (opts.folderId ?? folderId)(agentTmp(user.uid));
  if (!seen || seen !== own) {
    throw new Error(`Agent ${user.uid}'s /tmp isn't its own (${seen ?? "not said"}, its folder ${own ?? "missing"})`);
  }
}

/**
 * The agent's slice and its policy, before any of its processes starts: only the band is denied, its own pair
 * excepted. bind(0) matches no rule with ports, so it binds (outside the band, by the ephemeral range).
 */
export function applyBindPolicy(user: AgentUser, opts: BindPolicyOptions) {
  const run = opts.run ?? runBounded;
  const band = browserBand(opts.uidRange);
  const slice = agentSlice(user.uid);
  if (!opts.skipStart) {
    // A newly allocated agent has no active slice yet. Start the empty slice as
    // root so set-property has a loaded unit to update before any worker enters.
    const started = run("systemctl", ["start", slice]);
    if (started.code !== 0) {
      throw new Error(`Cannot start ${slice} for browser bind policy: ${started.output.slice(0, 200)}`);
    }
    // A slice made now is a new cgroup: mapped at once, so the agent's connections are its own from the probe on.
    opts.refresh?.();
  }
  // Clearing and replacing the lists in one call avoids duplicates on restarts.
  const configured = run("systemctl", setPropertyArgs(user, band));
  if (configured.code !== 0) {
    throw new Error(`Cannot set ${slice} browser bind policy: ${configured.output.slice(0, 200)}`);
  }
}

async function applyBindPolicyAsync(user: AgentUser, opts: BindPolicyOptions, runAsync: RunCommandAsync) {
  const band = browserBand(opts.uidRange);
  const slice = agentSlice(user.uid);
  if (!opts.skipStart) {
    const started = await runAsync("systemctl", ["start", slice]);
    if (started.code !== 0) {
      throw new Error(`Cannot start ${slice} for browser bind policy: ${started.output.slice(0, 200)}`);
    }
    opts.refresh?.();
  }
  const configured = await runAsync("systemctl", setPropertyArgs(user, band));
  if (configured.code !== 0) {
    throw new Error(`Cannot set ${slice} browser bind policy: ${configured.output.slice(0, 200)}`);
  }
}

/**
 * Must run as root before this agent's worker can start or restart: the bind policy on its slice, then a probe in
 * it (`bind-check`, launched as every agent process is) that proves on this kernel what the agent may bind and
 * reach, and that its /tmp is its own. `PolicyNotInForce` when the kernel still enforces another policy there.
 */
export function ensureBrowserBindPolicy(user: AgentUser, runner: string[], opts: BindPolicyOptions) {
  const batch = activeBatch.get(opts);
  const hostChecked = opts.hostChecked || batch?.hostChecked;
  const skipApply = opts.skipApply || batch?.skipApply;
  const band = hostChecked ? browserBand(opts.uidRange) : checkHostPrerequisites(opts);
  const run = opts.run ?? runBounded;
  const slice = agentSlice(user.uid);
  if (!skipApply) applyBindPolicy(user, opts);
  // Pick currently unused ports. EADDRINUSE is not proof of
  // enforcement, and the child only succeeds for EPERM/EACCES on IPv4+6.
  const network = networkPrefix(user);
  const socketsInNetwork = () =>
    network.length
      ? run(network[0] as string, [...network.slice(1), "/usr/bin/ss", "-Htln", "-e"])
      : run("ss", ["-Htln", "-e"]);
  const sockets = socketsInNetwork();
  if (sockets.code !== 0) throw new Error(`Cannot inspect browser bind test ports: ${sockets.output.slice(0, 200)}`);
  const ports = selectProbePorts(sockets.output, user, band);
  // As every agent process starts: its slice, its private temporary folders, its user.
  const [launch = "", ...prefix] = systemLauncher(user, true).prefix;
  const decoys = (opts.decoys ?? rootDecoys)();
  let verified: ReturnType<RunCommand>;
  try {
    verified = run(launch, [
      ...prefix,
      ...runner,
      "bind-check",
      ...bindCheckArgs({
        forbidden: [ports.first, ports.last],
        allowed: [ports.allowedCdp, ports.allowedStream, ports.below, ports.above],
        band,
        decoys: decoys.ports,
      }),
    ]);
  } finally {
    decoys.close();
  }
  checkProbeResult(user, slice, verified, opts);
  const finalSockets = socketsInNetwork();
  if (finalSockets.code !== 0)
    throw new Error(`Cannot recheck browser listener owners: ${finalSockets.output.slice(0, 200)}`);
  const finalWrongOwner = conflictingBrowserPorts(finalSockets.output, [user.uid, user.uid]);
  if (finalWrongOwner.length) {
    throw new Error(`Agent ${user.uid}'s browser ports have the wrong listener owner: ${finalWrongOwner.join(", ")}`);
  }
}

/** Async version of `ensureBrowserBindPolicy` for concurrent startup in `prepareAgentsAsync`. */
export async function ensureBrowserBindPolicyAsync(user: AgentUser, runner: string[], opts: BindPolicyOptions) {
  const batch = activeBatch.get(opts);
  const hostChecked = opts.hostChecked || batch?.hostChecked;
  const skipApply = opts.skipApply || batch?.skipApply;
  const reserved = opts.reservedPorts ?? batch?.reservedPorts;
  const runAsync: RunCommandAsync =
    opts.runAsync ??
    (opts.run ? (file, args) => Promise.resolve((opts.run as RunCommand)(file, args)) : runBoundedAsync);
  const band = hostChecked ? browserBand(opts.uidRange) : await checkHostPrerequisitesAsync(opts, runAsync);
  const slice = agentSlice(user.uid);
  if (!skipApply) await applyBindPolicyAsync(user, opts, runAsync);
  const network = networkPrefix(user);
  const socketsInNetwork = () =>
    network.length
      ? runAsync(network[0] as string, [...network.slice(1), "/usr/bin/ss", "-Htln", "-e"])
      : runAsync("ss", ["-Htln", "-e"]);
  const sockets = await socketsInNetwork();
  if (sockets.code !== 0) throw new Error(`Cannot inspect browser bind test ports: ${sockets.output.slice(0, 200)}`);
  const ports = selectProbePorts(sockets.output, user, band, reserved);
  const held: number[] = [];
  if (reserved) {
    for (const p of [ports.allowedCdp, ports.allowedStream, ports.below, ports.above]) {
      if (p > 0) {
        reserved.add(p);
        held.push(p);
      }
    }
  }
  const [launch = "", ...prefix] = systemLauncher(user, true).prefix;
  const decoys = (opts.decoys ?? rootDecoys)();
  let verified: { code: number; output: string };
  try {
    verified = await runAsync(launch, [
      ...prefix,
      ...runner,
      "bind-check",
      ...bindCheckArgs({
        forbidden: [ports.first, ports.last],
        allowed: [ports.allowedCdp, ports.allowedStream, ports.below, ports.above],
        band,
        decoys: decoys.ports,
      }),
    ]);
  } finally {
    decoys.close();
    if (reserved) for (const p of held) reserved.delete(p);
  }
  checkProbeResult(user, slice, verified, opts);
  const finalSockets = await socketsInNetwork();
  if (finalSockets.code !== 0)
    throw new Error(`Cannot recheck browser listener owners: ${finalSockets.output.slice(0, 200)}`);
  const finalWrongOwner = conflictingBrowserPorts(finalSockets.output, [user.uid, user.uid]);
  if (finalWrongOwner.length) {
    throw new Error(`Agent ${user.uid}'s browser ports have the wrong listener owner: ${finalWrongOwner.join(", ")}`);
  }
}

/**
 * At the runner's start, the listed agents: every policy first, then each agent's `prepare` (its
 * `ensureBrowserBindPolicy`). An agent that fails is logged and left out, and the others serve; its processes stay
 * refused, since each of them proves its isolation again before it starts.
 *
 * systemd up to v258 neither re-attaches an active slice's bind programs when its policy changes nor detaches the
 * ones it replaces when it realizes the slice again (fixed upstream after v258): a slice with processes keeps the
 * earlier policy, and copies of it, all enforced. Re-executing systemd closes the copies (on exec) and attaches each
 * slice's program anew from its policy, stopping nothing; a reload keeps the copies. With every policy set first,
 * the agents whose probe found an older one share one re-execution.
 *
 * Setting the policy (`systemctl set-property` on the slice) also applies the rest of the slice's drop-ins to it,
 * which neither a reload nor a re-execution does for a running slice (systemd 257, checked 2026-11-02): so an agent
 * already running gets new limits (`agentLimits`) here, as the runner starts.
 */
export function prepareAgents(
  users: AgentUser[],
  prepare: (user: AgentUser) => void,
  opts: BindPolicyOptions,
  log: (line: string) => void,
) {
  if (users.length === 0) return;
  const failed = (user: AgentUser, err: unknown) =>
    log(`couldn't prepare ${user.user}: ${err instanceof Error ? err.message : String(err)}`);
  const run = opts.run ?? runBounded;
  let hostChecked = false;
  try {
    checkHostPrerequisites(opts);
    hostChecked = true;
  } catch (err) {
    for (const user of users) failed(user, err);
    return;
  }
  // Batch `systemctl start` for all slices in one invocation, falling back per slice if any slice fails to start.
  const slices = users.map((u) => agentSlice(u.uid));
  const batchStarted = run("systemctl", ["start", ...slices]).code === 0;
  if (batchStarted) opts.refresh?.();
  const applied = users.filter((user) => {
    try {
      applyBindPolicy(user, { ...opts, skipStart: batchStarted, refresh: undefined });
      return true;
    } catch (err) {
      failed(user, err);
      return false;
    }
  });
  if (!batchStarted && applied.length > 0) opts.refresh?.();
  activeBatch.set(opts, { skipApply: true, hostChecked });
  try {
    const stale = applied.filter((user) => {
      try {
        prepare(user);
      } catch (err) {
        if (err instanceof PolicyNotInForce) return true;
        failed(user, err);
      }
      return false;
    });
    if (!stale.length) return;
    log(`systemd still enforces an earlier bind policy for ${stale.map((u) => u.user).join(", ")}: re-executing it`);
    const reexec = run("systemctl", ["daemon-reexec"]);
    if (reexec.code !== 0) log(`systemctl daemon-reexec failed: ${reexec.output.slice(0, 200)}`);
    for (const user of stale) {
      try {
        prepare(user);
      } catch (err) {
        failed(user, err);
      }
    }
  } finally {
    activeBatch.delete(opts);
  }
}

async function mapBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, () => worker()));
  return results;
}

/**
 * Async version of `prepareAgents` with bounded concurrency (default 8): batches `systemctl start`, calls
 * `opts.refresh?.()` once after Loop 1, hoists host checks, skips redundant policy re-apply in Loop 2, and
 * verifies agents concurrently with non-overlapping probe ports.
 */
export async function prepareAgentsAsync(
  users: AgentUser[],
  prepare: (user: AgentUser, batchOpts?: BindPolicyOptions) => Promise<void> | void,
  opts: BindPolicyOptions,
  log: (line: string) => void,
  concurrency = PREPARE_CONCURRENCY,
): Promise<void> {
  if (users.length === 0) return;
  const failed = (user: AgentUser, err: unknown) =>
    log(`couldn't prepare ${user.user}: ${err instanceof Error ? err.message : String(err)}`);
  const runAsync: RunCommandAsync =
    opts.runAsync ??
    (opts.run ? (file, args) => Promise.resolve((opts.run as RunCommand)(file, args)) : runBoundedAsync);
  try {
    await checkHostPrerequisitesAsync(opts, runAsync);
  } catch (err) {
    for (const user of users) failed(user, err);
    return;
  }
  const slices = users.map((u) => agentSlice(u.uid));
  const batchStarted = (await runAsync("systemctl", ["start", ...slices])).code === 0;
  if (batchStarted) opts.refresh?.();
  const applyOutcomes = await mapBounded(users, concurrency, async (user) => {
    try {
      await applyBindPolicyAsync(user, { ...opts, skipStart: batchStarted, refresh: undefined }, runAsync);
      return { ok: true as const, user };
    } catch (err) {
      return { ok: false as const, user, err };
    }
  });
  const applied: AgentUser[] = [];
  for (const r of applyOutcomes) {
    if (r.ok) applied.push(r.user);
    else failed(r.user, r.err);
  }
  if (!batchStarted && applied.length > 0) opts.refresh?.();
  const reservedPorts = new Set<number>();
  const batchOpts: BindPolicyOptions = { ...opts, runAsync, skipApply: true, hostChecked: true, reservedPorts };
  activeBatch.set(opts, { skipApply: true, hostChecked: true, reservedPorts });
  try {
    const probeOutcomes = await mapBounded(applied, concurrency, async (user) => {
      try {
        await prepare(user, batchOpts);
        return { status: "ok" as const, user };
      } catch (err) {
        if (err instanceof PolicyNotInForce) return { status: "stale" as const, user };
        return { status: "failed" as const, user, err };
      }
    });
    const stale: AgentUser[] = [];
    for (const r of probeOutcomes) {
      if (r.status === "stale") stale.push(r.user);
      else if (r.status === "failed") failed(r.user, r.err);
    }
    if (!stale.length) return;
    log(`systemd still enforces an earlier bind policy for ${stale.map((u) => u.user).join(", ")}: re-executing it`);
    const reexec = await runAsync("systemctl", ["daemon-reexec"]);
    if (reexec.code !== 0) log(`systemctl daemon-reexec failed: ${reexec.output.slice(0, 200)}`);
    const retryOutcomes = await mapBounded(stale, concurrency, async (user) => {
      try {
        await prepare(user, batchOpts);
        return null;
      } catch (err) {
        return { user, err };
      }
    });
    for (const r of retryOutcomes) {
      if (r) failed(r.user, r.err);
    }
  } finally {
    activeBatch.delete(opts);
  }
}
