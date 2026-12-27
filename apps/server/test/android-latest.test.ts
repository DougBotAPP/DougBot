import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { clearAndroidApkCache } from "@dougbot/engine";
import { createTestServer, type TestServer } from "./harness";

function buildMockApkBytes(packageName: string, versionCode: number, versionName: string): Uint8Array {
  const strings = ["versionCode", "versionName", "manifest", "package", packageName, versionName];
  const enc = new TextEncoder();
  const encoded = strings.map((s) => {
    const b = enc.encode(s);
    const out = new Uint8Array(2 + b.length + 1);
    out[0] = s.length;
    out[1] = b.length;
    out.set(b, 2);
    return out;
  });
  const offsets: number[] = [];
  let dataLen = 0;
  for (const item of encoded) {
    offsets.push(dataLen);
    dataLen += item.length;
  }
  const poolSize = 28 + strings.length * 4 + Math.ceil(dataLen / 4) * 4;
  const pool = new Uint8Array(poolSize);
  const pdv = new DataView(pool.buffer);
  pdv.setUint16(0, 0x0001, true);
  pdv.setUint16(2, 28, true);
  pdv.setUint32(4, poolSize, true);
  pdv.setUint32(8, strings.length, true);
  pdv.setUint32(16, 1 << 8, true);
  pdv.setUint32(20, 28 + strings.length * 4, true);
  for (let i = 0; i < offsets.length; i++) pdv.setUint32(28 + i * 4, offsets[i] ?? 0, true);
  let cursor = 28 + strings.length * 4;
  for (const item of encoded) {
    pool.set(item, cursor);
    cursor += item.length;
  }

  const resMap = new Uint8Array(8 + 8);
  const rdv = new DataView(resMap.buffer);
  rdv.setUint16(0, 0x0180, true);
  rdv.setUint16(2, 8, true);
  rdv.setUint32(4, 16, true);
  rdv.setUint32(8, 0x0101021b, true);
  rdv.setUint32(12, 0x0101021c, true);

  const attrs = [
    { nameIdx: 3, rawIdx: 4, valType: 3, valData: 4 },
    { nameIdx: 0, rawIdx: -1, valType: 0x10, valData: versionCode },
    { nameIdx: 1, rawIdx: 5, valType: 3, valData: 5 },
  ];
  const startSize = 16 + 20 + attrs.length * 20;
  const startEl = new Uint8Array(startSize);
  const sdv = new DataView(startEl.buffer);
  sdv.setUint16(0, 0x0102, true);
  sdv.setUint16(2, 16, true);
  sdv.setUint32(4, startSize, true);
  sdv.setUint32(16, 0xffffffff, true);
  sdv.setUint32(20, 2, true);
  sdv.setUint16(24, 20, true);
  sdv.setUint16(26, 20, true);
  sdv.setUint16(28, attrs.length, true);
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i];
    if (!attr) continue;
    const a = 36 + i * 20;
    sdv.setUint32(a, 0xffffffff, true);
    sdv.setUint32(a + 4, attr.nameIdx, true);
    sdv.setInt32(a + 8, attr.rawIdx, true);
    sdv.setUint16(a + 12, 8, true);
    startEl[a + 15] = attr.valType;
    sdv.setUint32(a + 16, attr.valData, true);
  }

  const xml = new Uint8Array(8 + pool.length + resMap.length + startEl.length);
  const xdv = new DataView(xml.buffer);
  xdv.setUint16(0, 0x0003, true);
  xdv.setUint16(2, 8, true);
  xdv.setUint32(4, xml.length, true);
  xml.set(pool, 8);
  xml.set(resMap, 8 + pool.length);
  xml.set(startEl, 8 + pool.length + resMap.length);

  const name = enc.encode("AndroidManifest.xml");
  const compressed = new Uint8Array(deflateRawSync(xml));
  const local = new Uint8Array(30 + name.length + compressed.length);
  const ldv = new DataView(local.buffer);
  ldv.setUint32(0, 0x04034b50, true);
  ldv.setUint16(8, 8, true);
  ldv.setUint32(18, compressed.length, true);
  ldv.setUint32(22, xml.length, true);
  ldv.setUint16(26, name.length, true);
  local.set(name, 30);
  local.set(compressed, 30 + name.length);

  const cd = new Uint8Array(46 + name.length);
  const cdv = new DataView(cd.buffer);
  cdv.setUint32(0, 0x02014b50, true);
  cdv.setUint16(10, 8, true);
  cdv.setUint32(20, compressed.length, true);
  cdv.setUint32(24, xml.length, true);
  cdv.setUint16(28, name.length, true);
  cd.set(name, 46);

  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, 1, true);
  edv.setUint16(10, 1, true);
  edv.setUint32(12, cd.length, true);
  edv.setUint32(16, local.length, true);

  const apk = new Uint8Array(local.length + cd.length + eocd.length);
  apk.set(local, 0);
  apk.set(cd, local.length);
  apk.set(eocd, local.length + cd.length);
  return apk;
}

let t: TestServer | undefined;
beforeEach(() => clearAndroidApkCache());
afterEach(async () => {
  await t?.close();
  t = undefined;
});

describe("GET /api/android/latest", () => {
  test("returns parsed APK metadata with CORS and cache headers", async () => {
    const apk = buildMockApkBytes("app.dougbot", 46, "1.0.2");
    const updateFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "content-length": String(apk.length),
            etag: '"apk-46"',
            "last-modified": "Thu, 10 Dec 2026 21:15:00 GMT",
          },
        });
      }
      const range = new Headers(init?.headers).get("range") ?? "";
      let start = 0;
      let end = apk.length - 1;
      if (range.startsWith("bytes=-")) {
        start = Math.max(0, apk.length - Number(range.slice(7)));
      } else {
        const m = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (m) {
          start = Number(m[1]);
          end = Math.min(apk.length - 1, Number(m[2]));
        }
      }
      const slice = apk.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: { "content-range": `bytes ${start}-${end}/${apk.length}` },
      });
    }) as typeof fetch;

    t = await createTestServer({
      env: { ANDROID_APK_URL: "https://cdn.example.com/doug-android.apk" },
      updateFetch,
    });
    const res = await t.app.request("/api/android/latest");
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const etag = res.headers.get("etag");
    expect(etag).toMatch(/^W\/"[0-9a-f]+"$/);
    expect(await res.json()).toEqual({
      url: "https://cdn.example.com/doug-android.apk",
      packageName: "app.dougbot",
      versionCode: 46,
      versionName: "1.0.2",
      sizeBytes: apk.length,
      updatedAt: "2026-12-10T21:15:00.000Z",
    });
    const res304 = await t.app.request("/api/android/latest", { headers: { "if-none-match": etag ?? "" } });
    expect(res304.status).toBe(304);
    expect(res304.headers.get("access-control-allow-origin")).toBe("*");

    const spec = (await (await t.app.request("/api/openapi.json")).json()) as { paths: Record<string, unknown> };
    expect(spec.paths["/android/latest"] ?? spec.paths["/api/android/latest"]).toBeDefined();
  });

  test("returns 404 when ANDROID_APK_URL is off and 503 when APK metadata is unavailable", async () => {
    t = await createTestServer({ env: { ANDROID_APK_URL: "off" } });
    expect((await t.app.request("/api/android/latest")).status).toBe(404);
    await t.close();

    t = await createTestServer({
      env: { ANDROID_APK_URL: "https://cdn.example.com/doug-android.apk" },
      updateFetch: (async () => new Response(null, { status: 500 })) as unknown as typeof fetch,
    });
    expect((await t.app.request("/api/android/latest")).status).toBe(503);
  });
});
