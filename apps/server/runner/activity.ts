import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { redactCommon } from "@dougbot/adapters/redact";
import type { ActivityEntry, ActivitySaid } from "@dougbot/adapters/runner-control";
import { ROTATE_BYTES, ROTATE_KEEP, RotatingFile } from "./logfile";

/**
 * What agents did on this computer, for the person (ADR 0036 §7):
 * `<home>/activity.jsonl`, one `ActivityEntry` per line, rotated at 5 MB into
 * `activity.1.jsonl` and `activity.2.jsonl` (three files at most). Local
 * only; secrets are masked before anything is written.
 */

export const ACTIVITY_FILE = "activity.jsonl";
export const ACTIVITY_PAGE = 50;
export const ACTIVITY_PAGE_MAX = 200;
const SUMMARY_MAX = 300;
const COMMAND_MAX = 2000;
const PAGE_CHUNK_BYTES = 64 * 1024;

export class ActivityLog {
  private readonly file: RotatingFile;

  constructor(home: string, opts: { maxBytes?: number; keep?: number } = {}) {
    this.file = new RotatingFile(
      path.join(home, ACTIVITY_FILE),
      opts.maxBytes ?? ROTATE_BYTES,
      opts.keep ?? ROTATE_KEEP,
    );
  }

  /** Appends one entry (masked with `redact`, then the common credential shapes). Returns what was written. */
  append(entry: Omit<ActivityEntry, "at"> & { at?: string }, redact?: (text: string) => string): ActivityEntry {
    const clean = (s: string) => redactCommon(redact ? redact(s) : s);
    const out: ActivityEntry = {
      at: entry.at ?? new Date().toISOString(),
      ...(entry.agent ? { agent: { id: entry.agent.id, name: entry.agent.name.slice(0, 100) } } : {}),
      kind: entry.kind,
      summary: clean(entry.summary.replace(/\s+/g, " ").trim()).slice(0, SUMMARY_MAX),
      ...(entry.command ? { command: clean(entry.command).slice(0, COMMAND_MAX) } : {}),
      ...(entry.where ? { where: entry.where.slice(0, 200) } : {}),
      ...(entry.result ? { result: entry.result } : {}),
      ...(entry.said
        ? {
            said: Object.fromEntries(
              Object.entries(entry.said).map(([k, v]) => [k, clean(v).slice(0, SUMMARY_MAX)]),
            ) as ActivitySaid,
          }
        : {}),
    };
    try {
      this.file.append(`${JSON.stringify(out)}\n`);
    } catch {
      // a full disk never stops the work; the entry still goes to the app
    }
    return out;
  }

  /**
   * Newest first. `before`: an `at` from the previous page (entries strictly
   * older come back); `agentId`: only that agent's. `more`: older ones exist.
   */
  page(opts: { before?: string; limit?: number; agentId?: string } = {}): { entries: ActivityEntry[]; more: boolean } {
    const limit = Math.max(1, Math.min(ACTIVITY_PAGE_MAX, Math.floor(opts.limit ?? ACTIVITY_PAGE) || ACTIVITY_PAGE));
    const before = opts.before ? Date.parse(opts.before) : Number.NaN;
    const entries: ActivityEntry[] = [];
    const pushLine = (line: string): boolean => {
      if (!line) return false;
      let e: ActivityEntry;
      try {
        e = JSON.parse(line) as ActivityEntry;
      } catch {
        return false;
      }
      if (typeof e?.at !== "string") return false;
      if (!Number.isNaN(before) && !(Date.parse(e.at) < before)) return false;
      if (opts.agentId && e.agent?.id !== opts.agentId) return false;
      entries.push(e);
      return entries.length > limit;
    };

    const chunkBuf = Buffer.allocUnsafe(PAGE_CHUNK_BYTES);
    for (const f of this.file.files()) {
      let fd: number;
      try {
        fd = openSync(f, "r");
      } catch {
        continue;
      }
      try {
        let pos = fstatSync(fd).size;
        if (pos <= 0) continue;
        let carry: Buffer = Buffer.alloc(0);
        while (pos > 0) {
          const want = Math.min(PAGE_CHUNK_BYTES, pos);
          pos -= want;
          let filled = 0;
          while (filled < want) {
            const n = readSync(fd, chunkBuf, filled, want - filled, pos + filled);
            if (n <= 0) break;
            filled += n;
          }
          const slice = chunkBuf.subarray(0, filled);
          const buf = carry.length > 0 ? Buffer.concat([slice, carry]) : slice;
          let end = buf.length;
          for (;;) {
            const nl = end > 0 ? buf.lastIndexOf(0x0a, end - 1) : -1;
            if (nl === -1) break;
            if (nl + 1 < end) {
              if (pushLine(buf.toString("utf8", nl + 1, end))) {
                return { entries: entries.slice(0, limit), more: true };
              }
            }
            end = nl;
          }
          if (pos > 0) {
            carry = end > 0 ? Buffer.from(buf.subarray(0, end)) : Buffer.alloc(0);
          } else if (end > 0) {
            if (pushLine(buf.toString("utf8", 0, end))) {
              return { entries: entries.slice(0, limit), more: true };
            }
          }
        }
      } catch {
        // Skip unreadable or concurrently rotated file.
      } finally {
        closeSync(fd);
      }
    }
    return { entries, more: false };
  }
}
