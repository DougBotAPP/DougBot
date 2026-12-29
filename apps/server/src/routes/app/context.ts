import { type Adapters, createElevenLabsVoiceOut, createMetaCloudGateway, type VoiceOut } from "@dougbot/adapters";
import { type Config, connectorOAuthApps } from "@dougbot/config";
import type { Database } from "@dougbot/db";
import {
  type AiStatusDeps,
  type ArtifactDeps,
  asPersonRequest,
  type ConnectorTriggerDeps,
  closedRefusal,
  composioConnectorsOf,
  connectOverHttp,
  createWalletVoiceOut,
  type DougWallet,
  ForbiddenError,
  getMembership,
  MisconfiguredError,
  OrgDeletingError,
  orgStanding,
  type RoutineHookConfig,
  type RoutineHookDeps,
  requireAgentDetails,
  type WhatsAppHearDeps,
  withComposio,
} from "@dougbot/engine";
import type { ClientOverrides } from "@dougbot/modules";
import { createRoute, OpenAPIHono, type RouteConfig, z } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler, Next } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { type Auth, type SessionUser, sessionUser, signInPageUrl } from "../../auth";
import {
  apiError,
  errorResponse,
  isDefaultValidationHook,
  validationErrorResponse,
  validationHook,
} from "../../http/errors";
import type { Logger } from "../../logger";
import type { TunnelStatus } from "../../tunnel-address";
import type { AppExtras } from "./extras";

export interface AppDeps {
  db: Database;
  auth: Auth;
  config: Config;
  adapters: Adapters;
  /**
   * This client's customizations (ADR doug-0032), from `clients/<code>/config.json` at boot: the name and color the
   * apps show, the tools it turns off, the agents it leaves out, the onboarding's words. Null: the shared behavior.
   */
  client?: ClientOverrides | null;
  /**
   * This server runs inside a person's own computer: native mode, the desktop app's or the native install's, which
   * listens on loopback (docs/adr/doug-0154-start-here.md). Its agents stop while that computer sleeps or is off.
   */
  personalComputer?: boolean;
  publicTunnelStatus?: () => TunnelStatus;
  publicTunnelAlias?: () => string | null;
  reserveTunnelAlias?: (label: string) => Promise<"taken" | "unavailable" | "ready">;
  /** Firecrawl Local on this server (docs/adr/doug-0113-firecrawl-local.md); absent or null: none. */
  firecrawlLocal?: { readonly url: string } | null;
  /** This server's own source archive, when it offers it (docs/adr/doug-0125-source-offer.md); else null. */
  sourceDownload?: string | null;
  /** Wakes the in-process workers after something was enqueued (lower latency than the poll interval). */
  wakeWorkers?: () => void;
  /** Backend services (see `extras.ts`). */
  extras?: AppExtras;
  log?: Logger;
}

export type AppEnv = { Variables: { user: SessionUser; personRequest?: boolean } };

/** Where webhook routines' addresses point and the secret their tokens derive from (ADR 0106). */
export const hookConfig = (config: Config): RoutineHookConfig => ({
  publicUrl: config.PUBLIC_URL,
  secret: config.DOUGBOT_SECRET,
});

/** What a webhook routine's address needs: the keys that seal its signing secret and the rate limiter too. */
export const routineHookDeps = (deps: AppDeps): RoutineHookDeps => ({
  db: deps.db,
  hooks: hookConfig(deps.config),
  keyWrappers: [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers],
  rateLimiter: deps.adapters.rateLimiter,
  pubsub: deps.adapters.pubsub,
});

/** Meta's Cloud API through the server's own fetch, where it has one (tests); undefined: Meta's own address. */
export const whatsappMeta = (http: typeof fetch | undefined) =>
  http ? createMetaCloudGateway({ fetch: http }) : undefined;

/**
 * What the WhatsApp numbers need: the gateway (null: off), the keys that seal each number's token, where it posts, the
 * speech engines that hear voice messages and the Drive its files come from.
 */
export const whatsappDeps = (deps: AppDeps): WhatsAppHearDeps & { artifacts?: ArtifactDeps } => ({
  db: deps.db,
  gateway: deps.adapters.whatsapp ?? null,
  sendQueue: deps.extras?.whatsappAgent?.sendQueue,
  keyWrappers: [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers],
  pubsub: deps.adapters.pubsub,
  hookBase: (deps.config.WHATSAPP_HOOK_URL ?? deps.config.PUBLIC_URL).replace(/\/+$/, ""),
  voiceOut: whatsappVoiceOut(deps.config.ELEVENLABS_API_KEY, deps.extras?.wallet?.wallet),
  metaGateway: whatsappMeta(deps.extras?.http),
  ...(deps.extras?.speech ? { speech: deps.extras.speech.chain } : {}),
  ...(deps.extras?.artifacts ? { artifacts: deps.extras.artifacts } : {}),
});

let voiceOut: { key: string; out: VoiceOut } | null = null;
const walletVoices = new WeakMap<DougWallet, VoiceOut>();
/**
 * The agents' voice notes on WhatsApp (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-11-15): ElevenLabs with the
 * key that already hears voice messages; one per process, so its list of voices is kept between requests. Without a
 * key, on a server that reaches Doug Wallet through DougBot's relay, the relay's voice paid by each workspace's wallet
 * (docs/adr/doug-0135-doug-wallet.md §8.6).
 */
export function whatsappVoiceOut(key: string | undefined, wallet?: DougWallet | null): VoiceOut | null {
  if (!key) {
    if (wallet?.mode !== "relay") return null;
    let out = walletVoices.get(wallet);
    if (!out) {
      out = createWalletVoiceOut(wallet);
      walletVoices.set(wallet, out);
    }
    return out;
  }
  if (voiceOut?.key !== key) voiceOut = { key, out: createElevenLabsVoiceOut(key) };
  return voiceOut.out;
}

/** How routines reach a connection's service to register their connector events (ADR 0130), as connectors do. */
export const routineConnectorDeps = (deps: AppDeps): ConnectorTriggerDeps => {
  const composio = composioConnectorsOf(deps.adapters.mail);
  return {
    db: deps.db,
    keyWrappers: [deps.adapters.keyWrapper, ...deps.adapters.legacyKeyWrappers],
    oauthApps: connectorOAuthApps(deps.config),
    publicUrl: deps.config.PUBLIC_URL,
    http: deps.extras?.http,
    resolveHost: deps.extras?.resolveHost,
    connect: withComposio(deps.extras?.mcpConnect ?? connectOverHttp, composio),
    composio,
  };
};

/** Allowed browser origins for state-changing requests and WebSocket upgrades. */
export function allowedOrigins(config: Config): Set<string> {
  return new Set([
    new URL(config.PUBLIC_URL).origin,
    ...(config.EXTRA_TRUSTED_ORIGINS ?? []),
    ...(config.NODE_ENV === "development" ? ["http://localhost:5173"] : []),
    // The browser extension's own panel (docs/adr/doug-0079-person-browser.md, addendum 2026-12-07) calls the app API
    // and opens the realtime socket itself, with the person's cookie: only the extensions named here.
    ...(config.BROWSER_EXTENSION_IDS ?? []).map((id) => `chrome-extension://${id}`),
  ]);
}

/**
 * Sent by the browser extension's own panel (docs/adr/doug-0079-person-browser.md, addendum 2026-12-18): its
 * `chrome-extension://` origin, which `requestOriginAllowed` lets through only for the extensions named in
 * `BROWSER_EXTENSION_IDS`. The app framed in the extension's side panel asks from the site's own origin, so this is
 * only the panel. Its messages come from the person's browser even when an older build of it left `fromBrowser` out
 * (a voice message before 0.3.10 said nothing of it), so the agent works in their tab and not in a browser of its own.
 */
export function fromExtensionPanel(headers: Pick<Headers, "get">): boolean {
  return headers.get("origin")?.startsWith("chrome-extension://") === true;
}

/**
 * Header the phone app sends instead of an `Origin` (ADR 0035). A browser
 * can't send it cross-site without a CORS preflight, and no CORS rule allows it
 * (the waiting list's allows `content-type` and the bot check; the AI apps'
 * endpoints, `/mcp`, `/api/oauth/*` and their discovery, allow the MCP and
 * OAuth headers with no credentials), so it can't be forged by a web page.
 */
export const APP_CLIENT_HEADER = "x-dougbot-client";
/**
 * The same header under the name DougBot had before its own (docs/adr/doug-0209-dougbot-wire-names.md): phone
 * builds, desktop apps and watches already in people's hands send it, so it is read as well, forever as cheap as
 * the new one. Neither name is allowed by any CORS rule.
 */
export const LEGACY_APP_CLIENT_HEADER = "x-agentes-client";
export const MOBILE_CLIENT = "mobile";

/** Which app says it asks (`X-DougBot-Client`, or the older `X-Agentes-Client`), or null from a browser. */
export function appClientOf(headers: Pick<Headers, "get">): string | null {
  return headers.get(APP_CLIENT_HEADER) ?? headers.get(LEGACY_APP_CLIENT_HEADER);
}

/**
 * CSRF rule for state-changing requests (upgrades: `socketOriginAllowed`): with an
 * `Origin`, it must be one of ours; without one, only the phone app
 * (`X-DougBot-Client: mobile`) gets through. Either way the session still
 * comes from the cookie.
 */
export function requestOriginAllowed(origins: Set<string>, headers: Headers): boolean {
  const origin = headers.get("origin");
  if (origin) return origins.has(origin);
  return appClientOf(headers) === MOBILE_CLIENT;
}

/**
 * The same rule for a WebSocket upgrade, where the phone app's header is enough even beside a foreign `Origin`: React
 * Native adds one of its own, the address the app was given, and a self-hosted server is reached at addresses that
 * aren't its `PUBLIC_URL` (a tailnet name, a LAN IP, the address from before a new domain). There every HTTP request
 * passed and only the socket was refused, so the app said "Reconectando" for good. A web page can't send the header:
 * a browser's `WebSocket` takes no headers at all.
 */
export function socketOriginAllowed(origins: Set<string>, headers: Headers): boolean {
  return appClientOf(headers) === MOBILE_CLIENT || requestOriginAllowed(origins, headers);
}

/**
 * The app API (`/api/app/*`) is private to our own web and phone apps:
 * cookie session, CSRF protection, free to change between versions.
 * Documented in the OpenAPI document so the apps can generate a typed client.
 */
/**
 * POSTs to these paths may also be `multipart/form-data` (file uploads); the origin check still applies.
 * One list for every app router: each router's middleware runs for every `/api/app/*` request.
 */
export const MULTIPART_PATHS = [
  /\/organizations\/[^/]+\/artifacts(\/[^/]+)?\/files(\/batch)?$/,
  // A picture dropped on a live file (ADR 0196 §8).
  /\/organizations\/[^/]+\/artifacts\/[^/]+\/assets$/,
  /\/organizations\/[^/]+\/imports\/files$/,
  // A voice message, or a recording dictated into the field (its words come back as text).
  /\/organizations\/[^/]+\/channels\/[^/]+\/voice(\/dictate)?$/,
  // A note said aloud on a video in review (docs/adr/doug-0007-video-review.md).
  /\/organizations\/[^/]+\/video-reviews\/[^/]+\/notes\/voice$/,
  // A file or a recording sent from a WhatsApp number.
  /\/organizations\/[^/]+\/whatsapp\/accounts\/[^/]+\/files$/,
  // A direction for a number's instructions, typed or recorded (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-11-17).
  /\/organizations\/[^/]+\/whatsapp\/accounts\/[^/]+\/instructions\/draft$/,
  /\/feedback\/files$/,
  // A reference picture, video or audio for media generation (ADR doug-0011), checked by kind by its route.
  /\/organizations\/[^/]+\/media\/refs$/,
  // An agent's photo (`PUT`, the one upload that replaces rather than adds).
  /\/organizations\/[^/]+\/agents\/[^/]+\/photo$/,
  // A person's own picture, GIF or video for one of an agent's states (docs/adr/doug-0167-animated-agent-pictures.md).
  /\/organizations\/[^/]+\/agents\/[^/]+\/pictures\/moods\/[^/]+$/,
];
/** Multipart overhead allowed on top of an uploaded file itself. */
export const MULTIPART_SLACK_BYTES = 64 * 1024;

const APP_MIDDLEWARE = Symbol("dougbot.appMiddleware");
type AppMiddlewareKind = "csrf" | "session";
type TaggedMiddleware = MiddlewareHandler<AppEnv> & { [APP_MIDDLEWARE]?: AppMiddlewareKind };

function tagMiddleware(kind: AppMiddlewareKind, fn: MiddlewareHandler<AppEnv>): MiddlewareHandler<AppEnv> {
  (fn as TaggedMiddleware)[APP_MIDDLEWARE] = kind;
  return fn;
}

/** Whether `fn` is one of our shared app middlewares (`appCsrf` or `requireSession`), so `createApp` mounts it once. */
export function isAppMiddleware(fn: unknown, kind: AppMiddlewareKind): boolean {
  return typeof fn === "function" && (fn as TaggedMiddleware)[APP_MIDDLEWARE] === kind;
}

/** Exact UUID format accepted by Zod v4's `z.uuid()` (RFC 4122/9562 plus nil and max UUIDs). */
const UUID_RE =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

/** Fast-path UUID check matching Zod v4's `z.uuid()` without allocating a schema or parse context. */
export function isUuid(value: string): boolean {
  return value.length === 36 && UUID_RE.test(value);
}

/**
 * CSRF protection for `/api/app/*`: cookies ride along on cross-site requests, so every state-changing request must
 * come from our own origin (or the phone app, see `requestOriginAllowed`) and be JSON (a plain HTML form can't send it).
 */
export function appCsrf(config: Config): MiddlewareHandler<AppEnv> {
  const origins = allowedOrigins(config);
  return tagMiddleware("csrf", (c, next) => {
    const method = c.req.method;
    if (method === "GET" || method === "HEAD") return next();
    if (!requestOriginAllowed(origins, c.req.raw.headers)) {
      return Promise.resolve(apiError(c, 403, "bad_origin", "Cross-origin request refused"));
    }
    const type = c.req.header("content-type") ?? "";
    const upload =
      (method === "POST" || method === "PUT") &&
      type.startsWith("multipart/form-data") &&
      MULTIPART_PATHS.some((p) => p.test(c.req.path));
    if (method !== "DELETE" && !type.startsWith("application/json") && !upload) {
      return Promise.resolve(apiError(c, 415, "unsupported_media_type", "Send JSON"));
    }
    return next();
  });
}

export function createAppRouter(deps: AppDeps) {
  const app = new OpenAPIHono<AppEnv>({ defaultHook: validationHook<AppEnv>() });
  app.use("*", appCsrf(deps.config));
  return app;
}

/**
 * Requires a signed-in person; exposes it as `c.get("user")`. The rest of the request runs as that person's own
 * (`asPersonRequest`): only there may a decision or a stop be marked as made by hand (`byHand`, ADR doug-0152 §3).
 */
export function requireSession(auth: Auth) {
  const authenticate = async (c: Context<AppEnv>, next: Next) => {
    const user = await sessionUser(auth, c.req.raw.headers);
    if (!user) return apiError(c, 401, "unauthorized", "Sign in to continue");
    c.set("user", user);
    c.set("personRequest", true);
    await asPersonRequest(user.id, next);
  };
  return tagMiddleware(
    "session",
    createMiddleware<AppEnv>((c, next) => {
      const known = c.get("user");
      if (known) {
        if (c.get("personRequest")) return next();
        c.set("personRequest", true);
        return asPersonRequest(known.id, next);
      }
      return authenticate(c, next);
    }),
  );
}

/** What an agent's page reads about how it works, under `/organizations/{orgId}/agents/{agentId}/{part}`. */
const AGENT_DETAIL_READS = new Set([
  "access",
  "approval-rules",
  "browser",
  "databases",
  "learned-skills",
  "mail",
  "memories",
  "merge-repositories",
  "repositories",
  "scopes",
  "skills",
  "usage",
]);

/**
 * Before the routes that read how an agent works: only who sees its details (`requireAgentDetails`) gets them,
 * whichever route answers. `memories?about=me` stays open: what it learned from the viewer is theirs to see.
 */
export function agentDetailsGate(deps: Pick<AppDeps, "auth" | "db">) {
  const session = requireSession(deps.auth);
  return createMiddleware<AppEnv>((c, next) => {
    if (c.req.method !== "GET") return next();
    const orgId = c.req.param("orgId");
    const agentId = c.req.param("agentId");
    const part = c.req.param("part");
    if (
      !orgId ||
      !agentId ||
      !part ||
      !AGENT_DETAIL_READS.has(part) ||
      !isUuid(agentId) ||
      (part === "memories" && c.req.query("about") === "me")
    ) {
      return next();
    }
    return session(c, async () => {
      await requireAgentDetails(deps.db, c.get("user").id, orgId, agentId);
      await next();
    });
  });
}

/**
 * What a workspace being deleted still takes (ADR 0088 §7): restoring or deleting it, the person's own settings there,
 * their inbox and what they read, opening a DM it already has (`openDm` starts none then) and the payer's way to its
 * invoices and card (`billing-link`).
 */
const OPEN_WHILE_DELETING =
  /\/organizations\/[^/]+\/(?:deletion(?:\/code)?|me(?:\/.*)?|notification-prefs|notifications\/.+|(?:channels|threads)\/[^/]+\/read|dms|billing-link)$/;

/**
 * Before every route under a workspace: one being deleted reads as ever but changes nothing, so any write but leaving it
 * and those `OPEN_WHILE_DELETING` names answers `org.deleting`. Only its members hear why: anyone else gets what the
 * route says to them. A suspended one is left to the routes, which refuse it everything.
 */
export function readOnlyWhileDeleting(deps: Pick<AppDeps, "auth" | "db">) {
  const session = requireSession(deps.auth);
  const checkWrite = async (c: Context<AppEnv>, next: Next, orgId: string) => {
    const refusal = closedRefusal(await orgStanding(deps.db, orgId));
    if (!(refusal instanceof OrgDeletingError)) return next();
    return session(c, async () => {
      const me = c.get("user").id;
      const leaving = c.req.method === "DELETE" && c.req.path.endsWith(`/members/${me}`);
      if (leaving || !(await getMembership(deps.db, me, orgId))) return next();
      throw refusal;
    });
  };
  return createMiddleware<AppEnv>((c, next) => {
    const method = c.req.method;
    if (method === "GET" || method === "HEAD") return next();
    const orgId = c.req.param("orgId");
    // What stays open goes on whatever the workspace's standing: it isn't read for them (marking a chat read, above all).
    if (!orgId || !isUuid(orgId) || OPEN_WHILE_DELETING.test(c.req.path)) return next();
    return checkWrite(c, next, orgId);
  });
}

/** The sign-in page, coming back to this request's address once signed in. */
export function signInPage(publicUrl: string, requestUrl: string) {
  const { pathname, search } = new URL(requestUrl);
  return signInPageUrl(publicUrl, { redirect: pathname + search });
}

/**
 * Before `requireSession` on a browser navigation that needs a session (a provider's return from installing or
 * connecting): with none in this browser, the sign-in page first, and the return finishes once signed in. Never the
 * API's JSON 401 on screen.
 */
export function signInFirst(auth: Auth, publicUrl: string) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const user = c.get("user") ?? (await sessionUser(auth, c.req.raw.headers));
    if (!user) return c.redirect(signInPage(publicUrl, c.req.url), 302);
    c.set("user", user);
    await next();
  });
}

/**
 * Why a provider's return (`?connector_error=`, `?github_app_error=`) failed, as a code the app says
 * (`oauthReturnText`): never the error's own message. `refusals`: codes that go back as they are. "misconfigured":
 * the provider refused this server's own OAuth app, which no retry fixes. "failed" is anything else.
 */
export function oauthFailure(error: unknown, refusals: readonly string[] = []): string {
  if (error instanceof MisconfiguredError) return "misconfigured";
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && refusals.includes(code)) return code;
  if (code === "oauth.link_expired") return "expired";
  if (code === "oauth.link_used") return "used";
  if (code === "oauth.other_account") return "other_account";
  if (code === "github_app.not_visible") return "not_visible";
  if (code === "github_app.other_workspace") return "other_workspace";
  if (code === "github_app.installed_outside") return "installed_outside";
  if (code === "github_app.owner_required") return "owner_required";
  if (code === "github_app.owner_unknown") return "owner_unknown";
  return error instanceof ForbiddenError ? "not_allowed" : "failed";
}

/** Back to `landing` on our site (`base`, the OAuth state's `returnTo` else "/") with why the return failed. */
export const oauthFailedUrl = (base: string, landing: string, param: string, reason: string) =>
  `${base}${landing}${landing.includes("?") ? "&" : "?"}${param}=${encodeURIComponent(reason)}`;

// ── Shared OpenAPI pieces ─────────────────────────────────────────────────────

export const security = [{ session: [] }];

// Matches `@hono/zod-openapi`'s JSON media-type detection and `hono/validator`'s JSON request check.
const JSON_CONTENT_TYPE_RE = /^application\/([a-z-.]+\+)?json/i;
const JSON_REQUEST_RE = /^application\/([a-z-.]+\+)?json(;\s*[a-zA-Z0-9-]+=(?:[^;]+))*$/i;

function isZodSchema(value: unknown): value is z.ZodType {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as z.ZodType).parse === "function" &&
    typeof (value as z.ZodType).safeParse === "function" &&
    typeof (value as z.ZodType).parseAsync === "function" &&
    typeof (value as z.ZodType).safeParseAsync === "function"
  );
}

function isZodAsyncError(error: unknown): boolean {
  return (
    error instanceof Error && (error.constructor.name === "$ZodAsyncError" || error.message.includes("parseAsync"))
  );
}

function isShallowCloneableObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key in value) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== null && (typeof v === "object" || typeof v === "function")) return false;
  }
  return true;
}

function tryDecodeUriComponent(str: string): string {
  if (str.indexOf("%") === -1) return str;
  try {
    return decodeURIComponent(str);
  } catch {
    return str.replace(/(?:%[0-9A-Fa-f]{2})+/g, (match) => {
      try {
        return decodeURIComponent(match);
      } catch {
        return match;
      }
    });
  }
}

function decodeQueryPart(value: string): string {
  if (value.indexOf("+") !== -1) value = value.replace(/\+/g, " ");
  return tryDecodeUriComponent(value);
}

/**
 * Single-pass URL query parser matching Hono's `validator("query")` output shape (scalar string for single keys,
 * `string[]` for repeated keys) without intermediate `c.req.queries()` / `Object.entries` / `Object.fromEntries` arrays.
 */
export function parseQueryParams(rawUrl: string): Record<string, string | string[]> {
  const hashIndex = rawUrl.indexOf("#");
  const url = hashIndex === -1 ? rawUrl : rawUrl.slice(0, hashIndex);
  let keyIndex = url.indexOf("?");
  const results: Record<string, string | string[]> = Object.create(null);
  if (keyIndex === -1) return results;
  const encoded = url.indexOf("%", keyIndex) !== -1 || url.indexOf("+", keyIndex) !== -1;
  while (keyIndex !== -1) {
    const nextKeyIndex = url.indexOf("&", keyIndex + 1);
    let valueIndex = url.indexOf("=", keyIndex + 1);
    if (valueIndex > nextKeyIndex && nextKeyIndex !== -1) valueIndex = -1;
    let name = url.slice(
      keyIndex + 1,
      valueIndex === -1 ? (nextKeyIndex === -1 ? undefined : nextKeyIndex) : valueIndex,
    );
    if (encoded) name = decodeQueryPart(name);
    keyIndex = nextKeyIndex;
    if (name === "") continue;
    let value: string;
    if (valueIndex === -1) value = "";
    else {
      value = url.slice(valueIndex + 1, nextKeyIndex === -1 ? undefined : nextKeyIndex);
      if (encoded) value = decodeQueryPart(value);
    }
    const existing = results[name];
    if (existing === undefined) results[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else results[name] = [existing, value];
  }
  return results;
}

async function hasRequestBody(c: Context): Promise<boolean> {
  const raw = c.req.raw;
  if (raw.body === null) return false;
  if (raw.bodyUsed) return (await c.req.arrayBuffer()).byteLength > 0;
  const cloned = raw.clone().body;
  if (cloned === null) return false;
  const reader = cloned.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      if (value.byteLength > 0) return true;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

type SafeParseResult =
  | { success: true; data: unknown }
  | { success: false; error: { issues: Parameters<typeof validationErrorResponse>[1] } };

function safeParseSyncOrAsync(schema: z.ZodType, value: unknown): SafeParseResult | Promise<SafeParseResult> {
  try {
    return schema.safeParse(value) as SafeParseResult;
  } catch (error) {
    if (isZodAsyncError(error)) return schema.safeParseAsync(value) as Promise<SafeParseResult>;
    throw error;
  }
}

function compileSessionValidator(
  querySchema: z.ZodType | undefined,
  paramSchema: z.ZodType | undefined,
  bodySchema: z.ZodType | undefined,
  bodyRequired: boolean,
): MiddlewareHandler<AppEnv> | null {
  if (!querySchema && !paramSchema && !bodySchema) return null;

  const isOrgParams = paramSchema === OrgParams;
  // Populated lazily on the first query-less request so `createApp()` does not eagerly JIT-compile 140+ Zod query
  // schemas at boot. 0 = unchecked, 1 = cached shallow-cloneable result, 2 = always validate per request.
  let emptyQueryState: 0 | 1 | 2 = 0;
  let emptyQueryData: Record<string, unknown> | undefined;
  let emptyQueryIsEmpty = false;

  if (!bodySchema) {
    const finishAsync = async (
      c: Context<AppEnv>,
      next: Next,
      pendingQuery: Promise<SafeParseResult> | null,
      pendingParam: Promise<SafeParseResult> | null,
    ) => {
      if (pendingQuery) {
        const qr = await pendingQuery;
        if (!qr.success) return validationErrorResponse(c, qr.error.issues);
        c.req.addValidatedData("query", qr.data as never);
      }
      if (pendingParam) {
        const pr = await pendingParam;
        if (!pr.success) return validationErrorResponse(c, pr.error.issues);
        c.req.addValidatedData("param", pr.data as never);
      } else if (paramSchema) {
        if (isOrgParams) {
          const orgId = c.req.param("orgId");
          if (orgId !== undefined && isUuid(orgId)) {
            c.req.addValidatedData("param", { orgId } as never);
          } else {
            const raw = safeParseSyncOrAsync(paramSchema, c.req.param());
            const pr = raw instanceof Promise ? await raw : raw;
            if (!pr.success) return validationErrorResponse(c, pr.error.issues);
            c.req.addValidatedData("param", pr.data as never);
          }
        } else {
          const raw = safeParseSyncOrAsync(paramSchema, c.req.param());
          const pr = raw instanceof Promise ? await raw : raw;
          if (!pr.success) return validationErrorResponse(c, pr.error.issues);
          c.req.addValidatedData("param", pr.data as never);
        }
      }
      return next();
    };

    return (c, next) => {
      if (querySchema) {
        if (c.req.url.indexOf("?") === -1) {
          if (emptyQueryState === 1) {
            c.req.addValidatedData("query", (emptyQueryIsEmpty ? {} : { ...emptyQueryData }) as never);
          } else {
            const qr = safeParseSyncOrAsync(querySchema, Object.create(null));
            if (qr instanceof Promise) {
              emptyQueryState = 2;
              return finishAsync(c, next, qr, null);
            }
            if (!qr.success) {
              emptyQueryState = 2;
              return Promise.resolve(validationErrorResponse(c, qr.error.issues));
            }
            if (emptyQueryState === 0) {
              if (isShallowCloneableObject(qr.data)) {
                emptyQueryData = qr.data;
                emptyQueryIsEmpty = Object.keys(qr.data).length === 0;
                emptyQueryState = 1;
              } else {
                emptyQueryState = 2;
              }
            }
            c.req.addValidatedData(
              "query",
              (emptyQueryState === 1 ? (emptyQueryIsEmpty ? {} : { ...emptyQueryData }) : qr.data) as never,
            );
          }
        } else {
          const qr = safeParseSyncOrAsync(querySchema, parseQueryParams(c.req.url));
          if (qr instanceof Promise) return finishAsync(c, next, qr, null);
          if (!qr.success) return Promise.resolve(validationErrorResponse(c, qr.error.issues));
          c.req.addValidatedData("query", qr.data as never);
        }
      }
      if (paramSchema) {
        if (isOrgParams) {
          const orgId = c.req.param("orgId");
          if (orgId !== undefined && isUuid(orgId)) {
            c.req.addValidatedData("param", { orgId } as never);
          } else {
            const pr = safeParseSyncOrAsync(paramSchema, c.req.param());
            if (pr instanceof Promise) return finishAsync(c, next, null, pr);
            if (!pr.success) return Promise.resolve(validationErrorResponse(c, pr.error.issues));
            c.req.addValidatedData("param", pr.data as never);
          }
        } else {
          const pr = safeParseSyncOrAsync(paramSchema, c.req.param());
          if (pr instanceof Promise) return finishAsync(c, next, null, pr);
          if (!pr.success) return Promise.resolve(validationErrorResponse(c, pr.error.issues));
          c.req.addValidatedData("param", pr.data as never);
        }
      }
      return next();
    };
  }

  return async (c, next) => {
    if (querySchema) {
      if (c.req.url.indexOf("?") === -1) {
        if (emptyQueryState === 1) {
          c.req.addValidatedData("query", (emptyQueryIsEmpty ? {} : { ...emptyQueryData }) as never);
        } else {
          const raw = safeParseSyncOrAsync(querySchema, Object.create(null));
          if (raw instanceof Promise) emptyQueryState = 2;
          const qr = raw instanceof Promise ? await raw : raw;
          if (!qr.success) {
            emptyQueryState = 2;
            return validationErrorResponse(c, qr.error.issues);
          }
          if (emptyQueryState === 0) {
            if (isShallowCloneableObject(qr.data)) {
              emptyQueryData = qr.data;
              emptyQueryIsEmpty = Object.keys(qr.data).length === 0;
              emptyQueryState = 1;
            } else {
              emptyQueryState = 2;
            }
          }
          c.req.addValidatedData(
            "query",
            (emptyQueryState === 1 ? (emptyQueryIsEmpty ? {} : { ...emptyQueryData }) : qr.data) as never,
          );
        }
      } else {
        const raw = safeParseSyncOrAsync(querySchema, parseQueryParams(c.req.url));
        const qr = raw instanceof Promise ? await raw : raw;
        if (!qr.success) return validationErrorResponse(c, qr.error.issues);
        c.req.addValidatedData("query", qr.data as never);
      }
    }
    if (paramSchema) {
      if (isOrgParams) {
        const orgId = c.req.param("orgId");
        if (orgId !== undefined && isUuid(orgId)) {
          c.req.addValidatedData("param", { orgId } as never);
        } else {
          const raw = safeParseSyncOrAsync(paramSchema, c.req.param());
          const pr = raw instanceof Promise ? await raw : raw;
          if (!pr.success) return validationErrorResponse(c, pr.error.issues);
          c.req.addValidatedData("param", pr.data as never);
        }
      } else {
        const raw = safeParseSyncOrAsync(paramSchema, c.req.param());
        const pr = raw instanceof Promise ? await raw : raw;
        if (!pr.success) return validationErrorResponse(c, pr.error.issues);
        c.req.addValidatedData("param", pr.data as never);
      }
    }
    const contentType = c.req.header("content-type");
    if (contentType) {
      if (!JSON_REQUEST_RE.test(contentType)) throw new HTTPException(415, { message: "Unsupported Media Type" });
    } else if (await hasRequestBody(c)) {
      throw new HTTPException(415, { message: "Unsupported Media Type" });
    }
    if (bodyRequired) {
      let value: unknown = {};
      if (contentType) {
        try {
          value = await c.req.json();
        } catch {
          throw new HTTPException(400, { message: "Malformed JSON in request body" });
        }
      }
      const raw = safeParseSyncOrAsync(bodySchema, value);
      const br = raw instanceof Promise ? await raw : raw;
      if (!br.success) return validationErrorResponse(c, br.error.issues);
      c.req.addValidatedData("json", br.data as never);
    } else if (contentType) {
      let value: unknown;
      try {
        value = await c.req.json();
      } catch {
        throw new HTTPException(400, { message: "Malformed JSON in request body" });
      }
      const raw = safeParseSyncOrAsync(bodySchema, value);
      const br = raw instanceof Promise ? await raw : raw;
      if (!br.success) return validationErrorResponse(c, br.error.issues);
      c.req.addValidatedData("json", br.data as never);
    } else {
      c.req.addValidatedData("json", {} as never);
    }
    return next();
  };
}

function registerCompiledSessionRoute(app: OpenAPIHono<AppEnv>, config: RouteConfig, handler: unknown): boolean {
  const { middleware: routeMiddleware, hide, ...route } = config;
  const req = route.request;
  if (req?.headers || req?.cookies) return false;
  if (req?.query && !isZodSchema(req.query)) return false;
  if (req?.params && !isZodSchema(req.params)) return false;

  let bodySchema: z.ZodType | undefined;
  let bodyRequired = false;
  const bodyContent = req?.body?.content;
  if (bodyContent) {
    const mediaTypes = Object.keys(bodyContent);
    if (mediaTypes.length !== 1) return false;
    const mediaType = mediaTypes[0];
    if (!mediaType || !JSON_CONTENT_TYPE_RE.test(mediaType)) return false;
    const mediaEntry = bodyContent[mediaType];
    const candidate = mediaEntry && "schema" in mediaEntry ? mediaEntry.schema : undefined;
    if (!isZodSchema(candidate)) return false;
    bodySchema = candidate;
    bodyRequired = Boolean(req.body?.required);
  }

  if (!hide) app.openAPIRegistry.registerPath(route);
  const honoPath = route.path.replaceAll(/\/{(.+?)}/g, "/:$1");
  const routeMw = routeMiddleware ? (Array.isArray(routeMiddleware) ? routeMiddleware : [routeMiddleware]) : [];
  const validator = compileSessionValidator(
    req?.query as z.ZodType | undefined,
    req?.params as z.ZodType | undefined,
    bodySchema,
    bodyRequired,
  );
  const handlers = validator ? [...routeMw, validator, handler] : [...routeMw, handler];
  app.on(route.method.toUpperCase(), honoPath, ...(handlers as [MiddlewareHandler<AppEnv>]));
  return true;
}

/** Document a group of session routes. The router's requireSession middleware still enforces access. */
export function sessionRoutes(app: OpenAPIHono<AppEnv>, tags: string[]) {
  type Shared = "method" | "path" | "tags" | "security";
  const useCompiled = isDefaultValidationHook((app as unknown as { defaultHook?: unknown }).defaultHook);
  const verb =
    <M extends RouteConfig["method"]>(method: M) =>
    <P extends string, S extends Omit<RouteConfig, Shared>>(
      path: P,
      spec: S & Record<Extract<keyof S, Shared>, never>,
      handler: Parameters<typeof app.openapi<S & { method: M; path: P }>>[1],
    ) => {
      const config = { method, path, tags, security, ...spec };
      if (!useCompiled || !registerCompiledSessionRoute(app, config as RouteConfig, handler)) {
        app.openapi<S & { method: M; path: P }>(createRoute(config), handler);
      }
    };
  return { get: verb("get"), post: verb("post"), put: verb("put"), patch: verb("patch"), delete: verb("delete") };
}

export const errors = {
  400: errorResponse("Invalid request"),
  401: errorResponse("Not signed in"),
  403: errorResponse("Not allowed"),
  404: errorResponse("Not found"),
  409: errorResponse("Conflict"),
};
export const json = <T extends z.ZodType>(schema: T, description = "OK") => ({
  description,
  content: { "application/json": { schema } },
});
export const body = <T extends z.ZodType>(schema: T) => ({
  required: true,
  content: { "application/json": { schema } },
});
export const OrgParams = z.object({ orgId: z.uuid().openapi({ param: { name: "orgId", in: "path" } }) });
export const noContent = { 204: { description: "Done" } };

export const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** A person's key tests per hour: more than any real setup, too few to sort a list of stolen keys into live and dead. */
const KEY_TESTS = { limit: 30, windowMs: 60 * 60_000 };

/** The gateway that tests a key for this person now; none past `KEY_TESTS`, and the key then saves unchecked. */
export async function keyTester(deps: AppDeps, userId: string) {
  const gateway = deps.extras?.context?.gateway;
  if (!gateway) return undefined;
  return (await deps.adapters.rateLimiter.consume(`key-test:${userId}`, KEY_TESTS)).allowed ? gateway : undefined;
}

/** What the AI status reads (`ai-status.ts`) besides the database; undefined while no gateway is configured. */
export function aiCheckOf(deps: AppDeps): Omit<AiStatusDeps, "db"> | undefined {
  const gateway = deps.extras?.context?.gateway;
  return gateway ? { gateway, machines: deps.extras?.sandbox?.machines?.hub ?? null } : undefined;
}

/** What the AI status reads (`ai-status.ts`): the gateway's key check and the computers' status. */
export function aiStatusDeps(deps: AppDeps): AiStatusDeps {
  const ai = aiCheckOf(deps);
  if (!ai) throw new Error("The model gateway isn't configured on this server");
  return { db: deps.db, ...ai };
}
