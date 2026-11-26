import { countUsers, isAgentesCloud } from "@dougbot/engine";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { authUiConfig, signupOpen } from "../auth";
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
      description: "Where to get this server's source code (`SOURCE_URL`, AGPL-3.0 section 13).",
      example: "https://github.com/DougBotAPP/dougbot",
    }),
    signIn: z.object({ email: z.boolean(), google: z.boolean(), github: z.boolean(), apple: z.boolean() }),
    signup: z.enum(["open", "invite"]).openapi({ description: "`invite`: only people with an invitation sign up." }),
    ownerClaim: z.boolean().openapi({
      description: "No account yet, and only the owner link (`/owner#claim=…`) creates the first one.",
    }),
    cloud: z.boolean().openapi({
      description:
        "One of DougBot's own servers (`PUBLIC_URL` on DougBot): `/terms` and `/privacy` show DougBot Cloud's Terms and Privacy Policy. Any other server serves DougBot's own at `/termos`, `/privacidade`, `/terms` and `/privacy`, or sends them to its `TERMS_URL` and `PRIVACY_URL`.",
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
      example: "https://pub-d5869872b1f7426ba9aacb30ed325b04.r2.dev/doug-android.apk",
      description:
        "Where to download the Android app as an APK before Google Play lists it (`ANDROID_APK_URL`). Null: none to offer.",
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

export function registerInstance(api: OpenAPIHono, deps: AppDeps, version: string) {
  // The desktop app's web view (origin `tauri://localhost`) reads it with fetch: public data, no credentials.
  api.use("/instance", async (c, next) => {
    await next();
    c.res.headers.set("access-control-allow-origin", "*");
  });

  api.openapi(route, async (c) => {
    const { config } = deps;
    const users = await countUsers(deps.db);
    const open = await signupOpen(deps.db, config, users);
    return c.json(
      {
        name: INSTANCE_NAME,
        version,
        api: API,
        minApi: MIN_API,
        url: new URL(config.PUBLIC_URL).origin,
        sourceUrl: config.SOURCE_URL,
        signIn: { email: true, ...authUiConfig(config).socialProviders },
        signup: open ? ("open" as const) : ("invite" as const),
        ownerClaim: users === 0 && Boolean(config.OWNER_CLAIM_SHA256),
        cloud: isAgentesCloud(config.PUBLIC_URL),
        testflight: testflightOf(config.IOS_TESTFLIGHT_URL),
        androidApk: config.ANDROID_APK_URL === "off" ? null : config.ANDROID_APK_URL,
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
