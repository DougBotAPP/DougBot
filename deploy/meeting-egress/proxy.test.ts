import { afterEach, describe, expect, test } from "bun:test";
import { encodeSocks5Addr, isPublicIp, startMeetingEgress } from "./proxy";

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
