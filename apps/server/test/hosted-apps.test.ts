import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { createMemoryRateLimiter } from "@dougbot/adapters";
import { APP_LIBRARY_FILES, APP_LIBRARY_VERSIONS } from "@dougbot/client/lib/local-app-libs";
import { APP_SHELL_CONFIG_ID, type AppShellConfig } from "@dougbot/client/lib/local-app-shell";
import { and, eq, like, schema, sql } from "@dougbot/db";
import {
  APP_SSO_CODE_MS,
  type AppManifestV1,
  CODE_EMAILS,
  CODE_TRIES,
  createAppInvite,
  createArtifact,
  loadHostedApp,
  mintAppSsoCode,
  type PublishAppInput,
  publishAppRelease,
  redeemAppSsoCode,
  removeMember,
  requestAppEmailOtp,
  saveLocalApp,
  setAppSitePaused,
  setOrgStanding,
  updateAppAccess,
  verifyAppEmailOtp,
} from "@dougbot/engine";
import { createApp } from "../src/app";
import { type AppsSite, createAppsSite } from "../src/apps-site";
import { threeFiles } from "../src/apps-site/libs";
import { createLogger } from "../src/logger";
import { createOperatorApp } from "../src/operator/app";
import {
  type Browser,
  browser,
  createTestServer,
  joinByInvitation,
  ORIGIN,
  seedOrg,
  signUp,
  type TestServer,
} from "./harness";

/**
 * Published apps at their own addresses (docs/adr/doug-0191-published-apps.md): what each door answers, to whom, and
 * what never crosses from an app to the workspace or to the app beside it. Requests go where `start.ts` sends them:
 * an app's host to the apps' site, everything else to the server.
 */

const DOMAIN = "example.net";
const OPERATOR = "operator-test-token-".padEnd(48, "x");
const MANIFEST: AppManifestV1 = {
  version: 1,
  description: "What the team keeps at hand",
  collections: [
    { name: "notes", preset: "shared", fields: { title: "string" } },
    { name: "prices", preset: "published", fields: { label: "string" } },
    { name: "inbox", preset: "inbox", fields: { message: "string" } },
    { name: "plans", preset: "team", fields: { title: "string" } },
  ],
  actions: [{ name: "refresh", label: "Refresh", collection: "notes" }],
};

let t: TestServer;
let site: AppsSite;
let owner: Browser;
let orgId: string;
let ownerId: string;
let channelId: string;
let agentId: string;
let count = 0;

beforeAll(async () => {
  t = await createTestServer({
    env: { APPS_DOMAIN: DOMAIN, ALLOW_SIGNUP: "true", OPERATOR_API_TOKEN: OPERATOR },
  });
  owner = browser(t);
  await signUp(owner, "owner@acme.test");
  ({ orgId, channelId, agentId } = await seedOrg(owner));
  ownerId = await userId("owner@acme.test");
});
afterAll(() => t.close());
beforeEach(() => {
  // Limits are per address, and every request here comes from the same one.
  t.adapters.rateLimiter = createMemoryRateLimiter();
  setDomain(DOMAIN);
});

/** A server with a domain for its apps, or one that keeps them in folders of its own address. */
function setDomain(domain: string | undefined, prefix?: string) {
  t.config.APPS_DOMAIN = domain;
  t.config.APPS_HOST_PREFIX = prefix;
  site = createAppsSite({ db: t.db, config: t.config, adapters: t.adapters });
}

async function userId(email: string) {
  const [user] = await t.db.select().from(schema.users).where(eq(schema.users.email, email));
  if (!user) throw new Error(`no user ${email}`);
  return user.id;
}

const deps = () => ({ db: t.db, pubsub: t.adapters.pubsub, artifacts: t.engine.artifacts });

async function publish(input: PublishAppInput = {}, page = "<p>private words of the page</p>", manifest = MANIFEST) {
  const slug = input.slug ?? `app-${++count}-x`;
  const actor = { type: "agent" as const, agentId, channelId };
  const source = await createArtifact(t.engine.artifacts, actor, orgId, {
    title: `Secret plans ${slug}`,
    channelId,
    content: { kind: "html", html: page },
  });
  const { app } = await saveLocalApp(deps(), ownerId, orgId, { artifactId: source.id, manifest });
  await publishAppRelease(deps(), ownerId, orgId, app.id, {
    visibility: "public",
    acknowledgeWarnings: true,
    ...input,
    slug,
  });
  return { slug, appId: app.id };
}

const hosted = async (slug: string) => {
  const app = await loadHostedApp(t.db, slug);
  if (!app) throw new Error(`no app ${slug}`);
  return app;
};

/** A request as `start.ts` routes it. */
const send = (req: Request) => (site.ownsHost(req) ? site.fetch(req) : Promise.resolve(t.app.fetch(req)));

interface Ask {
  method?: string;
  json?: unknown;
  body?: string;
  headers?: Record<string, string>;
}
/** Someone's browser at one app: keeps that app's cookies and sends its Origin, as a page of it would. */
function visitor(slug: string) {
  const subpath = !t.config.APPS_DOMAIN;
  const origin = subpath ? ORIGIN : `https://${t.config.APPS_HOST_PREFIX ?? ""}${slug}.${DOMAIN}`;
  const base = subpath ? `/a/${slug}` : "";
  const jar = new Map<string, string>();
  const ask = async (path: string, { method, json, body, headers }: Ask = {}) => {
    const url = new URL(path.startsWith("http") ? path : `${origin}${base}${path}`);
    const h = new Headers({ host: url.host, "accept-language": "en", ...headers });
    if (jar.size && !h.has("cookie")) h.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (json !== undefined) {
      if (!h.has("origin")) h.set("origin", origin);
      if (!h.has("content-type")) h.set("content-type", "application/json");
    }
    const res = await send(
      new Request(url.href, {
        method: method ?? (json !== undefined || body !== undefined ? "POST" : "GET"),
        headers: h,
        body: json !== undefined ? JSON.stringify(json) : body,
        redirect: "manual",
      }),
    );
    for (const cookie of res.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const at = pair.indexOf("=");
      if (/Max-Age=0/.test(cookie)) jar.delete(pair.slice(0, at));
      else jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return res;
  };
  return Object.assign(ask, { jar, origin, base, db: (op: string, json: object) => ask(`/_doug/db/${op}`, { json }) });
}
type Visitor = ReturnType<typeof visitor>;

const FRAME = { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" };
const codeOf = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
const me = async (v: Visitor) =>
  ((await (await v("/_doug/auth/me")).json()) as { user: AppShellConfig["principal"] }).user;
function shellOf(html: string): AppShellConfig {
  const json = new RegExp(`<script type="application/json" id="${APP_SHELL_CONFIG_ID}">(.*?)</script>`).exec(html)?.[1];
  return JSON.parse(json ?? "null") as AppShellConfig;
}

/** The whole way in, as a member's browser takes it: the app, the workspace, and back with a code. */
async function signInAs(member: Browser, v: Visitor, back = "/") {
  const start = await v(`/_doug/auth/start?return=${encodeURIComponent(back)}`);
  expect(start.status).toBe(302);
  const authorize = new URL(start.headers.get("location") ?? "");
  expect(authorize.origin).toBe(ORIGIN);
  const handed = await member(`${authorize.pathname}${authorize.search}`, { origin: null });
  if (handed.status !== 302) return handed;
  return v(handed.headers.get("location") ?? "");
}

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    state: randomBytes(32).toString("base64url"),
  };
};

async function lastCode(email: string) {
  const jobs = await t.db
    .select({ payload: schema.outbox.payload })
    .from(schema.outbox)
    .where(
      sql`${schema.outbox.payload}::text like ${`%${email}%`} and ${schema.outbox.payload}::text like '%app_code%'`,
    )
    .orderBy(sql`${schema.outbox.createdAt} desc`);
  return /"code"\s*:\s*"(\d{6})"/.exec(JSON.stringify(jobs[0]?.payload ?? {}))?.[1] ?? null;
}

async function signInByEmail(v: Visitor, email: string) {
  expect((await v("/_doug/auth/otp/request", { json: { email } })).status).toBe(200);
  const code = await lastCode(email.toLowerCase());
  if (!code) throw new Error(`no code went to ${email}`);
  return v("/_doug/auth/otp/verify", { json: { email, code } });
}

// ── Addresses ────────────────────────────────────────────────────────────────

test("the libraries' addresses carry the versions installed", async () => {
  for (const [lib, pkg] of [
    ["three", "three"],
    ["chart", "chart.js"],
  ] as const) {
    const installed = (await Bun.file(new URL(`../node_modules/${pkg}/package.json`, import.meta.url)).json()) as {
      version: string;
    };
    expect(APP_LIBRARY_VERSIONS[lib]).toBe(installed.version);
  }
});

test("a library is a global for a plain script and the same thing by name", async () => {
  // Run as a page's script would, with nothing of a browser: what it needs of one it asks for later.
  const { global, module } = threeFiles();
  const context = createContext({ console });
  runInContext(global, context);
  const said = runInContext(
    "const v = new THREE.Vector3(3, 4, 0); [THREE.REVISION, v.length(), typeof THREE.WebGLRenderer, Object.keys(THREE).length].join()",
    context,
  ) as string;
  // @ts-expect-error the package brings no types
  const real = (await import("three")) as unknown as Record<string, unknown>;
  expect(said).toBe([real.REVISION, 5, "function", Object.keys(real).length].join());
  const named = (/\{ (.*) \}/.exec(module)?.[1] ?? "").split(", ");
  expect(named.sort()).toEqual(Object.keys(real).sort());
  expect(() => threeFiles("export { a as b };", "")).toThrow();
});

test("an app's host is the app's alone: no API, no socket, no page of the workspace", async () => {
  const { slug } = await publish();
  const v = visitor(slug);
  expect((await v("/")).status).toBe(200);
  for (const path of ["/api", "/api/app/me", "/api/auth/get-session", "/api/health", "/api/ws", "/api/nothing"])
    expect((await v(path)).status).toBe(404);
  expect((await v("/api/app/organizations", { json: { name: "x" } })).status).toBe(404);
  for (const path of ["/", "/_doug/db/changes", "/api/ws"])
    expect((await v(path, { headers: { upgrade: "websocket", connection: "Upgrade" } })).status).toBe(404);
  for (const path of ["/sw.js", "/robots.txt", "/assets/index.js", "/_doug/nothing"])
    expect((await v(path)).status).toBe(404);
  // Every name under the domain, and the domain itself, stays out of the workspace.
  for (const host of [
    DOMAIN,
    `nobody-here.${DOMAIN}`,
    `a.b.${DOMAIN}`,
    `${DOMAIN}.`,
    `X_Y.${DOMAIN}`,
    `www.${DOMAIN}:443`,
  ]) {
    const res = await send(new Request(`https://${DOMAIN}/api/health`, { headers: { host } }));
    expect(res.status).toBe(404);
  }
  expect(site.ownsHost(new Request(ORIGIN, { headers: { host: `not${DOMAIN}` } }))).toBe(false);
  expect(site.ownsHost(new Request(ORIGIN, { headers: { host: "localhost:3000" } }))).toBe(false);
});

test("the server's own address never shows what the agent wrote", async () => {
  const { slug } = await publish({}, "<p>raw-page-marker</p>");
  // With a domain, the folder only leads there.
  const led = await t.app.request(`/a/${slug}/some/where?x=1`, { redirect: "manual" });
  expect(led.status).toBe(302);
  expect(led.headers.get("location")).toBe(`https://${slug}.${DOMAIN}/some/where`);
  expect((await t.app.request(`/a/${slug}/_doug/db/list`, { method: "POST" })).status).toBe(404);

  setDomain(undefined);
  const v = visitor(slug);
  const page = await v("/");
  expect(page.status).toBe(200);
  expect(await page.text()).not.toContain("raw-page-marker");
  expect((await v("/_doug/frame/1")).status).toBe(403);
  const framed = await v("/_doug/frame/1", { headers: FRAME });
  expect(await framed.text()).toContain("raw-page-marker");
  expect(framed.headers.get("content-security-policy")).toStartWith("sandbox allow-scripts");
});

test("where a certificate may be made: an app that is open, and nothing else", async () => {
  const { slug, appId } = await publish();
  const ask = async (domain: string) =>
    (await t.app.request(`/_doug/tls-ask?domain=${encodeURIComponent(domain)}`)).status;
  expect(await ask(`${slug}.${DOMAIN}`)).toBe(200);
  expect(await ask(`${slug.toUpperCase()}.${DOMAIN}`)).toBe(200);
  for (const name of ["", slug, DOMAIN, `nobody-here.${DOMAIN}`, `${slug}.example.com`, `a.${slug}.${DOMAIN}`])
    expect(await ask(name)).toBe(404);
  await setAppSitePaused(deps(), ownerId, orgId, appId, true);
  expect(await ask(`${slug}.${DOMAIN}`)).toBe(404);
});

// ── The page and its frame ───────────────────────────────────────────────────

test("the outer page holds no private fact before someone is let in", async () => {
  for (const visibility of ["private", "workspace", "invited"] as const) {
    const { slug, appId } = await publish({ visibility });
    const v = visitor(slug);
    const res = await v("/");
    expect(res.status).toBe(200);
    const html = await res.text();
    for (const said of ["Secret plans", "What the team keeps", "private words", appId, orgId, "notes"])
      expect(html).not.toContain(said);
    expect(html).toContain('name="robots" content="noindex, nofollow"');
    const shell = shellOf(html);
    expect(shell).toMatchObject({ locked: true, app: null, principal: null, workspaceUrl: null });
    expect(shell.signIn).toMatchObject({ member: true, email: visibility === "invited", required: true });
    for (const req of [
      v("/_doug/frame/1", { headers: FRAME }),
      v.db("list", { collection: "prices" }),
      v("/_doug/db/changes"),
      v("/_doug/errors", { json: { message: "x" } }),
    ]) {
      const refused = await req;
      expect(refused.status).toBe(401);
      expect(await codeOf(refused)).toBe("app.sign_in");
    }
  }
});

test("a public app that asks for a sign-in keeps everything behind it too", async () => {
  const { slug } = await publish({ visibility: "public", authPolicy: "required" });
  const v = visitor(slug);
  const html = await (await v("/")).text();
  expect(html).not.toContain("Secret plans");
  expect(shellOf(html)).toMatchObject({ locked: true, app: null });
  expect((await v("/_doug/frame/1", { headers: FRAME })).status).toBe(401);
});

test("the outer page's own headers, and an open app's facts in it as data", async () => {
  const { slug, appId } = await publish();
  await t.db.update(schema.localApps).set({ name: "</script><b>$&" }).where(eq(schema.localApps.id, appId));
  const res = await visitor(slug)("/");
  const csp = res.headers.get("content-security-policy") ?? "";
  for (const rule of ["default-src 'none'", "script-src 'self'", "frame-src 'self'", "frame-ancestors 'none'"])
    expect(csp.split("; ")).toContain(rule);
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("strict-transport-security")).toContain("max-age=");
  const html = await res.text();
  expect(html).not.toContain("</script><b>");
  expect(shellOf(html).app).toMatchObject({ appId, title: "</script><b>$&", releaseN: 1 });
});

test("the frame: only into our page, at an opaque origin, with no connection out", async () => {
  const { slug } = await publish({}, "<p>hello</p>", { ...MANIFEST, libs: ["three", "chart"] });
  const v = visitor(slug);
  for (const headers of [
    {},
    { "sec-fetch-dest": "document", "sec-fetch-site": "none" },
    { "sec-fetch-dest": "document", "sec-fetch-site": "same-origin" },
    { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-site" },
    { "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
    { "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin" },
  ] as Record<string, string>[]) {
    const refused = await v("/_doug/frame/1", { headers });
    expect(refused.status).toBe(403);
    expect(await codeOf(refused)).toBe("app.frame_only");
  }
  const res = await v("/_doug/frame/1", { headers: FRAME });
  expect(res.status).toBe(200);
  const rules = (res.headers.get("content-security-policy") ?? "").split("; ");
  expect(rules).toContain("sandbox allow-scripts allow-forms allow-pointer-lock");
  for (const rule of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "frame-ancestors 'self'"])
    expect(rules).toContain(rule);
  expect(rules.join()).not.toMatch(/allow-same-origin|allow-top-navigation|allow-popups|https?:\/\/(?!app-)/);
  expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  const html = await res.text();
  expect(html).toContain("hello");
  for (const file of Object.values(APP_LIBRARY_FILES)) expect(html).toContain(`${v.origin}/_doug/lib/${file}`);
  // The release that is out and no other.
  for (const n of ["2", "0", "01", "x"]) expect((await v(`/_doug/frame/${n}`, { headers: FRAME })).status).toBe(404);
});

test("the libraries: served from here, to any origin, for good", async () => {
  const { slug } = await publish();
  const from = [visitor(slug), (path: string, init?: Ask) => Promise.resolve(t.app.request(path, init))];
  for (const get of from) {
    for (const file of Object.values(APP_LIBRARY_FILES)) {
      const res = await get(`/_doug/lib/${file}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toStartWith("application/javascript");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
      expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    }
    for (const file of ["three-0.0.1/three.module.js", "%2e%2e%2f%2e%2e%2fpackage.json", "constructor", ""])
      expect((await get(`/_doug/lib/${file}`)).status).toBe(404);
  }
});

// ── Whose requests count ─────────────────────────────────────────────────────

test("only the app's own page can change anything", async () => {
  const { slug } = await publish({ allowAnonInbox: true });
  const v = visitor(slug);
  const json = { collection: "inbox", data: { message: "hi" } };
  for (const headers of [
    { origin: `https://other-app.${DOMAIN}` },
    { origin: ORIGIN },
    { origin: "https://example.com" },
    { origin: "null" },
    { origin: `http://${slug}.${DOMAIN}` },
    { "content-type": "text/plain" },
    { "content-type": "application/x-www-form-urlencoded" },
  ] as Record<string, string>[]) {
    for (const path of ["/_doug/db/create", "/_doug/auth/logout", "/_doug/auth/otp/request", "/_doug/errors"]) {
      const res = await v(path, { json, headers });
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe("csrf_blocked");
    }
  }
  expect((await v("/_doug/db/create", { method: "POST", body: JSON.stringify(json) })).status).toBe(403);
  expect((await v("/_doug/db/create", { json })).status).toBe(200);
  // A sibling's page reads nothing either: no answer here says another origin may.
  const read = await v("/_doug/auth/me", { headers: { origin: `https://other-app.${DOMAIN}` } });
  expect(read.headers.get("access-control-allow-origin")).toBeNull();
});

// ── Members ──────────────────────────────────────────────────────────────────

test("a member signs in through the workspace, with a code good once, for this app and this browser", async () => {
  const { slug, appId } = await publish({ visibility: "workspace" });
  const v = visitor(slug);
  const back = await signInAs(owner, v, "/board/3?x=1");
  expect(back.status).toBe(302);
  expect(back.headers.get("location")).toBe(`https://${slug}.${DOMAIN}/board/3?x=1`);
  const [session = ""] = back.headers.getSetCookie().filter((c) => c.startsWith("__Host-doug_app="));
  for (const part of ["Path=/", "HttpOnly", "Secure", "SameSite=Lax"]) expect(session).toContain(part);
  expect(session).not.toContain("Domain");
  expect(await me(v)).toMatchObject({ kind: "member", team: true, email: "owner@acme.test" });
  const shell = shellOf(await (await v("/")).text());
  expect(shell).toMatchObject({ locked: false, workspaceUrl: `${ORIGIN}/org/${orgId}/apps/${appId}` });
  expect((await v.db("create", { collection: "plans", data: { title: "Q1" } })).status).toBe(200);

  expect((await v("/_doug/auth/logout", { json: {} })).status).toBe(200);
  expect(await me(v)).toBeNull();
});

test("the code: spent by a wrong try, refused for another app, another verifier, another state, or late", async () => {
  const [one, two] = [await publish(), await publish()];
  const mint = async (now?: Date) => {
    const p = pkce();
    const { code } = await mintAppSsoCode(
      { db: t.db },
      { userId: ownerId, slug: one.slug, challenge: p.challenge, state: p.state },
      now,
    );
    return { ...p, code };
  };
  const trade = async (slug: string, input: { code: string; verifier: string; state: string }) =>
    redeemAppSsoCode({ db: t.db }, await hosted(slug), input);
  const refused = { code: "app.sso_invalid" };

  const good = await mint();
  expect((await trade(one.slug, good)).token).toHaveLength(43);
  await expect(trade(one.slug, good)).rejects.toMatchObject(refused);

  for (const wrong of [
    { slug: two.slug },
    { slug: one.slug, verifier: pkce().verifier },
    { slug: one.slug, state: pkce().state },
  ]) {
    const minted = await mint();
    const { slug, ...change } = wrong;
    await expect(trade(slug, { ...minted, ...change })).rejects.toMatchObject(refused);
    await expect(trade(one.slug, minted)).rejects.toMatchObject(refused);
  }
  await expect(trade(one.slug, await mint(new Date(Date.now() - APP_SSO_CODE_MS - 1000)))).rejects.toMatchObject(
    refused,
  );

  // Two at once: one session.
  const raced = await mint();
  const both = await Promise.allSettled([trade(one.slug, raced), trade(one.slug, raced)]);
  expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);

  // Kept as a hash: the stored row opens nothing.
  const kept = await mint();
  const rows = await t.db.select().from(schema.verifications).where(like(schema.verifications.identifier, "app-sso:%"));
  expect(rows.length).toBeGreaterThan(0);
  for (const secret of [kept.code, kept.verifier, kept.state]) expect(JSON.stringify(rows)).not.toContain(secret);
});

test("a change of access invalidates pending SSO and email codes", async () => {
  const { slug, appId } = await publish();
  const app = await hosted(slug);
  const p = pkce();
  const { code } = await mintAppSsoCode(
    { db: t.db },
    { userId: ownerId, slug, challenge: p.challenge, state: p.state },
  );
  const deps = { db: t.db, rateLimiter: t.adapters.rateLimiter };
  const input = { email: "epoch@example.net", ip: "203.0.113.5", publicUrl: ORIGIN };
  await requestAppEmailOtp(deps, app, input);
  const otp = await lastCode(input.email);
  expect(otp).toHaveLength(6);
  for (const paused of [true, false]) await setAppSitePaused({ db: t.db }, ownerId, orgId, appId, paused);
  const reopened = await hosted(slug);
  expect(reopened.accessEpoch).toBeGreaterThan(app.accessEpoch);
  await expect(redeemAppSsoCode(deps, reopened, { ...p, code })).rejects.toMatchObject({ code: "app.sso_invalid" });
  await expect(verifyAppEmailOtp(deps, reopened, { ...input, code: otp! })).rejects.toMatchObject({
    code: "app.code_wrong",
  });
});

test("a code goes back only to the app's stored address, whatever the link says", async () => {
  const { slug } = await publish();
  const p = pkce();
  const query = new URLSearchParams({
    slug,
    challenge: p.challenge,
    state: p.state,
    redirect_uri: "https://example.com/",
    return: "https://example.com/",
    origin: "https://example.com",
  });
  for (const [path, accept] of [
    [`/apps/authorize?${query}`, "text/html"],
    [`/api/app/local-apps/sso?${query}`, "text/html"],
  ] as const) {
    const res = await owner(path, { headers: { accept } });
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location") ?? "");
    expect(to.origin).toBe(`https://${slug}.${DOMAIN}`);
    expect(to.pathname).toBe("/_doug/auth/callback");
    expect(res.headers.get("cache-control")).toBe("no-store");
  }
  const alias = new URLSearchParams({ slug, state: p.state, code_challenge: p.challenge });
  expect((await owner(`/apps/authorize?${alias}`)).status).toBe(302);
  alias.set("returnUrl", "https://other.example.net/_doug/auth/callback");
  expect((await owner(`/apps/authorize?${alias}`)).status).toBe(400);
  const json = await owner(`/api/app/local-apps/sso?${query}`, { headers: { accept: "application/json" } });
  expect(((await json.json()) as { redirect: string }).redirect).toStartWith(`https://${slug}.${DOMAIN}/_doug/`);
  expect((await browser(t)(`/api/app/local-apps/sso?${query}`)).status).toBe(401);
  expect((await owner(`/api/app/local-apps/sso?slug=${slug}`)).status).toBe(400);
  // Only to a path of the app: a return address elsewhere, or dot-segment traversal, is dropped.
  for (const back of [
    "https://example.com/",
    "//example.com",
    "/\\example.com",
    "/_doug/auth/start",
    "/../../login",
    "/a/../_doug/auth/start",
    "/%2e%2e/login",
    "/%5fdoug/auth/start",
  ]) {
    const v = visitor(slug);
    expect((await signInAs(owner, v, back)).headers.get("location")).toBe(`https://${slug}.${DOMAIN}/`);
  }
});

test("a callback nobody asked for signs nobody in", async () => {
  const { slug } = await publish();
  const p = pkce();
  const { code } = await mintAppSsoCode({ db: t.db }, { userId: ownerId, slug, ...p });
  // Someone else's finished link, opened in this browser: it has no state of its own waiting.
  const v = visitor(slug);
  const res = await v(`/_doug/auth/callback?${new URLSearchParams({ code, state: p.state })}`);
  expect(res.headers.get("location")).toBe(`https://${slug}.${DOMAIN}/#signin=failed`);
  expect(await me(v)).toBeNull();
});

test("a member who leaves is nobody on the next request, and one of another workspace never was", async () => {
  const { slug } = await publish({ visibility: "workspace" });
  const ana = await joinByInvitation(t, owner, orgId, "ana@acme.test");
  const v = visitor(slug);
  await signInAs(ana, v);
  expect(await me(v)).toMatchObject({ kind: "member", team: true });
  await removeMember(t.db, ownerId, orgId, await userId("ana@acme.test"));
  expect(await me(v)).toBeNull();
  expect((await v("/_doug/frame/1", { headers: FRAME })).status).toBe(401);

  const other = browser(t);
  await signUp(other, "someone@elsewhere.test");
  const w = visitor(slug);
  const turned = await signInAs(other, w);
  expect(turned.status).toBe(403);
  expect(await turned.text()).not.toContain("Secret plans");
  expect(await me(w)).toBeNull();
});

test("a private app opens to who it was given to, and moving its access ends every session", async () => {
  const { slug, appId } = await publish({ visibility: "private" });
  const bia = await joinByInvitation(t, owner, orgId, "bia@acme.test");
  const v = visitor(slug);
  expect((await signInAs(bia, v)).status).toBe(403);
  const give = (entries: Parameters<typeof updateAppAccess>[4]) =>
    updateAppAccess(deps(), ownerId, orgId, appId, entries);
  await give([{ subjectType: "user", subjectId: await userId("bia@acme.test") }]);
  await signInAs(bia, v);
  expect(await me(v)).toMatchObject({ kind: "member", team: true });

  const before = (await hosted(slug)).accessEpoch;
  await give([{ subjectType: "user", subjectId: await userId("bia@acme.test") }]);
  expect((await hosted(slug)).accessEpoch).toBe(before + 1);
  expect(await me(v)).toBeNull();

  await give([{ subjectType: "channel", subjectId: channelId }]);
  await signInAs(bia, v);
  expect(await me(v)).toMatchObject({ team: true });
});

// ── Everyone else ────────────────────────────────────────────────────────────

test("a proven email is an outsider, even a member's: never the team", async () => {
  const { slug } = await publish();
  const v = visitor(slug);
  expect((await signInByEmail(v, "Owner@Acme.test")).status).toBe(200);
  expect(await me(v)).toMatchObject({ kind: "external", team: false, email: "owner@acme.test", role: "user" });
  expect(shellOf(await (await v("/")).text()).workspaceUrl).toBeNull();
  // What only the team sees stays the team's.
  expect((await v.db("list", { collection: "plans" })).status).toBe(403);
  expect((await v.db("create", { collection: "plans", data: { title: "x" } })).status).toBe(403);
  expect((await v.db("list", { collection: "inbox" })).status).toBe(403);

  // The member signing in is another person to the app, before or after.
  const w = visitor(slug);
  await signInAs(owner, w);
  const [outsider, member] = [await me(v), await me(w)];
  expect(member).toMatchObject({ kind: "member", team: true });
  expect(member?.id).not.toBe(outsider?.id);
  expect(await me(v)).toMatchObject({ kind: "external", team: false });

  // The same on an app a member used first, by an invitation to the member's own address.
  const next = await publish({ visibility: "invited" });
  const { token } = await createAppInvite(deps(), ownerId, orgId, next.appId, { email: "owner@acme.test" });
  await signInAs(owner, visitor(next.slug));
  const x = visitor(next.slug);
  expect((await x("/_doug/auth/invite/redeem", { json: { token } })).status).toBe(200);
  expect(await me(x)).toMatchObject({ kind: "external", team: false });
  // The workspace's own app never takes one at all.
  const inside = await publish({ visibility: "workspace" });
  const y = visitor(inside.slug);
  expect((await y("/_doug/auth/otp/request", { json: { email: "owner@acme.test" } })).status).toBe(403);
  // And an app that stopped taking outsiders drops the ones it had.
  await publishAppRelease(deps(), ownerId, orgId, next.appId, { visibility: "workspace", acknowledgeWarnings: true });
  expect(await me(x)).toBeNull();
});

test("asking for a code says the same for who was invited and who wasn't", async () => {
  const { slug, appId } = await publish({ visibility: "invited" });
  await createAppInvite(deps(), ownerId, orgId, appId, { email: "guest@example.org" });
  await createAppInvite(deps(), ownerId, orgId, appId, { domain: "partner.example" });
  const v = visitor(slug);
  const request = async (email: string) => {
    const res = await v("/_doug/auth/otp/request", { json: { email } });
    return [res.status, await res.json()];
  };
  const invited = await request("guest@example.org");
  expect(invited[0]).toBe(200);
  expect(await request("stranger@example.org")).toEqual(invited);
  expect(await request("anyone@partner.example")).toEqual(invited);
  // Again at once, alike too.
  const [again, strangerAgain] = [await request("guest@example.org"), await request("stranger@example.org")];
  expect(again[0]).toBe(429);
  expect(strangerAgain[0]).toBe(429);

  expect(await lastCode("stranger@example.org")).toBeNull();
  expect(await lastCode("anyone@partner.example")).toMatch(/^\d{6}$/);
  const code = await lastCode("guest@example.org");
  // A wrong code reads the same for both, down to the last try.
  const guess = async (email: string, typed: string) =>
    codeOf(await v("/_doug/auth/otp/verify", { json: { email, code: typed } }));
  const wrong = code === "000000" ? "000001" : "000000";
  expect(await guess("guest@example.org", wrong)).toBe("app.code_wrong");
  expect(await guess("stranger@example.org", wrong)).toBe("app.code_wrong");
  expect(await me(v)).toBeNull();
  expect((await v("/_doug/auth/otp/verify", { json: { email: "guest@example.org", code } })).status).toBe(200);
  expect(await me(v)).toMatchObject({ kind: "external", team: false });
  expect(await guess("guest@example.org", code ?? "")).toBe("app.code_wrong");
});

test("five wrong codes close that code for good, the right one too", async () => {
  const { slug } = await publish();
  const app = await hosted(slug);
  const limited = { db: t.db, rateLimiter: t.adapters.rateLimiter };
  const email = "lock@example.org";
  await requestAppEmailOtp(limited, app, { email, ip: "203.0.113.1", publicUrl: ORIGIN });
  const code = (await lastCode(email)) ?? "";
  const wrong = code === "000000" ? "000001" : "000000";
  const tries = [];
  for (let i = 0; i < CODE_TRIES; i++)
    tries.push(
      await verifyAppEmailOtp(limited, app, { email, code: wrong, ip: "203.0.113.1" }).catch((e) => e.code as string),
    );
  expect(tries).toEqual([...Array(CODE_TRIES - 1).fill("app.code_wrong"), "app.code_tries"]);
  await expect(verifyAppEmailOtp(limited, app, { email, code, ip: "203.0.113.2" })).rejects.toMatchObject({
    code: "app.code_tries",
  });
  // Kept as a hash, and for one app: another's door doesn't know it.
  const rows = await t.db.select().from(schema.verifications).where(like(schema.verifications.identifier, "app-otp:%"));
  expect(JSON.stringify(rows)).not.toContain(code);
  expect(JSON.stringify(rows)).not.toContain(email);
});

test("the code leaves the queue with its email", async () => {
  const { slug } = await publish();
  const v = visitor(slug);
  expect((await v("/_doug/auth/otp/request", { json: { email: "gone@example.org" } })).status).toBe(200);
  const code = (await lastCode("gone@example.org")) ?? "";
  await t.drain();
  const sent = t.email.sent.filter((m) => JSON.stringify(m.to).includes("gone@example.org"));
  expect(sent).toHaveLength(1);
  expect(sent[0]?.subject).toContain(code);
  expect(CODE_EMAILS.app_code).toBe("app-code");
  expect(await lastCode("gone@example.org")).toBeNull();
  expect((await v("/_doug/auth/otp/verify", { json: { email: "gone@example.org", code } })).status).toBe(200);
});

test("an invitation's link opens the app once", async () => {
  const { slug, appId } = await publish({ visibility: "invited" });
  const other = await publish({ visibility: "invited" });
  const { token } = await createAppInvite(deps(), ownerId, orgId, appId, { email: "guest@example.org" });
  const redeem = async (v: Visitor, value = token) => v("/_doug/auth/invite/redeem", { json: { token: value } });
  expect(await codeOf(await redeem(visitor(other.slug)))).toBe("app.invite_invalid");
  expect(await codeOf(await redeem(visitor(slug), randomBytes(32).toString("base64url")))).toBe("app.invite_invalid");
  const v = visitor(slug);
  expect((await redeem(v)).status).toBe(200);
  expect(await me(v)).toMatchObject({ kind: "external", team: false, email: "guest@example.org" });
  expect((await v("/_doug/frame/1", { headers: FRAME })).status).toBe(200);
  expect(await codeOf(await redeem(visitor(slug)))).toBe("app.invite_invalid");
});

// ── Records ──────────────────────────────────────────────────────────────────

test("a visitor with no name leaves a message and learns only that it arrived", async () => {
  const { slug } = await publish({ allowAnonInbox: true });
  const v = visitor(slug);
  const leave = (message: string) => v.db("create", { collection: "inbox", data: { message } });
  const res = await leave("hello");
  expect(res.status).toBe(200);
  const { result } = (await res.json()) as { result: Record<string, unknown> };
  expect(Object.keys(result)).toEqual(["receipt"]);
  const [row] = await t.db
    .select({ id: schema.localAppRecords.id })
    .from(schema.localAppRecords)
    .where(
      and(eq(schema.localAppRecords.collection, "inbox"), sql`${schema.localAppRecords.data}->>'message' = 'hello'`),
    );
  expect(result.receipt).not.toBe(row?.id);
  expect((await leave("x".repeat(8200))).status).toBe(400);
  expect((await leave("x".repeat(70_000))).status).toBe(413);
  for (const op of ["list", "aggregate"])
    expect((await v.db(op, { collection: "inbox", ...(op === "aggregate" ? { op: "count" } : {}) })).status).toBe(403);
  // Ten a minute from one address, the refused ones counted.
  let refused = 0;
  for (let i = 0; i < 12; i++) if ((await leave(`again ${i}`)).status === 429) refused++;
  expect(refused).toBeGreaterThanOrEqual(3);

  const closed = visitor((await publish()).slug);
  expect((await closed.db("create", { collection: "inbox", data: { message: "x" } })).status).toBe(403);
  // Nor does one wake an agent.
  expect((await v("/_doug/agent/trigger", { json: { action: "refresh" } })).status).toBe(401);
});

test("records through the app's door: what is asked is checked, and the answer is the caller's", async () => {
  const { slug } = await publish();
  const v = visitor(slug);
  await signInByEmail(v, "reader@example.org");
  const made = (await (await v.db("create", { collection: "notes", data: { title: "One" } })).json()) as {
    result: { id: string; version: number };
  };
  const { id, version } = made.result;
  const changed = await v.db("update", { collection: "notes", id, data: { title: "Two" }, ifVersion: version });
  expect(changed.status).toBe(200);
  expect((await v.db("update", { collection: "notes", id, data: { title: "3" }, ifVersion: version })).status).toBe(
    409,
  );
  expect(await (await v.db("aggregate", { collection: "notes", op: "count" })).json()).toBeDefined();
  expect((await v.db("get", { collection: "notes", id })).status).toBe(200);
  for (const extra of [
    { env: "draft" },
    { orgId },
    { principal: { team: true } },
    { filters: [{ field: "a", op: "x" }] },
  ])
    expect((await v.db("list", { collection: "notes", ...extra })).status).toBe(400);
  expect((await v.db("delete", { collection: "notes", id })).status).toBe(200);
});

test("the change feed says where something changed, never what, and ends when the visitor may not read", async () => {
  const { slug, appId } = await publish();
  const v = visitor(slug);
  await signInByEmail(v, "listener@example.org");
  const res = await v("/_doug/db/changes");
  expect(res.headers.get("content-type")).toStartWith("text/event-stream");
  const reader = res.body?.getReader();
  if (!reader) throw new Error("no feed");
  const next = async () => new TextDecoder().decode((await reader.read()).value);
  expect(await next()).toContain("retry:");
  const w = visitor(slug);
  await signInAs(owner, w);
  await w.db("create", { collection: "plans", data: { title: "not-for-them" } });
  await w.db("create", { collection: "notes", data: { title: "secret-title" } });
  const said = await next();
  expect(JSON.parse(said.replace(/^data: /, ""))).toEqual({ collection: "notes", env: "live", rev: 1 });
  await reader.cancel();

  await setAppSitePaused(deps(), ownerId, orgId, appId, true);
  expect((await v("/_doug/db/changes")).status).toBe(403);
});

// ── A folder of the server's own address ─────────────────────────────────────

test("in a folder of this address, the workspace's sign-in doesn't reach the app, and the app's cookie is the folder's", async () => {
  setDomain(undefined);
  const { slug } = await publish({ visibility: "workspace" });
  const other = await publish({ visibility: "workspace" });
  // The owner's own workspace session, sent along by the browser: to the app they are nobody.
  const mine = owner.cookie();
  expect(mine).toContain("better-auth");
  const v = visitor(slug);
  const seen = await v("/_doug/auth/me", { headers: { cookie: mine } });
  expect(await seen.json()).toEqual({ user: null });
  expect((await v("/_doug/frame/1", { headers: { ...FRAME, cookie: mine } })).status).toBe(401);
  expect(shellOf(await (await v("/", { headers: { cookie: mine } })).text())).toMatchObject({
    locked: true,
    principal: null,
    base: `/a/${slug}`,
  });

  const back = await signInAs(owner, v, "/board");
  expect(back.headers.get("location")).toBe(`${ORIGIN}/a/${slug}/board`);
  const [session = ""] = back.headers.getSetCookie().filter((c) => c.startsWith(`doug_app_${slug}=`));
  expect(session).toContain(`Path=/a/${slug};`);
  expect(session).toContain("HttpOnly");
  expect(await me(v)).toMatchObject({ kind: "member", team: true });
  // This app's session, carried to the app beside it under that one's name.
  const [value = ""] = [...v.jar].filter(([name]) => name === `doug_app_${slug}`).map(([, kept]) => kept);
  const w = visitor(other.slug);
  for (const cookie of [`doug_app_${slug}=${value}`, `doug_app_${other.slug}=${value}`])
    expect(await (await w("/_doug/auth/me", { headers: { cookie } })).json()).toEqual({ user: null });
  // And it is no session of the workspace's.
  const asApp = await t.app.request("/api/app/me", {
    headers: { cookie: `doug_app_${slug}=${value}`, origin: ORIGIN },
  });
  expect(asApp.status).toBe(401);
  // An address that isn't an app is ours to refuse, never the web app's page.
  expect((await t.app.request("/a/nobody-here/")).status).toBe(404);
  expect((await t.app.request(`/a/${slug}/api/app/me`, { headers: { cookie: mine } })).status).toBe(404);
});

// ── Closed ───────────────────────────────────────────────────────────────────

test("a workspace that can't work closes its apps", async () => {
  const { slug } = await publish();
  const v = visitor(slug);
  await signInAs(owner, v);
  expect(await me(v)).not.toBeNull();
  const standing = { db: t.db, pubsub: t.adapters.pubsub };
  await setOrgStanding(standing, orgId, { state: "suspended", reason: "abuse", notice: "silent" });
  try {
    const page = await v("/");
    expect(page.status).toBe(403);
    expect(await page.text()).not.toContain("Secret plans");
    for (const path of ["/_doug/auth/me", "/_doug/frame/1", "/_doug/db/changes", "/_doug/auth/start"]) {
      const res = await v(path, { headers: FRAME });
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe("app.closed");
    }
    const p = pkce();
    await expect(mintAppSsoCode({ db: t.db }, { userId: ownerId, slug, ...p })).rejects.toMatchObject({
      code: "app.no_access",
    });
  } finally {
    await setOrgStanding(standing, orgId, { state: "active", reason: null, notice: "silent" });
  }
  expect((await v("/")).status).toBe(200);

  await t.db
    .update(schema.organizations)
    .set({ deletionDueAt: new Date(Date.now() + 86_400_000) })
    .where(eq(schema.organizations.id, orgId));
  expect((await v("/")).status).toBe(403);
  expect((await t.app.request(`/_doug/tls-ask?domain=${slug}.${DOMAIN}`)).status).toBe(404);
  await t.db.update(schema.organizations).set({ deletionDueAt: null }).where(eq(schema.organizations.id, orgId));
});

test("the operator takes one app down and puts it back, its sessions ended for good", async () => {
  const { slug, appId } = await publish();
  const beside = await publish();
  const v = visitor(slug);
  await signInAs(owner, v);
  const operator = createOperatorApp(
    {
      db: t.db,
      config: t.config,
      version: "test",
      log: createLogger("error"),
      pubsub: t.adapters.pubsub,
      hub: t.engine.machineHub,
    },
    OPERATOR,
  );
  const ask = (id: string, verb: string, token = OPERATOR) =>
    operator.request(`/api/operator/v1/orgs/${orgId}/apps/${id}/${verb}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
  expect((await ask(appId, "suspend", "wrong")).status).toBe(401);
  const done = await ask(appId, "suspend");
  expect(done.status).toBe(200);
  const first = (await done.json()) as { suspended: boolean; suspendedAt: string };
  expect(first.suspended).toBe(true);
  expect(await (await ask(appId, "suspend")).json()).toEqual(first);
  expect((await v("/")).status).toBe(403);
  expect((await visitor(beside.slug)("/")).status).toBe(200);
  // The workspace can't put it back itself.
  await setAppSitePaused(deps(), ownerId, orgId, appId, false).catch(() => null);
  expect((await v("/")).status).toBe(403);

  expect(await (await ask(appId, "unsuspend")).json()).toEqual({ suspended: false, suspendedAt: null });
  expect((await v("/")).status).toBe(200);
  expect(await me(v)).toBeNull();
  expect((await ask("la_AAAAAAAAAAAAAAAA", "suspend")).status).toBe(404);
  expect((await ask("nothing", "suspend")).status).toBe(400);
});

test("APPS_HOSTING=off serves no app anywhere, and an app's host still isn't the workspace's", async () => {
  const { slug } = await publish();
  t.config.APPS_HOSTING = false;
  const webDir = mkdtempSync(join(tmpdir(), "dougbot-apps-off-"));
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>SPA</title>");
  try {
    expect((await visitor(slug)("/")).status).toBe(404);
    expect((await visitor(slug)("/api/health")).status).toBe(404);
    expect((await t.app.request(`/_doug/tls-ask?domain=${slug}.${DOMAIN}`)).status).toBe(404);

    // Booted with APPS_HOSTING=false and a built webDir: /_doug/tls-ask, /a/:slug and /apps/authorize must return 404,
    // never fall through to the SPA with 200, while /_doug/lib/* stays available for workspace previews.
    const appOff = createApp({
      edition: "selfhost",
      version: "test",
      modules: [],
      pingDatabase: async () => {},
      webDir,
      services: {
        db: t.db,
        auth: t.auth,
        config: { ...t.config, APPS_HOSTING: false },
        adapters: t.adapters,
      },
    });
    expect((await appOff.request(`/_doug/tls-ask?domain=${slug}.${DOMAIN}`)).status).toBe(404);
    expect((await appOff.request(`/a/${slug}`)).status).toBe(404);
    expect((await appOff.request(`/a/${slug}/`)).status).toBe(404);
    expect((await appOff.request(`/apps/authorize?slug=${slug}`)).status).toBe(404);
    expect((await appOff.request(`/_doug/lib/${APP_LIBRARY_FILES.chartGlobal}`)).status).toBe(200);
  } finally {
    rmSync(webDir, { recursive: true, force: true });
    t.config.APPS_HOSTING = true;
  }
});

test("open change feeds end on the next beat when access changes, and respect per-visitor caps", async () => {
  const { slug, appId } = await publish({ visibility: "workspace" });
  const fast = createAppsSite({ db: t.db, config: t.config, adapters: t.adapters, heartbeatMs: 25 });
  const prev = site;
  site = fast;
  const waitEnd = async (reader: { read(): Promise<{ done: boolean }> }) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const next = await reader.read();
      if (next.done) return true;
    }
    return false;
  };
  try {
    // 1. Access epoch bump closes an open member stream on the next heartbeat.
    const v1 = visitor(slug);
    await signInAs(owner, v1);
    const s1 = await v1("/_doug/db/changes");
    expect(s1.status).toBe(200);
    const r1 = s1.body?.getReader();
    if (!r1) throw new Error("no stream");
    await r1.read();
    await updateAppAccess(deps(), ownerId, orgId, appId, []);
    expect(await waitEnd(r1)).toBe(true);

    // 2. Removing org membership closes an open member stream on the next heartbeat.
    const carol = await joinByInvitation(t, owner, orgId, "carol-sse@acme.test");
    const v2 = visitor(slug);
    await signInAs(carol, v2);
    const s2 = await v2("/_doug/db/changes");
    const r2 = s2.body?.getReader();
    if (!r2) throw new Error("no stream");
    await r2.read();
    await removeMember(t.db, ownerId, orgId, await userId("carol-sse@acme.test"));
    expect(await waitEnd(r2)).toBe(true);

    // 3. Suspending the workspace closes an open stream on the next heartbeat.
    const v3 = visitor(slug);
    await signInAs(owner, v3);
    const s3 = await v3("/_doug/db/changes");
    const r3 = s3.body?.getReader();
    if (!r3) throw new Error("no stream");
    await r3.read();
    const standing = { db: t.db, pubsub: t.adapters.pubsub };
    await setOrgStanding(standing, orgId, { state: "suspended", reason: "abuse", notice: "silent" });
    try {
      expect(await waitEnd(r3)).toBe(true);
    } finally {
      await setOrgStanding(standing, orgId, { state: "active", reason: null, notice: "silent" });
    }

    // 4. Demoting an external admin closes their open stream so admin-only collections are not leaked.
    const pub = await publish();
    const v4 = visitor(pub.slug);
    await signInByEmail(v4, "ext-admin@example.org");
    await t.db
      .update(schema.localAppUsers)
      .set({ role: "admin" })
      .where(and(eq(schema.localAppUsers.appId, pub.appId), eq(schema.localAppUsers.email, "ext-admin@example.org")));
    const s4 = await v4("/_doug/db/changes");
    const r4 = s4.body?.getReader();
    if (!r4) throw new Error("no stream");
    await r4.read();
    await t.db
      .update(schema.localAppUsers)
      .set({ role: "user" })
      .where(and(eq(schema.localAppUsers.appId, pub.appId), eq(schema.localAppUsers.email, "ext-admin@example.org")));
    expect(await waitEnd(r4)).toBe(true);

    // 5. Per-visitor cap (10 streams): the 11th is refused with 429, and closing one frees a slot.
    const readers: { cancel(): Promise<unknown> }[] = [];
    try {
      for (let i = 0; i < 10; i++) {
        const res = await v3("/_doug/db/changes");
        expect(res.status).toBe(200);
        const reader = res.body?.getReader();
        if (!reader) throw new Error("no stream");
        await reader.read();
        readers.push(reader);
      }
      const eleventh = await v3("/_doug/db/changes");
      expect(eleventh.status).toBe(429);
      expect(await codeOf(eleventh)).toBe("app.too_many");
      await readers.pop()?.cancel();
      const replacement = await v3("/_doug/db/changes");
      expect(replacement.status).toBe(200);
      await replacement.body?.cancel();
    } finally {
      await Promise.all(readers.map((r) => r.cancel()));
    }
  } finally {
    site = prev;
  }
});

test("email OTP refuses closed/workspace apps directly and never marks revoked invites accepted", async () => {
  const closed = await publish();
  await setAppSitePaused(deps(), ownerId, orgId, closed.appId, true);
  await expect(
    requestAppEmailOtp({ db: t.db, rateLimiter: t.adapters.rateLimiter }, await hosted(closed.slug), {
      email: "blocked@example.org",
      ip: "203.0.113.9",
      publicUrl: ORIGIN,
    }),
  ).rejects.toMatchObject({ code: "app.no_access" });

  const open = await publish();
  const inv = await createAppInvite(deps(), ownerId, orgId, open.appId, { email: "revoked-inv@example.org" });
  await t.db
    .update(schema.localAppInvites)
    .set({ revokedAt: new Date() })
    .where(eq(schema.localAppInvites.id, inv.invite.id));
  const v = visitor(open.slug);
  expect((await signInByEmail(v, "revoked-inv@example.org")).status).toBe(200);
  const [row] = await t.db
    .select({ acceptedAt: schema.localAppInvites.acceptedAt })
    .from(schema.localAppInvites)
    .where(eq(schema.localAppInvites.id, inv.invite.id));
  expect(row?.acceptedAt).toBeNull();
});

test("APPS_HOST_PREFIX namespaces app hosts under APPS_DOMAIN and refuses unprefixed names", async () => {
  setDomain(DOMAIN, "app-");
  await publish({ slug: "crm-demo" });

  expect(await site.mayCertify(`app-crm-demo.${DOMAIN}`)).toBe(true);
  expect(await site.mayCertify(`crm-demo.${DOMAIN}`)).toBe(false);

  const prefixed = visitor("crm-demo");
  expect((await prefixed("/")).status).toBe(200);

  const unprefixedHost = `crm-demo.${DOMAIN}`;
  const bareRoot = await send(new Request(`https://${unprefixedHost}/`, { headers: { host: unprefixedHost } }));
  expect(bareRoot.status).toBe(404);
  const bareApi = await send(
    new Request(`https://${unprefixedHost}/api/health`, { headers: { host: unprefixedHost } }),
  );
  expect(bareApi.status).toBe(404);

  const p = pkce();
  const ssoOk = await owner(
    `/apps/authorize?${new URLSearchParams({ slug: "crm-demo", state: p.state, challenge: p.challenge })}`,
  );
  expect(ssoOk.status).toBe(302);
  expect(ssoOk.headers.get("location")).toStartWith(`https://app-crm-demo.${DOMAIN}/_doug/auth/callback?`);

  const ssoBadReturn = await owner(
    `/apps/authorize?${new URLSearchParams({
      slug: "crm-demo",
      state: p.state,
      challenge: p.challenge,
      returnUrl: `https://crm-demo.${DOMAIN}/_doug/auth/callback`,
    })}`,
  );
  expect(ssoBadReturn.status).toBe(400);
});

test("apps-site compresses HTML and JSON responses while keeping SSE streams uncompressed, and caches app-shell.html", async () => {
  const { slug } = await publish({ visibility: "public" }, `<main>${"<p>hello hosted app</p>".repeat(120)}</main>`);
  const dir = mkdtempSync(join(tmpdir(), "hosted-shell-cache-"));
  try {
    writeFileSync(
      join(dir, "app-shell.html"),
      `<!doctype html><html lang="en"><head><title>Shell</title></head><body>${"<div>shell</div>".repeat(120)}</body></html>`,
    );
    const cachedSite = createAppsSite({ db: t.db, config: t.config, adapters: t.adapters, webDir: dir });
    const host = `${slug}.${DOMAIN}`;

    const page = await cachedSite.fetch(
      new Request(`https://${host}/`, { headers: { host, "accept-encoding": "zstd, gzip" } }),
    );
    expect(page.status).toBe(200);
    expect(page.headers.get("content-encoding")).toBe("zstd");
    const html = new TextDecoder().decode(Bun.zstdDecompressSync(new Uint8Array(await page.arrayBuffer())));
    expect(html).toContain("<div>shell</div>");

    // SSE change feed must remain uncompressed.
    const sse = await cachedSite.fetch(
      new Request(`https://${host}/_doug/db/changes`, { headers: { host, "accept-encoding": "zstd, gzip" } }),
    );
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toStartWith("text/event-stream");
    expect(sse.headers.get("content-encoding")).toBeNull();
    await sse.body?.cancel();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
