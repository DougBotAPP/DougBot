import { readdir, readFile, statfs } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { type MachineDisk, parseMachineDisks } from "@dougbot/adapters/machine-protocol";
import { execFile } from "./spawn";

/**
 * The disks of a person's computer besides the one its system is on (docs/adr/doug-0219-the-computers-other-disks.md):
 * external drives, partitions and network folders, as the paths an agent would ask for. Read from the system's own
 * list of mounts and `statfs`, never by opening a folder: looking inside one is what macOS asks the person about.
 */

/** Decimal, as the Finder and the box the disk came in say it. */
const GB = 1e9;
/** A network folder whose server is gone answers never: it is left out instead of holding up the others. */
const STAT_MS = 2000;
const execFileAsync = promisify(execFile);

interface Mount {
  path: string;
  readOnly: boolean;
}

/**
 * `mount` on macOS: `/dev/disk5s1 on /Volumes/HD 2 (apfs, local, nodev, journaled)`. Only what Finder shows (no
 * `nobrowse`) directly under /Volumes, and no installer image: those are Apple's own formats mounted read-only, while a
 * person's Windows drive (NTFS) is read-only on a Mac and stays.
 */
export function macMounts(text: string): Mount[] {
  return text.split("\n").flatMap((line) => {
    const m = /^.*? on (\/Volumes\/[^/]+) \(([^()]*)\)$/.exec(line);
    if (!m) return [];
    const [type = "", ...flags] = (m[2] as string).split(",").map((f) => f.trim());
    const readOnly = flags.includes("read-only");
    if (flags.includes("nobrowse") || (readOnly && /^(apfs|hfs)$/.test(type))) return [];
    return [{ path: m[1] as string, readOnly }];
  });
}

/** `/proc/self/mounts` on Linux, whose paths write a space as `\040`: what is mounted where people's disks are. */
export function linuxMounts(text: string): Mount[] {
  return text.split("\n").flatMap((line) => {
    const [, at = "", type = "", flags = ""] = line.split(" ");
    const where = at.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(Number.parseInt(o, 8)));
    if (!/^\/(mnt|media|run\/media)\//.test(where) || /^(tmpfs|overlay|squashfs|autofs|fuse\.portal)$/.test(type))
      return [];
    return [{ path: where, readOnly: flags.split(",").includes("ro") }];
  });
}

/** Windows' drives but the system's: which letters are there is what `statfs` answers. */
function windowsDrives(): Mount[] {
  const system = (process.env.SystemDrive || "C:")[0]?.toUpperCase();
  return [..."CDEFGHIJKLMNOPQRSTUVWXYZ"].filter((l) => l !== system).map((l) => ({ path: `${l}:\\`, readOnly: false }));
}

const MAC_MOUNTS_MAX_AGE_MS = 5 * 60_000;
let cachedMacKey: string | null = null;
let cachedMacMounts: Mount[] | null = null;
let cachedMacAt = Number.NEGATIVE_INFINITY;

async function readMacMounts(now: number): Promise<Mount[]> {
  let key: string | null = null;
  try {
    key = (await readdir("/Volumes")).sort().join("\0");
    if (cachedMacMounts !== null && key === cachedMacKey && now - cachedMacAt < MAC_MOUNTS_MAX_AGE_MS) {
      return cachedMacMounts;
    }
  } catch {
    // Fall through to `/sbin/mount` when `/Volumes` can't be listed.
  }
  const parsed = macMounts((await execFileAsync("/sbin/mount", { encoding: "utf8", timeout: 5000 })).stdout);
  if (key !== null) {
    cachedMacKey = key;
    cachedMacMounts = parsed;
    cachedMacAt = now;
  }
  return parsed;
}

const WIN_ABSENT_BASE_MS = 60_000;
const WIN_ABSENT_MAX_MS = 5 * 60_000;
const winAbsent = new Map<string, { misses: number; nextAt: number }>();

async function mounts(platform: string, now: number): Promise<Mount[]> {
  if (platform === "darwin") return readMacMounts(now);
  if (platform === "linux") return linuxMounts(await readFile("/proc/self/mounts", "utf8"));
  return platform === "win32" ? windowsDrives() : [];
}

async function sized(m: Mount): Promise<MachineDisk[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), STAT_MS);
    timer.unref?.();
  });
  const fs = await Promise.race([statfs(m.path).catch(() => null), late]).finally(() => clearTimeout(timer));
  if (!fs) return [];
  const gb = (blocks: number) => Math.round((blocks * fs.bsize) / GB);
  return [
    {
      name: path.basename(m.path) || m.path.replace(/\\$/, ""),
      path: m.path,
      sizeGb: gb(fs.blocks),
      freeGb: gb(fs.bavail),
      ...(m.readOnly ? { readOnly: true as const } : {}),
    },
  ];
}

/** The other disks mounted now; null when the system's list can't be read. */
export async function otherDisks(
  platform: string = process.platform,
  opts: { forceAll?: boolean; now?: number } = {},
): Promise<MachineDisk[] | null> {
  try {
    const now = opts.now ?? Date.now();
    const all = await mounts(platform, now);
    if (platform === "win32") {
      const toProbe = opts.forceAll ? all : all.filter((m) => (winAbsent.get(m.path)?.nextAt ?? 0) <= now);
      const probed = await Promise.all(
        toProbe.map(async (m) => {
          const found = await sized(m);
          if (found.length > 0) winAbsent.delete(m.path);
          else {
            const misses = (winAbsent.get(m.path)?.misses ?? 0) + 1;
            const backoff = Math.min(WIN_ABSENT_BASE_MS * 2 ** (misses - 1), WIN_ABSENT_MAX_MS);
            winAbsent.set(m.path, { misses, nextAt: now + backoff });
          }
          return found;
        }),
      );
      return parseMachineDisks(probed.flat());
    }
    return parseMachineDisks((await Promise.all(all.map(sized))).flat());
  } catch {
    return null;
  }
}

/** How old a list may be before it is read again, on the server's pings. */
const READ_EVERY_MS = 30_000;

/** Whether two lists say the same to an agent: the same disks, and free space within a twentieth of each. */
const same = (a: MachineDisk[], b: MachineDisk[]) =>
  a.length === b.length &&
  a.every((d, i) => {
    const e = b[i] as MachineDisk;
    return (
      d.path === e.path &&
      d.sizeGb === e.sizeGb &&
      d.readOnly === e.readOnly &&
      Math.abs(d.freeGb - e.freeGb) <= Math.max(1, d.sizeGb / 20)
    );
  });

/**
 * The list kept for `hello` and the pongs. `current()` never waits: it answers the last list and reads again when that
 * one is old; the list is a new object only when it says something new, so a pong carries it once.
 */
export class DiskWatch {
  private list: MachineDisk[] | null = null;
  private readAt = Number.NEGATIVE_INFINITY;
  private reading: Promise<void> | null = null;

  private readonly readFn: (forceAll: boolean) => Promise<MachineDisk[] | null>;

  constructor(
    read?: () => Promise<MachineDisk[] | null>,
    private readonly now: () => number = Date.now,
  ) {
    this.readFn = read ? () => read() : (forceAll) => otherDisks(process.platform, { forceAll, now: this.now() });
  }

  current(): MachineDisk[] | null {
    if (this.now() - this.readAt >= READ_EVERY_MS) void this.refresh(false);
    return this.list;
  }

  /** Read now (a request for a folder names a disk plugged in a moment ago). */
  async refresh(forceAll = true): Promise<MachineDisk[] | null> {
    this.reading ??= this.readFn(forceAll)
      .then((next) => {
        if (next && !(this.list && same(this.list, next))) this.list = next;
      })
      .catch(() => undefined)
      .finally(() => {
        this.readAt = this.now();
        this.reading = null;
      });
    await this.reading;
    return this.list;
  }
}
