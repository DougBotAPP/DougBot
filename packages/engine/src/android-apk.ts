import { promisify } from "node:util";
import { inflateRaw, inflateRawSync } from "node:zlib";

const inflateRawAsync = promisify(inflateRaw);

/**
 * Zero-config version inspection for the Android APK hosted at `ANDROID_APK_URL`
 * (docs/adr/doug-0170-android-apk-in-app-update.md): parses only the ZIP End of Central Directory,
 * Central Directory entry for `AndroidManifest.xml`, and that single entry's binary AXML bytes via
 * HTTP Range requests instead of downloading the ~120 MB APK.
 */

export interface AndroidManifestVersion {
  packageName: string;
  versionCode: number;
  versionName: string;
}

export interface AndroidApkRelease extends AndroidManifestVersion {
  url: string;
  sizeBytes: number | null;
  updatedAt: string | null;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const ZIP64_SENTINEL = 0xffffffff;

const EOCD_TAIL_BYTES = 65_557;
const MAX_CD_BYTES = 4 * 1024 * 1024;
const MAX_MANIFEST_COMPRESSED_BYTES = 512 * 1024;
const MAX_MANIFEST_UNCOMPRESSED_BYTES = 2 * 1024 * 1024;
const DEFAULT_TTL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;

const RES_XML_TYPE = 0x0003;
const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const FLAG_UTF8 = 1 << 8;
const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;
const ATTR_VERSION_CODE = 0x0101021b;
const ATTR_VERSION_NAME = 0x0101021c;
const ATTR_VERSION_CODE_MAJOR = 0x01010576;

const utf8Decoder = new TextDecoder("utf-8");
const utf16Decoder = new TextDecoder("utf-16le");

/** Locates the ZIP End of Central Directory record inside a trailing byte slice of the archive. */
export function findZipEndOfCentralDirectory(tail: Uint8Array): { cdOffset: number; cdSize: number } | null {
  if (tail.length < 22) return null;
  const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  for (let i = tail.length - 22; i >= 0; i--) {
    if (dv.getUint32(i, true) !== EOCD_SIG) continue;
    const commentLen = dv.getUint16(i + 20, true);
    if (i + 22 + commentLen !== tail.length) continue;
    const cdSize = dv.getUint32(i + 12, true);
    const cdOffset = dv.getUint32(i + 16, true);
    if (cdSize === ZIP64_SENTINEL || cdOffset === ZIP64_SENTINEL || cdSize === 0) return null;
    return { cdOffset, cdSize };
  }
  return null;
}

/** Finds an entry inside the raw ZIP Central Directory bytes by exact archive path. */
export function findZipEntryInCentralDirectory(
  cd: Uint8Array,
  entryName: string,
): { method: number; compressedSize: number; uncompressedSize: number; localHeaderOffset: number } | null {
  const dv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  let p = 0;
  while (p + 46 <= cd.length) {
    if (dv.getUint32(p, true) !== CD_SIG) break;
    const method = dv.getUint16(p + 10, true);
    const compressedSize = dv.getUint32(p + 20, true);
    const uncompressedSize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commLen = dv.getUint16(p + 32, true);
    const localHeaderOffset = dv.getUint32(p + 42, true);
    if (p + 46 + nameLen > cd.length) break;
    const name = utf8Decoder.decode(cd.subarray(p + 46, p + 46 + nameLen));
    if (name === entryName) {
      if (compressedSize === ZIP64_SENTINEL || localHeaderOffset === ZIP64_SENTINEL) return null;
      return { method, compressedSize, uncompressedSize, localHeaderOffset };
    }
    const step = 46 + nameLen + extraLen + commLen;
    if (step <= 46 && nameLen + extraLen + commLen < 0) break;
    p += step;
  }
  return null;
}

/** Reads the filename and extra field byte lengths from a ZIP local file header (`0x04034b50`). */
export function zipLocalHeaderSizes(buf: Uint8Array): { nameLen: number; extraLen: number } | null {
  if (buf.length < 30) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(0, true) !== LOCAL_SIG) return null;
  return { nameLen: dv.getUint16(26, true), extraLen: dv.getUint16(28, true) };
}

/** Extracts and inflates (if DEFLATE) one ZIP entry starting at its local file header (`0x04034b50`). */
export function extractZipLocalFileData(buf: Uint8Array, compressedSize: number, method: number): Uint8Array | null {
  const sizes = zipLocalHeaderSizes(buf);
  if (!sizes || compressedSize < 0 || compressedSize > MAX_MANIFEST_COMPRESSED_BYTES) return null;
  const dataOff = 30 + sizes.nameLen + sizes.extraLen;
  if (dataOff + compressedSize > buf.length) return null;
  const compressed = buf.subarray(dataOff, dataOff + compressedSize);
  if (method === 0) {
    if (compressed.length > MAX_MANIFEST_UNCOMPRESSED_BYTES) return null;
    return compressed;
  }
  if (method === 8) {
    try {
      const inflated = inflateRawSync(compressed, { maxOutputLength: MAX_MANIFEST_UNCOMPRESSED_BYTES });
      return new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
    } catch {
      return null;
    }
  }
  return null;
}

/** Async counterpart of `extractZipLocalFileData`: inflates on the native thread pool. */
export async function extractZipLocalFileDataAsync(
  buf: Uint8Array,
  compressedSize: number,
  method: number,
): Promise<Uint8Array | null> {
  const sizes = zipLocalHeaderSizes(buf);
  if (!sizes || compressedSize < 0 || compressedSize > MAX_MANIFEST_COMPRESSED_BYTES) return null;
  const dataOff = 30 + sizes.nameLen + sizes.extraLen;
  if (dataOff + compressedSize > buf.length) return null;
  const compressed = buf.subarray(dataOff, dataOff + compressedSize);
  if (method === 0) {
    if (compressed.length > MAX_MANIFEST_UNCOMPRESSED_BYTES) return null;
    return compressed;
  }
  if (method === 8) {
    try {
      const inflated = await inflateRawAsync(compressed, { maxOutputLength: MAX_MANIFEST_UNCOMPRESSED_BYTES });
      return new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
    } catch {
      return null;
    }
  }
  return null;
}

function readStringPool(xml: Uint8Array, xdv: DataView, pos: number, headerSize: number, chunkSize: number): string[] {
  if (chunkSize < 28) return [];
  const count = xdv.getUint32(pos + 8, true);
  const flags = xdv.getUint32(pos + 16, true);
  const stringsStart = xdv.getUint32(pos + 20, true);
  const utf8 = (flags & FLAG_UTF8) !== 0;
  const chunkEnd = pos + chunkSize;
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const idxOffset = pos + headerSize + i * 4;
    if (idxOffset + 4 > chunkEnd) break;
    let off = pos + stringsStart + xdv.getUint32(idxOffset, true);
    if (off >= chunkEnd) {
      out.push("");
      continue;
    }
    if (utf8) {
      if ((xml[off++] ?? 0) & 0x80) off++;
      let byteLen = xml[off++] ?? 0;
      if (byteLen & 0x80) {
        if (off >= chunkEnd) {
          out.push("");
          continue;
        }
        byteLen = ((byteLen & 0x7f) << 8) | (xml[off++] ?? 0);
      }
      if (off + byteLen > chunkEnd) {
        out.push("");
        continue;
      }
      out.push(utf8Decoder.decode(xml.subarray(off, off + byteLen)));
    } else {
      if (off + 2 > chunkEnd) {
        out.push("");
        continue;
      }
      let charLen = xdv.getUint16(off, true);
      off += 2;
      if (charLen & 0x8000) {
        if (off + 2 > chunkEnd) {
          out.push("");
          continue;
        }
        charLen = ((charLen & 0x7fff) << 16) | xdv.getUint16(off, true);
        off += 2;
      }
      const byteLen = charLen * 2;
      if (off + byteLen > chunkEnd) {
        out.push("");
        continue;
      }
      out.push(utf16Decoder.decode(xml.subarray(off, off + byteLen)));
    }
  }
  return out;
}

/** Parses Android's compiled binary `AndroidManifest.xml` (AXML) to extract package, versionCode, and versionName. */
export function parseBinaryAndroidManifest(xml: Uint8Array): AndroidManifestVersion | null {
  if (xml.length < 8) return null;
  const xdv = new DataView(xml.buffer, xml.byteOffset, xml.byteLength);
  if (xdv.getUint16(0, true) !== RES_XML_TYPE) return null;
  const rootHeaderSize = xdv.getUint16(2, true);
  if (rootHeaderSize < 8 || rootHeaderSize > xml.length) return null;

  let strings: string[] = [];
  const resIds: number[] = [];
  let pos = rootHeaderSize;

  while (pos + 8 <= xml.length) {
    const type = xdv.getUint16(pos, true);
    const headerSize = xdv.getUint16(pos + 2, true);
    const size = xdv.getUint32(pos + 4, true);
    if (size < 8 || headerSize < 8 || pos + size > xml.length) break;

    if (type === RES_STRING_POOL_TYPE) {
      strings = readStringPool(xml, xdv, pos, headerSize, size);
    } else if (type === RES_XML_RESOURCE_MAP_TYPE) {
      const count = Math.floor((size - headerSize) / 4);
      for (let i = 0; i < count; i++) {
        resIds.push(xdv.getUint32(pos + headerSize + i * 4, true));
      }
    } else if (type === RES_XML_START_ELEMENT_TYPE) {
      const ext = pos + headerSize;
      if (ext + 20 > pos + size) break;
      const nameIdx = xdv.getUint32(ext + 4, true);
      if (strings[nameIdx] === "manifest") {
        const attrStart = xdv.getUint16(ext + 8, true);
        const attrSize = xdv.getUint16(ext + 10, true);
        const attrCount = xdv.getUint16(ext + 12, true);
        if (attrSize < 20) return null;

        let packageName = "";
        let versionName = "";
        let versionCodeLow = 0;
        let versionCodeMajor = 0;

        for (let i = 0; i < attrCount; i++) {
          const a = ext + attrStart + i * attrSize;
          if (a + 20 > pos + size) break;
          const aNameIdx = xdv.getUint32(a + 4, true);
          const rawStrIdx = xdv.getInt32(a + 8, true);
          const valType = xml[a + 15] ?? 0;
          const valData = xdv.getUint32(a + 16, true);
          const attrName = strings[aNameIdx] ?? "";
          const resId = resIds[aNameIdx] ?? 0;

          const asString = () => {
            if (valType === TYPE_STRING && valData < strings.length) return strings[valData] ?? "";
            if (rawStrIdx >= 0 && rawStrIdx < strings.length) return strings[rawStrIdx] ?? "";
            return "";
          };

          if (resId === ATTR_VERSION_CODE || (resId === 0 && attrName === "versionCode")) {
            if (valType === TYPE_INT_DEC || valType === TYPE_INT_HEX) versionCodeLow = valData >>> 0;
          } else if (resId === ATTR_VERSION_CODE_MAJOR || (resId === 0 && attrName === "versionCodeMajor")) {
            if (valType === TYPE_INT_DEC || valType === TYPE_INT_HEX) versionCodeMajor = valData | 0;
          } else if (resId === ATTR_VERSION_NAME || (resId === 0 && attrName === "versionName")) {
            versionName = asString().trim();
          } else if (attrName === "package" && !packageName) {
            packageName = asString().trim();
          }
        }

        const versionCode = versionCodeMajor > 0 ? versionCodeMajor * 0x1_0000_0000 + versionCodeLow : versionCodeLow;
        if (!packageName || !versionName || !Number.isSafeInteger(versionCode) || versionCode <= 0) return null;
        return { packageName, versionCode, versionName };
      }
    }

    pos += size;
  }

  return null;
}

interface CacheEntry {
  checkedAt: number;
  etag: string | null;
  lastModified: string | null;
  sizeBytes: number | null;
  value: AndroidApkRelease | null;
}

const cache = new Map<string, CacheEntry>();

/** Clears the cached remote APK metadata, for tests. */
export function clearAndroidApkCache(): void {
  cache.clear();
}

function parseContentLength(header: string | null): number | null {
  if (!header) return null;
  const n = Number(header);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseLastModified(header: string | null): string | null {
  if (!header) return null;
  const ms = Date.parse(header);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

async function readRange(fetcher: typeof fetch, url: string, range: string): Promise<Uint8Array | null> {
  const res = await fetcher(url, {
    headers: { Range: range },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (res.status !== 206) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Reads `packageName`, `versionCode`, and `versionName` of a remote Android APK via `HEAD` + three tiny HTTP Range
 * reads (EOCD, Central Directory, `AndroidManifest.xml`), caching by ETag / Last-Modified.
 */
export async function readRemoteAndroidApk(options: {
  url: string;
  fetch?: typeof fetch;
  now?: () => number;
  ttlMs?: number;
}): Promise<AndroidApkRelease | null> {
  const { url, fetch: fetcher = fetch, now = Date.now, ttlMs = DEFAULT_TTL_MS } = options;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") return null;

  const t = now();
  const prev = cache.get(url);
  if (prev && t - prev.checkedAt < ttlMs) return prev.value;

  try {
    let etag: string | null = null;
    let lastModifiedHeader: string | null = null;
    let sizeBytes: number | null = null;

    const headRes = await fetcher(url, { method: "HEAD", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (headRes.ok) {
      etag = headRes.headers.get("etag");
      lastModifiedHeader = headRes.headers.get("last-modified");
      sizeBytes = parseContentLength(headRes.headers.get("content-length"));
      const sameEtag = Boolean(etag && prev?.etag && etag === prev.etag);
      const sameModified = Boolean(
        lastModifiedHeader &&
          prev?.lastModified &&
          lastModifiedHeader === prev.lastModified &&
          sizeBytes !== null &&
          sizeBytes === prev.sizeBytes,
      );
      if (prev && (sameEtag || sameModified)) {
        cache.set(url, { ...prev, checkedAt: t });
        return prev.value;
      }
    } else if (headRes.status === 404 || headRes.status === 410) {
      await headRes.body?.cancel().catch(() => {});
      cache.set(url, { checkedAt: t, etag: null, lastModified: null, sizeBytes: null, value: null });
      return null;
    }

    const tail = await readRange(fetcher, url, `bytes=-${EOCD_TAIL_BYTES}`);
    if (!tail) {
      const stale = prev?.value ?? null;
      cache.set(url, { checkedAt: t, etag, lastModified: lastModifiedHeader, sizeBytes, value: stale });
      return stale;
    }
    const eocd = findZipEndOfCentralDirectory(tail);
    if (!eocd || eocd.cdSize > MAX_CD_BYTES) return prev?.value ?? null;

    const cd = await readRange(fetcher, url, `bytes=${eocd.cdOffset}-${eocd.cdOffset + eocd.cdSize - 1}`);
    if (!cd) return prev?.value ?? null;
    const entry = findZipEntryInCentralDirectory(cd, "AndroidManifest.xml");
    if (!entry || entry.compressedSize > MAX_MANIFEST_COMPRESSED_BYTES) return prev?.value ?? null;

    const guessEnd = entry.localHeaderOffset + 30 + 256 + entry.compressedSize - 1;
    let localBuf = await readRange(fetcher, url, `bytes=${entry.localHeaderOffset}-${guessEnd}`);
    if (!localBuf) return prev?.value ?? null;
    const headerSizes = zipLocalHeaderSizes(localBuf);
    if (!headerSizes) return prev?.value ?? null;
    const needed = 30 + headerSizes.nameLen + headerSizes.extraLen + entry.compressedSize;
    if (needed > localBuf.length) {
      if (headerSizes.nameLen + headerSizes.extraLen > 8192) return prev?.value ?? null;
      localBuf = await readRange(
        fetcher,
        url,
        `bytes=${entry.localHeaderOffset}-${entry.localHeaderOffset + needed - 1}`,
      );
      if (!localBuf) return prev?.value ?? null;
    }

    const xml = await extractZipLocalFileDataAsync(localBuf, entry.compressedSize, entry.method);
    const manifest = xml ? parseBinaryAndroidManifest(xml) : null;
    if (!manifest) return prev?.value ?? null;

    const release: AndroidApkRelease = {
      url,
      ...manifest,
      sizeBytes,
      updatedAt: parseLastModified(lastModifiedHeader),
    };
    cache.set(url, { checkedAt: t, etag, lastModified: lastModifiedHeader, sizeBytes, value: release });
    return release;
  } catch {
    return prev?.value ?? null;
  }
}
