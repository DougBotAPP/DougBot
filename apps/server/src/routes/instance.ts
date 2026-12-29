import {
  DOUG_TEAM_TROUBLES,
  dougTeamTrouble,
  dougTextsState,
  isAgentesCloud,
  readRemoteAndroidApk,
  serverLatest,
} from "@dougbot/engine";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { authUiConfig, signupOpen } from "../auth";
import { marketplaceFeedSourceOf } from "../marketplace-feed";
import { serverHasAccounts } from "../owner-claim";
import { tunnelStatuses } from "../tunnel-address";
import type { AppDeps } from "./app/context";

/**
 * The app API contract this server speaks and the oldest one it still serves. Raise `API` when the phone or
 * desktop app needs something new from the server; raise `MIN_API` only when older apps can no longer work
 * with it, since they then ask to be updated.
 */
const API = 1;
const MIN_API = 1;

/**
 * The product name the app API answers with. An app accepts this and the project's old name (`SERVER_NAMES` in
 * `packages/client` `readInstance`), so a server and an app may be updated in either order.
 */
const INSTANCE_NAME = "dougbot" as const;

const InstanceResponse = z
  .object({
    name: z.literal(INSTANCE_NAME),
    version: z.string(),
    api: z.number().int().openapi({ description: "The app API contract this server speaks." }),
    minApi: z.number().int().openapi({ description: "The oldest app API contract it still serves." }),
    url: z
      .string()
      .openapi({ description: "This server's own address (`PUBLIC_URL`).", example: "https://chat.example.com" }),
    sourceUrl: z.string().openapi({
      description:
        "Where to get this server's source code (AGPL-3.0 section 13): `SOURCE_URL`, or with `SOURCE_ARCHIVE=on` the address of this server's own source archive.",
      example: "https://github.com/DougBotAPP/dougbot",
    }),
    signIn: z.object({ email: z.boolean(), google: z.boolean(), github: z.boolean(), apple: z.boolean() }),
    signup: z.enum(["open", "invite"]).openapi({ description: "`invite`: only people with an invitation sign up." }),
    ownerClaim: z.boolean().openapi({
      description: "No account yet, and only the owner link (`/owner#claim=…`) creates the first one.",
    }),
    publicTunnel: z.object({ status: z.enum(tunnelStatuses) }).optional(),
    cloud: z.boolean().openapi({
      description:
        "One of DougBot's own servers (`PUBLIC_URL` on DougBot): `/terms` and `/privacy` (English) and `/termos` and `/privacidade` (Portuguese) are DougBot's own documents there by default. Any other server serves DougBot's own at the same addresses when it names its company, or sends them to its `TERMS_URL` and `PRIVACY_URL`. No server shows another project's contract.",
    }),
    testflight: z
      .object({
        url: z.string().openapi({ example: "https://testflight.apple.com/join/AEMk4kub" }),
        code: z.string().openapi({ example: "AEMk4kub" }),
      })
      .nullable()
      .openapi({
        description:
          "Where to get the iPhone app before the App Store lists it (`IOS_TESTFLIGHT_URL`, docs/adr/doug-0055-plug-and-play-install.md): the public TestFlight link and the code typed in TestFlight instead. Null: none to offer.",
      }),
    androidApk: z.string().nullable().openapi({
      example: "https://baixar.dougbot.app/doug-android.apk",
      description:
        "Where to download the Android app as an APK before Google Play lists it (`ANDROID_APK_URL`). Null: none to offer.",
    }),
    dougTeamUnavailable: z.enum(DOUG_TEAM_TROUBLES).optional().openapi({
      description:
        "Why this server can't offer the Doug team for now, read by the installer (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md). Absent: it can, or it was never given the team.",
    }),
    houseTexts: z
      .object({
        state: z.enum(["ready", "waiting", "refused"]),
        cause: z
          .enum(DOUG_TEAM_TROUBLES)
          .optional()
          .openapi({ description: "Why they aren't here (`state` other than `ready`)." }),
        nextTryAt: z.iso.datetime().optional().openapi({ description: "While `waiting`: when the server asks next." }),
      })
      .optional()
      .openapi({
        description:
          "Where the house's texts (the Doug team's instructions and house skills) stand on this server: `ready`; `waiting`, the server still asking; or `refused`, until something changes and it restarts (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md). Absent: it was never given them.",
      }),
    firecrawlLocal: z.boolean().openapi({
      description:
        "Agents here read, map and crawl the public web with Firecrawl Local, built into this server at no credits (docs/adr/doug-0113-firecrawl-local.md).",
    }),
    marketplaceFeed: z.boolean().openapi({
      description:
        "Bots and skills published here can go to DougBot's shared Marketplace, on every server (docs/adr/doug-0151-marketplace-feed.md): this server reads the feed or serves it.",
    }),
    appScheme: z.literal("dougbot").openapi({
      description:
        'The link scheme this server sends the phone app back on: a connector\'s sign-in the phone started with `returnTo: "app:dougbot"` comes back on `dougbot://connectors/oauth` (docs/adr/doug-0207-dougbot-link-scheme.md). Absent: an older server, which knows only `"app:connectors"` and `agenteschat://`.',
    }),
    personalComputer: z.boolean().openapi({
      description:
        "This server runs inside a person's own computer (native mode: the desktop app's, or the native install's), so its agents stop while that computer sleeps or is off. The apps then say so where it matters and offer moving to a server that stays on (docs/adr/doug-0154-start-here.md).",
    }),
    client: z
      .object({
        name: z
          .string()
          .nullable()
          .openapi({ description: "What this client's apps call the product; null: the product's own name." }),
        accent: z
          .string()
          .nullable()
          .openapi({ description: "The color its apps highlight, `#rrggbb`; null: the product's own." }),
      })
      .optional()
      .openapi({
        description:
          "This server's client customizations (ADR doug-0032), from `clients/<DOUG_CLIENT_CODE>/config.json`. Absent: a server with no client, which answers exactly as the build does, and its apps show the product's own name and color.",
      }),
  })
  .openapi("Instance");

const route = createRoute({
  method: "get",
  path: "/instance",
  tags: ["System"],
  summary: "What this server is",
  description:
    "Public, nothing secret. The phone and desktop apps check it before using a server: that it is DougBot, on an API they speak, and how people sign in.",
  responses: { 200: { description: "OK", content: { "application/json": { schema: InstanceResponse } } } },
});

/** `dougTextsState` as the API says it: the date as text, no key for what a state doesn't have. */
function houseTextsView(texts: ReturnType<typeof dougTextsState>) {
  if (!texts) return null;
  if (texts.state === "ready") return { state: texts.state };
  const next = texts.state === "waiting" ? texts.nextTryAt : null;
  return { state: texts.state, cause: texts.cause, ...(next ? { nextTryAt: next.toISOString() } : {}) };
}

export function registerInstance(api: OpenAPIHono, deps: AppDeps, version: string, sourceArchive?: string) {
  // The desktop app's web view (origin `tauri://localhost`) reads it with fetch: public data, no credentials.
  api.use("/instance", async (c, next) => {
    await next();
    c.res.headers.set("access-control-allow-origin", "*");
  });

  api.openapi(route, async (c) => {
    const { config } = deps;
    const users = (await serverHasAccounts(deps.db)) ? 1 : 0;
    const open = await signupOpen(deps.db, config, users);
    const dougAway = dougTeamTrouble();
    const house = houseTextsView(dougTextsState());
    return c.json(
      {
        name: INSTANCE_NAME,
        version,
        api: API,
        minApi: MIN_API,
        url: new URL(config.PUBLIC_URL).origin,
        ...(deps.publicTunnelStatus ? { publicTunnel: { status: deps.publicTunnelStatus() } } : {}),
        // The archive of this very commit when it is offered (docs/adr/doug-0125-source-offer.md).
        sourceUrl: sourceArchive ?? config.SOURCE_URL,
        signIn: { email: true, ...authUiConfig(config).socialProviders },
        signup: open ? ("open" as const) : ("invite" as const),
        ownerClaim: users === 0 && Boolean(config.OWNER_CLAIM_SHA256),
        cloud: isAgentesCloud(config.PUBLIC_URL),
        testflight: testflightOf(config.IOS_TESTFLIGHT_URL),
        androidApk: config.ANDROID_APK_URL === "off" ? null : config.ANDROID_APK_URL,
        ...(dougAway ? { dougTeamUnavailable: dougAway } : {}),
        ...(house ? { houseTexts: house } : {}),
        firecrawlLocal: Boolean(deps.firecrawlLocal),
        marketplaceFeed: marketplaceFeedSourceOf(config) !== null,
        appScheme: "dougbot" as const,
        personalComputer: Boolean(deps.personalComputer),
        // Absent, not null, on a server with no client: its answer is the build's own, byte for byte (ADR doug-0032).
        ...(deps.client ? { client: { name: deps.client.name, accent: deps.client.accent } } : {}),
      },
      200,
    );
  });
}

/** The TestFlight link and its code, the link's last part (`off`: none). */
export function testflightOf(url: string): { url: string; code: string } | null {
  if (url === "off") return null;
  const code = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
  return { url, code };
}

function weakEtagOf(body: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 16);
  return `W/"${hash}"`;
}

function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const target = etag.startsWith("W/") ? etag.slice(2) : etag;
  for (const part of trimmed.split(",")) {
    const tag = part.trim();
    const normalized = tag.startsWith("W/") ? tag.slice(2) : tag;
    if (normalized === target) return true;
  }
  return false;
}

const ServerLatest = z
  .object({
    version: z.string().nullable().openapi({ description: "Its version (`APP_VERSION`), null when it has none." }),
    commit: z.string().openapi({ description: "The commit it runs (`DOUG_COMMIT`)." }),
    date: z.string().nullable().openapi({ description: "When that commit was made (`DOUG_BUILT_AT`)." }),
    notes: z
      .array(z.string())
      .openapi({ description: "What changed since `from`, newest first (first lines); empty without `from`." }),
    behind: z.number().int().nullable().openapi({ description: "How many commits `from` is behind, when known." }),
    howTo: z.object({
      guideUrl: z
        .string()
        .openapi({ description: "The guide: the install page's Upgrades section on the public docs site." }),
      command: z.string().openapi({ example: "docker compose pull && docker compose up -d" }),
    }),
  })
  .openapi("ServerLatest");

const latestRoute = createRoute({
  method: "get",
  path: "/server/latest",
  tags: ["System"],
  summary: "The newest DougBot server",
  description:
    "Only on DougBot's own site, which runs the newest server: what it runs, and how a self-hosted server updates to it (docs/adr/doug-0071-outdated-server-notice.md). Self-hosted servers ask it once a day (`SERVER_UPDATE_CHECK`). 404 on any other server, or one whose image doesn't say its commit.",
  request: {
    query: z.object({
      from: z
        .string()
        .regex(/^[0-9a-f]{7,40}$/)
        .optional()
        .openapi({ description: "The asking server's commit: `notes` lists what changed since." }),
    }),
  },
  responses: {
    200: { description: "OK", content: { "application/json": { schema: ServerLatest } } },
    304: { description: "Not Modified" },
    404: { description: "Not DougBot's own site" },
  },
});

/** `GET /api/server/latest` (docs/adr/doug-0071-outdated-server-notice.md): DougBot's own site only. */
export function registerServerLatest(api: OpenAPIHono, deps: AppDeps, options: { fetch?: typeof fetch } = {}) {
  api.use("/server/latest", async (c, next) => {
    await next();
    c.res.headers.set("access-control-allow-origin", "*");
  });
  api.openapi(latestRoute, async (c) => {
    const { config } = deps;
    const latest = isAgentesCloud(config.PUBLIC_URL)
      ? await serverLatest({
          commit: config.DOUG_COMMIT,
          version: config.APP_VERSION ?? null,
          builtAt: config.DOUG_BUILT_AT,
          sourceUrl: config.SOURCE_URL,
          from: c.req.valid("query").from,
          ...(options.fetch ? { fetch: options.fetch } : {}),
        })
      : null;
    if (!latest) return c.json({ error: { code: "not_found", message: "Not found" } }, 404);
    const raw = JSON.stringify(latest);
    const etag = weakEtagOf(raw);
    // Every server asks once a day: an hour in caches is plenty fresh.
    const cacheHeaders = { etag, "cache-control": "public, max-age=3600" };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, cacheHeaders);
    return c.newResponse(raw, 200, { "content-type": "application/json; charset=UTF-8", ...cacheHeaders }) as never;
  });
}

const AndroidLatestSchema = z
  .object({
    url: z.string(),
    packageName: z.string(),
    versionCode: z.number().int().positive(),
    versionName: z.string(),
    sizeBytes: z.number().int().nonnegative().nullable(),
    updatedAt: z.string().nullable(),
  })
  .openapi("AndroidLatest");

const androidLatestRoute = createRoute({
  method: "get",
  path: "/android/latest",
  tags: ["System"],
  summary: "The newest standalone Android APK build",
  description:
    "Public metadata of the APK offered via `ANDROID_APK_URL` (docs/adr/doug-0170-android-apk-in-app-update.md), read from the APK's AndroidManifest.xml without hardcoding build numbers. 404 when `ANDROID_APK_URL` is `off`.",
  responses: {
    200: { description: "OK", content: { "application/json": { schema: AndroidLatestSchema } } },
    304: { description: "Not Modified" },
    404: { description: "Android APK disabled" },
    503: { description: "Android APK metadata unavailable" },
  },
});

/** `GET /api/android/latest` (docs/adr/doug-0170-android-apk-in-app-update.md): standalone Android APK metadata. */
export function registerAndroidLatest(api: OpenAPIHono, deps: AppDeps, options: { fetch?: typeof fetch } = {}) {
  api.use("/android/latest", async (c, next) => {
    await next();
    c.res.headers.set("access-control-allow-origin", "*");
  });
  api.openapi(androidLatestRoute, async (c) => {
    const apkUrl = deps.config.ANDROID_APK_URL;
    if (apkUrl === "off") return c.json({ error: { code: "not_found", message: "Not found" } }, 404);
    const release = await readRemoteAndroidApk({
      url: apkUrl,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    if (!release) return c.json({ error: { code: "unavailable", message: "Android APK metadata unavailable" } }, 503);
    const raw = JSON.stringify(release);
    const etag = weakEtagOf(raw);
    const cacheHeaders = { etag, "cache-control": "public, max-age=300" };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, cacheHeaders);
    return c.newResponse(raw, 200, { "content-type": "application/json; charset=UTF-8", ...cacheHeaders }) as never;
  });
}
