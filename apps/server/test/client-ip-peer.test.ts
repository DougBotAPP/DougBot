/**
 * The address that opened the connection decides whether `x-forwarded-for` and `x-real-ip` count: a client
 * that reaches the server directly can't pick the bucket of a per-IP limit; a proxy in front still names the client.
 */
import { expect, test } from "bun:test";
import { Hono } from "hono";
import { peerIsProxy, requestLimitIp, settleForwardedHeaders } from "../src/http/client-ip";
import { urlPathname } from "../src/http/pathname";

/** What a route counts after the server's fetch settled the headers for a connection from `peer`. */
function bucket(peer: string | null, sent: Record<string, string>, trustedProxies?: readonly string[]) {
  const headers = new Headers(sent);
  settleForwardedHeaders(headers, peer, trustedProxies);
  return requestLimitIp(headers, trustedProxies);
}

test("a client that connects directly picks no bucket by writing x-forwarded-for or x-real-ip", () => {
  const seen = new Set<string>();
  for (let n = 1; n <= 20; n++) seen.add(bucket("203.0.113.50", { "x-forwarded-for": `198.51.100.${n}` }));
  expect([...seen]).toEqual(["203.0.113.50"]);
  expect(bucket("203.0.113.50", { "x-real-ip": "198.51.100.7" })).toBe("203.0.113.50");
  expect(bucket("203.0.113.50", { "x-forwarded-for": "10.0.0.1, 198.51.100.7", "x-real-ip": "1.2.3.4" })).toBe(
    "203.0.113.50",
  );
  // As Bun gives it on a dual-stack listener.
  expect(bucket("::ffff:203.0.113.50", { "x-forwarded-for": "198.51.100.7" })).toBe("203.0.113.50");
  expect(bucket("2001:db8:1:2::5", { "x-forwarded-for": "198.51.100.7" })).toBe("2001:db8:1:2::/64");
});

test("a public address not in TRUSTED_PROXIES is a client, even with the list set", () => {
  const trusted = ["173.245.48.0/20"];
  expect(bucket("203.0.113.50", { "x-forwarded-for": "198.51.100.7" }, trusted)).toBe("203.0.113.50");
});

test("a proxy in front still names the client: the compose's Caddy, tailscale serve, TRUSTED_PROXIES", () => {
  // Caddy on the compose network sets the header to the client alone.
  expect(bucket("172.18.0.5", { "x-forwarded-for": "203.0.113.7" })).toBe("203.0.113.7");
  // A proxy on this machine.
  expect(bucket("127.0.0.1", { "x-forwarded-for": "203.0.113.7" })).toBe("203.0.113.7");
  expect(bucket("::1", { "x-real-ip": "203.0.113.8" })).toBe("203.0.113.8");
  // A tailnet client behind `tailscale serve`.
  expect(bucket("127.0.0.1", { "x-forwarded-for": "100.101.102.103" })).toBe("100.101.102.103");
  // Cloudflare reaching the server itself, listed in TRUSTED_PROXIES.
  const trusted = ["173.245.48.0/20"];
  expect(bucket("173.245.48.5", { "x-forwarded-for": "198.51.100.9" }, trusted)).toBe("198.51.100.9");
  // What the client wrote further left still never counts.
  expect(bucket("172.18.0.5", { "x-forwarded-for": "1.1.1.1, 198.51.100.9, 173.245.48.5" }, trusted)).toBe(
    "198.51.100.9",
  );
});

test("strict: only the list names the client, so a local login can't through the loopback port", () => {
  const trusted = ["10.64.64.2/32"];
  const strict = (peer: string, sent: Record<string, string>, list: readonly string[] | undefined = trusted) => {
    const headers = new Headers(sent);
    settleForwardedHeaders(headers, peer, list, true);
    return requestLimitIp(headers, list);
  };
  expect(strict("10.64.64.2", { "x-forwarded-for": "203.0.113.7" })).toBe("203.0.113.7");
  // Docker's gateway, where the machine's own logins come from.
  expect(strict("10.64.64.1", { "x-forwarded-for": "198.51.100.7" })).toBe("10.64.64.1");
  expect(strict("127.0.0.1", { "x-real-ip": "198.51.100.7" })).toBe("127.0.0.1");
  // With nothing listed, nobody names the client.
  expect(strict("127.0.0.1", { "x-forwarded-for": "198.51.100.7" }, undefined)).toBe("127.0.0.1");
  // Not strict, the same gateway counts: the default keeps every install behind a local proxy working.
  expect(bucket("10.64.64.1", { "x-forwarded-for": "198.51.100.7" }, trusted)).toBe("198.51.100.7");
});

test("a proxy that names nobody counts as itself, never as one bucket shared by everyone", () => {
  expect(bucket("172.18.0.5", {})).toBe("172.18.0.5");
  expect(bucket("127.0.0.1", {})).toBe("127.0.0.1");
});

test("without the connecting address (a Unix socket), the headers stay as they came", () => {
  expect(bucket(null, { "x-forwarded-for": "198.51.100.7" })).toBe("198.51.100.7");
});

test("on a real socket: the headers a route reads are the settled ones", async () => {
  const app = new Hono();
  app.get("/ip", (c) => c.text(requestLimitIp(c.req.raw.headers, undefined)));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, srv) => {
      settleForwardedHeaders(req.headers, srv.requestIP(req)?.address, undefined);
      return app.fetch(req);
    },
  });
  try {
    const at = `http://127.0.0.1:${server.port}/ip`;
    // Loopback is a proxy on this machine: its header stands.
    expect(await (await fetch(at, { headers: { "x-forwarded-for": "203.0.113.7" } })).text()).toBe("203.0.113.7");
    // Nobody named: the connection's own address.
    expect(await (await fetch(at)).text()).toBe("127.0.0.1");
  } finally {
    server.stop(true);
  }
});

test("peerIsProxy caches repeated lookups cleanly per trustedProxies list and strict flag", () => {
  const listA = ["173.245.48.0/20"];
  const listB = ["198.41.128.0/17"];
  for (let i = 0; i < 3; i++) {
    expect(peerIsProxy("173.245.48.5", listA, true)).toBe(true);
    expect(peerIsProxy("173.245.48.5", listB, true)).toBe(false);
    expect(peerIsProxy("127.0.0.1", listA, false)).toBe(true);
    expect(peerIsProxy("127.0.0.1", listA, true)).toBe(false);
    expect(peerIsProxy("::ffff:173.245.48.5", listA, true)).toBe(true);
  }
  // Bounded cache handles >4096 distinct IPs without breaking correctness.
  for (let n = 0; n < 4200; n++) {
    const ip = `198.51.${(n >> 8) & 255}.${n & 255}`;
    expect(peerIsProxy(ip, listA, true)).toBe(false);
  }
  expect(peerIsProxy("173.245.48.5", listA, true)).toBe(true);
});

test("urlPathname matches new URL().pathname across standard, query, hash, IPv6, and dot-segment URLs", () => {
  for (const raw of [
    "https://dougbot.app/api/ws?orgId=123",
    "https://dougbot.app/api/app/me#section",
    "https://dougbot.app",
    "https://dougbot.app?next=/foo/bar",
    "https://dougbot.app#frag/with/slash",
    "http://[::1]:3000/api/live?orgId=1&fileId=2",
    "https://dougbot.app/api/v1/../ws",
    "https://dougbot.app/api/./ws",
    "https://dougbot.app/api/ws/.",
  ]) {
    expect(urlPathname(raw)).toBe(new URL(raw).pathname);
  }
  expect(urlPathname("/api/ws?orgId=1")).toBe("/api/ws");
});
