import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  CONNECTOR_BRANDS,
  type ConnectorDeps,
  catalogConnector,
  completeOAuth,
  connectorListing,
  createApiKeyConnection,
  MCP_PRESETS,
  mcpPreset,
  presetForServer,
  probeMcpServer,
  revokeAtProvider,
  startOAuth,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());

describe("one-click MCP connectors", () => {
  test("presets are official https servers with unique ids; matched by canonical URL", () => {
    const ids = MCP_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    // A preset's label is a new connection's name: two presets never share one.
    expect(new Set(MCP_PRESETS.map((p) => p.label.toLowerCase())).size).toBe(ids.length);
    for (const p of MCP_PRESETS) expect(p.serverUrl.startsWith("https://")).toBe(true);
    // HubSpot has no server that registers us: it is a service through Composio (ADR 0107).
    expect(mcpPreset("hubspot")?.serverUrl).toBe("https://backend.composio.dev/api/v3.1/toolkits/hubspot");
    expect(mcpPreset("linear")?.serverUrl).toBe("https://mcp.linear.app/mcp");
    expect(presetForServer("https://mcp.linear.app/mcp/")?.id).toBe("linear");
    expect(presetForServer("https://example.com/mcp")).toBeNull();
  });

  test("presetForServer pre-indexed lookup matches every preset across URL normalization edge cases", () => {
    for (const preset of MCP_PRESETS) {
      expect(mcpPreset(preset.id)?.id).toBe(preset.id);
      expect(presetForServer(preset.serverUrl)?.id).toBe(preset.id);
      const u = new URL(preset.serverUrl);
      // Uppercase scheme & host + default :443 port + fragment.
      const upper = `HTTPS://${u.hostname.toUpperCase()}:443${u.pathname}${u.search}#section`;
      expect(presetForServer(upper)?.id).toBe(preset.id);
      // Trailing slash (only when no query string so trailing slash stays on pathname).
      if (!u.search) {
        const withSlash = preset.serverUrl.endsWith("/") ? preset.serverUrl : `${preset.serverUrl}/`;
        expect(presetForServer(withSlash)?.id).toBe(preset.id);
      }
      // Non-default port must NOT match.
      expect(presetForServer(`https://${u.hostname}:8443${u.pathname}${u.search}`)).toBeNull();
      // Composio toolkit URL with trailing slash & uppercase must match.
      if (preset.composio) {
        expect(
          presetForServer(`https://BACKEND.COMPOSIO.DEV/api/v3.1/toolkits/${preset.composio.toolkit.toUpperCase()}/`)
            ?.id,
        ).toBe(preset.id);
      }
    }
    // Query-differentiated preset stays distinct from base URL.
    expect(presetForServer("https://mcp.supabase.com/mcp")?.id).toBe("supabase");
    expect(presetForServer("https://mcp.supabase.com/mcp?read_only=true&features=database,docs,debugging")?.id).toBe(
      "supabase-readonly",
    );
    // Double trailing slash does not spuriously match.
    expect(presetForServer("https://mcp.linear.app/mcp//")).toBeNull();
    expect(presetForServer(null)).toBeNull();
    expect(presetForServer(undefined)).toBeNull();
    expect(presetForServer("")).toBeNull();
  });

  test("an agent asks for a kind of service and gets the preset that answers to it, accents or not", () => {
    expect(catalogConnector("Zim Studio")?.id).toBe("zimstudio");
    expect(catalogConnector("geração de mídia")?.id).toBe("zimstudio");
    expect(catalogConnector("geracao de midia")?.id).toBe("zimstudio");
    expect(catalogConnector("Media generation")?.id).toBe("zimstudio");
    expect(catalogConnector("ElevenLabs")?.id).toBe("elevenlabs");
    expect(catalogConnector("texto para fala")?.id).toBe("elevenlabs");
    expect(catalogConnector("voice agents")?.id).toBe("elevenlabs");
    // An id or a name still wins over an alias, and a word no preset answers to finds nothing.
    expect(catalogConnector("notion")?.id).toBe("notion");
    expect(catalogConnector("geração de planilha")).toBeNull();
    // Aliases never repeat across presets: one kind of service, one answer.
    const aliases = MCP_PRESETS.flatMap((p) => p.aliases ?? []);
    expect(new Set(aliases).size).toBe(aliases.length);
  });

  test("a service goes through Composio only on Composio's own OAuth app: no key to paste, no app of ours", () => {
    const ways = MCP_PRESETS.flatMap((p) => (p.composio ? [[p.id, p.composio.auth]] : []));
    expect(ways.length).toBeGreaterThan(0);
    for (const [id, auth] of ways) expect([id, auth]).toEqual([id, "managed"]);
  });

  test("vendors that refuse agentes.chat until they approve it stay listed as `soon`: greyed out, not connectable", () => {
    expect(
      MCP_PRESETS.filter((p) => p.soon)
        .map((p) => p.id)
        .sort(),
    ).toEqual([
      "asana",
      "dropbox",
      "figma",
      "gamma",
      "intercom",
      "intercom-eu",
      "mercadopago",
      "meta-ads",
      "revenuecat",
      "semrush",
      "square",
    ]);
    // Vercel is a connector of our own: its MCP server only takes the clients it approves.
    expect(mcpPreset("vercel")).toBeNull();
    expect(connectorListing({ oauthApps: {} }).find((e) => e.id === "vercel")).toMatchObject({
      available: true,
      auth: ["api_key"],
      iconUrl: "/connectors/vercel.svg",
    });
    expect(mcpPreset("figma")).toMatchObject({ serverUrl: "https://mcp.figma.com/mcp", soon: true });
    const listed = connectorListing({ oauthApps: {} });
    const entry = (id: string) => listed.find((e) => e.id === id);
    expect(entry("asana")).toMatchObject({ kind: "remote_mcp", available: false, soon: true });
    expect(entry("figma")).toMatchObject({ available: false, soon: true, iconUrl: "/connectors/figma.svg" });
    // Calendly refused only our name: it connects.
    expect(entry("calendly")).toMatchObject({ available: true, soon: false });
    expect(entry("github")).toMatchObject({ kind: "catalog", soon: false });
  });

  test("Intercom: its US and EU servers; the Cloud offers no API key for them (Intercom's terms forbid asking for one), self-hosted they take one like the other one-click servers", () => {
    expect(["intercom", "intercom-eu"].map((id) => mcpPreset(id)?.serverUrl)).toEqual([
      "https://mcp.intercom.com/mcp",
      "https://mcp.eu.intercom.com/mcp",
    ]);
    expect(mcpPreset("intercom")?.description).not.toContain("US");
    const auth = (cloud: boolean) =>
      Object.fromEntries(
        connectorListing({ oauthApps: {}, cloud })
          .filter((e) => ["intercom", "intercom-eu", "linear", "github"].includes(e.id))
          .map((e) => [e.id, e.auth]),
      );
    expect(auth(true)).toEqual({
      github: ["oauth", "api_key"],
      linear: ["oauth", "api_key"],
      intercom: ["oauth"],
      "intercom-eu": ["oauth"],
    });
    expect(auth(false)).toMatchObject({ intercom: ["oauth", "api_key"], "intercom-eu": ["oauth", "api_key"] });
  });

  test("every connector in the catalog has a logo the web app serves", () => {
    const web = resolve(import.meta.dir, "../../../apps/web/public");
    for (const b of Object.values(CONNECTOR_BRANDS)) {
      expect(existsSync(`${web}/${b.own ? "brands" : "connectors"}/${b.file}.svg`)).toBe(true);
    }
    const missing = connectorListing({ oauthApps: {} })
      .filter((e) => !e.iconUrl)
      .map((e) => e.id);
    expect(missing).toEqual([]);
  });

  test("a server without protected-resource metadata: OAuth at its own origin when it registers clients", async () => {
    const http = (async (url: string) => {
      if (url === "https://mcp.atlassian.com/v1/mcp") {
        return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="OAuth"' } });
      }
      if (url === "https://mcp.atlassian.com/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://mcp.atlassian.com",
          authorization_endpoint: "https://mcp.atlassian.com/v1/authorize",
          token_endpoint: "https://mcp.atlassian.com/v1/token",
          registration_endpoint: "https://mcp.atlassian.com/v1/register",
          code_challenge_methods_supported: ["S256"],
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    f = await setup();
    const deps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      publicUrl: "https://chat.example.com",
      http,
      resolveHost: async () => ["93.184.216.34"],
    };
    expect(await probeMcpServer(deps, "https://mcp.atlassian.com/v1/mcp")).toEqual({
      kind: "oauth",
      resource: "https://mcp.atlassian.com/v1/mcp",
      issuer: "https://mcp.atlassian.com",
      scopes: [],
    });
  });

  test("Square: no scopes in the metadata at its path, so the root's are asked for (it refuses an authorization without one)", async () => {
    const pathMetadata = "https://mcp.squareup.com/.well-known/oauth-protected-resource/mcp";
    const rootMetadata = "https://mcp.squareup.com/.well-known/oauth-protected-resource";
    // As Square answered on 2026-10-31.
    const docs: Record<string, unknown> = {
      [pathMetadata]: {
        resource: "https://mcp.squareup.com/mcp",
        authorization_servers: ["https://mcp.squareup.com"],
        bearer_methods_supported: ["header"],
      },
      [rootMetadata]: {
        resource: "https://mcp.squareup.com/mcp",
        authorization_servers: ["https://mcp.squareup.com"],
        scopes_supported: ["MERCHANT_PROFILE_READ", "PAYMENTS_READ", "ORDERS_READ"],
      },
    };
    const http = (async (url: string) => {
      if (url === "https://mcp.squareup.com/mcp") {
        return new Response("", {
          status: 401,
          headers: { "www-authenticate": `Bearer resource_metadata="${pathMetadata}"` },
        });
      }
      return docs[url] ? Response.json(docs[url]) : new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    f = await setup();
    const deps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      publicUrl: "https://chat.example.com",
      http,
      resolveHost: async () => ["93.184.216.34"],
    };
    expect(await probeMcpServer(deps, "https://mcp.squareup.com/mcp")).toEqual({
      kind: "oauth",
      resource: "https://mcp.squareup.com/mcp",
      issuer: "https://mcp.squareup.com",
      scopes: ["MERCHANT_PROFILE_READ", "PAYMENTS_READ", "ORDERS_READ"],
    });
    // A root naming another authorization server says nothing about this one's scopes.
    docs[rootMetadata] = { ...(docs[rootMetadata] as object), authorization_servers: ["https://other.example.com"] };
    expect(await probeMcpServer(deps, "https://mcp.squareup.com/mcp")).toMatchObject({ scopes: [] });
  });
});

describe("GitHub with our OAuth app", () => {
  test("disconnecting also revokes the grant at GitHub (basic auth with the app); API keys are left alone", async () => {
    f = await setup();
    const calls: { url: string; method: string; auth: string | null; body: string }[] = [];
    const http = (async (url: string, init: RequestInit = {}) => {
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: new Headers(init.headers).get("authorization"),
        body: String(init.body ?? ""),
      });
      if (url.startsWith("https://github.com/login/oauth/access_token")) {
        return Response.json({ access_token: "gho_token_1", token_type: "bearer", scope: "repo,read:org,workflow" });
      }
      if (url.includes("/applications/gh-client/token")) return new Response(null, { status: 204 });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    const deps: ConnectorDeps = {
      db: f.db,
      keyWrappers: [f.keyWrapper],
      publicUrl: "https://app.example.com",
      oauthApps: { github: { clientId: "gh-client", clientSecret: "gh-secret" } },
      http,
    };
    const { authorizeUrl, state } = await startOAuth(deps, f.owner.id, f.org.id, "github");
    expect(new URL(authorizeUrl).searchParams.get("redirect_uri")).toBe(
      "https://app.example.com/api/app/connectors/oauth/callback",
    );
    const { connection } = await completeOAuth(deps, { id: f.owner.id }, { state, code: "good-code" });
    expect(await revokeAtProvider(deps, f.org.id, connection.id)).toBe(true);
    const revoke = calls.find((c) => c.method === "DELETE");
    expect(revoke?.url).toBe("https://api.github.com/applications/gh-client/token");
    expect(revoke?.auth).toBe(`Basic ${Buffer.from("gh-client:gh-secret").toString("base64")}`);
    expect(JSON.parse(revoke?.body ?? "{}")).toEqual({ access_token: "gho_token_1" });

    const keyed = await createApiKeyConnection(deps, f.owner.id, f.org.id, {
      connector: "sentry",
      apiKey: "sntrys_secret_123456",
    });
    expect(await revokeAtProvider(deps, f.org.id, keyed.id)).toBe(false);
  });
});
