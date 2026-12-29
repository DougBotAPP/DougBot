import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

/** What a process stopped mid-way leaves in the temp folder is gone after this long. */
export const STALE_TEMP_MS = 24 * 60 * 60 * 1000;

/**
 * The temp folder (`TMPDIR`) when it lives inside `FILES_DIR`, as docker-compose.yml sets it: on the files'
 * disk, so a 2 GB upload, a video being cut or WhatsApp's copies of files never take the container's memory, as they did
 * in a tmpfs `/tmp`. A new volume doesn't have the folder yet, so it is made here, before anything writes to it. And a
 * process stopped mid-way (over its memory, a restart) leaves its files behind, which a tmpfs lost on its own: entries
 * older than a day go, except the `dougbot-*` folders that keep their own size (WhatsApp's copies, the page reader's
 * home). A temp folder outside `FILES_DIR` (the system's own, natively) is left alone: other programs share it.
 */
const CLEANUP_CONCURRENCY = 16;
const SPOOL_DIR_RE = /^dougbot-upload-(?:batch-)?[a-zA-Z0-9]{6}$/;
const SPOOL_FILE_RE = /^file(?:-\d+)?$/;

export async function prepareTempDir(
  filesDir: string | undefined,
  options: { dir?: string; now?: number; maxAgeMs?: number } = {},
): Promise<{ dir: string; removed: string[] } | null> {
  if (!filesDir) return null;
  const dir = resolve(options.dir ?? tmpdir());
  const inside = relative(resolve(filesDir), dir);
  if (!inside || inside.startsWith("..") || inside.startsWith(sep)) return null;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const before = (options.now ?? Date.now()) - (options.maxAgeMs ?? STALE_TEMP_MS);
  const entries = await readdir(dir);
  const removed: string[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < entries.length) {
      const name = entries[cursor++];
      if (!name) continue;
      // Upload spools use mkdtemp in this same namespace. Other managed folders keep their own lifetime.
      const spool = SPOOL_DIR_RE.test(name);
      if (name.startsWith("dougbot-") && !spool) continue;
      const info = await lstat(join(dir, name)).catch(() => null);
      if (!info || info.mtimeMs >= before) continue;
      if (spool) {
        if (!info.isDirectory()) continue;
        const files = await readdir(join(dir, name), { withFileTypes: true }).catch(() => null);
        if (!files || files.some((f) => !f.isFile() || !SPOOL_FILE_RE.test(f.name))) continue;
      }
      await rm(join(dir, name), { recursive: true, force: true });
      removed.push(name);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CLEANUP_CONCURRENCY, entries.length) }, worker));
  return { dir, removed };
}
