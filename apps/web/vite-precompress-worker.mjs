import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { parentPort } from "node:worker_threads";
import { brotliCompress, constants, gzip, zstdCompress } from "node:zlib";

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);
const zstd = promisify(zstdCompress);
const ZSTD_BUILD_LEVEL = 17;

if (!parentPort) throw new Error("vite-precompress-worker must run inside a worker thread");

parentPort.on("message", async (job) => {
  const { id, file, algo } = job;
  try {
    const bytes = await readFile(file);
    let out;
    if (algo === "zst") {
      out = await zstd(bytes, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_BUILD_LEVEL } });
    } else if (algo === "br") {
      out = await brotli(bytes, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
        },
      });
    } else if (algo === "gz") {
      out = await gz(bytes, { level: constants.Z_BEST_COMPRESSION });
    } else {
      throw new Error(`Unknown compression algorithm: ${String(algo)}`);
    }

    if (out.length < bytes.length) {
      await writeFile(`${file}.${algo}`, out);
      const copy = new Uint8Array(out.length);
      copy.set(out);
      parentPort.postMessage({ id, ok: true, data: copy }, [copy.buffer]);
    } else {
      parentPort.postMessage({ id, ok: true, data: null });
    }
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
