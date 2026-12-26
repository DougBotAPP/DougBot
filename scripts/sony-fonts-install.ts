/**
 * Installs SONY's curated Open Font License (OFL-1.1) typography pack with SHA-256 verification, optional local archive
 * extraction (`--from-zip`), and Fontconfig cache refresh so video motion engines never fall back to cliché OS fonts.
 *
 * Usage:
 *   bun run sony-fonts:install [--dir <targetDir>] [--from-zip <zipPath>] [--no-fc-cache] [--verify-only]
 */
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  isValidFontBinary,
  SONY_FONT_PACK,
  SONY_FONT_ZIP_EXTRAS,
  type SonyFontRole,
} from "../packages/engine/src/sony-fonts";

const SYSTEM_FONT_DIR = "/usr/local/share/fonts/sony";

function defaultFontDir(): string {
  try {
    if (existsSync("/usr/local/share/fonts")) {
      accessSync("/usr/local/share/fonts", constants.W_OK);
      return SYSTEM_FONT_DIR;
    }
  } catch {
    // Non-root user: install in XDG user font directory.
  }
  return join(homedir(), ".local/share/fonts/sony");
}

function parseArgs(argv: string[]) {
  let dir = "";
  let fromZip = "";
  let noFcCache = false;
  let verifyOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--dir") dir = argv[++i] ?? "";
    else if (a.startsWith("--dir=")) dir = a.slice("--dir=".length);
    else if (a === "--from-zip") fromZip = argv[++i] ?? "";
    else if (a.startsWith("--from-zip=")) fromZip = a.slice("--from-zip=".length);
    else if (a === "--no-fc-cache") noFcCache = true;
    else if (a === "--verify-only") verifyOnly = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return {
    dir: resolve(dir || defaultFontDir()),
    fromZip: fromZip ? resolve(fromZip) : "",
    noFcCache,
    verifyOnly,
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fetchWithRetry(url: string, attempts = 3): Promise<Uint8Array> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "sony-fonts-install/1.0" } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      await Bun.sleep(400 * (i + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function loadZipReader(zipPath: string) {
  const { inflateZipEntry, listZip } = await import("../packages/engine/src/zip");
  const raw = new Uint8Array(readFileSync(zipPath));
  const byPath = new Map(listZip(raw).map((entry) => [entry.path, entry]));
  return (memberPath: string): Uint8Array | null => {
    const entry = byPath.get(memberPath);
    if (!entry) return null;
    const inflated = inflateZipEntry(raw, entry);
    if (!isValidFontBinary(inflated)) {
      console.warn(`skipping invalid font stub in zip: ${memberPath}`);
      return null;
    }
    return inflated;
  };
}

async function ensureFontFile(
  targetPath: string,
  expectedSha: string,
  url: string | undefined,
  zipBytes: () => Uint8Array | null,
  verifyOnly: boolean,
): Promise<"cached" | "zip" | "downloaded"> {
  if (existsSync(targetPath)) {
    const existing = new Uint8Array(readFileSync(targetPath));
    if (isValidFontBinary(existing) && sha256Hex(existing) === expectedSha) return "cached";
    if (verifyOnly) throw new Error(`Checksum or binary mismatch at ${targetPath}`);
  } else if (verifyOnly) {
    throw new Error(`Missing font file at ${targetPath}`);
  }

  let bytes: Uint8Array | null = zipBytes();
  let source: "zip" | "downloaded" = "zip";
  if (bytes) {
    const gotSha = sha256Hex(bytes);
    if (gotSha !== expectedSha) {
      console.warn(`zip hash mismatch for ${targetPath} (${gotSha} !== ${expectedSha}); falling back to upstream`);
      bytes = null;
    }
  }
  if (!bytes) {
    if (!url) throw new Error(`No source URL for ${targetPath}`);
    bytes = await fetchWithRetry(url);
    source = "downloaded";
  }
  if (!isValidFontBinary(bytes)) {
    throw new Error(`Refusing invalid font binary for ${targetPath} (not a valid TTF/OTF/TTC)`);
  }
  const actualSha = sha256Hex(bytes);
  if (actualSha !== expectedSha) {
    throw new Error(`SHA-256 mismatch for ${targetPath}: expected ${expectedSha}, got ${actualSha}`);
  }
  writeFileSync(targetPath, bytes);
  return source;
}

const CONCURRENCY = 12;

export async function runPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await fn(items[i] as T);
      }
    }),
  );
  return results;
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.verifyOnly) mkdirSync(opts.dir, { recursive: true });
  const readZipMember = opts.fromZip ? await loadZipReader(opts.fromZip) : () => null;

  let cached = 0;
  let fromZip = 0;
  let downloaded = 0;
  const catalogEntries: Array<{
    family: string;
    role: SonyFontRole;
    styleHint: string;
    license: "OFL-1.1";
    files: string[];
  }> = [];

  const packJobs = SONY_FONT_PACK.flatMap((entry) => entry.files);
  const packResults = await runPool(packJobs, CONCURRENCY, (file) =>
    ensureFontFile(
      join(opts.dir, file.filename),
      file.sha256,
      file.url,
      () => (file.zipPath ? readZipMember(file.zipPath) : null),
      opts.verifyOnly,
    ),
  );
  for (const res of packResults) {
    if (res === "cached") cached++;
    else if (res === "zip") fromZip++;
    else downloaded++;
  }
  for (const entry of SONY_FONT_PACK) {
    catalogEntries.push({
      family: entry.family,
      role: entry.role,
      styleHint: entry.styleHint,
      license: entry.license,
      files: entry.files.map((file) => file.filename),
    });
  }

  if (opts.fromZip) {
    const extraResults = await runPool(SONY_FONT_ZIP_EXTRAS, CONCURRENCY, (extra) =>
      ensureFontFile(
        join(opts.dir, extra.filename),
        extra.sha256,
        undefined,
        () => readZipMember(extra.zipPath),
        opts.verifyOnly,
      ),
    );
    for (let i = 0; i < SONY_FONT_ZIP_EXTRAS.length; i++) {
      const extra = SONY_FONT_ZIP_EXTRAS[i];
      if (!extra) continue;
      const res = extraResults[i];
      if (res === "cached") cached++;
      else if (res === "zip") fromZip++;
      const existing = catalogEntries.find((c) => c.family === extra.family);
      if (existing) existing.files.push(extra.filename);
      else
        catalogEntries.push({
          family: extra.family,
          role: extra.role,
          styleHint: "Static optical-size Inter Display faces extracted from verified local pack.",
          license: extra.license,
          files: [extra.filename],
        });
    }
  }

  if (!opts.verifyOnly) {
    writeFileSync(
      join(opts.dir, "catalog.json"),
      `${JSON.stringify({ version: 1, dir: opts.dir, families: catalogEntries }, null, 2)}\n`,
    );
  }

  if (!opts.noFcCache && !opts.verifyOnly) {
    const fc = Bun.which("fc-cache");
    if (fc) {
      const run = Bun.spawnSync([fc, "-f", opts.dir]);
      if (run.exitCode !== 0) {
        throw new Error(`fc-cache failed (${run.exitCode}): ${run.stderr.toString()}`);
      }
    }
  }

  console.log(
    JSON.stringify(
      {
        dir: opts.dir,
        families: catalogEntries.length,
        cached,
        fromZip,
        downloaded,
      },
      null,
      2,
    ),
  );
}
