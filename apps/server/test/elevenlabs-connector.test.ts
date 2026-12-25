import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Config } from "@dougbot/config";
import { eq, schema } from "@dougbot/db";
import {
  type CustomDeps,
  completeOAuth,
  connectCustomServer,
  connectionHeaders,
  connectorListing,
  LOCAL_CLIENT_ID,
  LOOPBACK_OAUTH_REDIRECT,
  listCustomServers,
  type McpConnect,
  mcpPreset,
  mcpSessionOver,
  refreshCustomServer,
  storeCustomConnection,
} from "@dougbot/engine";
import { OpenAPIHono } from "@hono/zod-openapi";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type Fixture, setup } from "../../../packages/engine/test/fixtures";
import { registerAppLinks } from "../src/app-links";

/**
 * ElevenLabs' connector end to end, against a stand-in that answers as the live service did on 2026-12-25: its MCP
 * server refuses every API key, its authorization server registers no client and reads ours from the document at the
 * client_id. The documents it reads are the ones this server's own routes publish, so the two sides can't drift apart.
 */
const SERVER = mcpPreset("elevenlabs")?.serverUrl ?? "";
const ISSUER = "https://api.us.elevenlabs.io";
const LOCAL = "http://127.0.0.1:4310";
const LAN = "http://192.168.0.9:4310";
const CLOUD = "https://chat.example.com";
const KEY = "sk_fake_elevenlabs_key";

let f: Fixture;
beforeEach(async () => {
  f = await setup();
});
afterEach(() => f.close());

/** The document at `clientId`, as the server at that address publishes it; null where the internet can't read one. */
async function publishedDocument(clientId: string) {
  const url = new URL(clientId);
  if (url.protocol !== "https:" || !["dougbot.app", "chat.example.com"].includes(url.hostname)) return null;
  const app = new OpenAPIHono();
  registerAppLinks(app, { PUBLIC_URL: url.origin } as Config);
  const res = await app.request(url.pathname);
  return res.ok ? ((await res.json()) as { client_id: string; redirect_uris: string[] }) : null;
}

/** RFC 8252 §7.3: a loopback redirect matches on any port; any other one exactly. */
function redirectAllowed(registered: string[], asked: string) {
  if (registered.includes(asked)) return true;
  const url = new URL(asked);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) return false;
  url.port = "";
  return registered.includes(url.toString());
}

function elevenLabs() {
  const seen = { forms: [] as URLSearchParams[], bearers: [] as string[], refuseRefresh: false };
  const codes = new Map<string, { challenge: string; redirect: string; client: string }>();
  const live = new Set<string>();
  let refresh = "";
  let issued = 0;
  const refused = (error: string, error_description: string) =>
    Response.json({ detail: { error, error_description } }, { status: 400 });
  const http = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === SERVER) {
      return Response.json(
        { detail: "OAuth bearer token required for the hosted MCP." },
        {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer resource_metadata="https://api.elevenlabs.io/.well-known/oauth-protected-resource"',
          },
        },
      );
    }
    if (url === "https://api.elevenlabs.io/.well-known/oauth-protected-resource") {
      return Response.json({
        resource: SERVER,
        authorization_servers: [ISSUER],
        scopes_supported: ["text_to_speech", "user_read"],
      });
    }
    if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: "https://elevenlabs.io/app/oauth/authorize",
        token_endpoint: `${ISSUER}/v1/oauth/token`,
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "private_key_jwt"],
        client_id_metadata_document_supported: true,
      });
    }
    if (url === `${ISSUER}/v1/oauth/token`) {
      const form = new URLSearchParams(String(init?.body));
      seen.forms.push(form);
      if (form.get("grant_type") === "refresh_token") {
        if (seen.refuseRefresh || form.get("refresh_token") !== refresh) {
          return refused("invalid_grant", "Invalid refresh token");
        }
      } else {
        const code = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const pkce = createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");
        if (
          !code ||
          code.challenge !== pkce ||
          code.redirect !== form.get("redirect_uri") ||
          code.client !== form.get("client_id")
        ) {
          return refused("invalid_grant", "Invalid authorization code");
        }
      }
      issued++;
      refresh = `rt-${issued}`;
      live.clear();
      live.add(`at-${issued}`);
      return Response.json({ access_token: `at-${issued}`, refresh_token: refresh, expires_in: 3600 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  /** The person approves on ElevenLabs' page: it reads the client's document first, and sends them to the redirect. */
  const approve = async (authorizeUrl: string) => {
    const q = new URL(authorizeUrl).searchParams;
    const [client, redirect] = [q.get("client_id") ?? "", q.get("redirect_uri") ?? ""];
    const doc = await publishedDocument(client);
    if (doc?.client_id !== client) throw new Error(`no client document at ${client}`);
    if (!redirectAllowed(doc.redirect_uris, redirect)) throw new Error(`redirect not registered: ${redirect}`);
    const code = `code-${codes.size + 1}`;
    codes.set(code, { challenge: q.get("code_challenge") ?? "", redirect, client });
    return { code, state: q.get("state") ?? "", client, redirect };
  };

  const connect: McpConnect = async (_connection, headers) => {
    const bearer = headers.authorization ?? headers.Authorization ?? "";
    seen.bearers.push(bearer);
    if (!live.has(bearer.replace(/^Bearer /, ""))) {
      throw new StreamableHTTPError(401, "OAuth bearer token required for the hosted MCP.");
    }
    const server = new McpServer({ name: "ElevenLabs", version: "1" });
    server.registerTool(
      "creative_list_voices",
      { description: "List voices", inputSchema: {}, annotations: { readOnlyHint: true } },
      async () => ({ content: [{ type: "text", text: "[]" }] }),
    );
    const [client, transport] = InMemoryTransport.createLinkedPair();
    await server.connect(transport);
    return mcpSessionOver(client);
  };
  return { http, connect, approve, seen };
}

const depsOf = (service: ReturnType<typeof elevenLabs>, publicUrl: string, now?: () => Date): CustomDeps => ({
  db: f.db,
  keyWrappers: [f.keyWrapper],
  publicUrl,
  // A Tailscale name resolves to a private address; every other one is public.
  resolveHost: async (host: string) => [host === "doug.example.net" ? "100.101.102.103" : "93.184.216.34"],
  http: service.http,
  connect: service.connect,
  ...(now ? { now } : {}),
});

const start = async (deps: CustomDeps, connectionId?: string) => {
  const started = await connectCustomServer(deps, f.owner.id, f.org.id, {
    serverUrl: SERVER,
    returnTo: "/org/x/settings/connectors",
    connectionId,
  });
  if (started.status !== "oauth") throw new Error(`expected oauth, got ${started.status}`);
  return started;
};

async function signIn(service: ReturnType<typeof elevenLabs>, deps: CustomDeps, connectionId?: string) {
  const started = await start(deps, connectionId);
  const approved = await service.approve(started.authorizeUrl);
  const done = await completeOAuth(deps, { id: f.owner.id }, { state: approved.state, code: approved.code });
  return { ...done, ...approved, pasteBack: started.pasteBack };
}

const row = async (id: string) =>
  (await f.db.select().from(schema.connectorConnections).where(eq(schema.connectorConnections.id, id)))[0];

/** A connection made with a key by a version that still took one: refused at its first listing. */
async function brokenByKey(deps: CustomDeps) {
  const { connection } = await storeCustomConnection(deps, {
    orgId: f.org.id,
    actorId: f.owner.id,
    serverUrl: SERVER,
    label: "ElevenLabs",
    authType: "api_key",
    secret: { apiKey: KEY },
  });
  await refreshCustomServer(deps, f.owner.id, f.org.id, connection.id);
  return connection.id;
}

describe("ElevenLabs from every address a DougBot runs at", () => {
  test("1. on the person's own computer it signs in with the document DougBot's site publishes", async () => {
    const service = elevenLabs();
    const done = await signIn(service, depsOf(service, LOCAL));
    expect(done.client).toBe(LOCAL_CLIENT_ID);
    expect(done.redirect).toBe(`${LOCAL}/api/app/connectors/oauth/callback`);
    expect(done.pasteBack).toBeUndefined();
    expect(done.connection).toMatchObject({ authType: "oauth", status: "active" });
  });

  test("2. localhost and any other port work as well", async () => {
    for (const publicUrl of ["http://localhost:3000", "http://localhost:8080", "http://127.0.0.1:51234"]) {
      const service = elevenLabs();
      expect((await signIn(service, depsOf(service, publicUrl))).client).toBe(LOCAL_CLIENT_ID);
    }
  });

  test("3. a public https server keeps its own document and callback", async () => {
    const service = elevenLabs();
    const done = await signIn(service, depsOf(service, CLOUD));
    expect(done.client).toBe(`${CLOUD}/oauth/client-metadata.json`);
    expect(done.redirect).toBe(`${CLOUD}/api/app/connectors/oauth/callback`);
    expect(done.pasteBack).toBeUndefined();
  });

  test("4. on a local network or a private https name, the person pastes the address the sign-in ended on", async () => {
    for (const publicUrl of [LAN, "https://doug.example.net"]) {
      const service = elevenLabs();
      const done = await signIn(service, depsOf(service, publicUrl));
      expect(done).toMatchObject({ pasteBack: true, client: LOCAL_CLIENT_ID, redirect: LOOPBACK_OAUTH_REDIRECT });
      expect(service.seen.forms.at(-1)?.get("redirect_uri")).toBe(LOOPBACK_OAUTH_REDIRECT);
      expect(done.connection.status).toBe("active");
    }
  });
});

describe("ElevenLabs takes a sign-in, never a key", () => {
  test("5. the catalog offers no key, and one sent anyway is refused with nothing stored", async () => {
    expect(connectorListing({ oauthApps: {} }).find((e) => e.id === "elevenlabs")?.auth).toEqual(["oauth"]);
    const service = elevenLabs();
    await expect(
      connectCustomServer(depsOf(service, LOCAL), f.owner.id, f.org.id, { serverUrl: SERVER, apiKey: KEY }),
    ).rejects.toMatchObject({ code: "connector.oauth_only" });
    expect(await f.db.select().from(schema.connectorConnections)).toEqual([]);
  });

  test("6. Reconnect on one a key broke signs in and brings it back, with its row, name and grants", async () => {
    const service = elevenLabs();
    const deps = depsOf(service, LOCAL);
    const id = await brokenByKey(deps);
    expect((await row(id))?.status).toBe("needs_reconnect");
    const grants = () => f.db.select().from(schema.agentScopes).where(eq(schema.agentScopes.connectionId, id));
    const before = await grants();
    expect(before.length).toBeGreaterThan(0);
    const done = await signIn(service, deps, id);
    expect(done.outcome).toBe("reconnected");
    expect(done.connection.id).toBe(id);
    expect(await row(id)).toMatchObject({
      status: "active",
      authType: "oauth",
      label: "ElevenLabs",
      lastError: null,
    });
    expect(await grants()).toEqual(before);
  });
});

describe("an ElevenLabs sign-in lasts", () => {
  test("7. its tools are listed with the sign-in's token", async () => {
    const service = elevenLabs();
    const deps = depsOf(service, LOCAL);
    const { connection } = await signIn(service, deps);
    await refreshCustomServer(deps, f.owner.id, f.org.id, connection.id);
    expect(service.seen.bearers.at(-1)).toBe("Bearer at-1");
    const [server] = await listCustomServers(f.db, f.owner.id, f.org.id);
    expect(server?.status).toBe("active");
    expect(server?.tools.map((tool) => tool.name)).toEqual(["creative_list_voices"]);
  });

  test("8. an expired token renews by itself, as the same client, and stays connected", async () => {
    const service = elevenLabs();
    const { connection } = await signIn(service, depsOf(service, LOCAL));
    const later = depsOf(service, LOCAL, () => new Date(Date.now() + 2 * 3600_000));
    expect(Object.values(await connectionHeaders(later, connection))).toEqual(["Bearer at-2"]);
    const form = service.seen.forms.at(-1);
    expect(form?.get("grant_type")).toBe("refresh_token");
    expect(form?.get("client_id")).toBe(LOCAL_CLIENT_ID);
    expect(form?.get("resource")).toBe(SERVER);
    expect((await row(connection.id))?.status).toBe("active");
  });

  test("9. a refused renewal asks to reconnect and keeps ElevenLabs' own reason", async () => {
    const service = elevenLabs();
    const { connection } = await signIn(service, depsOf(service, LOCAL));
    service.seen.refuseRefresh = true;
    const later = depsOf(service, LOCAL, () => new Date(Date.now() + 2 * 3600_000));
    await expect(connectionHeaders(later, connection)).rejects.toThrow("Invalid refresh token");
    const broken = await row(connection.id);
    expect(broken?.status).toBe("needs_reconnect");
    expect(broken?.lastError).toContain("Invalid refresh token");
  });

  test("10. a sign-in's link works once, and only for the person who started it", async () => {
    const service = elevenLabs();
    const deps = depsOf(service, LOCAL);
    const { code, state } = await service.approve((await start(deps)).authorizeUrl);
    await expect(completeOAuth(deps, { id: crypto.randomUUID() }, { state, code })).rejects.toMatchObject({
      code: "oauth.other_account",
    });
    expect((await completeOAuth(deps, { id: f.owner.id }, { state, code })).connection.status).toBe("active");
    await expect(completeOAuth(deps, { id: f.owner.id }, { state, code })).rejects.toMatchObject({
      code: "oauth.link_used",
    });
  });
});
