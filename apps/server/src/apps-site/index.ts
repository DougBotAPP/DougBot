import { createHash, randomBytes } from "node:crypto";
import type { Adapters } from "@dougbot/adapters";
import { appRoute } from "@dougbot/client/lib/local-app-host";
import { hostedAppPage } from "@dougbot/client/lib/local-app-page";
import type { AppShellConfig, AppShellPerson } from "@dougbot/client/lib/local-app-shell";
import type { Config } from "@dougbot/config";
import type { Database } from "@dougbot/db";
import {
  type AppCollectionManifest,
  type AppPrincipal,
  type AppSessionGrant,
  acceptAppInviteToken,
  aggregateAppRecords,
  appRecordsTopic,
  ConflictError,
  createAppRecord,
  deleteAppRecord,
  endAppSession,
  getAppRecord,
  type HostedApp,
  hostedAppHtml,
  listAppRecords,
  loadHostedApp,
  opensToGuests,
  recordAppError,
  redeemAppSsoCode,
  requestAppEmailOtp,
  requestLocale,
  resolveAppSession,
  safeEqual,
  TooManyError,
  takesExternals,
  triggerAppAgent,
  updateAppRecord,
  ValidationError,
  verifyAppEmailOtp,
} from "@dougbot/engine";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { requestLimitIp } from "../http/client-ip";
import { pageLocale } from "../http/error-page";
import { apiError, domainErrorResponse } from "../http/errors";
import { createPrecompressedStatic } from "../http/static-assets";
import type { Logger } from "../logger";
import { type AppAddress, appAddress, isAppsHost, readCookie, setCookie, slugOfHost, slugOfPath } from "./address";
import { APP_LIB_PATH, appLibrary } from "./libs";
import { SHELL_CSP, shellAssets, shellHtml, sitePage } from "./shell";
import { siteWords } from "./words";

/**
 * Published apps, each at its own address (docs/adr/doug-0191-published-apps.md): `<slug>.<APPS_DOMAIN>`, or
 * `/a/<slug>` on a server with no such domain. An app of its own beside the workspace's: no workspace session, route or
 * socket is reachable from here. What the agent wrote is served in one place, `/_doug/frame/<n>`, only into our page's
 * frame, at an opaque origin with no way out to the network.
 */
export interface AppsSiteDeps {
  db: Database;
  config: Config;
  adapters: Pick<Adapters, "rateLimiter" | "pubsub" | "email">;
  webDir?: string;
  log?: Logger;
  /** Interval between SSE access re-checks and keep-alive beats (default 25 s). */
  heartbeatMs?: number;
}

/** The app a request is for and where it lives, found before any route: `Bindings`, so no route runs without them. */
type Env = {
  Bindings: { app: HostedApp; at: AppAddress };
  Variables: { app: HostedApp; at: AppAddress; principal: AppPrincipal | null; ip: string };
};
type Ctx = Context<Env>;

/** An app's records are 32 KB at most; with room for a filter's list. */
const BODY_BYTES = 64 * 1024;
const MINUTE = 60_000;
/** One person's calls to one app, and one address's to every app: a frame that loops is slowed, not its neighbours. */
const CALLS_PER_PERSON = { limit: 240, windowMs: MINUTE };
const CALLS_PER_IP = { limit: 900, windowMs: MINUTE };
/** An open inbox: what one address leaves in it, beside the app's own caps (`createAppRecord`). */
const INBOX_PER_IP = { limit: 10, windowMs: MINUTE };
const ERRORS_PER_IP = { limit: 30, windowMs: MINUTE };
const TRIGGERS_PER_PERSON = { limit: 10, windowMs: MINUTE };
const STATE_SECONDS = 600;
const HEARTBEAT_MS = 25_000;
const FEEDS_PER_VISITOR = 10;
const FEEDS_PER_APP = 1000;

const Name = z.string().regex(/^[\w-]{1,64}$/);
const Data = z.record(z.string(), z.unknown());
const Filters = z
  .array(
    z.strictObject({
      field: z.string().max(64),
      op: z.enum(["eq", "neq", "lt", "lte", "gt", "gte", "in"]),
      value: z.unknown(),
    }),
  )
  .max(12)
  .optional();
const CALLS = {
  list: z.strictObject({
    collection: Name,
    filters: Filters,
    sort: z.strictObject({ field: z.string().max(64), direction: z.enum(["asc", "desc"]).optional() }).optional(),
    cursor: z.string().max(65_536).nullish(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  get: z.strictObject({ collection: Name, id: z.uuid() }),
  create: z.strictObject({ collection: Name, data: Data }),
  update: z.strictObject({ collection: Name, id: z.uuid(), data: Data, ifVersion: z.number().int().min(1) }),
  delete: z.strictObject({ collection: Name, id: z.uuid(), ifVersion: z.number().int().min(1).optional() }),
  aggregate: z.strictObject({
    collection: Name,
    op: z.enum(["count", "sum", "avg", "min", "max"]),
    field: z.string().max(64).optional(),
    groupBy: z.string().max(64).optional(),
    filters: Filters,
  }),
};

const s256 = (value: string) => createHash("sha256").update(value).digest("base64url");
const tooMany = () => new TooManyError("Too many requests. Wait a little and try again.", "app.too_many");

/** Where a sign-in returns to: a path of this app, never another site's, traversal, or one of ours. */
function returnPath(raw: string | undefined): string {
  if (!raw || !/^\/[\x21-\x7e]*$/.test(raw)) return "/";
  return appRoute(raw) ?? "/";
}

async function read<T>(c: Ctx, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) throw new ValidationError("This request isn't one the app can make.", "invalid_request");
  return parsed.data;
}

const person = (p: AppPrincipal | null): AppShellPerson | null =>
  p && { id: p.appUserId, kind: p.kind, name: p.name, email: p.email, role: p.role, team: p.team };

/** Whether this visitor may read a collection at all: a change in one they can't is not theirs to hear of. */
function hears(collection: AppCollectionManifest | undefined, p: AppPrincipal | null): boolean {
  if (!collection) return false;
  if (collection.preset === "published") return true;
  if (!p) return false;
  return collection.preset === "shared" || collection.preset === "personal" || p.team || p.role === "admin";
}

export interface AppsSite {
  /** Whether a request is an app's by its host: such a one never goes on to the workspace, whatever the answer. */
  ownsHost(req: Request): boolean;
  fetch(req: Request): Promise<Response>;
  /** Whether a certificate may be made for `domain`: an app open at it now. */
  mayCertify(domain: string | undefined): Promise<boolean>;
}

export function createAppsSite(deps: AppsSiteDeps): AppsSite {
  const { db, config, adapters, webDir, log } = deps;
  const heartbeatMs = deps.heartbeatMs ?? HEARTBEAT_MS;
  const { rateLimiter, pubsub } = adapters;
  const sendsCodes = adapters.email.delivers;
  const records = { db, pubsub };
  const feeds = new Map<string, number>();
  const encoder = new TextEncoder();
  const RETRY_CHUNK = encoder.encode("retry: 5000\n\n");
  const BEAT_CHUNK = encoder.encode(": ok\n\n");

  interface AppFeedClient {
    appId: string;
    accessEpoch: number;
    releaseN: number;
    principal: AppPrincipal | null;
    cookie: string | null;
    beat: () => void;
    stop: () => void;
  }
  interface AppFeedHub {
    slug: string;
    clients: Set<AppFeedClient>;
    timer: ReturnType<typeof setInterval>;
    beating: boolean;
  }
  const feedHubs = new Map<string, AppFeedHub>();

  function removeFeedHub(hub: AppFeedHub) {
    clearInterval(hub.timer);
    if (feedHubs.get(hub.slug) === hub) feedHubs.delete(hub.slug);
  }

  /**
   * Shared per-slug heartbeat across every SSE viewer of an app: loads the hosted app once per tick, skips session
   * lookup for guests, and deduplicates `resolveAppSession` by unique session cookie.
   */
  async function beatFeedHub(hub: AppFeedHub) {
    if (hub.beating) return;
    if (hub.clients.size === 0) return removeFeedHub(hub);
    hub.beating = true;
    const snapshot = [...hub.clients];
    try {
      if (!config.APPS_HOSTING) {
        for (const client of snapshot) client.stop();
        return;
      }
      const now = await loadHostedApp(db, hub.slug);
      if (!now || now.closed) {
        for (const client of snapshot) client.stop();
        return;
      }
      const eligible: AppFeedClient[] = [];
      for (const client of snapshot) {
        if (!hub.clients.has(client)) continue;
        if (now.appId !== client.appId || now.accessEpoch !== client.accessEpoch || now.release.n !== client.releaseN) {
          client.stop();
          continue;
        }
        eligible.push(client);
      }
      if (eligible.length === 0) return;

      const uniqueCookies = new Set<string>();
      for (const client of eligible) {
        if (client.principal && client.cookie !== null) uniqueCookies.add(client.cookie);
      }
      const sessions = new Map<string, AppPrincipal | null>();
      if (uniqueCookies.size > 0) {
        await Promise.all(
          [...uniqueCookies].map(async (cookie) => {
            sessions.set(cookie, await resolveAppSession({ db }, now, cookie));
          }),
        );
      }

      const guestAllowed = opensToGuests(now);
      for (const client of eligible) {
        if (!hub.clients.has(client)) continue;
        if (client.principal) {
          const still = client.cookie !== null ? (sessions.get(client.cookie) ?? null) : null;
          if (
            !still ||
            still.appUserId !== client.principal.appUserId ||
            still.role !== client.principal.role ||
            still.team !== client.principal.team
          ) {
            client.stop();
            continue;
          }
        } else if (!guestAllowed) {
          client.stop();
          continue;
        }
        client.beat();
      }
    } catch {
      for (const client of snapshot) client.stop();
    } finally {
      hub.beating = false;
      if (hub.clients.size === 0) removeFeedHub(hub);
    }
  }

  function addFeedClient(slug: string, client: AppFeedClient) {
    let hub = feedHubs.get(slug);
    if (!hub) {
      const created: AppFeedHub = {
        slug,
        clients: new Set(),
        timer: setInterval(() => void beatFeedHub(created), heartbeatMs),
        beating: false,
      };
      created.timer.unref?.();
      feedHubs.set(slug, created);
      hub = created;
    }
    hub.clients.add(client);
  }

  function removeFeedClient(slug: string, client: AppFeedClient) {
    const hub = feedHubs.get(slug);
    if (!hub) return;
    hub.clients.delete(client);
    if (hub.clients.size === 0) removeFeedHub(hub);
  }

  const limit = async (key: string, rule: { limit: number; windowMs: number }) => {
    if (!(await rateLimiter.consume(key, rule)).allowed) throw tooMany();
  };

  const site = new Hono<Env>();
  site.onError((error, c) => {
    const known = domainErrorResponse(error, c);
    if (known) return known;
    log?.error("app site request failed", { path: c.req.path, error, stack: error.stack });
    return apiError(c, 500, "internal_error", "Something went wrong on our side");
  });
  site.notFound((c) => c.text("Not found", 404));
  site.use("*", async (c, next) => {
    c.set("app", c.env.app);
    c.set("at", c.env.at);
    await next();
    const h = c.res.headers;
    const missing = (name: string, value: string) => {
      if (!h.has(name)) h.set(name, value);
    };
    missing("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    missing("x-frame-options", "DENY");
    missing("x-content-type-options", "nosniff");
    missing("referrer-policy", "no-referrer");
    missing("cache-control", "no-store");
    missing("cross-origin-resource-policy", "same-origin");
    missing("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    if (c.get("at").origin.startsWith("https:")) missing("strict-transport-security", "max-age=63072000");
  });

  // Who is asking, read anew every time: a member who left or a session that was ended is nobody at once.
  const who = async (c: Ctx) =>
    resolveAppSession({ db }, c.get("app"), readCookie(c.req.header("cookie") ?? null, c.get("at").cookies.session));
  site.use("*", async (c, next) => {
    c.set("ip", requestLimitIp(c.req.raw.headers, config.TRUSTED_PROXIES));
    if (c.get("app").closed) {
      // The same for paused, suspended and a workspace that can't work: which one is its owners' business.
      if (c.req.path.startsWith("/_doug/")) return apiError(c, 403, "app.closed", "This app isn't available now");
      const locale = pageLocale(c);
      return c.html(sitePage(locale, siteWords(locale).closed), 403, { "content-security-policy": SHELL_CSP });
    }
    c.set("principal", await who(c));
    await next();
  });
  // What changes something comes from this app's own page and no other: a sibling app's is another origin, and a form
  // anywhere can't say it sends JSON.
  site.use("/_doug/*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const type = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
      if (c.req.header("origin") !== c.get("at").origin || type !== "application/json")
        return apiError(c, 403, "csrf_blocked", "This request didn't come from the app's own page");
    }
    await next();
  });
  site.use(
    "/_doug/*",
    bodyLimit({ maxSize: BODY_BYTES, onError: (c) => apiError(c, 413, "too_large", "This request is too large") }),
  );

  const maySee = (c: Ctx) => c.get("principal") !== null || opensToGuests(c.get("app"));
  const visitor = (c: Ctx) => c.get("principal")?.appUserId ?? `ip:${c.get("ip")}`;
  const keyOf = (c: Ctx) => `${c.get("app").orgId}:${c.get("app").appId}`;
  const signInFirst = (c: Ctx) => apiError(c, 401, "app.sign_in", "Sign in to open this app");

  // ── The app's page ─────────────────────────────────────────────────────────

  site.get("/_doug/frame/:release", async (c) => {
    // Only into our page's frame. Opened by itself, or by the app's own link, it would be an agent's page with our
    // address over it.
    if (c.req.header("sec-fetch-dest") !== "iframe" || c.req.header("sec-fetch-site") !== "same-origin")
      return apiError(c, 403, "app.frame_only", "Open the app at its own address");
    if (!maySee(c)) return signInFirst(c);
    const app = c.get("app");
    // The release that is out, and no other: one taken back may have been taken back for a reason.
    if (c.req.param("release") !== String(app.release.n)) return apiError(c, 404, "not_found", "Release not found");
    const libBaseUrl = `${c.get("at").origin}${APP_LIB_PATH}`;
    const html = hostedAppPage(await hostedAppHtml(db, app), {
      appId: app.appId,
      libs: app.release.manifest.libs,
      libBaseUrl,
    });
    return c.body(html, 200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": frameCsp(libBaseUrl),
      "x-frame-options": "SAMEORIGIN",
      "cache-control": "private, no-store",
    });
  });

  site.get(`${APP_LIB_PATH}/*`, (c) => serveAppLibrary(c, c.req.path) ?? c.text("Not found", 404));

  // ── Signing in ─────────────────────────────────────────────────────────────

  site.get("/_doug/auth/me", (c) => c.json({ user: person(c.get("principal")) }));

  site.get("/_doug/auth/start", (c) => {
    const [verifier, state] = [randomBytes(32).toString("base64url"), randomBytes(32).toString("base64url")];
    const at = c.get("at");
    const kept = Buffer.from(JSON.stringify([verifier, state, returnPath(c.req.query("return"))])).toString(
      "base64url",
    );
    c.header("set-cookie", setCookie(at, "state", kept, STATE_SECONDS));
    const to = new URL("/apps/authorize", config.PUBLIC_URL);
    to.search = new URLSearchParams({ slug: c.get("app").slug, challenge: s256(verifier), state }).toString();
    return c.redirect(to.href, 302);
  });

  site.get("/_doug/auth/callback", async (c) => {
    const at = c.get("at");
    const kept = readState(readCookie(c.req.header("cookie") ?? null, at.cookies.state));
    c.header("set-cookie", setCookie(at, "state", "", 0), { append: true });
    const state = c.req.query("state") ?? "";
    try {
      if (!kept || !safeEqual(kept.state, state)) throw new ValidationError("No sign-in is waiting here.");
      const grant = await redeemAppSsoCode({ db }, c.get("app"), {
        code: c.req.query("code") ?? "",
        verifier: kept.verifier,
        state,
      });
      signedIn(c, grant);
      return c.redirect(`${at.origin}${at.base}${kept.back}`, 302);
    } catch (error) {
      if (!domainErrorResponse(error, c)) throw error;
      return c.redirect(`${at.origin}${at.base}/#signin=failed`, 302);
    }
  });

  const signedIn = (c: Ctx, grant: AppSessionGrant) => {
    const seconds = Math.max(1, Math.floor((grant.expiresAt.getTime() - Date.now()) / 1000));
    c.header("set-cookie", setCookie(c.get("at"), "session", grant.token, seconds), { append: true });
  };
  const Email = z.string().min(3).max(254);

  site.post("/_doug/auth/otp/request", async (c) => {
    const { email } = await read(c, z.strictObject({ email: Email }));
    const app = c.get("app");
    if (!takesExternals(app)) return apiError(c, 403, "app.no_access", "Only the team can open this app");
    // Said plainly: it is the server's doing, the same for every address.
    if (!sendsCodes) throw new ConflictError("This server sends no email.", "app.email_unavailable");
    const { resendIn } = await requestAppEmailOtp({ db, rateLimiter }, app, {
      email,
      ip: c.get("ip"),
      locale: requestLocale(c.req.header("accept-language")) ?? undefined,
      publicUrl: config.PUBLIC_URL,
    });
    return c.json({ ok: true, resendIn });
  });

  site.post("/_doug/auth/otp/verify", async (c) => {
    const { email, code } = await read(c, z.strictObject({ email: Email, code: z.string().min(4).max(12) }));
    signedIn(c, await verifyAppEmailOtp({ db, rateLimiter }, c.get("app"), { email, code, ip: c.get("ip") }));
    return c.json({ ok: true });
  });

  site.post("/_doug/auth/invite/redeem", async (c) => {
    const { token } = await read(c, z.strictObject({ token: z.string().max(200) }));
    signedIn(c, await acceptAppInviteToken({ db, rateLimiter }, c.get("app"), { token, ip: c.get("ip") }));
    return c.json({ ok: true });
  });

  site.post("/_doug/auth/logout", async (c) => {
    const at = c.get("at");
    await endAppSession({ db }, c.get("app"), readCookie(c.req.header("cookie") ?? null, at.cookies.session));
    c.header("set-cookie", setCookie(at, "session", "", 0));
    return c.json({ ok: true });
  });

  // ── The app's records ──────────────────────────────────────────────────────

  /** Counted per address first, so nobody's many sessions are many allowances. */
  const counted = async (c: Ctx) => {
    await limit(`app-site:ip:${c.get("ip")}`, CALLS_PER_IP);
    await limit(`app-site:${keyOf(c)}:${visitor(c)}`, CALLS_PER_PERSON);
  };
  const recordsOf = (c: Ctx, collection: string) => {
    const app = c.get("app");
    return {
      orgId: app.orgId,
      appId: app.appId,
      env: "live" as const,
      collection,
      principal: c.get("principal"),
      rev: app.release.rev,
      accessEpoch: app.accessEpoch,
    };
  };
  const db$ = <T extends { collection: string }>(
    name: keyof typeof CALLS,
    schema: z.ZodType<T>,
    run: (c: Ctx, at: ReturnType<typeof recordsOf>, input: T) => Promise<unknown>,
  ) =>
    site.post(`/_doug/db/${name}`, async (c) => {
      if (!maySee(c)) return signInFirst(c);
      await counted(c);
      const input = await read(c, schema);
      return c.json({ result: (await run(c, recordsOf(c, input.collection), input)) as object });
    });
  db$("list", CALLS.list, (_c, at, { collection: _, ...query }) => listAppRecords(records, at, query));
  db$("get", CALLS.get, (_c, at, { id }) => getAppRecord(records, at, id));
  db$("create", CALLS.create, async (c, at, { data }) => {
    if (!c.get("principal")) await limit(`app-site:inbox:${keyOf(c)}:${c.get("ip")}`, INBOX_PER_IP);
    return createAppRecord(records, at, data);
  });
  db$("update", CALLS.update, (_c, at, { id, data, ifVersion }) => updateAppRecord(records, at, id, data, ifVersion));
  db$("delete", CALLS.delete, (_c, at, { id, ifVersion }) => deleteAppRecord(records, at, id, ifVersion));
  db$("aggregate", CALLS.aggregate, (_c, at, { collection: _, ...query }) => aggregateAppRecords(records, at, query));

  /** That something changed and where, never what: the app asks again and is answered by its own rights. */
  site.get("/_doug/db/changes", async (c) => {
    if (!maySee(c)) return signInFirst(c);
    await counted(c);
    const app = c.get("app");
    const principal = c.get("principal");
    const [mine, all] = [`${keyOf(c)}:${visitor(c)}`, keyOf(c)];
    if ((feeds.get(mine) ?? 0) >= FEEDS_PER_VISITOR || (feeds.get(all) ?? 0) >= FEEDS_PER_APP) throw tooMany();
    for (const key of [mine, all]) feeds.set(key, (feeds.get(key) ?? 0) + 1);

    const cookie = readCookie(c.req.header("cookie") ?? null, c.get("at").cookies.session);
    const heard = new Map((app.release.manifest.collections ?? []).map((col) => [col.name, hears(col, principal)]));
    let stop = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let over = false;
        let unsubscribe: (() => unknown) | null = null;
        let client: AppFeedClient | null = null;
        stop = () => {
          if (over) return;
          over = true;
          if (client) {
            removeFeedClient(app.slug, client);
            client = null;
          }
          unsubscribe?.();
          for (const key of [mine, all]) {
            const left = (feeds.get(key) ?? 1) - 1;
            if (left > 0) feeds.set(key, left);
            else feeds.delete(key);
          }
          try {
            controller.close();
          } catch {
            // The reader went first.
          }
        };
        const enqueueChunk = (chunk: Uint8Array) => {
          if (over) return;
          try {
            controller.enqueue(chunk);
          } catch {
            stop();
          }
        };
        const say = (line: string) => enqueueChunk(encoder.encode(line));
        if (c.req.raw.signal.aborted) {
          stop();
          return;
        }
        client = {
          appId: app.appId,
          accessEpoch: app.accessEpoch,
          releaseN: app.release.n,
          principal,
          cookie,
          beat: () => enqueueChunk(BEAT_CHUNK),
          stop,
        };
        addFeedClient(app.slug, client);
        enqueueChunk(RETRY_CHUNK);
        void Promise.resolve(
          pubsub.subscribe(appRecordsTopic(app.orgId, app.appId, "live"), (message) => {
            const { collection, env, rev } = message as { collection?: unknown; env?: unknown; rev?: unknown };
            if (typeof collection !== "string" || env !== "live" || typeof rev !== "number" || !heard.get(collection))
              return;
            say(`data: ${JSON.stringify({ collection, env, rev })}\n\n`);
          }),
        ).then(
          (end) => {
            if (over) end();
            else unsubscribe = end;
          },
          () => stop(),
        );
        c.req.raw.signal.addEventListener("abort", () => stop(), { once: true });
        if (c.req.raw.signal.aborted) stop();
      },
      cancel: () => stop(),
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  });

  // ── What the app tells the team ────────────────────────────────────────────

  site.post("/_doug/errors", async (c) => {
    if (!maySee(c)) return signInFirst(c);
    await limit(`app-site:errors:${keyOf(c)}:${c.get("ip")}`, ERRORS_PER_IP);
    const { message, stack } = await read(
      c,
      z.strictObject({ message: z.string().min(1).max(2000), stack: z.string().max(8000).nullish() }),
    );
    const { orgId, appId, release } = c.get("app");
    await recordAppError(records, orgId, appId, { rev: release.rev, releaseN: release.n, message, stack });
    return c.json({ ok: true });
  });

  site.post("/_doug/agent/trigger", async (c) => {
    // Each wake spends the workspace's AI: never for someone who hasn't said who they are.
    if (!c.get("principal")) return signInFirst(c);
    await counted(c);
    await limit(`app-site:trigger:${keyOf(c)}:${visitor(c)}`, TRIGGERS_PER_PERSON);
    // `payload` is taken and left behind: what a visitor types never reaches an agent by this door.
    const { action, requestId } = await read(
      c,
      z.object({ action: Name, requestId: z.uuid().optional(), payload: z.unknown().optional() }),
    );
    const { orgId, appId } = c.get("app");
    return c.json({ result: await triggerAppAgent(records, orgId, appId, action, requestId) });
  });

  site.all("/_doug/*", (c) => apiError(c, 404, "not_found", "Not found"));
  site.all("/_doug", (c) => apiError(c, 404, "not_found", "Not found"));
  site.all("/api/*", (c) => apiError(c, 404, "not_found", "Not found"));
  site.all("/api", (c) => apiError(c, 404, "not_found", "Not found"));

  // ── Our page around it ─────────────────────────────────────────────────────

  if (webDir) {
    const files = createPrecompressedStatic({ root: webDir });
    site.get("/assets/:name", async (c) => {
      const res = (await shellAssets(webDir)).has(c.req.param("name")) ? await files(c, async () => {}) : null;
      if (!res) return c.text("Not found", 404);
      res.headers.set("cache-control", "public, max-age=31536000, immutable");
      return res;
    });
  }
  site.all("/assets/*", (c) => c.text("Not found", 404));
  for (const path of ["/robots.txt", "/sitemap.xml", "/favicon.ico", "/sw.js"])
    site.all(path, (c) => c.text("Not found", 404));

  site.get("/*", async (c) => {
    const [app, at, principal] = [c.get("app"), c.get("at"), c.get("principal")];
    const locale = pageLocale(c);
    const words = siteWords(locale);
    const open = maySee(c);
    const externals = takesExternals(app);
    const { manifest, n } = app.release;
    const shell: AppShellConfig = {
      slug: app.slug,
      mode: at.mode,
      base: at.base,
      publicUrl: new URL(config.PUBLIC_URL).origin,
      locale,
      locked: !open,
      principal: person(principal),
      signIn: {
        member: true,
        email: externals && sendsCodes,
        invite: externals,
        required: !opensToGuests(app),
      },
      app: open
        ? {
            appId: app.appId,
            title: app.title,
            description: manifest.description ?? null,
            visibility: app.visibility,
            authPolicy: app.authPolicy,
            allowAnonInbox: app.allowAnonInbox,
            releaseN: n,
            libs: manifest.libs ?? [],
          }
        : null,
      workspaceUrl: principal?.team
        ? new URL(`/org/${app.orgId}/apps/${encodeURIComponent(app.appId)}`, config.PUBLIC_URL).href
        : null,
      words: words.shell,
    };
    const html = await shellHtml(webDir, {
      config: shell,
      title: open ? app.title : words.shell.gateTitle,
      description: open ? (manifest.description ?? null) : null,
      searchable: open && app.searchable && opensToGuests(app),
      url: at.url,
    });
    return c.html(html, 200, { "content-security-policy": SHELL_CSP, vary: "cookie, accept-language" });
  });
  site.all("*", (c) => c.text("Not found", 404));

  const nothing = (req: Request) => {
    const locale = requestLocale(req.headers.get("accept-language")) ?? "en";
    return new Response(sitePage(locale, siteWords(locale).missing), {
      status: 404,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": SHELL_CSP,
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  };

  const mayCertify = async (domain: string | undefined) => {
    const slug = config.APPS_HOSTING
      ? slugOfHost(config.APPS_DOMAIN, domain ?? null, config.APPS_HOST_PREFIX ?? "")
      : null;
    const app = slug ? await loadHostedApp(db, slug) : null;
    return Boolean(app && !app.closed);
  };

  return {
    ownsHost: (req) => isAppsHost(config.APPS_DOMAIN, req.headers.get("host")),
    mayCertify,
    async fetch(req) {
      const url = new URL(req.url);
      const host = req.headers.get("host");
      const byHost = isAppsHost(config.APPS_DOMAIN, host);
      // Nothing here speaks WebSocket, and an upgrade let through would be the workspace's.
      if (req.headers.get("upgrade")) return new Response("Not found", { status: 404 });
      if (!config.APPS_HOSTING) return new Response("Not found", { status: 404 });
      if (byHost && (url.pathname === "/api" || url.pathname.startsWith("/api/")))
        return new Response("Not found", { status: 404 });
      const path = byHost ? null : slugOfPath(url.pathname);
      const slug = byHost ? slugOfHost(config.APPS_DOMAIN, host, config.APPS_HOST_PREFIX ?? "") : path?.slug;
      const app = slug ? await loadHostedApp(db, slug) : null;
      if (!app) return nothing(req);
      const at = appAddress(config, app.slug);
      if (path) {
        // An app has one origin: where the server has a domain for them, the folder only leads there.
        if (at.mode === "subdomain") {
          if (req.method !== "GET") return new Response("Not found", { status: 404 });
          return Response.redirect(`${at.origin}${returnPath(path.rest)}`, 302);
        }
        url.pathname = path.rest;
      }
      const headers = new Headers(req.headers);
      // Only this app's own cookies come in: never the workspace's session, nor another app's.
      const own = [at.cookies.session, at.cookies.state].flatMap((name) => {
        const value = readCookie(req.headers.get("cookie"), name);
        return value === null ? [] : [`${name}=${value}`];
      });
      const language = readCookie(req.headers.get("cookie"), "agentes_locale");
      if (language) own.push(`agentes_locale=${language}`);
      if (own.length) headers.set("cookie", own.join("; "));
      else headers.delete("cookie");
      const inner = new Request(url.href, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
        signal: req.signal,
      });
      return site.fetch(inner, { app, at });
    },
  };
}

function readState(raw: string | null) {
  try {
    const [verifier, state, back] = JSON.parse(Buffer.from(raw ?? "", "base64url").toString()) as unknown[];
    if (typeof verifier !== "string" || typeof state !== "string") return null;
    return { verifier, state, back: returnPath(typeof back === "string" ? back : undefined) };
  } catch {
    return null;
  }
}

/**
 * The frame's own policy, over the one written in its page: an opaque origin even if the frame lost its attribute, no
 * connection of any kind, and code only from the page itself and this server's shelf.
 */
export function frameCsp(libBaseUrl: string): string {
  return [
    "sandbox allow-scripts allow-forms allow-pointer-lock",
    "default-src 'none'",
    `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${libBaseUrl}/ blob:`,
    "worker-src blob:",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "media-src data: blob:",
    "font-src data:",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
    "webrtc 'block'",
  ].join("; ");
}

/** `/_doug/lib/<file>`, the same on an app's address and on the workspace's, whose previews use it. */
export function serveAppLibrary(c: Context, path: string): Response | Promise<Response> | null {
  const name = path.slice(path.indexOf(APP_LIB_PATH) + APP_LIB_PATH.length + 1);
  return appLibrary(name, c.req.header("accept-encoding") ?? null);
}
