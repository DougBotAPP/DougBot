import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createMemoryRateLimiter } from "@dougbot/adapters";
import { type Database, eq, like, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { pinnedOwner } from "@dougbot/engine";
import { desktopChallenge } from "../src/desktop-sign-in";
import {
  betterAuthGoogle,
  type GoogleClaims,
  type GoogleSignIn,
  googleRelayRoutes,
  RELAY_CALLBACK_PATH,
  relayReturnOrigin,
} from "../src/routes/google-relay";
import type { TunnelStatus } from "../src/tunnel-address";
import { type Browser, browser, createTestServer, type TestServer } from "./harness";

/**
 * Google sign-in through DougBot's site (docs/adr/doug-0061-google-relay.md): the site's relay (start, Google's
 * return, the ticket traded once) and a server signing in through it under its own sign-up rules.
 */

const CLIENT_ID = "relay-client.apps.googleusercontent.com";
const BROKER = "https://dougbot.app";
const SERVER = "https://acme.example";
const RETURN = `${SERVER}${RELAY_CALLBACK_PATH}`;
const key = () => randomBytes(32).toString("base64url");
const s256 = (v: string) => createHash("sha256").update(v).digest("base64url");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const CLAIM = "claim-token-0123456789abcdefghijklmnopqrstu";
const MANAGED = { PUBLIC_TUNNEL: "on", OWNER_CLAIM_SHA256: sha256(CLAIM) };
const OWNER_START = "/api/auth/google-relay/owner";

test("the actual Google authorization URL binds the relay nonce, state and PKCE challenge", async () => {
  const provider = betterAuthGoogle(CLIENT_ID, "test-secret");
  const state = key();
  const nonce = key();
  const codeVerifier = key();
  const redirectURI = `${BROKER}/api/google-relay/callback`;
  const url = await provider.authorizationUrl({ state, nonce, codeVerifier, redirectURI });
  expect(url.origin).toBe("https://accounts.google.com");
  expect(url.searchParams.getAll("nonce")).toEqual([nonce]);
  expect(url.searchParams.get("state")).toBe(state);
  expect(url.searchParams.get("redirect_uri")).toBe(redirectURI);
  expect(url.searchParams.get("code_challenge")).toBe(s256(codeVerifier));
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
});

/** Google as the relay sees it: the authorization URL carries the relay's state and nonce; the code says who. */
function fakeGoogle(who: (nonce: string) => GoogleClaims | null = (nonce) => claimsFor("ana@acme.test", nonce)) {
  const nonces = new Map<string, string>();
  const google: GoogleSignIn = {
    async authorizationUrl({ state, nonce, redirectURI }) {
      nonces.set(state, nonce);
      return new URL(
        `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ state, redirect_uri: redirectURI })}`,
      );
    },
    async claims({ code, nonce }) {
      return code === "good-code" ? who(nonce) : null;
    },
  };
  return { google, nonces };
}

function claimsFor(email: string, nonce: string, extra: Partial<GoogleClaims> = {}): GoogleClaims {
  return {
    iss: "https://accounts.google.com",
    aud: CLIENT_ID,
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: `google-${email}`,
    email,
    email_verified: true,
    name: "Ana",
    picture: "https://lh3.googleusercontent.com/a/ana",
    nonce,
    ...extra,
  };
}

function broker(db: Database, google: GoogleSignIn) {
  return googleRelayRoutes({
    db,
    publicUrl: BROKER,
    clientId: CLIENT_ID,
    google,
    rateLimiter: createMemoryRateLimiter(),
  });
}

type Broker = ReturnType<typeof broker>;

/** The relay's start then Google's return: where the browser is sent back to, with the client's verifier. */
async function signInAtBroker(app: Broker, input: { return?: string; state?: string; code?: string } = {}) {
  const verifier = key();
  const state = input.state ?? key();
  const start = await app.request(
    `/start?${new URLSearchParams({ return: input.return ?? RETURN, state, code_challenge: s256(verifier) })}`,
  );
  expect(start.status).toBe(302);
  const google = new URL(start.headers.get("location") ?? "");
  expect(google.searchParams.get("redirect_uri")).toBe(`${BROKER}/api/google-relay/callback`);
  const relayState = google.searchParams.get("state") ?? "";
  const back = await app.request(
    `/callback?${new URLSearchParams({ code: input.code ?? "good-code", state: relayState })}`,
  );
  return { back, verifier, state };
}

const redeem = (app: Broker, body: Record<string, unknown>, origin = SERVER) =>
  app.request("/redeem", {
    method: "POST",
    headers: { "content-type": "application/json", origin, "x-forwarded-for": "203.0.113.9" },
    body: JSON.stringify(body),
  });

describe("the relay on DougBot's site", () => {
  let db: Database;
  let close: () => Promise<void>;
  beforeEach(async () => {
    ({ db, close } = await createTestDatabase());
  });
  afterEach(async () => {
    await close();
  });

  test("only an https server's own callback, exactly, may be the way back", async () => {
    expect(relayReturnOrigin(RETURN)).toBe(SERVER);
    for (const bad of [
      `http://acme.example${RELAY_CALLBACK_PATH}`,
      `${SERVER}/api/auth/callback/google`,
      `${SERVER}${RELAY_CALLBACK_PATH}/x`,
      `https://eve:pw@acme.example${RELAY_CALLBACK_PATH}`,
      `${RETURN}?next=https://evil.example`,
      `${RETURN}?`,
      `${SERVER}/other/..${RELAY_CALLBACK_PATH}`,
      `${SERVER}\\${RELAY_CALLBACK_PATH.slice(1)}`,
      `${RETURN}#frag`,
      `javascript:alert(1)`,
      "/api/auth/google-relay/callback",
      "",
    ]) {
      expect(relayReturnOrigin(bad)).toBeNull();
    }
    const app = broker(db, fakeGoogle().google);
    const challenge = s256(key());
    const start = (q: Record<string, string>) => app.request(`/start?${new URLSearchParams(q)}`);
    expect(
      (await start({ return: `http://acme.example${RELAY_CALLBACK_PATH}`, state: key(), code_challenge: challenge }))
        .status,
    ).toBe(400);
    expect((await start({ return: `${RETURN}?x=1`, state: key(), code_challenge: challenge })).status).toBe(400);
    expect((await start({ return: RETURN, state: "short", code_challenge: challenge })).status).toBe(400);
    expect((await start({ return: RETURN, state: key(), code_challenge: "nope" })).status).toBe(400);
    expect(
      (await start({ return: RETURN, state: key(), code_challenge: challenge, code_challenge_method: "plain" })).status,
    ).toBe(400);
    // Nothing kept for a refused start.
    expect(await db.select().from(schema.verifications)).toEqual([]);
  });

  test("Google's return becomes a ticket for the asking server, traded once with its verifier", async () => {
    const app = broker(db, fakeGoogle().google);
    const { back, verifier, state } = await signInAtBroker(app);
    expect(back.status).toBe(302);
    const to = new URL(back.headers.get("location") ?? "");
    expect(`${to.origin}${to.pathname}`).toBe(RETURN);
    expect(to.searchParams.get("state")).toBe(state);
    const ticket = to.searchParams.get("ticket") ?? "";
    // Only its hash is kept, and the pending sign-in is gone.
    const rows = await db.select().from(schema.verifications);
    expect(rows.map((r) => r.identifier)).toEqual([`google-relay:ticket:${sha256(ticket)}`]);
    expect(rows[0]?.value).not.toContain(ticket);

    const res = await redeem(app, { ticket, code_verifier: verifier, origin: SERVER });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      sub: "google-ana@acme.test",
      email: "ana@acme.test",
      emailVerified: true,
      name: "Ana",
      image: "https://lh3.googleusercontent.com/a/ana",
    });
    // Single use, and nothing left behind.
    expect((await redeem(app, { ticket, code_verifier: verifier, origin: SERVER })).status).toBe(400);
    expect(await db.select().from(schema.verifications)).toEqual([]);
  });

  test("a ticket is refused with another verifier, for another server, or once expired", async () => {
    const app = broker(db, fakeGoogle().google);
    const { back, verifier } = await signInAtBroker(app);
    const ticket = new URL(back.headers.get("location") ?? "").searchParams.get("ticket") ?? "";
    expect((await redeem(app, { ticket, code_verifier: key(), origin: SERVER })).status).toBe(400);
    expect((await redeem(app, { ticket, code_verifier: verifier, origin: "https://evil.example" })).status).toBe(400);
    expect((await redeem(app, { ticket, code_verifier: verifier }, "https://evil.example")).status).toBe(400);
    expect((await redeem(app, { ticket, code_verifier: verifier, origin: `${SERVER}/` })).status).toBe(400);
    expect((await redeem(app, { ticket, code_verifier: verifier, origin: "http://acme.example" })).status).toBe(400);
    // Still there for its own server until it expires.
    await db
      .update(schema.verifications)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(like(schema.verifications.identifier, "google-relay:ticket:%"));
    expect((await redeem(app, { ticket, code_verifier: verifier, origin: SERVER })).status).toBe(400);

    // The Origin header alone names the server when the body doesn't.
    const again = await signInAtBroker(app);
    const second = new URL(again.back.headers.get("location") ?? "").searchParams.get("ticket") ?? "";
    expect((await redeem(app, { ticket: second, code_verifier: again.verifier })).status).toBe(200);
  });

  test("an address Google didn't confirm, or a token not for this client, makes no ticket", async () => {
    const unverified = broker(
      db,
      fakeGoogle((nonce) => claimsFor("ana@acme.test", nonce, { email_verified: false })).google,
    );
    const a = await signInAtBroker(unverified);
    const back = new URL(a.back.headers.get("location") ?? "");
    expect(back.searchParams.get("error")).toBe("email_not_verified");
    expect(back.searchParams.get("state")).toBe(a.state);
    expect(back.searchParams.get("ticket")).toBeNull();

    const otherClient = broker(db, fakeGoogle((nonce) => claimsFor("ana@acme.test", nonce, { aud: "other" })).google);
    const b = await signInAtBroker(otherClient);
    expect(new URL(b.back.headers.get("location") ?? "").searchParams.get("error")).toBe("unable_to_get_user_info");

    const replayed = broker(db, fakeGoogle(() => claimsFor("ana@acme.test", "another-sign-in")).google);
    const c = await signInAtBroker(replayed);
    expect(new URL(c.back.headers.get("location") ?? "").searchParams.get("error")).toBe("unable_to_get_user_info");

    const refused = await signInAtBroker(broker(db, fakeGoogle().google), { code: "bad-code" });
    expect(new URL(refused.back.headers.get("location") ?? "").searchParams.get("error")).toBe("invalid_code");
    expect(await db.select().from(schema.verifications)).toEqual([]);

    // A return for no pending sign-in goes nowhere.
    const lost = await broker(db, fakeGoogle().google).request(`/callback?code=good-code&state=${key()}`);
    expect(lost.status).toBe(400);
  });

  test("sweep is throttled to once per 60s in background instead of blocking every /start", async () => {
    let clock = 1_000_000;
    let deleteCount = 0;
    const origDelete = db.delete.bind(db);
    (db as unknown as { delete: typeof db.delete }).delete = ((...args: Parameters<typeof db.delete>) => {
      deleteCount++;
      return origDelete(...args);
    }) as typeof db.delete;
    try {
      const app = googleRelayRoutes({
        db,
        publicUrl: BROKER,
        clientId: CLIENT_ID,
        google: fakeGoogle().google,
        rateLimiter: createMemoryRateLimiter(),
        now: () => clock,
      });
      const start = () =>
        app.request(`/start?${new URLSearchParams({ return: RETURN, state: key(), code_challenge: s256(key()) })}`);

      // First /start triggers 1 background sweep; subsequent ones within 60s trigger 0.
      expect((await start()).status).toBe(302);
      await Bun.sleep(20);
      expect(deleteCount).toBe(1);

      clock += 30_000;
      for (let i = 0; i < 4; i++) expect((await start()).status).toBe(302);
      await Bun.sleep(20);
      expect(deleteCount).toBe(1);

      // Past 60s, the next /start triggers another sweep.
      clock += 31_000;
      expect((await start()).status).toBe(302);
      await Bun.sleep(20);
      expect(deleteCount).toBe(2);
    } finally {
      db.delete = origDelete;
    }
  });
});

describe("a server signing in through the relay", () => {
  let t: TestServer;
  afterEach(async () => {
    const current = t;
    t = undefined as unknown as TestServer;
    await current?.close();
  });

  /** A server at SERVER whose relay is a broker on its own database, reached through `fetch`. */
  async function serverWithRelay(
    env: Record<string, string> = {},
    google = fakeGoogle().google,
    publicTunnelStatus?: () => TunnelStatus,
  ) {
    const relayDb = await createTestDatabase();
    const app = broker(relayDb.db, google);
    const redeemed: string[] = [];
    const relayFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url !== `${BROKER}/api/google-relay/redeem`) throw new Error(`unexpected fetch: ${url}`);
      redeemed.push(JSON.stringify({ url, headers: init?.headers, body: init?.body }));
      return app.request("/redeem", init);
    }) as typeof fetch;
    t = await createTestServer({
      env: { PUBLIC_URL: SERVER, ...env },
      googleRelayFetch: relayFetch,
      publicTunnelStatus,
    });
    const closeServer = t.close;
    t.close = async () => {
      await closeServer();
      await relayDb.close();
    };
    return { app, redeemed };
  }

  async function googleReturn(app: Broker, toRelay: URL, origin = SERVER) {
    expect(`${toRelay.origin}${toRelay.pathname}`).toBe(`${BROKER}/api/google-relay/start`);
    expect(toRelay.searchParams.get("return")).toBe(`${origin}${RELAY_CALLBACK_PATH}`);
    const atRelay = await app.request(`/start?${toRelay.searchParams}`);
    const google = new URL(atRelay.headers.get("location") ?? "");
    expect(google.searchParams.get("redirect_uri")).toBe(`${BROKER}/api/google-relay/callback`);
    const relayState = google.searchParams.get("state") ?? "";
    return new URL((await app.request(`/callback?code=good-code&state=${relayState}`)).headers.get("location") ?? "");
  }

  /** "Continue with Google" through the relay: where the browser lands back on the server, and that browser. */
  async function continueWithGoogle(app: Broker, redirect = "/org/start", more: Record<string, string> = {}) {
    const web = browser(t);
    const start = await web(`/api/auth/google-relay/start?${new URLSearchParams({ redirect, ...more })}`);
    expect(start.status).toBe(302);
    const back = await googleReturn(app, new URL(start.headers.get("location") ?? ""));
    const landed = await web(`${back.pathname}${back.search}`);
    expect(landed.status).toBe(302);
    return { location: landed.headers.get("location") ?? "", web, back };
  }

  const session = async (web: ReturnType<typeof browser>) =>
    (await (await web("/api/auth/get-session")).json()) as { user?: { email: string } } | null;

  const ownerStart = (web: Browser, token = CLAIM, origin: string | null = SERVER) =>
    web(OWNER_START, { origin, json: { token } });

  async function pendingOwner(app: Broker, web: Browser) {
    const response = await ownerStart(web);
    expect(response.status).toBe(200);
    const start = (await response.json()) as { url: string; redirect: boolean };
    expect(start.redirect).toBe(true);
    const toRelay = new URL(start.url);
    expect([...toRelay.searchParams.keys()].sort()).toEqual([
      "code_challenge",
      "code_challenge_method",
      "return",
      "state",
    ]);
    expect(start.url).not.toContain(CLAIM);
    expect(start.url).not.toContain(sha256(CLAIM));
    const [cookie] = response.headers.getSetCookie();
    expect(cookie).toMatch(/^__Host-dougbot_google_relay=.+; /);
    expect(cookie).toContain("Max-Age=600");
    expect(cookie).toContain("Path=/;");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).not.toContain("Domain=");
    expect(cookie).not.toContain(CLAIM);
    expect(cookie).not.toContain(sha256(CLAIM));
    const back = await googleReturn(app, toRelay);
    return `${back.pathname}${back.search}`;
  }

  test("the sign-in page offers Google through the relay only where it is on", async () => {
    await serverWithRelay();
    const config = await (await t.app.request("/api/app/auth-config")).json();
    expect(config).toMatchObject({ googleRelay: true, socialProviders: { google: false } });
    await t.close();
    t = await createTestServer({ env: { ...MANAGED, PUBLIC_URL: SERVER, GOOGLE_RELAY_URL: "off" } });
    expect(await (await t.app.request("/api/app/auth-config")).json()).toMatchObject({
      googleRelay: false,
      ownerGoogle: false,
    });
    expect((await t.app.request("/api/auth/google-relay/start")).status).toBe(404);
    expect((await ownerStart(browser(t))).status).toBe(404);
    await t.close();
    t = await createTestServer({
      env: { ...MANAGED, PUBLIC_URL: SERVER, GOOGLE_CLIENT_ID: "own", GOOGLE_CLIENT_SECRET: "own" },
    });
    expect(await (await t.app.request("/api/app/auth-config")).json()).toMatchObject({
      googleRelay: false,
      ownerGoogle: false,
      socialProviders: { google: true },
    });
    expect((await ownerStart(browser(t))).status).toBe(404);
    await t.close();
    // The relay can only send people back to an https address.
    t = await createTestServer({ env: { ...MANAGED, PUBLIC_URL: "http://localhost:3000" } });
    expect(await (await t.app.request("/api/app/auth-config")).json()).toMatchObject({
      googleRelay: false,
      ownerGoogle: false,
    });
  });

  test("a return without this browser's state is refused before the relay is asked", async () => {
    const { app, redeemed } = await serverWithRelay();
    const stranger = browser(t);
    const none = await stranger(`/api/auth/google-relay/callback?ticket=${key()}&state=${key()}`);
    expect(none.headers.get("location")).toBe(`${SERVER}/login?error=state_mismatch`);

    // A ticket made for another browser's sign-in, landed in this one.
    const web = browser(t);
    await web("/api/auth/google-relay/start?redirect=/");
    const other = await continueWithGoogle(app);
    const swapped = await web(`/api/auth/google-relay/callback?${other.back.searchParams}`);
    expect(swapped.headers.get("location")).toBe(`${SERVER}/login?error=state_mismatch`);
    expect(redeemed).toHaveLength(1);
  });

  test("a trusted alias starts on the canonical HTTPS origin before setting the state cookie", async () => {
    const origin = "https://team.example:8443";
    const { app, redeemed } = await serverWithRelay({ PUBLIC_URL: origin, EXTRA_TRUSTED_ORIGINS: SERVER });
    const page = "/invite/abc?tab=team";
    const path = `/api/auth/google-relay/start?${new URLSearchParams({ redirect: page })}`;
    const move = await browser(t)(path, { headers: { host: new URL(SERVER).host }, origin: null });
    expect(move.headers.get("location")).toBe(`${origin}${path}`);
    expect(move.headers.getSetCookie()).toHaveLength(0);
    const web = browser(t);
    const start = await web(path, { headers: { host: new URL(origin).host }, origin: null });
    const back = await googleReturn(app, new URL(start.headers.get("location") ?? ""), origin);
    expect(back.origin).toBe(origin);
    const landed = await web(`${back.pathname}${back.search}`, { origin: null });
    expect(landed.headers.get("location")).toBe(page);
    expect(redeemed).toHaveLength(1);
    expect(redeemed[0]).toContain(origin);
    expect(await session(web)).toMatchObject({ user: { email: "ana@acme.test" } });
  });

  test("a pending owner return stays bound to its installation, port and relay across restarts", async () => {
    const { app } = await serverWithRelay(MANAGED);
    const web = browser(t);
    const back = await pendingOwner(app, web);
    const attempts: string[] = [];
    const record = (async (input: string | Request | URL) => {
      attempts.push(String(input));
      return new Response(null, { status: 400 });
    }) as typeof fetch;
    for (const [origin, relay] of [
      [SERVER, "https://new-relay.example"],
      [`${SERVER}:8443`, BROKER],
      ["https://other.example", BROKER],
    ] as const) {
      const changed = await createTestServer({
        env: { ...MANAGED, PUBLIC_URL: origin, GOOGLE_RELAY_URL: relay },
        googleRelayFetch: record,
      });
      try {
        const result = await changed.app.request(back, { headers: { cookie: web.cookie() } });
        expect(attempts).toEqual([]);
        expect(result.headers.get("location")).toBe(`${origin}/login?error=state_mismatch`);
        expect(await pinnedOwner(changed.db)).toBeNull();
      } finally {
        await changed.close();
      }
    }
    expect((await web(back)).headers.get("location")).toBe("/onboarding");
  });

  test("a managed server never starts or completes a Google session on its Docker loopback host", async () => {
    const { app, redeemed } = await serverWithRelay(MANAGED);
    const headers = { host: "localhost:3080" };
    const web = browser(t);
    const path = "/api/auth/google-relay/start?redirect=%2Finvite%2Fteam";
    const moved = await web(path, { headers, origin: null });
    expect(moved.headers.get("location")).toBe(`${SERVER}${path}`);
    expect(moved.headers.getSetCookie()).toHaveLength(0);
    expect((await web(OWNER_START, { headers, origin: SERVER, json: { token: CLAIM } })).status).toBe(403);
    const back = await pendingOwner(app, web);
    const refused = await web(back, { headers, origin: null });
    expect(refused.headers.get("location")).toBe(`${SERVER}/login?error=state_mismatch`);
    expect(refused.headers.getSetCookie()).toHaveLength(0);
    expect(redeemed).toHaveLength(0);
    const accepted = await web(back, { headers: { host: new URL(SERVER).host }, origin: null });
    expect(accepted.headers.get("location")).toBe("/onboarding");
    expect(redeemed).toHaveLength(1);
  });

  test("a late Google callback does not cancel the fresh sign-in after reconnecting", async () => {
    const { app, redeemed } = await serverWithRelay(MANAGED);
    const web = browser(t);
    const stale = await pendingOwner(app, web);
    const fresh = await pendingOwner(app, web);
    expect((await web(stale)).headers.get("location")).toBe(`${SERVER}/login?error=state_mismatch`);
    expect(redeemed).toHaveLength(0);
    expect((await web(fresh)).headers.get("location")).toBe("/onboarding");
    expect(redeemed).toHaveLength(1);
    expect((await web(fresh)).headers.get("location")).toBe(`${SERVER}/login?error=state_mismatch`);
    expect(await t.db.select().from(schema.users)).toHaveLength(1);
  });

  test("after Google fails the private link still works with a password, not a public signup", async () => {
    const { app, redeemed } = await serverWithRelay(MANAGED, fakeGoogle(() => null).google);
    const web = browser(t);
    const back = await pendingOwner(app, web);
    expect((await web(back)).headers.get("location")).toBe(`${SERVER}/login?error=invalid_code`);
    expect(redeemed).toHaveLength(0);
    expect(await session(web)).toBeNull();
    expect(await (await web("/api/app/auth-config")).json()).toMatchObject({ ownerClaim: true, signupOpen: false });
    const credentials = { email: "bia@acme.test", name: "Bia", password: "correct horse battery" };
    expect((await web("/api/auth/sign-up/email", { origin: SERVER, json: credentials })).status).toBe(403);
    const claim = await web("/api/auth/owner-claim", { origin: SERVER, json: { token: CLAIM, ...credentials } });
    expect(claim.status).toBe(201);
    expect(await session(web)).toMatchObject({ user: { id: await pinnedOwner(t.db), email: credentials.email } });
    expect((await ownerStart(web)).status).toBe(409);
  });

  test("the account with that confirmed address signs in, and Google is linked to it", async () => {
    const { app } = await serverWithRelay();
    const { internalAdapter } = await t.auth.$context;
    const ana = await internalAdapter.createUser(
      { name: "Ana", email: "ana@acme.test", emailVerified: true },
      { method: "email-password" },
    );
    const { location, web } = await continueWithGoogle(app, "/org/start?tab=1");
    expect(location).toBe("/org/start?tab=1");
    expect((await session(web))?.user?.email).toBe("ana@acme.test");
    const accounts = await t.db.select().from(schema.accounts).where(eq(schema.accounts.userId, ana.id));
    expect(accounts.map((a) => [a.providerId, a.accountId])).toEqual([["google", "google-ana@acme.test"]]);
    // Again: the same account, no other.
    const again = await continueWithGoogle(app);
    expect((await session(again.web))?.user?.email).toBe("ana@acme.test");
    expect(await t.db.select().from(schema.users)).toHaveLength(1);
  });

  test("an account whose own address isn't confirmed isn't joined", async () => {
    const { app } = await serverWithRelay();
    const { internalAdapter } = await t.auth.$context;
    await internalAdapter.createUser({ name: "Ana", email: "ana@acme.test" }, { method: "email-password" });
    const { location, web } = await continueWithGoogle(app);
    expect(location).toBe(`${SERVER}/login?error=account_not_linked&email=ana%40acme.test`);
    expect(await session(web)).toBeNull();
  });

  test("a desktop owner pairs only at a live address and keeps control of the unverified email", async () => {
    let status: TunnelStatus = "starting";
    const { app } = await serverWithRelay(
      { INSTALL_MODE: "desktop", PUBLIC_TUNNEL: "on", OWNER_KEY_SHA256: sha256(CLAIM) },
      undefined,
      () => status,
    );
    const email = "ana@acme.test";
    const created = await browser(t)("/api/auth/owner-key", { origin: null, json: { key: CLAIM, name: "Ana", email } });
    expect(created.status).toBe(200);
    const { userId, token } = (await created.json()) as { userId: string; token: string };
    const desktop = browser(t);
    const exchange = "/api/auth/sign-in/one-time-token";
    expect((await desktop(exchange, { origin: SERVER, json: { token } })).status).toBe(200);
    const mint = () => desktop("/api/app/phone-sign-in", { origin: SERVER, json: {} });
    expect((await mint()).status).toBe(503);
    status = "unavailable";
    expect((await mint()).status).toBe(503);
    expect(
      await t.db.select().from(schema.verifications).where(like(schema.verifications.identifier, "phone-sign-in:%")),
    ).toHaveLength(0);
    status = "ready";
    const qr = await mint();
    expect(qr.status).toBe(201);
    const code = (await qr.json()) as { token: string; server: string };
    expect(code.server).toBe(SERVER);
    const trade = {
      origin: null,
      headers: { "x-dougbot-client": "mobile", "expo-origin": "agenteschat://" },
      json: { token: code.token },
    };
    const phone = browser(t);
    const paired = await phone(exchange, trade);
    expect(paired.status).toBe(200);
    expect(paired.headers.getSetCookie().some((cookie) => cookie.startsWith("__Host-"))).toBe(true);
    expect(await (await phone("/api/app/me")).json()).toMatchObject({
      user: { id: userId, email, hasPassword: false },
    });
    expect((await browser(t)(exchange, trade)).status).toBe(401);
    const { location, web } = await continueWithGoogle(app);
    expect(location).toBe(`${SERVER}/login?error=account_not_linked&email=ana%40acme.test`);
    expect(await session(web)).toBeNull();
    const password = "correct horse battery";
    expect((await desktop("/api/app/me/password", { origin: SERVER, json: { password } })).status).toBe(204);
    expect((await web("/api/auth/sign-in/email", { origin: SERVER, json: { email, password } })).status).toBe(200);
    expect(await session(web)).toMatchObject({ user: { id: userId, email } });
    expect(await t.db.select().from(schema.users)).toHaveLength(1);
  });

  test("the desktop gets a separate managed session only after Google and the matching browser confirmation", async () => {
    const { app } = await serverWithRelay(MANAGED);
    const owner = browser(t);
    await owner(await pendingOwner(app, owner), { origin: null });
    const desktop = browser(t);
    const verifier = key();
    const opened = await desktop("/api/auth/desktop/open", { origin: SERVER, json: { challenge: s256(verifier) } });
    const { requestId, code } = (await opened.json()) as { requestId: string; code: string };
    const redirect = `/desktop/sign-in?provider=google&request=${requestId}&done=1`;
    const { web, location } = await continueWithGoogle(app, redirect);
    expect(location).toBe(redirect);
    const request = { origin: SERVER, json: { requestId } };
    expect(await (await web("/api/auth/desktop/request", request)).json()).toEqual({ code });
    const redeem = () => desktop("/api/auth/desktop/redeem", { origin: SERVER, json: { verifier } });
    expect(await (await redeem()).json()).toEqual({ signedIn: false });
    expect(await session(desktop)).toBeNull();
    expect(await (await web("/api/auth/desktop/handoff", request)).json()).toEqual({ ok: true });
    const pickedUp = await redeem();
    expect(await pickedUp.json()).toEqual({ signedIn: true });
    expect(pickedUp.headers.getSetCookie().some((cookie) => cookie.startsWith("__Host-"))).toBe(true);
    expect(await session(desktop)).toMatchObject({ user: { id: await pinnedOwner(t.db) } });
    expect((await session(desktop))?.user).toEqual((await session(web))?.user);
    expect(await (await redeem()).json()).toEqual({ signedIn: false });
    expect(await t.db.select().from(schema.users)).toHaveLength(1);
  });

  test("a Google refusal keeps the desktop request but never confirms it or forwards private parameters", async () => {
    const { app } = await serverWithRelay(MANAGED);
    const desktop = browser(t);
    const verifier = key();
    const opened = await desktop("/api/auth/desktop/open", { origin: SERVER, json: { challenge: s256(verifier) } });
    const { requestId } = (await opened.json()) as { requestId: string };
    const path = `/desktop/sign-in?provider=google&request=${requestId}`;
    const redirect = `${path}&done=1&access=${key()}#sensitive`;
    const web = browser(t);
    const start = await web(`/api/auth/google-relay/start?${new URLSearchParams({ redirect })}`);
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
    const denied = await web(`${RELAY_CALLBACK_PATH}?error=access_denied&state=${state}`);
    expect(denied.headers.get("location")).toBe(`${SERVER}${path}&error=access_denied`);
    expect(await session(web)).toBeNull();
    const refused = await continueWithGoogle(app, redirect);
    expect(refused.location).toBe(`${SERVER}${path}&error=OWNER_CLAIM_REQUIRED`);
    expect(await session(refused.web)).toBeNull();
    const result = await desktop("/api/auth/desktop/redeem", { origin: SERVER, json: { verifier } });
    expect(await result.json()).toEqual({ signedIn: false });
    const invalid = await continueWithGoogle(app, "/desktop/sign-in?provider=google&request=bad&done=1");
    expect(invalid.location).toBe(`${SERVER}/login?error=OWNER_CLAIM_REQUIRED`);
  });

  test("the first account on an open server is made, as with Google's own sign-in", async () => {
    const { app } = await serverWithRelay();
    const { location, web } = await continueWithGoogle(app);
    expect(location).toBe("/org/start");
    expect((await session(web))?.user?.email).toBe("ana@acme.test");
    const [user] = await t.db.select().from(schema.users);
    expect(user).toMatchObject({ email: "ana@acme.test", emailVerified: true });
  });

  test("an invite-only server refuses a new address with the same screen", async () => {
    const { app } = await serverWithRelay({}, fakeGoogle((nonce) => claimsFor("bia@acme.test", nonce)).google);
    const { internalAdapter } = await t.auth.$context;
    await internalAdapter.createUser(
      { name: "Ana", email: "ana@acme.test", emailVerified: true },
      { method: "email-password" },
    );
    const { location, web } = await continueWithGoogle(app);
    expect(location).toBe(`${SERVER}/login?error=SIGNUP_CLOSED`);
    expect(await session(web)).toBeNull();
    expect((await t.db.select().from(schema.users)).map((u) => u.email)).toEqual(["ana@acme.test"]);
  });

  test("without a public tunnel the owner link stays password-only, even with the relay", async () => {
    const { app } = await serverWithRelay({ OWNER_CLAIM_SHA256: sha256(CLAIM) });
    expect(await (await t.app.request("/api/app/auth-config")).json()).toMatchObject({ ownerGoogle: false });
    expect((await ownerStart(browser(t))).status).toBe(404);
    const start = await browser(t)("/api/auth/google-relay/start");
    expect(start.headers.get("set-cookie")).toMatch(/^dougbot_google_relay=.+; Path=\/api\/auth\/google-relay;/);
    const { location, web } = await continueWithGoogle(app);
    expect(location).toBe(`${SERVER}/login?error=OWNER_CLAIM_REQUIRED`);
    expect(await session(web)).toBeNull();
    expect(await t.db.select().from(schema.users)).toEqual([]);
  });

  test("only the managed server's same-origin owner POST can start a Google claim", async () => {
    const { app } = await serverWithRelay({ ...MANAGED, ALLOW_SIGNUP: "true" });
    const web = browser(t);
    expect(await (await web("/api/app/auth-config")).json()).toMatchObject({ ownerClaim: true, ownerGoogle: true });
    expect((await ownerStart(web, key())).status).toBe(401);
    expect((await ownerStart(web, CLAIM, null)).status).toBe(403);
    const native = await web(OWNER_START, { origin: null, headers: { "expo-origin": SERVER }, json: { token: CLAIM } });
    expect(native.status).toBe(403);
    expect((await ownerStart(web, CLAIM, "https://other.example")).status).toBe(403);
    expect((await web(OWNER_START)).status).not.toBe(200);
    expect(web.cookie()).toBe("");
    const ordinary = await continueWithGoogle(app, "/invite/team", { access: key(), ownerProof: sha256(CLAIM) });
    expect(ordinary.location).toBe(`${SERVER}/login?error=OWNER_CLAIM_REQUIRED`);
    expect(await session(ordinary.web)).toBeNull();
    expect(await t.db.select().from(schema.users)).toEqual([]);
  });

  test("the Google adapter verifies signed tokens and completes ownership at the managed address, not the broker", async () => {
    const origin = "https://d-01234567890123456789.teams.example";
    const { app, redeemed } = await serverWithRelay(
      { ...MANAGED, PUBLIC_URL: origin },
      betterAuthGoogle(CLIENT_ID, "test-secret"),
    );
    const web = browser(t);
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: "jwk" }), alg: "RS256", kid: "test-key", use: "sig" };
    const part = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
    for (const correct of [false, true]) {
      const owner = await ownerStart(web, CLAIM, origin);
      const relay = new URL(((await owner.json()) as { url: string }).url);
      expect(relay.origin).toBe(BROKER);
      expect(relay.searchParams.get("return")).toBe(`${origin}${RELAY_CALLBACK_PATH}`);
      const start = await app.request(`/start${relay.search}`);
      const google = new URL(start.headers.get("location") ?? "");
      const nonce = google.searchParams.get("nonce");
      expect(nonce).toBeTruthy();
      const claims = claimsFor("ana@acme.test", correct ? (nonce ?? "") : key());
      const payload = `${part({ alg: jwk.alg, kid: jwk.kid })}.${part({ ...claims, iat: Math.floor(Date.now() / 1000) })}`;
      const signature = sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url");
      const real = globalThis.fetch;
      const exchanges: URLSearchParams[] = [];
      let callback: Response;
      try {
        globalThis.fetch = (async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [jwk] });
          if (url !== "https://oauth2.googleapis.com/token") throw new Error("Unexpected provider request");
          exchanges.push(new URLSearchParams(String(init?.body)));
          return Response.json({ token_type: "Bearer", access_token: "test", id_token: `${payload}.${signature}` });
        }) as typeof fetch;
        callback = await app.request(`/callback?code=good-code&state=${google.searchParams.get("state")}`);
      } finally {
        globalThis.fetch = real;
      }
      expect(exchanges).toHaveLength(1);
      expect(exchanges[0]?.get("redirect_uri")).toBe(`${BROKER}/api/google-relay/callback`);
      expect(s256(exchanges[0]?.get("code_verifier") ?? "")).toBe(google.searchParams.get("code_challenge") ?? "");
      const back = new URL(callback.headers.get("location") ?? "");
      expect(back.origin).toBe(origin);
      expect(back.searchParams.has("ticket")).toBe(correct);
      const result = await web(`${back.pathname}${back.search}`, { origin: null });
      expect(result.headers.get("location")).toBe(correct ? "/onboarding" : `${origin}/login?error=invalid_code`);
      if (!correct) {
        expect(await session(web)).toBeNull();
        expect(await pinnedOwner(t.db)).toBeNull();
      }
    }
    expect(redeemed).toHaveLength(1);
    expect(await session(web)).toMatchObject({ user: { id: await pinnedOwner(t.db), emailVerified: true } });
    expect(await t.db.select().from(schema.users)).toHaveLength(1);
  });

  test("a private claim creates a verified Google owner, signs in, and spends the claim", async () => {
    const { app, redeemed } = await serverWithRelay(MANAGED);
    const web = browser(t);
    const back = await pendingOwner(app, web);
    const missing = await browser(t)(back);
    expect(missing.headers.get("location")).toBe(`${SERVER}/login?error=state_mismatch`);
    expect(redeemed).toHaveLength(0);
    const landed = await web(back);
    expect(landed.headers.get("location")).toBe("/onboarding");
    expect(redeemed).toHaveLength(1);
    expect(redeemed[0]).not.toContain(CLAIM);
    expect(redeemed[0]).not.toContain(sha256(CLAIM));
    expect(
      landed.headers.getSetCookie().some((cookie) => cookie.startsWith("__Host-dougbot_google_relay=; Max-Age=0")),
    ).toBe(true);
    expect(await session(web)).toMatchObject({ user: { email: "ana@acme.test", emailVerified: true } });
    const owner = await pinnedOwner(t.db);
    expect(owner).toBeTruthy();
    expect(await t.db.select().from(schema.users)).toMatchObject([
      { id: owner, name: "Ana", image: "https://lh3.googleusercontent.com/a/ana" },
    ]);
    expect(await t.db.select().from(schema.accounts)).toMatchObject([
      { providerId: "google", accountId: "google-ana@acme.test", userId: owner, password: null },
    ]);
    expect((await web(back)).headers.get("location")).toBe(`${SERVER}/login?error=state_mismatch`);
    expect((await ownerStart(browser(t))).status).toBe(409);
    expect(await (await web("/api/app/auth-config")).json()).toMatchObject({ ownerClaim: false, ownerGoogle: false });
    const again = await continueWithGoogle(app);
    expect(await session(again.web)).toMatchObject({ user: { id: owner } });
    expect(await t.db.select().from(schema.users)).toHaveLength(1);
  });

  test("rotating the link voids a Google claim already in flight", async () => {
    const { app } = await serverWithRelay(MANAGED);
    const web = browser(t);
    const back = await pendingOwner(app, web);
    t.config.OWNER_CLAIM_SHA256 = sha256(key());
    expect((await web(back)).headers.get("location")).toBe(`${SERVER}/login?error=state_mismatch`);
    expect(await session(web)).toBeNull();
    expect(await t.db.select().from(schema.users)).toEqual([]);
  });

  test("a Google owner invites a teammate who returns to that workspace on the installation, never the broker", async () => {
    let email = "owner@acme.test";
    const { app } = await serverWithRelay(MANAGED, fakeGoogle((nonce) => claimsFor(email, nonce)).google);
    const owner = browser(t);
    const landed = await owner(await pendingOwner(app, owner), { origin: null });
    expect(landed.headers.get("location")).toBe("/onboarding");
    const made = await owner("/api/app/organizations", {
      origin: SERVER,
      json: { name: "Acme", timezone: "America/Sao_Paulo", finished: true },
    });
    expect(made.status).toBe(201);
    const { organization } = (await made.json()) as { organization: { id: string; role: string } };
    expect(organization.role).toBe("owner");
    const invited = await owner(`/api/app/organizations/${organization.id}/invitations`, {
      origin: SERVER,
      json: { email: "guest@acme.test", roleIds: [] },
    });
    expect(invited.status).toBe(201);
    const link = new URL(((await invited.json()) as { url: string }).url);
    expect(link.origin).toBe(SERVER);
    expect(link.pathname).toStartWith("/invite/");
    expect(link.href).not.toContain(CLAIM);
    email = "other@acme.test";
    const stranger = await continueWithGoogle(app, `${link.pathname}?join=1&mail=${key()}#sensitive`);
    const retry = new URL(stranger.location);
    expect(`${retry.origin}${retry.pathname}`).toBe(`${SERVER}/login`);
    expect(Object.fromEntries(retry.searchParams)).toEqual({ error: "SIGNUP_CLOSED", redirect: link.pathname });
    expect(retry.hash).toBe("");
    expect(await session(stranger.web)).toBeNull();
    email = "guest@acme.test";
    const guest = await continueWithGoogle(app, retry.searchParams.get("redirect") ?? "");
    expect(guest.location).toBe(link.pathname);
    const token = link.pathname.slice("/invite/".length);
    const joined = await guest.web(`/api/app/invitations/${token}/accept`, { origin: SERVER, json: {} });
    expect(joined.status).toBe(200);
    expect(await (await guest.web("/api/app/me")).json()).toMatchObject({
      user: { email, emailVerified: true },
      organizations: [{ id: organization.id, role: "member" }],
    });
    expect(await session(owner)).toMatchObject({ user: { email: "owner@acme.test" } });
    expect(await t.db.select().from(schema.users)).toHaveLength(2);
  });

  test("a password claim that wins during Google sign-in prevents even open signup on that return", async () => {
    const { app } = await serverWithRelay({ ...MANAGED, ALLOW_SIGNUP: "true" });
    const web = browser(t);
    const back = await pendingOwner(app, web);
    const password = await browser(t)("/api/auth/owner-claim", {
      origin: SERVER,
      json: { token: CLAIM, email: "bia@acme.test", name: "Bia", password: "correct horse battery" },
    });
    expect(password.status).toBe(201);
    expect((await web(back)).headers.get("location")).toBe(`${SERVER}/login?error=OWNER_EXISTS`);
    expect(await session(web)).toBeNull();
    expect(await t.db.select().from(schema.users)).toMatchObject([{ email: "bia@acme.test" }]);
    expect(await t.db.select().from(schema.accounts)).toMatchObject([{ providerId: "credential" }]);
  });

  test("an answer that says the address isn't confirmed signs no one in", async () => {
    const lying = (async () =>
      Response.json({
        sub: "s",
        email: "ana@acme.test",
        emailVerified: false,
        name: "Ana",
      })) as unknown as typeof fetch;
    t = await createTestServer({ env: { ...MANAGED, PUBLIC_URL: SERVER }, googleRelayFetch: lying });
    const web = browser(t);
    const start = await web("/api/auth/google-relay/start?redirect=/");
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const landed = await web(`/api/auth/google-relay/callback?ticket=${key()}&state=${state}`);
    expect(landed.headers.get("location")).toBe(`${SERVER}/login?error=email_not_verified`);
    const owner = (await (await ownerStart(web)).json()) as { url: string };
    const ownerState = new URL(owner.url).searchParams.get("state");
    const refused = await web(`/api/auth/google-relay/callback?ticket=${key()}&state=${ownerState}`);
    expect(refused.headers.get("location")).toBe(`${SERVER}/login?error=email_not_verified`);
    expect(await session(web)).toBeNull();
    expect(await t.db.select().from(schema.users)).toEqual([]);
  });
});

/**
 * The phone app's "Continue with Google" through the relay (docs/adr/doug-0061-google-relay.md, addendum 2026-12-07):
 * started with the app's challenge and a link into it, it leaves no session in the browser and goes back to the app
 * with a one-time code the app trades with its verifier, as the phone's own provider sign-ins do.
 */
describe("the phone app signing in through the relay", () => {
  let t: TestServer;
  afterEach(async () => {
    const current = t;
    t = undefined as unknown as TestServer;
    await current?.close();
  });

  const APP = "dougbot:///";
  const PHONE = { origin: null, headers: { "x-dougbot-client": "mobile" } };

  async function phoneServer(who?: (nonce: string) => GoogleClaims | null) {
    const relayDb = await createTestDatabase();
    const app = broker(relayDb.db, fakeGoogle(who).google);
    const relayFetch = (async (_input: string | URL | Request, init?: RequestInit) =>
      app.request("/redeem", init)) as typeof fetch;
    t = await createTestServer({ env: { PUBLIC_URL: SERVER }, googleRelayFetch: relayFetch });
    const closeServer = t.close;
    t.close = async () => {
      await closeServer();
      await relayDb.close();
    };
    return app;
  }

  /** The system browser's whole trip, from the app's start to the link back into the app. */
  async function onPhone(app: Broker, challenge: string) {
    const web = browser(t);
    const start = await web(`/api/auth/google-relay/start?${new URLSearchParams({ redirect: APP, challenge })}`);
    const toRelay = new URL(start.headers.get("location") ?? "");
    const atRelay = await app.request(`/start?${toRelay.searchParams}`);
    const relayState = new URL(atRelay.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const back = new URL(
      (await app.request(`/callback?code=good-code&state=${relayState}`)).headers.get("location") ?? "",
    );
    const landed = await web(`${back.pathname}${back.search}`);
    expect(landed.status).toBe(302);
    return { link: new URL(landed.headers.get("location") ?? ""), web, cookies: landed.headers.getSetCookie() };
  }

  const pair = () => {
    const verifier = key();
    return { verifier, challenge: desktopChallenge(verifier) };
  };

  const redeem = async (verifier: string, code: string) => {
    const phone = browser(t);
    const res = await phone("/api/auth/phone/redeem", { json: { verifier, code }, ...PHONE });
    return { body: (await res.json()) as { signedIn: boolean; error?: string }, phone };
  };

  test("the browser goes back to the app with a code, and keeps no session", async () => {
    const app = await phoneServer();
    const { verifier, challenge } = pair();
    const { link, web, cookies } = await onPhone(app, challenge);
    expect(`${link.protocol}//${link.pathname}`).toBe(APP);
    const code = link.searchParams.get("phone_code") ?? "";
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookies.some((c) => c.includes("session_token=") && !c.includes("Max-Age=0"))).toBe(false);
    expect(await (await web("/api/auth/get-session")).json()).toBeNull();

    const { body, phone } = await redeem(verifier, code);
    expect(body).toEqual({ signedIn: true });
    const session = (await (await phone("/api/auth/get-session", PHONE)).json()) as { user?: { email: string } };
    expect(session.user?.email).toBe("ana@acme.test");
  });

  test("the code is worth nothing with another verifier, and is spent once tried", async () => {
    const app = await phoneServer();
    const { challenge } = pair();
    const { link } = await onPhone(app, challenge);
    const code = link.searchParams.get("phone_code") ?? "";
    expect((await redeem(key(), code)).body).toEqual({ signedIn: false });
    expect((await redeem(key(), code)).body).toEqual({ signedIn: false });
  });

  test("a refusal goes back to the app too, which says why", async () => {
    const app = await phoneServer((nonce) => claimsFor("bia@acme.test", nonce));
    const { internalAdapter } = await t.auth.$context;
    await internalAdapter.createUser(
      { name: "Ana", email: "ana@acme.test", emailVerified: true },
      { method: "email-password" },
    );
    const { verifier, challenge } = pair();
    const { link } = await onPhone(app, challenge);
    expect(`${link.protocol}//${link.pathname}`).toBe(APP);
    expect((await redeem(verifier, link.searchParams.get("phone_code") ?? "")).body).toEqual({
      signedIn: false,
      error: "SIGNUP_CLOSED",
    });
  });

  test("a link into the app needs the app's challenge, and a web address never takes one", async () => {
    const app = await phoneServer();
    // No challenge: the app link is no way back, the sign-in lands on the site's start.
    const web = browser(t);
    const start = await web(`/api/auth/google-relay/start?${new URLSearchParams({ redirect: APP })}`);
    expect(start.status).toBe(302);
    const site = await (async () => {
      const toRelay = new URL(start.headers.get("location") ?? "");
      const atRelay = await app.request(`/start?${toRelay.searchParams}`);
      const relayState = new URL(atRelay.headers.get("location") ?? "").searchParams.get("state") ?? "";
      const back = new URL(
        (await app.request(`/callback?code=good-code&state=${relayState}`)).headers.get("location") ?? "",
      );
      return (await web(`${back.pathname}${back.search}`)).headers.get("location");
    })();
    expect(site).toBe("/");
    // A challenge with a web address: the web's sign-in, a session in that browser.
    const { challenge } = pair();
    const elsewhere = await web(
      `/api/auth/google-relay/start?${new URLSearchParams({ redirect: "https://evil.example/", challenge })}`,
    );
    expect(elsewhere.status).toBe(302);
  });
});
