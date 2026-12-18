/**
 * Better Auth's own limits (sign-in, password reset) count by the same client address as every other limit of the
 * app: a real Better Auth, its rate limiter on, behind `authHandler` as the app mounts it.
 */
import { expect, test } from "bun:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { type Auth, authHandler, authIpAddress } from "../src/auth";
import { settleForwardedHeaders } from "../src/http/client-ip";

const MAX = 2;

function limitedAuth() {
  const auth = betterAuth({
    baseURL: "http://localhost:3000",
    basePath: "/api/auth",
    secret: "s".repeat(48),
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    emailAndPassword: { enabled: true },
    rateLimit: { enabled: true, storage: "memory", customRules: { "/sign-in/email": { window: 60, max: MAX } } },
    advanced: { ipAddress: authIpAddress() },
  });
  return auth as unknown as Auth;
}

/** A sign-in that reached the server from `peer`, with the headers it came with; the server's fetch settles them first. */
function signIn(
  handle: (request: Request) => Promise<Response>,
  peer: string,
  forwardedFor: string,
  trustedProxies?: readonly string[],
) {
  const request = new Request("http://localhost:3000/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:3000", "x-forwarded-for": forwardedFor },
    body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-1" }),
  });
  settleForwardedHeaders(request.headers, peer, trustedProxies);
  return handle(request).then((res) => res.status);
}

test("behind a proxy that appends (nginx's $proxy_add_x_forwarded_for), one client's tries don't lock out another", async () => {
  const handle = authHandler(limitedAuth(), null as never, undefined);
  const nginx = "172.18.0.5";
  // The attacker writes its own header; the proxy appends the address it saw.
  for (let n = 0; n < MAX + 3; n++) await signIn(handle, nginx, `198.51.100.${n}, 203.0.113.66`);
  expect(await signIn(handle, nginx, "203.0.113.66")).toBe(429);
  // Someone else, through the same proxy.
  expect(await signIn(handle, nginx, "203.0.113.77")).not.toBe(429);
});

test("a proxy on the network behind a listed public one (Cloudflare, then Caddy): each client its own bucket", async () => {
  const trusted = ["173.245.48.0/20"];
  const handle = authHandler(limitedAuth(), null as never, trusted);
  const caddy = "172.18.0.5";
  for (let n = 0; n < MAX + 1; n++) await signIn(handle, caddy, "203.0.113.66, 10.0.0.5", trusted);
  expect(await signIn(handle, caddy, "203.0.113.66, 10.0.0.5", trusted)).toBe(429);
  expect(await signIn(handle, caddy, "203.0.113.77, 10.0.0.5", trusted)).not.toBe(429);
});

test("a client that reaches the server directly can't leave its bucket by writing x-forwarded-for", async () => {
  const handle = authHandler(limitedAuth(), null as never, undefined);
  const statuses: number[] = [];
  for (let n = 0; n < MAX + 3; n++) statuses.push(await signIn(handle, "203.0.113.50", `198.51.100.${n}`));
  expect(statuses.slice(MAX)).toEqual([429, 429, 429]);
});

test("a header the client wrote under Better Auth's own name is never the address", async () => {
  const handle = authHandler(limitedAuth(), null as never, undefined);
  const forged = (n: number) => {
    const request = new Request("http://localhost:3000/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
        "x-dougbot-client-ip": `198.51.100.${n}`,
      },
      body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-1" }),
    });
    settleForwardedHeaders(request.headers, "203.0.113.50", undefined);
    return handle(request).then((res) => res.status);
  };
  const statuses: number[] = [];
  for (let n = 0; n < MAX + 2; n++) statuses.push(await forged(n));
  expect(statuses.slice(MAX)).toEqual([429, 429]);
});
