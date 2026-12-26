import { afterAll, afterEach, beforeAll, expect, test, vi } from "bun:test";
import { createMemoryRateLimiter } from "@dougbot/adapters";
import { redactConfig, testConfig } from "@dougbot/config";
import { type Database, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { createLocalKeyWrapper, enableCaches, sha256 } from "@dougbot/engine";
import { googleRelayOrigin } from "../src/google-relay-sign-in";
import { createLogger } from "../src/logger";
import { createOperatorApp } from "../src/operator/app";
import { commandOrigin, preparePublicTunnel } from "../src/public-tunnel";
import { tunnelRelayRoutes } from "../src/routes/tunnel-relay";
import { cloudflareTunnels, TunnelCapacityError, type TunnelProvider } from "../src/routes/tunnel-relay/cloudflare";
import { tunnelService } from "../src/routes/tunnel-relay/service";
import type { TunnelStatus } from "../src/tunnel-address";
import { browser, createTestServer } from "./harness";

let db: Database;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDatabase());
});
afterEach(async () => {
  await db.delete(schema.instanceTunnel);
  await db.delete(schema.tunnelRelayInstallations);
});
afterAll(async () => {
  await close();
});

const log = createLogger("error");
const relayEnv = {
  PUBLIC_URL: "https://dougbot.app",
  TUNNEL_RELAY_SERVE: "on",
  TUNNEL_DOMAIN: "teams.example",
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  CLOUDFLARE_TUNNEL_ZONE_ID: "b".repeat(32),
  CLOUDFLARE_TUNNEL_API_TOKEN: "private-operator-token",
  TUNNEL_RELAY_CAPACITY: "1",
};
const relayConfig = testConfig(relayEnv);
const installation = (env: Record<string, string> = {}) =>
  testConfig({
    PUBLIC_TUNNEL: "on",
    FILES_DIR: "/data/files",
    OWNER_CLAIM_SHA256: sha256("owner"),
    ...env,
  });
const key = createLocalKeyWrapper(installation().DOUGBOT_SECRET);
const tunnelId = crypto.randomUUID();
const token = "private-installation-token";
const unavailable = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
const guarded = (input: string, protocol = "https") =>
  new Request(input, { headers: { host: new URL(input).host, "x-forwarded-proto": protocol } });

function pair(override: Partial<TunnelProvider> = {}) {
  const removed: string[] = [];
  const requests: string[] = [];
  const provider: TunnelProvider = {
    connect: async () => ({ id: tunnelId, token }),
    remove: async (ref) => {
      removed.push(ref.hostname);
    },
    connected: async () => false,
    ...override,
  };
  const relay = tunnelRelayRoutes({ db, config: relayConfig, rateLimiter: createMemoryRateLimiter(), provider });
  const call = (path: string, method: string, auth?: string, data?: object) =>
    relay.request(path, {
      method,
      headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  const register = async () => {
    const response = await call("/instances", "POST");
    expect(response.status).toBe(201);
    const { id, secret } = (await response.json()) as { id: string; secret: string };
    return { id, secret, auth: `${id}.${secret}` };
  };
  const http = (async (input, init) => {
    const url = new URL(String(input));
    requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.origin !== relayEnv.PUBLIC_URL) throw new Error("Unexpected origin");
    return relay.request(url.pathname.replace("/api/tunnel-relay/v1", ""), init);
  }) as typeof fetch;
  return { provider, removed, requests, call, register, http, relay };
}

test("sharing and serving the relay are opt-in, with a separate dedicated zone and redacted key", () => {
  expect(testConfig().PUBLIC_TUNNEL).toBe("off");
  expect(testConfig().TUNNEL_RELAY_SERVE).toBe("off");
  expect(testConfig().TUNNEL_RELAY_URL).toBe(relayEnv.PUBLIC_URL);
  expect(JSON.stringify(redactConfig(relayConfig))).not.toContain(relayEnv.CLOUDFLARE_TUNNEL_API_TOKEN);
  expect(() => testConfig({ TUNNEL_RELAY_SERVE: "on" })).toThrow();
  for (const name of ["dougbot.app", "host.dougbot.app", "agentes.chat", "*.example", "localhost", "127.0.0.1"]) {
    expect(() => testConfig({ ...relayEnv, TUNNEL_DOMAIN: name })).toThrow();
  }
  expect(() => testConfig({ ...relayEnv, PUBLIC_URL: "https://relay.teams.example" })).toThrow();
  for (const url of ["http://relay.example", "https://name@relay.example", "https://relay.example/path"]) {
    expect(() => installation({ TUNNEL_RELAY_URL: url })).toThrow();
  }
});

test("no registration without first-account protection, when disabled, or from a worker", async () => {
  const { http, requests } = pair();
  const options = { db, key, log, http };
  expect(await preparePublicTunnel({ ...options, config: testConfig() })).toBeNull();
  expect(await preparePublicTunnel({ ...options, config: installation({ SERVER_ROLE: "worker" }) })).toBeNull();
  const config = testConfig({ PUBLIC_TUNNEL: "on", PUBLIC_URL: "https://old.teams.example" });
  const tunnel = await preparePublicTunnel({ ...options, config });
  expect(tunnel?.status()).toBe("owner_required");
  await tunnel?.start();
  expect(config.PUBLIC_URL).toBe("http://127.0.0.1:3000");
  expect(requests).toEqual([]);
});

test("the app reports live readiness, never keys; only the operator's site registers installations", async () => {
  let status: TunnelStatus = "starting";
  const url = "https://d-01234567890123456789.teams.example";
  const endpoint = "/api/tunnel-relay/v1/instances";
  const server = await createTestServer({
    env: { PUBLIC_URL: url, PUBLIC_TUNNEL: "on", OWNER_CLAIM_SHA256: sha256("private") },
    publicTunnelStatus: () => status,
  });
  enableCaches(true);
  try {
    expect((await server.app.request(endpoint, { method: "POST" })).status).toBe(404);
    expect(await (await server.app.request("/api/app/auth-config")).json()).toMatchObject({
      googleRelay: true,
      ownerGoogle: true,
    });
    for (status of ["starting", "ready", "unavailable"] as const) {
      const report = await server.app.request("/api/instance");
      expect(report.status).toBe(200);
      expect(report.headers.get("x-cache")).toBeNull();
      const data = await report.json();
      expect(data).toMatchObject({
        url,
        publicTunnel: { status },
        ownerClaim: true,
        signup: "invite",
        signIn: { google: false },
      });
      expect(JSON.stringify(data)).not.toContain(sha256("private"));
    }
  } finally {
    enableCaches(false);
    await server.close();
  }
  const site = await createTestServer({ env: relayEnv });
  try {
    const response = await site.app.request(endpoint, { method: "POST" });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain(relayEnv.CLOUDFLARE_TUNNEL_API_TOKEN);
    expect((await site.app.request(endpoint, { method: "POST", body: "x".repeat(1025) })).status).toBe(413);
  } finally {
    await site.close();
  }
});

test("an already published server cannot be claimed by a visitor if its last account disappears", async () => {
  const origin = "https://d-01234567890123456789.teams.example";
  const server = await createTestServer({ env: { PUBLIC_TUNNEL: "on", PUBLIC_URL: origin, ALLOW_SIGNUP: "true" } });
  try {
    const web = browser(server);
    const result = await web("/api/auth/sign-up/email", {
      origin,
      json: { name: "Guest", email: "guest@example.com", password: "a-sample-password" },
    });
    expect(result.status).toBe(403);
    expect(await (await web("/api/app/auth-config")).json()).toMatchObject({ firstRun: false, signupOpen: false });
    expect(await server.db.select().from(schema.users)).toHaveLength(0);
  } finally {
    await server.close();
  }
});

test("the server trusts a verified HTTPS round trip, reopens its sealed identity and removes only on disable", async () => {
  const { http, requests, removed } = pair();
  const config = installation({ PORT: "4311" });
  let stopped = 0;
  const starts: string[] = [];
  const launch = async (options: { token: string }) => {
    starts.push(options.token);
    return {
      stop: async () => {
        stopped += 1;
      },
    };
  };
  const request = (async (input, init) => {
    if (String(input).startsWith(relayEnv.PUBLIC_URL)) return http(input, init);
    return tunnel?.guard(guarded(String(input))) ?? new Response("Wrong server");
  }) as typeof fetch;
  const options = { config, db, key, http: request, log, launch };
  const tunnel = await preparePublicTunnel(options);
  expect(tunnel?.status()).toBe("starting");
  const url = config.PUBLIC_URL;
  expect(url).toMatch(/^https:\/\/d-[0-9a-f]{20}\.teams\.example$/);
  expect(googleRelayOrigin(config)).toBe(relayEnv.PUBLIC_URL);
  expect(tunnel?.guard(guarded(url))?.status).toBe(503);
  expect(tunnel?.guard(guarded("http://127.0.0.1:4311/api/instance"))).toBeNull();
  try {
    await tunnel?.start();
    expect(tunnel?.status()).toBe("ready");
    expect(starts).toEqual([token]);
    expect(tunnel?.guard(guarded(url))).toBeNull();
    expect(await tunnel?.reserve("estudio-aurora")).toBe("ready");
    const shortcut = guarded("https://estudio-aurora.teams.example/owner?private=value#claim");
    const redirect = tunnel?.guard(shortcut);
    expect(redirect?.status).toBe(302);
    expect(redirect?.headers.get("location")).toBe(`${url}/#`);
    expect(tunnel?.guard(new Request(shortcut, { method: "POST" }))?.status).toBe(405);
    expect(config.PUBLIC_URL).toBe(url);
    expect(tunnel?.guard(guarded(url, "http"))?.status).toBe(403);
  } finally {
    await tunnel?.stop();
  }
  expect(stopped).toBe(1);
  expect(removed).toEqual([]);
  const [stored] = await db.select().from(schema.instanceTunnel);
  expect(stored?.publicUrl).toBe(url);
  expect(JSON.stringify(stored)).not.toContain(token);
  const again = await preparePublicTunnel({ ...options, config: installation() });
  expect(again?.status()).toBe("starting");
  expect(again?.alias()).toBe("estudio-aurora");
  expect(requests.filter((name) => name.startsWith("POST"))).toHaveLength(1);
  expect(await preparePublicTunnel({ ...options, config: testConfig() })).toBeNull();
  expect(removed).toEqual([new URL(url).hostname]);
  expect((await db.select().from(schema.instanceTunnel))[0]?.tunnelToken).toBeNull();
  expect((await db.select().from(schema.tunnelRelayInstallations))[0]?.tunnelId).toBeNull();
});

test("a failed first grant preserves the local Docker port and refuses a stale public host", async () => {
  const local = "http://localhost:3080";
  const config = installation({ PUBLIC_URL: local });
  const tunnel = await preparePublicTunnel({ db, key, log, config, http: unavailable });
  expect(tunnel?.status()).toBe("unavailable");
  expect(config.PUBLIC_URL).toBe(local);
  expect(googleRelayOrigin(config)).toBeNull();
  expect(tunnel?.guard(guarded(`${local}/api/instance`, "http"))).toBeNull();
  expect(tunnel?.guard(guarded("https://d-01234567890123456789.teams.example"))?.status).toBe(421);
  expect(tunnel?.guard(guarded("http://dougbot:3000/api/health", "http"))).toBeNull();
});

test("a failed Docker restart falls back to the published port, not the container port or a stale public URL", async () => {
  const saved = "https://d-01234567890123456789.teams.example";
  for (const [port, expected] of [
    ["3080", "http://localhost:3080"],
    ["80", "http://localhost"],
    ["", "http://localhost:3000"],
  ] as const) {
    const config = installation({
      PUBLIC_URL: saved,
      DOUG_COMPOSE_SERVICE: "dougbot",
      ...(port && { HOST_PORT: port }),
    });
    const tunnel = await preparePublicTunnel({ db, key, log, config, http: unavailable });
    expect(tunnel?.status()).toBe("unavailable");
    expect(config.PUBLIC_URL).toBe(expected);
    expect(googleRelayOrigin(config)).toBeNull();
    expect(tunnel?.guard(guarded(`${expected}/owner`, "http"))).toBeNull();
    expect(tunnel?.guard(guarded(`${saved}/owner`))?.status).toBe(421);
  }
});

test("loss of proof closes the public host until the same installation proves HTTPS again", async () => {
  const { http, requests } = pair();
  const config = installation();
  let reachable = true;
  const request = (async (input, init) => {
    if (String(input).startsWith(relayEnv.PUBLIC_URL)) return http(input, init);
    return reachable ? tunnel?.guard(guarded(String(input))) : new Response(null, { status: 204 });
  }) as typeof fetch;
  const tunnel = await preparePublicTunnel({
    db,
    key,
    log,
    config,
    http: request,
    launch: async () => ({ stop: async () => {} }),
  });
  const origin = config.PUBLIC_URL;
  const callback = guarded(`${origin}/api/auth/google-relay/callback`);
  const advance = async () => {
    vi.advanceTimersByTime(30_000);
    await new Promise<void>((done) => queueMicrotask(done));
  };
  vi.useFakeTimers();
  try {
    await tunnel?.start();
    expect(tunnel?.status()).toBe("ready");
    expect(tunnel?.guard(callback)).toBeNull();
    reachable = false;
    await advance();
    expect(tunnel?.status()).toBe("ready");
    await advance();
    await advance();
    expect(tunnel?.status()).toBe("unavailable");
    expect(tunnel?.guard(callback)?.status).toBe(503);
    expect(tunnel?.guard(guarded("http://127.0.0.1:3000/api/instance", "http"))).toBeNull();
    reachable = true;
    await advance();
    expect(tunnel?.status()).toBe("ready");
    expect(tunnel?.guard(callback)).toBeNull();
    expect(tunnel?.guard(guarded("https://another.teams.example"))?.status).toBe(421);
    expect(config.PUBLIC_URL).toBe(origin);
    expect(requests).toHaveLength(2);
  } finally {
    vi.useRealTimers();
    await tunnel?.stop();
  }
});

test("a restart while the relay is offline rechecks only the installation's saved HTTPS address", async () => {
  const { http } = pair();
  const first = installation();
  await preparePublicTunnel({ db, key, log, config: first, http });
  const stale = "https://d-01234567890123456789.teams.example";
  const config = installation({ PUBLIC_URL: stale });
  const probes: string[] = [];
  const request = (async (input, init) => {
    if (init?.method === "PUT") return new Response(null, { status: 503 });
    probes.push(new URL(String(input)).origin);
    return tunnel?.guard(guarded(String(input))) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  const started: string[] = [];
  const tunnel = await preparePublicTunnel({
    db,
    key,
    log,
    config,
    http: request,
    launch: async (options) => {
      started.push(options.token);
      return { stop: async () => {} };
    },
  });
  try {
    expect(tunnel?.status()).toBe("starting");
    expect(config.PUBLIC_URL).toBe(first.PUBLIC_URL);
    expect(tunnel?.guard(guarded(first.PUBLIC_URL))?.status).toBe(503);
    await tunnel?.start();
    expect(started).toEqual([token]);
    expect(probes).toEqual([first.PUBLIC_URL]);
    expect(tunnel?.status()).toBe("ready");
    expect(tunnel?.guard(guarded(stale))?.status).toBe(421);
    expect(tunnel?.guard(guarded(first.PUBLIC_URL))).toBeNull();
  } finally {
    await tunnel?.stop();
  }
  expect(tunnel?.guard(guarded(first.PUBLIC_URL))?.status).toBe(503);
});

test("a generic 200 is not our server; the relay and connector keys are not transferable", async () => {
  const { http } = pair();
  const request = (async (input, init) =>
    String(input).startsWith(relayEnv.PUBLIC_URL) ? http(input, init) : new Response("OK")) as typeof fetch;
  const options = { db, key, http: request, log, launch: async () => ({ stop: async () => {} }) };
  const tunnel = await preparePublicTunnel({ ...options, config: installation() });
  try {
    await tunnel?.start();
    expect(tunnel?.status()).toBe("starting");
  } finally {
    await tunnel?.stop();
  }
  const offline = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  const restart = { ...options, http: offline };
  expect((await preparePublicTunnel({ ...restart, config: installation() }))?.status()).toBe("starting");
  expect((await preparePublicTunnel({ ...restart, config: installation({ PORT: "4321" }) }))?.status()).toBe(
    "unavailable",
  );
  expect(
    (
      await preparePublicTunnel({ ...restart, config: installation({ TUNNEL_RELAY_URL: "https://other.example" }) })
    )?.status(),
  ).toBe("unavailable");
  expect(
    (
      await preparePublicTunnel({ ...restart, config: installation(), key: createLocalKeyWrapper("wrong".repeat(9)) })
    )?.status(),
  ).toBe("unavailable");
});

test("switching off clears the cached connector even offline and retries deletion on the next boot", async () => {
  const { http, removed } = pair();
  const options = { db, key, log, http };
  const offline = { ...options, http: unavailable };
  await preparePublicTunnel({ ...options, config: installation() });
  expect(await preparePublicTunnel({ ...offline, config: testConfig() })).toBeNull();
  expect((await db.select().from(schema.instanceTunnel))[0]).toMatchObject({ active: true, tunnelToken: null });
  expect((await preparePublicTunnel({ ...offline, config: installation() }))?.status()).toBe("unavailable");
  expect(await preparePublicTunnel({ ...options, config: testConfig() })).toBeNull();
  expect(removed).toHaveLength(1);
  expect((await db.select().from(schema.instanceTunnel))[0]?.active).toBe(false);
});

test("suspension invalidates the fallback before a subsequent relay outage", async () => {
  const { http } = pair();
  const options = { db, key, log, http };
  await preparePublicTunnel({ ...options, config: installation() });
  await db.update(schema.tunnelRelayInstallations).set({ suspendedAt: new Date() });
  expect((await preparePublicTunnel({ ...options, config: installation() }))?.status()).toBe("suspended");
  expect((await db.select().from(schema.instanceTunnel))[0]?.tunnelToken).toBeNull();
  expect((await preparePublicTunnel({ ...options, config: installation(), http: unavailable }))?.status()).toBe(
    "unavailable",
  );
});

test("password recovery in a separate process uses this boot's origin, not a stale environment or reservation", async () => {
  const { http, requests } = pair();
  const published = { HOST_PORT: "3080", DOUG_COMPOSE_SERVICE: "dougbot" };
  const local = "http://localhost:3080";
  const first = installation({ ...published, PUBLIC_URL: local });
  const options = { db, key, log, http };
  await preparePublicTunnel({ ...options, config: first });
  const saved = { ...published, PUBLIC_URL: first.PUBLIC_URL };
  expect(await commandOrigin(db, installation({ ...published, PUBLIC_URL: local }))).toBe(first.PUBLIC_URL);
  const changedPort = installation({ ...saved, PORT: "3201" });
  await preparePublicTunnel({ ...options, config: changedPort, http: unavailable });
  expect(changedPort.PUBLIC_URL).toBe(local);
  expect(await commandOrigin(db, installation({ ...saved, PORT: "3201" }))).toBe(local);
  await preparePublicTunnel({ ...options, config: installation(saved), http: unavailable });
  expect(await commandOrigin(db, installation(saved))).toBe(first.PUBLIC_URL);
  await db.update(schema.tunnelRelayInstallations).set({ suspendedAt: new Date() });
  await preparePublicTunnel({ ...options, config: installation(saved) });
  expect(await commandOrigin(db, installation(saved))).toBe(local);
  await db.update(schema.tunnelRelayInstallations).set({ suspendedAt: null });
  await preparePublicTunnel({ ...options, config: installation(saved) });
  expect(await commandOrigin(db, installation(saved))).toBe(first.PUBLIC_URL);
  expect(await commandOrigin(db, testConfig({ PUBLIC_URL: "https://own.example" }))).toBe("https://own.example");
  expect(requests.filter((name) => name.startsWith("POST"))).toHaveLength(1);
  expect(requests.filter((name) => name.startsWith("PUT"))).toHaveLength(3);
});

test("rejects forged origins, responses for other installations and malformed bearer credentials", async () => {
  const { call, register, relay, http } = pair();
  const { id, secret, auth } = await register();
  expect((await db.select().from(schema.tunnelRelayInstallations))[0]?.secretHash).toBe(sha256(secret));
  expect(
    (await relay.request("/instances", { method: "POST", headers: { origin: "https://evil.example" } })).status,
  ).toBe(403);
  for (const bearer of [undefined, auth.slice(1), `${id}.${"a".repeat(43)}`]) {
    expect((await call("/tunnel", "DELETE", bearer)).status).toBe(401);
  }
  for (const input of [
    { port: 22 },
    { port: 65536 },
    { port: 3000, service: "http://other" },
    { port: 3000, name: "support" },
  ]) {
    expect((await call("/tunnel", "PUT", auth, input)).status).toBe(400);
  }
  const forged = (async (input, init) =>
    init?.method === "PUT" ? Response.json({ url: "https://evil.example", token }) : http(input, init)) as typeof fetch;
  const result = await preparePublicTunnel({ db, key, log, config: installation(), http: forged });
  expect(result?.status()).toBe("unavailable");
});

test("one stable slot per installation, per-address limits, and capacity restored after disconnection", async () => {
  const { call, register, provider, removed } = pair();
  const first = await register();
  const second = await register();
  const issue = (auth: string) => call("/tunnel", "PUT", auth, { port: 3000 });
  const granted = await issue(first.auth);
  expect(granted.status).toBe(200);
  expect(granted.headers.get("cache-control")).toBe("no-store");
  expect(await (await issue(first.auth)).json()).toEqual(await granted.json());
  expect(await (await issue(second.auth)).json()).toMatchObject({ error: { code: "capacity" } });
  const service = tunnelService(db, relayConfig, provider);
  const days = (days: number) => new Date(Date.now() + days * 86_400_000);
  provider.connected = async () => true;
  await service.sweep(days(31));
  provider.connected = async () => false;
  await service.sweep(days(32));
  expect(removed).toEqual([]);
  await service.sweep(days(62));
  expect(removed).toHaveLength(1);
  expect((await issue(second.auth)).status).toBe(200);
  for (let index = 0; index < 3; index++) await register();
  expect((await call("/instances", "POST")).status).toBe(429);
});

test("the optional name is permanent and cannot be taken over after removal", async () => {
  const { call, register } = pair();
  const first = await register();
  const second = await register();
  const issue = (auth: string, alias?: string) => call("/tunnel", "PUT", auth, { port: 3000, alias });
  expect((await issue(first.auth)).status).toBe(200);
  expect((await issue(first.auth, "login")).status).toBe(400);
  expect((await issue(first.auth, "estudio-aurora")).status).toBe(200);
  expect((await issue(first.auth, "outro")).status).toBe(409);
  expect((await call("/tunnel", "DELETE", first.auth)).status).toBe(204);
  expect((await issue(second.auth)).status).toBe(200);
  expect((await issue(second.auth, "estudio-aurora")).status).toBe(409);
});

test("cleanup retries after partial provisioning; the API never echoes provider errors", async () => {
  const { http, provider, requests } = pair({
    connect: async () => {
      throw new TunnelCapacityError(token);
    },
    remove: async () => {
      throw new Error(token);
    },
  });
  const result = await preparePublicTunnel({ db, key, log, config: installation(), http });
  expect(result?.status()).toBe("capacity");
  expect(JSON.stringify(requests)).not.toContain(token);
  expect((await db.select().from(schema.tunnelRelayInstallations))[0]?.deleting).toBe(true);
  provider.remove = async () => {};
  expect(await tunnelService(db, relayConfig, provider).sweep()).toBe(0);
  expect((await db.select().from(schema.tunnelRelayInstallations))[0]?.reservedAt).toBeNull();
});

test("only an operator with write access can suspend, and no secret appears in the list", async () => {
  const { call, register } = pair();
  const { id, auth, secret } = await register();
  const operator = createOperatorApp({ db, config: relayConfig, log, version: "test" }, "write", "read");
  const path = "/api/operator/v1/tunnel-relay/installations";
  const standing = (role: string, suspended: boolean) =>
    operator.request(`${path}/${id}/standing`, {
      method: "PUT",
      headers: { authorization: `Bearer ${role}`, "content-type": "application/json" },
      body: JSON.stringify({ suspended }),
    });
  expect((await standing("read", true)).status).toBe(403);
  expect((await standing("write", true)).status).toBe(200);
  const listed = await operator.request(path, { headers: { authorization: "Bearer read" } });
  const data = await listed.text();
  expect(data).toContain(id);
  expect(data).not.toContain(sha256(secret));
  expect(data).not.toContain(secret);
  expect(await (await call("/tunnel", "PUT", auth, { port: 3000 })).json()).toMatchObject({
    error: { code: "suspended" },
  });
  expect((await standing("write", false)).status).toBe(200);
  expect((await call("/tunnel", "PUT", auth, { port: 3000 })).status).toBe(200);
});

test("Cloudflare ingress is loopback-only, DNS proxied, retries idempotent and unrelated records untouched", async () => {
  const requests: { method: string; path: string; body: unknown }[] = [];
  const ref = { installation: crypto.randomUUID(), hostname: "d-test.teams.example", tunnelId: null };
  const name = `dougbot-${ref.installation}`;
  let existing = false;
  let foreign = false;
  const http = (async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (
      url.origin !== "https://api.cloudflare.com" ||
      new Headers(init?.headers).get("authorization") !== `Bearer ${relayEnv.CLOUDFLARE_TUNNEL_API_TOKEN}`
    )
      throw new Error("Wrong provider");
    requests.push({ path: url.pathname, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    let result: unknown = {};
    if (method === "GET") {
      if (url.pathname.endsWith("/token")) result = token;
      else if (url.pathname.endsWith("/connections"))
        result = [{}, { conns: null }, { conns: [{ is_pending_reconnect: false }] }];
      else if (url.pathname.endsWith("/dns_records"))
        result = existing
          ? [
              {
                id: "c".repeat(32),
                name: ref.hostname,
                type: "CNAME",
                content: foreign ? "other.example" : `${tunnelId}.cfargotunnel.com`,
                proxied: true,
              },
            ]
          : [];
      else result = existing ? [{ name, id: tunnelId }] : [];
    } else if (method === "POST" && url.pathname.endsWith("/cfd_tunnel")) result = { name, id: tunnelId };
    return Response.json({ success: true, result });
  }) as typeof fetch;
  const provider = cloudflareTunnels(relayConfig, http);
  expect(await provider.connect(ref, 4311)).toEqual({ id: tunnelId, token });
  expect(requests.find(({ method }) => method === "PUT")?.body).toEqual({
    config: {
      ingress: [
        { hostname: ref.hostname, service: "http://127.0.0.1:4311", originRequest: { httpHostHeader: ref.hostname } },
        { service: "http_status:404" },
      ],
    },
  });
  expect(requests.at(-1)?.body).toMatchObject({
    proxied: true,
    type: "CNAME",
    content: `${tunnelId}.cfargotunnel.com`,
  });
  existing = true;
  await provider.connect(ref, 4312);
  expect(requests.filter(({ method }) => method === "POST")).toHaveLength(2);
  expect(await provider.connected(tunnelId)).toBe(true);
  foreign = true;
  await expect(provider.connect(ref, 4311)).rejects.toThrow();
  await provider.remove(ref);
  expect(requests.filter(({ method, path }) => method === "DELETE" && path.includes("dns_records"))).toHaveLength(0);
  foreign = false;
  await provider.remove(ref);
  expect(
    requests
      .filter(({ method }) => method === "DELETE")
      .slice(-3)
      .map(({ path }) => path.split("/").at(-1)),
  ).toEqual(["c".repeat(32), "connections", tunnelId]);
});

test("tunnelService.sweep uses bounded concurrency (<= 8) and cloudflareTunnels parallelizes hostname + alias DNS ops", async () => {
  const past = new Date(Date.now() - 2 * 3600_000);
  await db.insert(schema.tunnelRelayInstallations).values(
    Array.from({ length: 16 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      secretHash: sha256(`s-${i}`),
      reservedAt: past,
      tunnelId: `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      checkedAt: past,
      lastConnectedAt: past,
    })),
  );
  let active = 0;
  let peak = 0;
  let checked = 0;
  const provider: TunnelProvider = {
    connect: async () => ({ id: tunnelId, token }),
    remove: async () => {},
    connected: async () => {
      active++;
      peak = Math.max(peak, active);
      checked++;
      await Bun.sleep(20);
      active--;
      return true;
    },
  };
  const failed = await tunnelService(db, relayConfig, provider).sweep();
  expect(failed).toBe(0);
  expect(checked).toBe(16);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);

  // Cloudflare DNS lookups & deletes for [hostname, alias] run concurrently.
  let dnsActive = 0;
  let dnsPeak = 0;
  let deleteActive = 0;
  let deletePeak = 0;
  const ref = {
    installation: crypto.randomUUID(),
    hostname: "d-par.teams.example",
    alias: "acme-par.teams.example",
    tunnelId,
  };
  const http = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method === "GET" && url.pathname.endsWith("/dns_records")) {
      dnsActive++;
      dnsPeak = Math.max(dnsPeak, dnsActive);
      await Bun.sleep(20);
      dnsActive--;
      const host = url.searchParams.get("name") ?? "";
      return Response.json({
        success: true,
        result: [
          {
            id: host === ref.alias ? "d".repeat(32) : "c".repeat(32),
            name: host,
            type: "CNAME",
            content: `${tunnelId}.cfargotunnel.com`,
            proxied: true,
          },
        ],
      });
    }
    if (method === "DELETE" && url.pathname.includes("/dns_records/")) {
      deleteActive++;
      deletePeak = Math.max(deletePeak, deleteActive);
      await Bun.sleep(20);
      deleteActive--;
      return Response.json({ success: true, result: {} });
    }
    if (method === "GET" && url.pathname.endsWith("/token")) return Response.json({ success: true, result: token });
    if (method === "GET")
      return Response.json({ success: true, result: [{ id: tunnelId, name: `dougbot-${ref.installation}` }] });
    return Response.json({ success: true, result: {} });
  }) as typeof fetch;
  const cf = cloudflareTunnels(relayConfig, http);
  await cf.connect(ref, 4311);
  expect(dnsPeak).toBe(2);
  await cf.remove(ref);
  expect(deletePeak).toBe(2);
});
