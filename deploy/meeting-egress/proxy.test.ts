import { afterEach, describe, expect, test } from "bun:test";
import { encodeSocks5Addr, isPublicIp, readCappedBody, startMeetingEgress } from "./proxy";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("meeting-egress (doug-0126)", () => {
  test("SSRF guard rejects private, loopback, link-local, and metadata IPs", () => {
    expect(isPublicIp("169.254.169.254")).toBe(false);
    expect(isPublicIp("127.0.0.1")).toBe(false);
    expect(isPublicIp("10.0.0.1")).toBe(false);
    expect(isPublicIp("172.16.0.5")).toBe(false);
    expect(isPublicIp("192.168.1.10")).toBe(false);
    expect(isPublicIp("::1")).toBe(false);
    expect(isPublicIp("fe80::1")).toBe(false);
    expect(isPublicIp("142.250.190.78")).toBe(true);
    expect(isPublicIp("2001:4860:4860::8888")).toBe(true);
  });

  test("SOCKS5 encoder distinguishes IPv4, IPv6, and domain names", () => {
    expect([...encodeSocks5Addr("142.250.190.78")]).toEqual([1, 142, 250, 190, 78]);
    const v6 = encodeSocks5Addr("2001:db8::5");
    expect(v6[0]).toBe(4);
    expect(v6.length).toBe(17);
    expect(v6.readUInt16BE(15)).toBe(5);
    expect(encodeSocks5Addr("meet.google.com")[0]).toBe(3);
  });

  test("enforces control bearer auth, reverse-proxies /health, blocks SSRF/ports, and fails closed on strict_upstream", async () => {
    const fakeBot = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/health") {
          return Response.json({ protocolVersion: 1, workerId: "w1", bootId: "b1", busy: false, platforms: [] });
        }
        return Response.json({ ok: true });
      },
    });
    cleanups.push(async () => fakeBot.stop(true));

    const key = "bridge-test-secret-0123456789";
    const egress = await startMeetingEgress({
      bridgeKey: key,
      meetingBotUrl: `http://127.0.0.1:${fakeBot.port}`,
      controlHost: "127.0.0.1",
      proxyHost: "127.0.0.1",
      allowedPorts: new Set([80, 443]),
    });
    cleanups.push(() => egress.close());

    // Control plane requires Bearer key
    const unauth = await fetch(`http://127.0.0.1:${egress.controlPort}/health`);
    expect(unauth.status).toBe(401);

    const health = await fetch(`http://127.0.0.1:${egress.controlPort}/health`, {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ workerId: "w1", busy: false });

    // Register direct tunnel and test SSRF + port blocking
    const putDirect = await fetch(`http://127.0.0.1:${egress.controlPort}/v1/tunnels/s-direct`, {
      method: "PUT",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "direct", proxyUser: "u1", proxyPass: "p1", ttlSec: 600 }),
    });
    expect(putDirect.status).toBe(200);

    const authBasic = `Basic ${Buffer.from("u1:p1").toString("base64")}`;
    const metaRes = await fetch("http://169.254.169.254/latest/meta-data/", {
      proxy: `http://u1:p1@127.0.0.1:${egress.proxyPort}`,
      headers: { "Proxy-Authorization": authBasic },
    });
    expect(metaRes.status).toBe(403);

    const portRes = await fetch("http://142.250.190.78:8080/", {
      proxy: `http://u1:p1@127.0.0.1:${egress.proxyPort}`,
      headers: { "Proxy-Authorization": authBasic },
    });
    expect(portRes.status).toBe(403);

    // Strict upstream fails closed (502), never falling back to direct
    await fetch(`http://127.0.0.1:${egress.controlPort}/v1/tunnels/s-strict`, {
      method: "PUT",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        mode: "strict_upstream",
        proxyUser: "u2",
        proxyPass: "p2",
        ttlSec: 600,
        upstream: { protocol: "socks5", host: "127.0.0.1", port: 1 },
      }),
    });
    const strictRes = await fetch("http://142.250.190.78/", {
      proxy: `http://u2:p2@127.0.0.1:${egress.proxyPort}`,
      headers: { "Proxy-Authorization": `Basic ${Buffer.from("u2:p2").toString("base64")}` },
    });
    expect(strictRes.status).toBe(502);
  });
});

test("allows only V1 and V2 operations, caps bodies and strips credentials", async () => {
  let count = 0;
  const bot = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      count++;
      if (new URL(req.url).pathname.endsWith("/redirect")) return Response.redirect(`${req.url}/feed`);
      return Response.json({ headers: Object.fromEntries(req.headers), length: (await req.bytes()).length });
    },
  });
  cleanups.push(async () => bot.stop(true));
  const bridgeKey = "v2-egress-test-bridge";
  const proxy = await startMeetingEgress({
    bridgeKey,
    meetingBotUrl: `http://127.0.0.1:${bot.port}`,
    controlHost: "127.0.0.1",
    proxyHost: "127.0.0.1",
  });
  cleanups.push(proxy.close);
  const call = (path: string, method = "PUT", size = 0) =>
    fetch(`http://127.0.0.1:${proxy.controlPort}${path}`, {
      method,
      body: size ? new Uint8Array(size) : undefined,
      headers: {
        authorization: `Bearer ${bridgeKey}`,
        cookie: "secret=1",
        "x-extra": "hidden",
        "x-meeting-boot-id": "boot",
        "x-meeting-epoch": "epoch",
        "content-type": "application/octet-stream",
      },
    });
  const base = "/v2/sessions/s/";
  for (const [path, limit] of [
    ["/v1/sessions/s", 65536],
    [`${base}speech/a`, 2048],
    [`${base}screen/a`, 2048],
    [`${base}speech/a/pcm/1?final=1`, 16384],
    [`${base}screen/a/pcm/2?ptsMs=10`, 16384],
    [`${base}screen/a/frame/0`, 262144],
  ] as const) {
    const before = count;
    expect((await call(path, "PUT", limit + 1)).status).toBe(413);
    expect(count).toBe(before);
    const res = await call(path, "PUT", limit);
    const data = (await res.json()) as { headers: Record<string, string>; length: number };
    expect(data.length).toBe(limit);
    expect(data.headers).toMatchObject({
      "x-meeting-boot-id": "boot",
      "x-meeting-epoch": "epoch",
      "content-type": "application/octet-stream",
    });
    for (const key of ["authorization", "cookie", "x-extra"]) expect(data.headers[key]).toBeUndefined();
  }
  for (const [path, method] of [
    [`${base}media`, "GET"],
    [`${base}screen/a`, "DELETE"],
    [`${base}speech/t`, "DELETE"],
    ["/v1/sessions/s/feed?after=1&wait=0", "GET"],
    ["/v1/sessions/s/audio/10", "GET"],
    ["/v1/sessions/s/ack", "POST"],
    ["/v1/sessions/s/leave", "POST"],
    ["/v1/sessions/s", "DELETE"],
  ] as const)
    expect((await call(path, method)).status).toBe(200);
  expect((await call("/v1/sessions/redirect")).status).toBe(502);
  const before = count;
  for (const path of [
    "/health",
    "/v1/sessions/s/other",
    `${base}media`,
    `${base}speech/t/frame/1`,
    `${base}screen/abc%2Fdef`,
    `${base}screen/a/pcm/-1`,
    `${base}speech/t/pcm/1?final=2`,
    `${base}screen/a/frame/0?url=http://localhost`,
  ])
    expect((await call(path)).status).toBe(404);
  expect(count).toBe(before);
});

test("caps a streamed request with no content length", async () => {
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(1800));
      c.enqueue(new Uint8Array(249));
      c.close();
    },
  });
  expect(await readCappedBody(new Request("http://localhost/", { method: "PUT", body: stream }), 2048)).toBeNull();
});

test("readCappedBody handles single-chunk, multi-chunk growth, and upfront Content-Length rejection", async () => {
  // Upfront Content-Length > limit returns null without reading body
  const rejected = new Request("http://localhost/", {
    method: "PUT",
    headers: { "content-length": "5000" },
    body: new Uint8Array(10),
  });
  expect(await readCappedBody(rejected, 2048)).toBeNull();

  // Single-chunk fast path returns exact payload
  const single = new Uint8Array([1, 2, 3, 4, 5]);
  const singleOut = await readCappedBody(new Request("http://localhost/", { method: "PUT", body: single }), 262144);
  expect(singleOut).toEqual(single);

  // Multi-chunk stream without Content-Length grows dynamically past 4 KiB up to limit
  const parts = [new Uint8Array(3000).fill(7), new Uint8Array(3000).fill(8), new Uint8Array(1000).fill(9)];
  const stream = new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(p);
      c.close();
    },
  });
  const grown = await readCappedBody(new Request("http://localhost/", { method: "PUT", body: stream }), 8192);
  expect(grown?.byteLength).toBe(7000);
  expect(grown?.[0]).toBe(7);
  expect(grown?.[3000]).toBe(8);
  expect(grown?.[6000]).toBe(9);
});
