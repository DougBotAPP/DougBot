import { readdir, readFile, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip, zstdCompress } from "node:zlib";
import type { Plugin } from "vite";

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);
const zstd = promisify(zstdCompress);
/** Cold large chunks (locale bundles, docs, deferred CSS) use faster Brotli; hot boot chunks keep higher density. */
const LARGE_ASSET_BYTES = 320 * 1024;
const ZSTD_BUILD_LEVEL = 9;
const BROTLI_HOT_QUALITY = 8;
const BROTLI_COLD_QUALITY = 6;
const GZIP_BUILD_LEVEL = 6;
/** Bound concurrent compression workers so zstd + brotli use available cores without spiking RAM. */
const PRECOMPRESS_CONCURRENCY = Math.min(8, Math.max(4, availableParallelism()));

/** Text the server may send compressed. Source maps stay as they are: only developer tools ask for them. */
export const COMPRESSED = /\.(?:js|mjs|css|html|svg|json|txt|xml|webmanifest)$/;
/** Under this a compressed copy saves less than its headers cost. */
export const MIN_BYTES = 1024;

export async function compressFile(file: string) {
  const bytes = await readFile(file);
  if (bytes.length < MIN_BYTES) return;
  const html = file.endsWith(".html");
  const large = bytes.length >= LARGE_ASSET_BYTES;
  // Entry HTML documents (index.html, .landing/*.html) are small and uncached first-byte payloads; keep max Brotli density.
  const brotliQuality = html ? constants.BROTLI_MAX_QUALITY : large ? BROTLI_COLD_QUALITY : BROTLI_HOT_QUALITY;
  const [zst, br, gzipped] = await Promise.all([
    zstd(bytes, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_BUILD_LEVEL } }),
    brotli(bytes, {
      params: {
        [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
        [constants.BROTLI_PARAM_QUALITY]: brotliQuality,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    }),
    gz(bytes, { level: GZIP_BUILD_LEVEL }),
  ]);
  if (zst.length < bytes.length) await writeFile(`${file}.zst`, zst);
  if (br.length < bytes.length) await writeFile(`${file}.br`, br);
  if (gzipped.length < bytes.length) await writeFile(`${file}.gz`, gzipped);
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)])),
  );
  return nested.flat();
}

/**
 * A `.zst`, `.br` and `.gz` copy beside every text file of the build, made once here at the highest level, so the
 * server sends them as they are and spends no time compressing per request.
 * A copy that isn't smaller is not written, and the server then sends the file itself.
 */
export function precompress(): Plugin {
  let outDir = "dist";
  return {
    name: "dougbot:precompress",
    apply: "build",
    configResolved(config) {
      outDir = join(config.root, config.build.outDir);
    },
    async closeBundle() {
      const files = (await filesUnder(outDir)).filter((file) => COMPRESSED.test(file));
      let nextIndex = 0;
      const worker = async () => {
        while (nextIndex < files.length) {
          const file = files[nextIndex++];
          if (!file) break;
          await compressFile(file);
        }
      };
      const workers = Math.min(PRECOMPRESS_CONCURRENCY, files.length);
      await Promise.all(Array.from({ length: workers }, () => worker()));
    },
  };
}
