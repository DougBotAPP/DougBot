import { APP_LINK_PATHS, APP_LINK_WEB_QUERIES } from "@dougbot/client/lib/app-links";
import type { Config } from "@dougbot/config";
import { LOCAL_CLIENT_HOSTS, LOCAL_CLIENT_ID, LOOPBACK_OAUTH_REDIRECT, oauthRedirectUri } from "@dougbot/engine";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";

export { APP_LINK_PATHS, APP_LINK_WEB_QUERIES };

/** A comma-separated variable's entries (several apps: the store's and its preview or development builds). */
export const listOf = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

/**
 * DougBot (this fork's phone app, apps/mobile/app.config.ts): the store build and its preview and development builds.
 * Used when the server's own variables leave the app unnamed (unset, not blank), so a DougBot server trusts the DougBot
 * app with its links once `APPLE_TEAM_ID` (and, on Android, `ANDROID_APP_CERT_SHA256`) is set.
 */
export const DOUGBOT_APP_IDS = ["app.dougbot", "app.dougbot.preview", "app.dougbot.development"];

/** Where this server publishes its OAuth client metadata document. */
export const CIMD_PATH = "/oauth/client-metadata.json";

/** `apple-app-site-association`: the iOS apps (team + bundle ids) handle these paths. Null when not configured. */
export function appleAppSiteAssociation(config: Pick<Config, "APPLE_TEAM_ID" | "APPLE_APP_BUNDLE_ID">) {
  const bundles = config.APPLE_APP_BUNDLE_ID === undefined ? DOUGBOT_APP_IDS : listOf(config.APPLE_APP_BUNDLE_ID);
  if (!config.APPLE_TEAM_ID || bundles.length === 0) return null;
  return {
    applinks: {
      details: [
        {
          appIDs: bundles.map((bundle) => `${config.APPLE_TEAM_ID}.${bundle}`),
          // Apple takes the first component that matches: the exclusions go first.
          components: [
            ...APP_LINK_WEB_QUERIES.map((key) => ({ "/": "/org/*/settings/*", "?": { [key]: "*" }, exclude: true })),
            ...APP_LINK_PATHS.map((path) => ({ "/": path })),
          ],
        },
      ],
    },
  };
}

/** `assetlinks.json`: the Android apps (packages + signing certificates) handle our links. Null when not configured. */
export function androidAssetLinks(config: Pick<Config, "ANDROID_APP_PACKAGE" | "ANDROID_APP_CERT_SHA256">) {
  const fingerprints = listOf(config.ANDROID_APP_CERT_SHA256).map((f) => f.toUpperCase());
  const packages = config.ANDROID_APP_PACKAGE === undefined ? DOUGBOT_APP_IDS : listOf(config.ANDROID_APP_PACKAGE);
  if (packages.length === 0 || fingerprints.length === 0) return null;
  return packages.map((name) => ({
    relation: ["delegate_permission/common.handle_all_urls"],
    target: { namespace: "android_app", package_name: name, sha256_cert_fingerprints: fingerprints },
  }));
}

/**
 * Serves both files as JSON with no redirect, as both platforms require: Apple's at `/.well-known/` and at the root
 * (where older iOS versions look).
 */
export function registerAppLinks(app: OpenAPIHono, config: Config) {
  const apple = (c: Context) => {
    const body = appleAppSiteAssociation(config);
    return body ? c.json(body) : c.text("Not found", 404);
  };
  app.get("/.well-known/apple-app-site-association", apple);
  app.get("/apple-app-site-association", apple);
  // OAuth Client ID Metadata Document: our client to servers that take one instead of a registration
  // (`cimdClientId`, packages/engine connectors/oauth-mcp.ts); its address is the client_id.
  const client = (clientId: string, redirectUris: string[]) => ({
    client_id: clientId,
    client_name: "DougBot",
    client_uri: new URL(clientId).origin,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  app.get(CIMD_PATH, (c) => {
    const origin = new URL(config.PUBLIC_URL).origin;
    return c.json(client(`${origin}${CIMD_PATH}`, [oauthRedirectUri(origin)]));
  });
  // The client of every DougBot on a person's own computer, which no authorization server can reach: published by
  // DougBot's site alone, the address it names. No port: any is taken on a loopback address (RFC 8252 §7.3).
  const local = new URL(LOCAL_CLIENT_ID);
  app.get(local.pathname, (c) =>
    new URL(config.PUBLIC_URL).origin === local.origin
      ? c.json({
          ...client(LOCAL_CLIENT_ID, [
            ...LOCAL_CLIENT_HOSTS.map((host) => oauthRedirectUri(`http://${host}`)),
            // Where a server only its own network reaches ends its sign-in: the person pastes the address back.
            LOOPBACK_OAUTH_REDIRECT,
          ]),
          application_type: "native",
        })
      : c.text("Not found", 404),
  );
  app.get("/.well-known/assetlinks.json", (c) => {
    const body = androidAssetLinks(config);
    return body ? c.json(body) : c.text("Not found", 404);
  });
}
