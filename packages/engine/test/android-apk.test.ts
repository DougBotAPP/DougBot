import { afterEach, describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import {
  clearAndroidApkCache,
  extractZipLocalFileData,
  findZipEndOfCentralDirectory,
  findZipEntryInCentralDirectory,
  parseBinaryAndroidManifest,
  readRemoteAndroidApk,
} from "../src/android-apk";

afterEach(() => {
  clearAndroidApkCache();
});

function buildSyntheticAxml(options: {
  packageName: string;
  versionCode: number;
  versionCodeMajor?: number;
  versionName: string;
  utf8?: boolean;
}): Uint8Array {
  const { packageName, versionCode, versionCodeMajor, versionName, utf8 = true } = options;
  const strings = ["versionCode", "versionName"];
  const resIds = [0x0101021b, 0x0101021c];
  if (versionCodeMajor !== undefined) {
    strings.push("versionCodeMajor");
    resIds.push(0x01010576);
  }
  strings.push("manifest", "package", packageName, versionName);

  const encUtf8 = new TextEncoder();
  const encodedStrings: Uint8Array[] = strings.map((s) => {
    if (utf8) {
      const bytes = encUtf8.encode(s);
      const out = new Uint8Array(2 + bytes.length + 1);
      out[0] = s.length;
      out[1] = bytes.length;
      out.set(bytes, 2);
      return out;
    }
    const out = new Uint8Array(2 + (s.length + 1) * 2);
    const dv = new DataView(out.buffer);
    dv.setUint16(0, s.length, true);
    for (let i = 0; i < s.length; i++) dv.setUint16(2 + i * 2, s.charCodeAt(i), true);
    return out;
  });

  const offsets: number[] = [];
  let dataLen = 0;
  for (const b of encodedStrings) {
    offsets.push(dataLen);
    dataLen += b.length;
  }
  const alignedDataLen = Math.ceil(dataLen / 4) * 4;
  const poolHeaderSize = 28;
  const poolSize = poolHeaderSize + strings.length * 4 + alignedDataLen;
  const pool = new Uint8Array(poolSize);
  const pdv = new DataView(pool.buffer);
  pdv.setUint16(0, 0x0001, true);
  pdv.setUint16(2, poolHeaderSize, true);
  pdv.setUint32(4, poolSize, true);
  pdv.setUint32(8, strings.length, true);
  pdv.setUint32(16, utf8 ? 1 << 8 : 0, true);
  pdv.setUint32(20, poolHeaderSize + strings.length * 4, true);
  for (let i = 0; i < offsets.length; i++) pdv.setUint32(poolHeaderSize + i * 4, offsets[i] ?? 0, true);
  let cursor = poolHeaderSize + strings.length * 4;
  for (const b of encodedStrings) {
    pool.set(b, cursor);
    cursor += b.length;
  }

  const resMapSize = 8 + resIds.length * 4;
  const resMap = new Uint8Array(resMapSize);
  const rdv = new DataView(resMap.buffer);
  rdv.setUint16(0, 0x0180, true);
  rdv.setUint16(2, 8, true);
  rdv.setUint32(4, resMapSize, true);
  for (let i = 0; i < resIds.length; i++) rdv.setUint32(8 + i * 4, resIds[i] ?? 0, true);

  type Attr = { nameIdx: number; rawStrIdx: number; valType: number; valData: number };
  const attrs: Attr[] = [
    {
      nameIdx: strings.indexOf("package"),
      rawStrIdx: strings.indexOf(packageName),
      valType: 3,
      valData: strings.indexOf(packageName),
    },
    { nameIdx: strings.indexOf("versionCode"), rawStrIdx: -1, valType: 0x10, valData: versionCode },
    {
      nameIdx: strings.indexOf("versionName"),
      rawStrIdx: strings.indexOf(versionName),
      valType: 3,
      valData: strings.indexOf(versionName),
    },
  ];
  if (versionCodeMajor !== undefined) {
    attrs.push({
      nameIdx: strings.indexOf("versionCodeMajor"),
      rawStrIdx: -1,
      valType: 0x10,
      valData: versionCodeMajor,
    });
  }

  const startHeader = 16;
  const startExt = 20;
  const attrSize = 20;
  const startSize = startHeader + startExt + attrs.length * attrSize;
  const startEl = new Uint8Array(startSize);
  const sdv = new DataView(startEl.buffer);
  sdv.setUint16(0, 0x0102, true);
  sdv.setUint16(2, startHeader, true);
  sdv.setUint32(4, startSize, true);
  sdv.setUint32(startHeader, 0xffffffff, true);
  sdv.setUint32(startHeader + 4, strings.indexOf("manifest"), true);
  sdv.setUint16(startHeader + 8, startExt, true);
  sdv.setUint16(startHeader + 10, attrSize, true);
  sdv.setUint16(startHeader + 12, attrs.length, true);
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i];
    if (!attr) continue;
    const base = startHeader + startExt + i * attrSize;
    sdv.setUint32(base, 0xffffffff, true);
    sdv.setUint32(base + 4, attr.nameIdx, true);
    sdv.setInt32(base + 8, attr.rawStrIdx, true);
    sdv.setUint16(base + 12, 8, true);
    startEl[base + 15] = attr.valType;
    sdv.setUint32(base + 16, attr.valData, true);
  }

  const total = 8 + pool.length + resMap.length + startEl.length;
  const xml = new Uint8Array(total);
  const xdv = new DataView(xml.buffer);
  xdv.setUint16(0, 0x0003, true);
  xdv.setUint16(2, 8, true);
  xdv.setUint32(4, total, true);
  xml.set(pool, 8);
  xml.set(resMap, 8 + pool.length);
  xml.set(startEl, 8 + pool.length + resMap.length);
  return xml;
}

function buildSyntheticZip(
  entries: { name: string; data: Uint8Array; method: 0 | 8; extra?: Uint8Array }[],
): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const extra = e.extra ?? new Uint8Array(0);
    const payload = e.method === 8 ? new Uint8Array(deflateRawSync(e.data)) : e.data;

    const lh = new Uint8Array(30 + nameBytes.length + extra.length + payload.length);
    const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(8, e.method, true);
    ldv.setUint32(18, payload.length, true);
    ldv.setUint32(22, e.data.length, true);
    ldv.setUint16(26, nameBytes.length, true);
    ldv.setUint16(28, extra.length, true);
    lh.set(nameBytes, 30);
    lh.set(extra, 30 + nameBytes.length);
    lh.set(payload, 30 + nameBytes.length + extra.length);
    localParts.push(lh);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(10, e.method, true);
    cdv.setUint32(20, payload.length, true);
    cdv.setUint32(24, e.data.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += lh.length;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, cdSize, true);
  edv.setUint32(16, cdOffset, true);

  const out = new Uint8Array(cdOffset + cdSize + eocd.length);
  let p = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

function mockRangeFetcher(getArchive: () => { bytes: Uint8Array; etag: string; lastModified: string }) {
  const calls: string[] = [];
  const fetcher = (async (_input: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const range = new Headers(init?.headers).get("range");
    calls.push(range ? `${method}:${range}` : method);
    const { bytes, etag, lastModified } = getArchive();
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "content-length": String(bytes.length),
          etag,
          "last-modified": lastModified,
        },
      });
    }
    if (!range) return new Response(bytes, { status: 200 });
    let start = 0;
    let end = bytes.length - 1;
    if (range.startsWith("bytes=-")) {
      const n = Number(range.slice(7));
      start = Math.max(0, bytes.length - n);
    } else {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (m) {
        start = Number(m[1]);
        end = Math.min(bytes.length - 1, Number(m[2]));
      }
    }
    const slice = bytes.subarray(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        "content-range": `bytes ${start}-${end}/${bytes.length}`,
        "content-length": String(slice.length),
      },
    });
  }) as typeof fetch;
  return { fetcher, calls };
}

describe("android APK ZIP & AXML parser", () => {
  test("parses UTF-8 and UTF-16LE AndroidManifest.xml (stored & DEFLATE) including large local extra field", () => {
    const utf8Xml = buildSyntheticAxml({
      packageName: "app.dougbot",
      versionCode: 46,
      versionName: "1.0.2",
      utf8: true,
    });
    expect(parseBinaryAndroidManifest(utf8Xml)).toEqual({
      packageName: "app.dougbot",
      versionCode: 46,
      versionName: "1.0.2",
    });

    const utf16Xml = buildSyntheticAxml({
      packageName: "app.dougbot.preview",
      versionCode: 99,
      versionName: "1.0.9",
      utf8: false,
    });
    expect(parseBinaryAndroidManifest(utf16Xml)).toEqual({
      packageName: "app.dougbot.preview",
      versionCode: 99,
      versionName: "1.0.9",
    });

    const zip = buildSyntheticZip([
      { name: "classes.dex", data: new Uint8Array([1, 2, 3, 4]), method: 0 },
      { name: "AndroidManifest.xml", data: utf8Xml, method: 8, extra: new Uint8Array(320) },
    ]);
    const eocd = findZipEndOfCentralDirectory(zip.subarray(Math.max(0, zip.length - 65557)));
    expect(eocd).not.toBeNull();
    if (!eocd) throw new Error("expected EOCD");
    const cd = zip.subarray(eocd.cdOffset, eocd.cdOffset + eocd.cdSize);
    const entry = findZipEntryInCentralDirectory(cd, "AndroidManifest.xml");
    expect(entry).not.toBeNull();
    if (!entry) throw new Error("expected AndroidManifest.xml entry");
    const extracted = extractZipLocalFileData(
      zip.subarray(entry.localHeaderOffset),
      entry.compressedSize,
      entry.method,
    );
    expect(extracted ? parseBinaryAndroidManifest(extracted) : null).toEqual({
      packageName: "app.dougbot",
      versionCode: 46,
      versionName: "1.0.2",
    });
  });

  test("rejects corrupt, truncated, missing-manifest, and oversized central directory inputs safely", () => {
    expect(findZipEndOfCentralDirectory(new Uint8Array(10))).toBeNull();
    expect(findZipEndOfCentralDirectory(new Uint8Array(64))).toBeNull();
    expect(findZipEntryInCentralDirectory(new Uint8Array(100), "AndroidManifest.xml")).toBeNull();
    expect(extractZipLocalFileData(new Uint8Array(40), 10, 8)).toBeNull();
    expect(parseBinaryAndroidManifest(new Uint8Array(0))).toBeNull();
    expect(parseBinaryAndroidManifest(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toBeNull();
    expect(
      parseBinaryAndroidManifest(
        buildSyntheticAxml({ packageName: "app.dougbot", versionCode: 0, versionName: "1.0.0" }),
      ),
    ).toBeNull();
  });

  test("readRemoteAndroidApk fetches via Range once per ETag, reuses cache on matching ETag, invalidates on change, and falls back on errors", async () => {
    let clock = 1_000_000;
    let current = {
      bytes: buildSyntheticZip([
        {
          name: "AndroidManifest.xml",
          data: buildSyntheticAxml({ packageName: "app.dougbot", versionCode: 46, versionName: "1.0.2" }),
          method: 8,
          // Large extra field > 256 bytes exercises exact follow-up range read.
          extra: new Uint8Array(300),
        },
      ]),
      etag: '"v46"',
      lastModified: "Thu, 10 Dec 2026 21:00:00 GMT",
    };

    const { fetcher, calls } = mockRangeFetcher(() => current);
    const url = "https://cdn.example.com/doug-android.apk";

    const first = await readRemoteAndroidApk({ url, fetch: fetcher, now: () => clock });
    expect(first).toEqual({
      url,
      packageName: "app.dougbot",
      versionCode: 46,
      versionName: "1.0.2",
      sizeBytes: current.bytes.length,
      updatedAt: "2026-12-10T21:00:00.000Z",
    });
    // HEAD + tail + CD + initial local header + exact follow-up local header = 5 requests.
    expect(calls).toHaveLength(5);

    // Within TTL: zero requests.
    clock += 60_000;
    expect(await readRemoteAndroidApk({ url, fetch: fetcher, now: () => clock })).toEqual(first);
    expect(calls).toHaveLength(5);

    // Past TTL, same ETag: HEAD only, reuses parsed value.
    clock += 11 * 60_000;
    expect(await readRemoteAndroidApk({ url, fetch: fetcher, now: () => clock })).toEqual(first);
    expect(calls).toHaveLength(6);
    expect(calls[5]).toBe("HEAD");

    // ETag changes: re-reads ranges and updates metadata to build 47.
    clock += 11 * 60_000;
    current = {
      bytes: buildSyntheticZip([
        {
          name: "AndroidManifest.xml",
          data: buildSyntheticAxml({ packageName: "app.dougbot", versionCode: 47, versionName: "1.0.3" }),
          method: 8,
        },
      ]),
      etag: '"v47"',
      lastModified: "Thu, 10 Dec 2026 22:00:00 GMT",
    };
    const second = await readRemoteAndroidApk({ url, fetch: fetcher, now: () => clock });
    expect(second).toMatchObject({ versionCode: 47, versionName: "1.0.3" });

    // Transient network error after TTL returns last known value rather than throwing.
    clock += 11 * 60_000;
    const failingFetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(await readRemoteAndroidApk({ url, fetch: failingFetch, now: () => clock })).toEqual(second);
  });

  test("readRemoteAndroidApk retries Range reads after TTL when a prior failure cached null for the same ETag", async () => {
    clearAndroidApkCache();
    let clock = 2_000_000;
    let rangeOk = false;
    const current = {
      bytes: buildSyntheticZip([
        {
          name: "AndroidManifest.xml",
          data: buildSyntheticAxml({ packageName: "app.dougbot", versionCode: 50, versionName: "1.0.3" }),
          method: 8,
        },
      ]),
      etag: '"v50"',
      lastModified: "Sat, 26 Dec 2026 12:00:00 GMT",
    };

    const { fetcher: baseFetcher } = mockRangeFetcher(() => current);
    const flakyFetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "HEAD" && !rangeOk) return new Response(null, { status: 503 });
      return baseFetcher(input, init);
    }) as typeof fetch;

    const url = "https://cdn.example.com/doug-android-flaky.apk";
    expect(await readRemoteAndroidApk({ url, fetch: flakyFetcher, now: () => clock })).toBeNull();

    // After TTL with the exact same ETag, recovering Range reads must NOT stay stuck on cached null.
    clock += 11 * 60_000;
    rangeOk = true;
    const recovered = await readRemoteAndroidApk({ url, fetch: flakyFetcher, now: () => clock });
    expect(recovered).toMatchObject({ packageName: "app.dougbot", versionCode: 50, versionName: "1.0.3" });
  });
});
