import { copyFile, mkdir, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * WhatsApp's files kept on this server's disk once fetched (docs/adr/doug-0034-whatsapp-files.md, addendum
 * 2026-11-21). A player asks for a file in pieces (`Range`), a video in dozens of them: without a copy here every
 * piece would fetch the whole file from WhatsApp again through the gateway. A sent file goes in as it was sent, so it
 * plays here at once. The oldest go first past `maxBytes`; a copy lost (another replica, a restart) is fetched again.
 */
export interface WhatsAppFileCache {
  /** The kept copy of `key`, touched as used; null: none. */
  get(key: string): Promise<{ path: string; size: number } | null>;
  /** Keeps bytes, or a copy of a file on disk, under `key`. */
  put(key: string, from: Uint8Array | { path: string }): Promise<{ path: string; size: number }>;
  /**
   * The copy of `key`, made once by `make` when there is none: concurrent asks for the same key wait on one making
   * (a player's first pieces arrive together).
   */
  through(
    key: string,
    make: () => Promise<Uint8Array | { path: string } | null>,
  ): Promise<{ path: string; size: number } | null>;
}

/** What the copies may take on disk before the oldest go. */
export const WHATSAPP_FILE_CACHE_BYTES = 4 * 1024 * 1024 * 1024;

/** A key as a file name: ids and a short ending only. */
const safe = (key: string) => key.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);

export function createWhatsAppFileCache(options: { dir?: string; maxBytes?: number } = {}): WhatsAppFileCache {
  const dir = options.dir ?? join(tmpdir(), "dougbot-whatsapp-files");
  const maxBytes = options.maxBytes ?? WHATSAPP_FILE_CACHE_BYTES;
  const making = new Map<string, Promise<{ path: string; size: number } | null>>();
  let ready: Promise<unknown> | null = null;
  const ensure = () => {
    ready ??= mkdir(dir, { recursive: true });
    return ready;
  };

  // Lazy in-memory LRU index (`name` -> `{ size, used }`, Map iteration order = oldest first) so `put()` avoids a
  // full-directory `readdir` + `Promise.all(stat)` sweep on every write.
  let entries: Map<string, { size: number; used: number }> | null = null;
  let totalBytes = 0;
  let loading: Promise<void> | null = null;
  let pruning: Promise<void> | null = null;
  let pruneAgain = false;

  const recordEntry = (name: string, size: number, used: number) => {
    if (!entries) return;
    const prev = entries.get(name);
    if (prev) {
      totalBytes -= prev.size;
      entries.delete(name);
    }
    entries.set(name, { size, used });
    totalBytes += size;
  };

  const dropEntry = (name: string) => {
    if (!entries) return;
    const prev = entries.get(name);
    if (!prev) return;
    totalBytes -= prev.size;
    entries.delete(name);
  };

  const loadIndex = async () => {
    if (entries) return;
    if (!loading) {
      loading = (async () => {
        const names = await readdir(dir).catch(() => [] as string[]);
        const files = (
          await Promise.all(
            names
              .filter((name) => !name.endsWith(".part"))
              .map(async (name) => {
                const info = await stat(join(dir, name)).catch(() => null);
                return info ? { name, size: info.size, used: info.mtimeMs } : null;
              }),
          )
        ).filter((f): f is { name: string; size: number; used: number } => f !== null);
        files.sort((a, b) => a.used - b.used);
        const map = new Map<string, { size: number; used: number }>();
        let total = 0;
        for (const file of files) {
          map.set(file.name, { size: file.size, used: file.used });
          total += file.size;
        }
        entries = map;
        totalBytes = total;
      })().finally(() => {
        loading = null;
      });
    }
    await loading;
  };

  /** Removes the least recently used copies until what is kept fits (coalesced under a single active lock). */
  const prune = (): Promise<void> => {
    if (pruning) {
      pruneAgain = true;
      return pruning;
    }
    pruning = (async () => {
      do {
        pruneAgain = false;
        if (!entries) await loadIndex();
        const map = entries;
        if (!map || totalBytes <= maxBytes) break;
        while (totalBytes > maxBytes && map.size > 0) {
          const oldest = map.entries().next().value;
          if (!oldest) break;
          const [name, meta] = oldest;
          map.delete(name);
          totalBytes -= meta.size;
          await rm(join(dir, name), { force: true }).catch(() => undefined);
        }
      } while (pruneAgain && totalBytes > maxBytes);
    })().finally(() => {
      pruning = null;
    });
    return pruning;
  };

  const get: WhatsAppFileCache["get"] = async (key) => {
    await ensure();
    const name = safe(key);
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (!info || info.size === 0) {
      dropEntry(name);
      return null;
    }
    const now = new Date();
    await utimes(path, now, now).catch(() => undefined);
    recordEntry(name, info.size, now.getTime());
    return { path, size: info.size };
  };

  const put: WhatsAppFileCache["put"] = async (key, from) => {
    await ensure();
    const name = safe(key);
    const path = join(dir, name);
    // Written beside it first: a player never reads half a copy.
    const part = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.part`;
    if (from instanceof Uint8Array) await writeFile(part, from);
    else await copyFile(from.path, part);
    await rename(part, path);
    const size = from instanceof Uint8Array ? from.byteLength : (await stat(path)).size;
    if (!entries) await loadIndex();
    recordEntry(name, size, Date.now());
    if (totalBytes > maxBytes) void prune();
    return { path, size };
  };

  return {
    get,
    put,
    async through(key, make) {
      const kept = await get(key);
      if (kept) return kept;
      const going = making.get(key);
      if (going) return going;
      const made = (async () => {
        const from = await make();
        return from ? put(key, from) : null;
      })().finally(() => making.delete(key));
      making.set(key, made);
      return made;
    },
  };
}
