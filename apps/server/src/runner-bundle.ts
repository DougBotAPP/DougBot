import { readFileSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

interface CachedBundleHash {
  mtimeMs: number;
  size: number;
  sha256: string;
}

const MAX_CACHE_ENTRIES = 64;
const hashCache = new Map<string, CachedBundleHash>();

/** Resolved path to the runner bundle inside `webDir`. */
export function runnerBundlePath(webDir: string): string {
  return resolve(webDir, "runner", "agentes-runner.mjs");
}

function rememberHash(file: string, entry: CachedBundleHash): void {
  if (hashCache.has(file)) hashCache.delete(file);
  else if (hashCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = hashCache.keys().next().value;
    if (oldest !== undefined) hashCache.delete(oldest);
  }
  hashCache.set(file, entry);
}

/**
 * The SHA-256 of the runner bundle this server hands out at `/runner/agentes-runner.mjs` (the Dockerfile copies the
 * same bytes to `dougbot-runner.mjs`), read once at boot: the runners it welcomes compare theirs with it
 * (docs/adr/doug-0164-runner-updates-itself.md). Null where there is none (development, tests).
 *
 * Results are cached by resolved path and validated via `mtimeMs` + `size`, so repeated `buildEngine()` calls avoid
 * re-reading and re-hashing unchanged bundles while automatically recomputing when the file changes.
 */
export function runnerBundleSha256(webDir: string): string | null {
  const file = runnerBundlePath(webDir);
  try {
    const st = statSync(file);
    if (!st.isFile()) {
      hashCache.delete(file);
      return null;
    }
    const cached = hashCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.sha256;
    }
    const bytes = readFileSync(file);
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    if (bytes.byteLength === st.size) {
      rememberHash(file, { mtimeMs: st.mtimeMs, size: st.size, sha256 });
    }
    return sha256;
  } catch {
    hashCache.delete(file);
    return null;
  }
}

/**
 * Non-blocking counterpart to `runnerBundleSha256` for cold boot: reads the runner bundle asynchronously via
 * `Bun.file`, hashes with `Bun.CryptoHasher`, and populates the shared `(mtimeMs, size)` cache.
 */
export async function runnerBundleSha256Async(webDir: string): Promise<string | null> {
  const file = runnerBundlePath(webDir);
  try {
    const st = await stat(file);
    if (!st.isFile()) {
      hashCache.delete(file);
      return null;
    }
    const cached = hashCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.sha256;
    }
    const buf = await Bun.file(file).arrayBuffer();
    const sha256 = new Bun.CryptoHasher("sha256").update(buf).digest("hex");
    if (buf.byteLength === st.size) {
      rememberHash(file, { mtimeMs: st.mtimeMs, size: st.size, sha256 });
    }
    return sha256;
  } catch {
    hashCache.delete(file);
    return null;
  }
}
