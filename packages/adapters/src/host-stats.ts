/**
 * How big this computer is and how busy it gets, for the usage report: the server samples its own host,
 * and the runner its computer (protocol 22) and its agents' browsers' traffic (protocol 23). Node's `os`
 * and `fs` only, so the runner bundle can use it.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import os from "node:os";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { type BrowserTraffic, LOAD_SAMPLE_MS, type MachineLoad, type MachineSize } from "./machine-protocol";

const GIB = 2 ** 30;
const DAY_MS = 24 * 3600_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const halfGb = (bytes: number) => Math.round((bytes / GIB) * 2) / 2;
const round1 = (n: number) => Math.round(n * 10) / 10;
/** The hours `n` samples cover, at most a day. */
const hoursOf = (n: number) => Math.min(24, round1((n * LOAD_SAMPLE_MS) / 3600_000));
const execFileAsync = promisify(execFile);

/**
 * The whole machine's logical CPUs. `availableParallelism()` follows a container's CPU limit, but the
 * load average and the memory figures are the whole machine's, so loads are measured against this.
 */
const machineCpus = () => os.cpus().length || os.availableParallelism();

/**
 * The machine's logical CPUs, memory (to 0.5 GB) and the disk holding `dir` (to 1 GB), with `limit`
 * when this process may use less of them (a container's CPU or memory limit).
 */
export function machineSize(dir: string): MachineSize {
  let diskGb = 0;
  try {
    const fs = statfsSync(dir);
    diskGb = Math.round((fs.blocks * fs.bsize) / GIB);
  } catch {
    // a folder that went away: size unknown, the rest still says something
  }
  const cpus = machineCpus();
  const memory = os.totalmem();
  const size: MachineSize = { cpus, memoryGb: halfGb(memory), diskGb };
  const limitCpus = Math.min(cpus, os.availableParallelism());
  // 0 (Node with no limit) or more than the machine has (an unlimited cgroup): no limit.
  const limitMemory = Math.min(memory, process.constrainedMemory?.() || memory);
  if (limitCpus < cpus || limitMemory < memory) size.limit = { cpus: limitCpus, memoryGb: halfGb(limitMemory) };
  return size;
}

/** A container's own cgroup (v2), as it sees it. Outside one, the root's, which has neither file. */
const CGROUP = "/sys/fs/cgroup";

/**
 * The CPUs this process may use: the ones it can run on, and no more than its container's quota (`cpus` in Compose),
 * which the runtime doesn't always count. At least 1.
 */
export function cpuBudget(dir = CGROUP, available = os.availableParallelism()): number {
  try {
    const [quota, period] = readFileSync(`${dir}/cpu.max`, "utf8").trim().split(" ").map(Number);
    if (quota && period) return Math.max(1, Math.min(available, Math.ceil(quota / period)));
  } catch {
    // No such cgroup: no quota.
  }
  return Math.max(1, available);
}

const VM_PAGE_RE = /page size of (\d+) bytes/;
const VM_FREE_RE = /^Pages free:\s+(\d+)/m;
const VM_INACTIVE_RE = /^Pages inactive:\s+(\d+)/m;
const VM_SPECULATIVE_RE = /^Pages speculative:\s+(\d+)/m;
const CGROUP_COUNTER_RE = /^(\w+) (\d+)$/gm;

/** Reads one integer counter line (`<key> <digits>`) from a cgroup stat file without parsing every key. */
function cgroupCounterValue(file: string, key: string): number | null {
  try {
    const text = readFileSync(file, "utf8");
    const prefix = `${key} `;
    let pos = 0;
    while (pos <= text.length) {
      if (text.startsWith(prefix, pos)) {
        let i = pos + prefix.length;
        const start = i;
        while (i < text.length) {
          const c = text.charCodeAt(i);
          if (c >= 48 && c <= 57) i++;
          else break;
        }
        if (i > start && (i === text.length || text.charCodeAt(i) === 10)) {
          return Number(text.slice(start, i));
        }
      }
      const nl = text.indexOf("\n", pos);
      if (nl === -1) break;
      pos = nl + 1;
    }
  } catch {
    // No such cgroup file.
  }
  return null;
}

/**
 * The memory this process's container holds, its child processes' (a browser, ffmpeg) included, less the file cache the
 * kernel hands back first: what its limit is measured against before it kills. Null outside a container with one.
 */
export function cgroupMemoryHeld(dir = CGROUP): number | null {
  try {
    const held = Number(readFileSync(`${dir}/memory.current`, "utf8"));
    if (!Number.isFinite(held) || held <= 0) return null;
    const cache = cgroupCounterValue(`${dir}/memory.stat`, "inactive_file") ?? 0;
    return Math.max(0, held - cache);
  } catch {
    return null;
  }
}

/**
 * The disk holding `dir`, in bytes: its size and what this process may still write there. A folder not made yet is
 * read through the nearest one that is, where it will be made. Null when nothing on the path can be read. Never
 * blocks the event loop, so a network share that stalls (a Windows `\\server\share`, NFS) holds up only its caller.
 */
export async function diskSpace(dir: string): Promise<{ sizeBytes: number; freeBytes: number } | null> {
  for (let path = resolve(dir); ; path = dirname(path)) {
    try {
      const fs = await statfs(path);
      return { sizeBytes: fs.blocks * fs.bsize, freeBytes: fs.bavail * fs.bsize };
    } catch {
      if (dirname(path) === path) return null;
    }
  }
}

/** Docker, Podman or Kubernetes: the host is shared with whatever else runs there. */
export const inContainer = () =>
  existsSync("/.dockerenv") || existsSync("/run/.containerenv") || process.env.KUBERNETES_SERVICE_HOST !== undefined;

/** `MemAvailable` from `/proc/meminfo`, in bytes. */
export function memAvailable(meminfo: string): number | null {
  return meminfoBytes(meminfo, "MemAvailable");
}

/** A line of `/proc/meminfo` (`MemAvailable`, `SwapTotal`…), in bytes; null when it isn't there. */
export function meminfoBytes(meminfo: string, key: string): number | null {
  const prefix = `${key}:`;
  let pos = 0;
  while (pos <= meminfo.length) {
    if (meminfo.startsWith(prefix, pos)) {
      let i = pos + prefix.length;
      const wsStart = i;
      while (i < meminfo.length && (meminfo.charCodeAt(i) === 32 || meminfo.charCodeAt(i) === 9)) i++;
      if (i > wsStart) {
        const start = i;
        while (i < meminfo.length) {
          const c = meminfo.charCodeAt(i);
          if (c >= 48 && c <= 57) i++;
          else break;
        }
        if (i > start && meminfo.startsWith(" kB", i)) return Number(meminfo.slice(start, i)) * 1024;
      }
    }
    const nl = meminfo.indexOf("\n", pos);
    if (nl === -1) break;
    pos = nl + 1;
  }
  return null;
}

/** What macOS hands out without swapping, from `vm_stat`: free, inactive and speculative pages, in bytes. */
export function vmStatAvailable(vmStat: string): number | null {
  const page = Number(VM_PAGE_RE.exec(vmStat)?.[1]);
  const free = Number(VM_FREE_RE.exec(vmStat)?.[1] ?? Number.NaN);
  const inactive = Number(VM_INACTIVE_RE.exec(vmStat)?.[1] ?? Number.NaN);
  const speculative = Number(VM_SPECULATIVE_RE.exec(vmStat)?.[1] ?? Number.NaN);
  const n = (free + inactive + speculative) * page;
  return Number.isFinite(n) ? n : null;
}

/** The share of the machine's memory in use now. `os.freemem()` counts the cache the system would hand back as used. */
async function memoryInUse(): Promise<number> {
  const total = os.totalmem();
  let available: number | null = null;
  try {
    if (process.platform === "linux") available = memAvailable(readFileSync("/proc/meminfo", "utf8"));
    else if (process.platform === "darwin") {
      available = vmStatAvailable((await execFileAsync("vm_stat", { encoding: "utf8", timeout: 5000 })).stdout);
    }
  } catch {
    // fall back to what the runtime says
  }
  return Math.min(1, Math.max(0, 1 - (available ?? os.freemem()) / total));
}

/** A cgroup's counters (`memory.events`: `name value` lines), or null where there is no such cgroup. */
export function cgroupCounters(file: string): Record<string, number> | null {
  try {
    const out: Record<string, number> = {};
    for (const m of readFileSync(file, "utf8").matchAll(CGROUP_COUNTER_RE)) {
      if (m[1] !== undefined) out[m[1]] = Number(m[2]);
    }
    return out;
  } catch {
    return null;
  }
}

export interface LoadSample {
  /** Epoch milliseconds. */
  at: number;
  load: number;
  memory: number;
  /** How many processes the kernel had stopped for memory in the agents' slices so far, where there are any. */
  oomKills?: number;
}

/** One sample: the 5-minute load average per logical CPU of the machine and the share of memory in use. Null on Windows. */
export async function sampleLoad(): Promise<Omit<LoadSample, "at"> | null> {
  if (process.platform === "win32") return null;
  const [, fiveMinutes = 0] = os.loadavg();
  return { load: fiveMinutes / machineCpus(), memory: await memoryInUse() };
}

type DiskFigures = Pick<MachineLoad, "diskFreeGb" | "diskUse" | "sharedGb">;

/** `diskSpace`'s bytes as `pong.load` carries them: free GB (one decimal) and the share in use. */
export const diskFigures = (d: { sizeBytes: number; freeBytes: number } | null): DiskFigures =>
  d && d.sizeBytes > 0
    ? {
        diskFreeGb: round1(d.freeBytes / GIB),
        diskUse: round2(Math.min(1, Math.max(0, 1 - d.freeBytes / d.sizeBytes))),
      }
    : {};

/**
 * The last day of samples, summarized; `summary()` is the same object until the next sample. A new
 * process starts from the `samples` the last one kept, so a restart keeps the day.
 */
export class LoadWindow {
  private last: MachineLoad | null = null;

  constructor(private kept: readonly LoadSample[] = []) {}

  get samples(): readonly LoadSample[] {
    return this.kept;
  }

  /** `disk`: the disk's latest figures (ADR 0115), carried as they are, never averaged. */
  add(sample: Omit<LoadSample, "at"> | null, at = Date.now(), disk: DiskFigures = {}) {
    if (!sample) return;
    const cutoff = at - DAY_MS;
    const next: LoadSample[] = [];
    let loadSum = 0;
    let loadPeak = Number.NEGATIVE_INFINITY;
    let memSum = 0;
    let memPeak = Number.NEGATIVE_INFINITY;
    let oomTotal = 0;
    let oomPrev: number | undefined;
    const trackOom = sample.oomKills !== undefined;
    for (let i = 0; i < this.kept.length; i++) {
      const s = this.kept[i];
      if (!s || s.at <= cutoff) continue;
      next.push(s);
      loadSum += s.load;
      if (s.load > loadPeak) loadPeak = s.load;
      memSum += s.memory;
      if (s.memory > memPeak) memPeak = s.memory;
      if (trackOom && s.oomKills !== undefined) {
        if (oomPrev !== undefined) oomTotal += s.oomKills >= oomPrev ? s.oomKills - oomPrev : s.oomKills;
        oomPrev = s.oomKills;
      }
    }
    const added: LoadSample = { at, ...sample };
    next.push(added);
    loadSum += added.load;
    if (added.load > loadPeak) loadPeak = added.load;
    memSum += added.memory;
    if (added.memory > memPeak) memPeak = added.memory;
    if (trackOom && added.oomKills !== undefined) {
      if (oomPrev !== undefined) oomTotal += added.oomKills >= oomPrev ? added.oomKills - oomPrev : added.oomKills;
    }
    this.kept = next;
    const n = next.length;
    this.last = {
      loadAvg: round2(loadSum / n),
      loadPeak: round2(loadPeak),
      memoryAvg: round2(memSum / n),
      memoryPeak: round2(memPeak),
      hours: hoursOf(n),
      ...(trackOom ? { oomKills: oomTotal } : {}),
      ...disk,
    };
  }

  summary(): MachineLoad | null {
    return this.last;
  }
}

/**
 * Several computers' days as one, for the usage report: their averages averaged and the highest peaks; null
 * when none said. A computer's OOM kills stay out of it, as for one computer alone.
 */
export function combineLoads(loads: readonly (MachineLoad | null)[]): MachineLoad | null {
  const known = loads.filter((l): l is MachineLoad => l !== null);
  if (known.length === 0) return null;
  const mean = (pick: (l: MachineLoad) => number) => known.reduce((sum, l) => sum + pick(l), 0) / known.length;
  const peak = (pick: (l: MachineLoad) => number) => known.reduce((max, l) => Math.max(max, pick(l)), 0);
  return {
    loadAvg: round2(mean((l) => l.loadAvg)),
    loadPeak: round2(peak((l) => l.loadPeak)),
    memoryAvg: round2(mean((l) => l.memoryAvg)),
    memoryPeak: round2(peak((l) => l.memoryPeak)),
    hours: round1(mean((l) => l.hours)),
  };
}

/**
 * The last day of what the agents' browsers sent and received, a sample every `LOAD_SAMPLE_MS` (an
 * empty one too, so `hours` says how long it was counted); `summary()` is the same object until the
 * next sample.
 */
export class TrafficWindow {
  private kept: { at: number; up: number; down: number }[] = [];
  private last: BrowserTraffic | null = null;

  add(bytes: { up: number; down: number }, at = Date.now()) {
    const cutoff = at - DAY_MS;
    const next: { at: number; up: number; down: number }[] = [];
    let up = 0;
    let down = 0;
    for (let i = 0; i < this.kept.length; i++) {
      const s = this.kept[i];
      if (!s || s.at <= cutoff) continue;
      next.push(s);
      up += s.up;
      down += s.down;
    }
    next.push({ at, up: bytes.up, down: bytes.down });
    up += bytes.up;
    down += bytes.down;
    this.kept = next;
    this.last = { up, down, hours: hoursOf(next.length) };
  }

  summary(): BrowserTraffic | null {
    return this.last;
  }
}

/** Computers' browser traffic as the usage report has it: MB (10^6 bytes), the hours counted, how many said. */
export interface CombinedTraffic {
  upMb: number;
  downMb: number;
  hours: number;
  computers: number;
}

/** Several computers' browser traffic as one: the bytes summed, their hours averaged; null when none said. */
export function combineTraffic(traffic: readonly (BrowserTraffic | null)[]): CombinedTraffic | null {
  const known = traffic.filter((t): t is BrowserTraffic => t !== null);
  if (known.length === 0) return null;
  const sum = (pick: (t: BrowserTraffic) => number) => known.reduce((n, t) => n + pick(t), 0);
  return {
    upMb: Math.round(sum((t) => t.up) / 1e6),
    downMb: Math.round(sum((t) => t.down) / 1e6),
    hours: round1(sum((t) => t.hours) / known.length),
    computers: known.length,
  };
}
