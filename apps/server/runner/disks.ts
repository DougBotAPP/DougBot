import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { type MachineDisk, parseMachineDisks } from "@dougbot/adapters/machine-protocol";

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

async function mounts(platform: string): Promise<Mount[]> {
  if (platform === "darwin")
    return macMounts((await execFileAsync("/sbin/mount", { encoding: "utf8", timeout: 5000 })).stdout);
  if (platform === "linux") return linuxMounts(await readFile("/proc/self/mounts", "utf8"));
  return platform === "win32" ? windowsDrives() : [];
}

async function sized(m: Mount): Promise<MachineDisk[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), STAT_MS);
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
export async function otherDisks(platform: string = process.platform): Promise<MachineDisk[] | null> {
  try {
    return parseMachineDisks((await Promise.all((await mounts(platform)).map(sized))).flat());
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

  constructor(
    private readonly read: () => Promise<MachineDisk[] | null> = otherDisks,
    private readonly now: () => number = Date.now,
  ) {}

  current(): MachineDisk[] | null {
    if (this.now() - this.readAt >= READ_EVERY_MS) void this.refresh();
    return this.list;
  }

  /** Read now (a request for a folder names a disk plugged in a moment ago). */
  async refresh(): Promise<MachineDisk[] | null> {
    this.reading ??= this.read()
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
