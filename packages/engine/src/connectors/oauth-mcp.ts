import { and, type Database, eq, gt, inArray, isNull, schema } from "@dougbot/db";
import { BRAND_NAME } from "@dougbot/i18n/brand";
import { BRAND_SITE } from "@dougbot/i18n/docs";
import { openSecret, sealSecret } from "../crypto";
import { ValidationError } from "../errors";
import { oneLine } from "../mail/text";
import { assertPublicHttpsUrl, outboundFetch, type ResolveHost } from "../net-guard";
import type { ConnectorDeps } from "./connections";

const { oauthClients, oauthStates, connectorConnections } = schema;

/**
 * MCP-native OAuth (MCP authorization spec): discovery from the server's
 * `401` (`WWW-Authenticate: Bearer resource_metadata=…`) or its
 * `/.well-known/oauth-protected-resource`, the authorization server's
 * metadata (RFC 8414, then OpenID discovery), Dynamic Client Registration
 * (RFC 7591), and PKCE S256 with the `resource` indicator (RFC 8707). Every
 * URL we fetch passes the SSRF guard.
 */
export interface McpOAuthDeps extends ConnectorDeps {
  resolveHost?: ResolveHost;
}

export type ServerProbe =
  /** Answered without credentials: no auth needed. */
  | { kind: "open" }
  /** Needs OAuth, and we know where. */
  | { kind: "oauth"; resource: string; issuer: string; scopes: string[] }
  /** Needs credentials we can't get by OAuth (or doesn't say): ask for an API key. */
  | { kind: "needs_key" };

export interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  code_challenge_methods_supported?: string[];
  scopes_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
}

const AUTH_METHODS: readonly string[] = ["none", "client_secret_post", "client_secret_basic"];

/** Every address here is one a server's own answers named: checked and pinned as each request connects. */
const http = (deps: McpOAuthDeps) => deps.http ?? outboundFetch({ resolveHost: deps.resolveHost });
/** The pinned fetch has no time limit of its own: a server that never answers ends the discovery here. */
const waitMs = () => AbortSignal.timeout(15_000);

async function getJson(deps: McpOAuthDeps, url: string, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  await assertPublicHttpsUrl(url, deps.resolveHost);
  try {
    const timeout = waitMs();
    const res = await http(deps)(url, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Probes discovery candidate URLs in parallel while preserving strict priority order: once candidate `i` matches,
 * lower-priority probes `j > i` are aborted immediately (except an optional secondary candidate to keep in flight).
 */
async function probeCandidates(
  deps: McpOAuthDeps,
  urls: readonly string[],
  isMatch: (meta: Record<string, unknown> | null) => boolean,
  keepIndex?: (index: number, meta: Record<string, unknown>) => number | null,
): Promise<{
  url: string;
  meta: Record<string, unknown>;
  results: Promise<Record<string, unknown> | null>[];
  unique: string[];
} | null> {
  const unique = [...new Set(urls)];
  const controllers = unique.map(() => new AbortController());
  const results = unique.map((url, i) =>
    getJson(deps, url, controllers[i]?.signal)
      .catch(() => null)
      .then((meta) => {
        if (meta && isMatch(meta)) {
          const keep = keepIndex?.(i, meta) ?? null;
          for (let j = i + 1; j < controllers.length; j++) {
            if (j !== keep) controllers[j]?.abort();
          }
        }
        return meta;
      }),
  );
  for (let i = 0; i < unique.length; i++) {
    const url = unique[i];
    const meta = await results[i];
    if (url !== undefined && meta && isMatch(meta)) {
      const keep = keepIndex?.(i, meta) ?? null;
      for (let j = i + 1; j < controllers.length; j++) {
        if (j !== keep) controllers[j]?.abort();
      }
      return { url, meta, results, unique };
    }
  }
  return null;
}

/** The scopes a metadata document lists (`scopes_supported`; servers send anything). */
const scopesOf = (meta: { scopes_supported?: unknown } | null) => {
  const listed = meta?.scopes_supported;
  return Array.isArray(listed) ? listed.filter((x): x is string => typeof x === "string") : [];
};

/** The canonical resource URI of an MCP server (RFC 8707): no fragment, no trailing slash. */
export function canonicalResource(serverUrl: string) {
  const u = new URL(serverUrl);
  u.hash = "";
  return u.toString().replace(/\/$/, "");
}

/**
 * One MCP address however it was typed: no trailing slash, any case (mirrors the apps' `sameServer`). Read from the
 * end, not by a pattern: a person types the address, and a pattern backtracks on a long run of slashes that does not
 * end it.
 */
export const serverKey = (serverUrl: string) => {
  let end = serverUrl.length;
  while (end > 0 && serverUrl[end - 1] === "/") end--;
  return serverUrl.slice(0, end).toLowerCase();
};

/**
 * Asks the server who it is without credentials and reads where its OAuth lives. `headers`: what a person typed for
 * this server (ADR 0186), sent with this one request to it and never with the metadata reads that follow.
 */
export async function probeMcpServer(
  deps: McpOAuthDeps,
  serverUrl: string,
  headers: Record<string, string> = {},
): Promise<ServerProbe> {
  await assertPublicHttpsUrl(serverUrl, deps.resolveHost);
  let res: Response;
  try {
    res = await http(deps)(serverUrl, {
      method: "POST",
      redirect: "error",
      signal: waitMs(),
      headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: BRAND_NAME, version: "1" } },
      }),
    });
  } catch {
    throw new ValidationError("Couldn't connect to the MCP server", "connector.mcp_unreachable");
  }
  if (res.status === 400 || res.status === 404 || res.status === 405 || res.status === 415) {
    // Legacy HTTP+SSE MCP servers reject POST on the SSE URL and serve `event: endpoint` on GET.
    const sse = await http(deps)(serverUrl, {
      method: "GET",
      redirect: "error",
      signal: waitMs(),
      headers: { ...headers, accept: "text/event-stream" },
    }).catch(() => null);
    if (sse) {
      await sse.body?.cancel().catch(() => {});
      if (sse.status === 401 || sse.status === 403) {
        res = sse;
      } else if (sse.ok && (sse.headers.get("content-type") ?? "").includes("text/event-stream")) {
        return { kind: "open" };
      }
    }
  }
  if (res.status !== 401 && res.status !== 403) {
    if (res.ok) return { kind: "open" };
    throw new ValidationError(`The MCP server answered ${res.status}`, "connector.mcp_status", { status: res.status });
  }
  const header = res.headers.get("www-authenticate") ?? "";
  const fromHeader = /resource_metadata="([^"]+)"/.exec(header)?.[1];
  const base = new URL(serverUrl);
  const path = base.pathname.replace(/\/$/, "");
  const root = `${base.origin}/.well-known/oauth-protected-resource`;
  const hasAuthServer = (meta: Record<string, unknown> | null) =>
    Array.isArray(meta?.authorization_servers) && typeof meta.authorization_servers[0] === "string";
  // When WWW-Authenticate explicitly names resource_metadata (RFC 9728), probe it first without speculative fetches.
  if (fromHeader) {
    const meta = await getJson(deps, fromHeader).catch(() => null);
    if (meta && hasAuthServer(meta)) {
      const issuer = (meta.authorization_servers as string[])[0];
      if (issuer) {
        let scopes = scopesOf(meta);
        if (scopes.length === 0 && fromHeader !== root) {
          const top = await getJson(deps, root).catch(() => null);
          if (Array.isArray(top?.authorization_servers) && top.authorization_servers[0] === issuer) {
            scopes = scopesOf(top);
          }
        }
        const resource = typeof meta.resource === "string" ? meta.resource : canonicalResource(serverUrl);
        return { kind: "oauth", resource, issuer, scopes };
      }
    }
  }
  const candidates = [...new Set([`${root}${path}`, root].filter((u) => u !== fromHeader))];
  const rootIndex = candidates.indexOf(root);
  const hit = await probeCandidates(deps, candidates, hasAuthServer, (i, meta) =>
    scopesOf(meta).length === 0 && i !== rootIndex ? rootIndex : null,
  );
  if (hit) {
    const servers = hit.meta.authorization_servers as string[];
    const issuer = servers[0];
    if (issuer) {
      let scopes = scopesOf(hit.meta);
      // Square lists its scopes only at the root, and refuses an authorization that asks for none.
      if (scopes.length === 0 && hit.url !== root) {
        const top = rootIndex >= 0 ? await hit.results[rootIndex] : await getJson(deps, root).catch(() => null);
        if (Array.isArray(top?.authorization_servers) && top.authorization_servers[0] === issuer) {
          scopes = scopesOf(top);
        }
      }
      const resource = typeof hit.meta.resource === "string" ? hit.meta.resource : canonicalResource(serverUrl);
      return { kind: "oauth", resource, issuer, scopes };
    }
  }
  // No protected-resource metadata (older servers, e.g. Atlassian or Zapier): the MCP spec's fallback
  // is an authorization server at the server's own origin.
  if (/^bearer\b/i.test(header)) {
    const meta = await authServerMetadata(deps, base.origin).catch(() => null);
    if (meta?.registration_endpoint) {
      return { kind: "oauth", resource: canonicalResource(serverUrl), issuer: base.origin, scopes: [] };
    }
  }
  return { kind: "needs_key" };
}

/** Authorization server metadata: RFC 8414 (with path insertion), then OpenID discovery. */
export async function authServerMetadata(deps: McpOAuthDeps, issuer: string): Promise<AuthServerMetadata | null> {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/$/, "");
  const candidates = [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    ...(path ? [`${u.origin}${path}/.well-known/openid-configuration`] : []),
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${u.origin}/.well-known/oauth-authorization-server`,
  ];
  const hit = await probeCandidates(deps, candidates, (meta) =>
    Boolean(meta && typeof meta.authorization_endpoint === "string" && typeof meta.token_endpoint === "string"),
  );
  if (hit) {
    await assertPublicHttpsUrl(hit.meta.authorization_endpoint as string, deps.resolveHost);
    await assertPublicHttpsUrl(hit.meta.token_endpoint as string, deps.resolveHost);
    return hit.meta as unknown as AuthServerMetadata;
  }
  return null;
}

export const clientAad = (orgId: string, id: string) => `oauth-client|${orgId}|${id}`;

/**
 * The client_id of every DougBot on a person's own computer (`http://127.0.0.1:4310`): an authorization server can't
 * fetch a document from there, so DougBot's site publishes one for them (apps/server app-links.ts), a native app's,
 * whose redirect URIs are this computer's own addresses on any port (RFC 8252 §7.3).
 */
export const LOCAL_CLIENT_ID = `${BRAND_SITE}/oauth/local-client-metadata.json`;
/** The hosts that document names: the person's own computer. */
export const LOCAL_CLIENT_HOSTS: readonly string[] = ["127.0.0.1", "localhost"];

/**
 * Our metadata document's address (the client_id) when `issuer` takes one and either is in `MCP_CIMD_ISSUERS` or has
 * no registration endpoint at all (ElevenLabs: a metadata document is its only way in, so there is nothing to prefer
 * it over); else null. A listed issuer takes the document even when it also registers (HeyGen). The document is this
 * server's own over https, and `LOCAL_CLIENT_ID` on a person's computer; plain http anywhere else has none (its
 * sign-in ends on the person's computer instead: `beginMcpOAuth`).
 */
export function cimdClientId(issuer: string, meta: AuthServerMetadata, redirectUri: string): string | null {
  if ((meta as { client_id_metadata_document_supported?: unknown }).client_id_metadata_document_supported !== true) {
    return null;
  }
  const listed = (process.env.MCP_CIMD_ISSUERS ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean);
  if (meta.registration_endpoint && !listed.includes(issuer.replace(/\/$/, ""))) return null;
  const { origin, protocol, hostname } = new URL(redirectUri);
  if (protocol === "https:") return `${origin}/oauth/client-metadata.json`;
  return LOCAL_CLIENT_HOSTS.includes(hostname) ? LOCAL_CLIENT_ID : null;
}

/** It has OAuth but only takes clients it approved; `detail`: how it refused our registration, in its words. */
export interface NotApproved {
  notApproved: true;
  detail?: string;
}

/**
 * A refused registration's own words for the admin (RFC 7591 §3.2.2): its `error` and `error_description`, on one
 * line and short. Only those two fields: anything else it sends back stays out.
 */
function refusalDetail(text: string): Pick<NotApproved, "detail"> {
  let body: { error?: unknown; error_description?: unknown } | null;
  try {
    body = JSON.parse(text);
  } catch {
    return {};
  }
  const detail = oneLine(
    [body?.error, body?.error_description]
      .map((x) => (typeof x === "string" ? x.replace(/\p{Cc}/gu, " ").trim() : ""))
      .filter(Boolean)
      .join(": "),
  );
  return detail ? { detail } : {};
}

/**
 * The scope to ask for: the protected resource's, with offline_access when the authorization server lists it
 * (Vercel gives a refresh token only for it). Never offline_access alone: no scope gets the server's defaults, and
 * offline_access alone would replace them.
 */
export function oauthScope(meta: AuthServerMetadata, scopes: string[]): string | null {
  const offline = scopes.length > 0 && scopesOf(meta).includes("offline_access");
  return (offline ? [...new Set([...scopes, "offline_access"])] : scopes).join(" ") || null;
}

/**
 * The client DougBot registered with this issuer for this org, or a new
 * one (Dynamic Client Registration). A registration is reused only while an
 * active connection uses it: once every connection to that server is gone,
 * the server may have dropped the client (Supabase answered "Unrecognized
 * client_id"), so we register again and replace the row. Null when the server
 * doesn't offer PKCE S256 or the registration fails; `NotApproved` when it
 * has OAuth but only takes clients it approved (no registration for us, or a
 * refused one).
 *
 * Only a registration made for this redirect URI and under this instance's name counts: a server sends the code
 * back only to a redirect URI it registered (one made before this server's address changed is refused), and shows
 * the name on its consent screen. Another one still in use stays as it is, for the connections that renew with it;
 * one nobody uses is replaced in place, unless an authorization started with it can still come back (`oauth_states`):
 * its code is good only for the client that asked, so that row steps aside and the new registration gets its own.
 */
export async function ensureOAuthClient(
  deps: McpOAuthDeps,
  orgId: string,
  issuer: string,
  meta: AuthServerMetadata,
  input: { redirectUri: string; scope: string | null },
): Promise<OAuthClientRow | NotApproved | null> {
  const name = BRAND_NAME;
  const rows = await deps.db
    .select()
    .from(oauthClients)
    .where(and(eq(oauthClients.orgId, orgId), eq(oauthClients.issuer, issuer)));
  const used = rows.length
    ? new Set(
        (
          await deps.db
            .select({ id: connectorConnections.oauthClientId })
            .from(connectorConnections)
            .where(
              and(
                inArray(
                  connectorConnections.oauthClientId,
                  rows.map((r) => r.id),
                ),
                isNull(connectorConnections.revokedAt),
              ),
            )
        ).map((r) => r.id),
      )
    : new Set<string | null>();
  const ours = (r: OAuthClientRow) => r.redirectUri === input.redirectUri && r.clientName === name;
  const current = rows.find(ours);
  if (current && used.has(current.id)) return current;
  // Used or not: one just claimed is still exchanging its code.
  const open = rows.length
    ? new Set(
        (
          await deps.db
            .select({ id: oauthStates.oauthClientId })
            .from(oauthStates)
            .where(
              and(
                inArray(
                  oauthStates.oauthClientId,
                  rows.map((r) => r.id),
                ),
                gt(oauthStates.expiresAt, deps.now?.() ?? new Date()),
              ),
            )
        ).map((r) => r.id),
      )
    : new Set<string | null>();
  const replaceable = (r: OAuthClientRow) => !used.has(r.id) && !open.has(r.id);
  // The row a new registration goes in: ours, else one nobody renews with (registered for another address or name).
  const existing = current && replaceable(current) ? current : rows.find(replaceable);
  const methods = meta.code_challenge_methods_supported;
  if (methods && !methods.includes("S256")) return null;
  // A server that takes a Client ID Metadata Document and that this server's admin listed (`MCP_CIMD_ISSUERS`): our
  // client is the document at our own address (apps/server app-links.ts), with no registration. HeyGen answers every
  // registration with one shared client that doesn't hold our redirect URI.
  const { scope } = input;
  const cimd = cimdClientId(issuer, meta, input.redirectUri);
  let method = "none";
  let body: { client_id?: string; client_secret?: string; token_endpoint_auth_method?: string };
  if (cimd) body = { client_id: cimd, token_endpoint_auth_method: "none" };
  else {
    const endpoint = meta.registration_endpoint;
    if (!endpoint) return { notApproved: true };
    await assertPublicHttpsUrl(endpoint, deps.resolveHost);
    // A public client with PKCE where it takes one (or doesn't say), else one with the secret it gives us.
    const supported = meta.token_endpoint_auth_methods_supported;
    method =
      !Array.isArray(supported) || supported.length === 0 || supported.includes("none")
        ? "none"
        : supported.includes("client_secret_post")
          ? "client_secret_post"
          : "client_secret_basic";
    const register = async (clientName: string) => {
      const res = await http(deps)(endpoint, {
        method: "POST",
        redirect: "error",
        signal: waitMs(),
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          client_name: clientName,
          redirect_uris: [input.redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: method,
          ...(scope ? { scope } : {}),
        }),
      }).catch(() => null);
      return { res, refusal: res && !res.ok ? await res.text().catch(() => "") : "" };
    };
    let { res, refusal } = await register(name);
    // Calendly takes only letters, digits, hyphens and spaces in a client's name. The others keep the brand's,
    // the name people see on the consent screen.
    const plain = name.replace(/[^a-z0-9 -]+/gi, " ").trim();
    if (res?.status === 400 && /\b(client_)?name\b/i.test(refusal) && plain && plain !== name) {
      ({ res, refusal } = await register(plain));
    }
    // RFC 7591: 400 for a redirect URI or metadata it won't take, 401 or 403 for a registration closed to us.
    if (res && [400, 401, 403].includes(res.status)) return { notApproved: true, ...refusalDetail(refusal) };
    if (!res?.ok) return null;
    body = (await res.json().catch(() => ({}))) as typeof body;
  }
  const clientId = body.client_id;
  if (!clientId) return null;
  // It may register another method than the one asked for (RFC 7591 §3.2.1): its answer is the one it checks. A
  // secret it gives for `none` without naming a method still goes, in the form, as for a client with no method stored.
  const answered = AUTH_METHODS.find((m) => m === body.token_endpoint_auth_method);
  const tokenAuthMethod = answered ?? (method === "none" && body.client_secret ? "client_secret_post" : method);
  // A new registration replaces the old one in place (same row id: old states and connections stay valid references).
  const id = existing?.id ?? crypto.randomUUID();
  const wrapper = deps.keyWrappers[0];
  if (!wrapper) throw new Error("no key wrapper");
  const sealed = body.client_secret ? await sealSecret(wrapper, body.client_secret, clientAad(orgId, id)) : null;
  // Ours with an authorization still open gives up its name, the only thing that makes it the one to reuse.
  if (current && current.id !== existing?.id) {
    await deps.db.update(oauthClients).set({ clientName: null }).where(eq(oauthClients.id, current.id));
  }
  if (existing) {
    const [updated] = await deps.db
      .update(oauthClients)
      .set({
        authorizationEndpoint: meta.authorization_endpoint,
        tokenEndpoint: meta.token_endpoint,
        clientId,
        secretCiphertext: sealed?.ciphertext ?? null,
        wrappedDataKey: sealed?.wrappedDataKey ?? null,
        kekId: sealed?.kekId ?? null,
        scope,
        tokenAuthMethod,
        redirectUri: input.redirectUri,
        clientName: name,
      })
      .where(eq(oauthClients.id, existing.id))
      .returning();
    return updated ?? null;
  }
  const [row] = await deps.db
    .insert(oauthClients)
    .values({
      id,
      orgId,
      issuer,
      authorizationEndpoint: meta.authorization_endpoint,
      tokenEndpoint: meta.token_endpoint,
      clientId,
      secretCiphertext: sealed?.ciphertext ?? null,
      wrappedDataKey: sealed?.wrappedDataKey ?? null,
      kekId: sealed?.kekId ?? null,
      scope,
      tokenAuthMethod,
      redirectUri: input.redirectUri,
      clientName: name,
    })
    .onConflictDoNothing()
    .returning();
  if (row) return row;
  const [raced] = await deps.db
    .select()
    .from(oauthClients)
    .where(
      and(
        eq(oauthClients.orgId, orgId),
        eq(oauthClients.issuer, issuer),
        eq(oauthClients.redirectUri, input.redirectUri),
        eq(oauthClients.clientName, name),
      ),
    );
  return raced ?? null;
}

export type OAuthClientRow = typeof oauthClients.$inferSelect;

/**
 * How the token endpoint knows us, by the client's method (RFC 6749 §2.3.1): the form fields and headers to add.
 * Its id alone (`none`), with the secret in the form (`client_secret_post`), or the two by HTTP Basic.
 */
export async function clientAuth(
  keyWrappers: ConnectorDeps["keyWrappers"],
  c: OAuthClientRow,
): Promise<{ form: Record<string, string>; headers: Record<string, string> }> {
  const secret =
    c.secretCiphertext && c.wrappedDataKey && c.kekId && c.tokenAuthMethod !== "none"
      ? await openSecret(
          keyWrappers,
          { ciphertext: c.secretCiphertext, wrappedDataKey: c.wrappedDataKey, kekId: c.kekId },
          clientAad(c.orgId, c.id),
        )
      : null;
  if (secret && c.tokenAuthMethod === "client_secret_basic") {
    // Each part form-encoded first (RFC 6749 §2.3.1): a server that decodes them would refuse a raw `+`, `%` or `:`.
    const [id, pass] = [c.clientId, secret].map((v) => encodeURIComponent(v).replace(/%20/g, "+"));
    return { form: {}, headers: { authorization: `Basic ${Buffer.from(`${id}:${pass}`).toString("base64")}` } };
  }
  return { form: { client_id: c.clientId, ...(secret ? { client_secret: secret } : {}) }, headers: {} };
}

export async function getOAuthClient(db: Database, id: string) {
  const [row] = await db.select().from(oauthClients).where(eq(oauthClients.id, id));
  return row ?? null;
}
