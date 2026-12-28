import { createRequire } from "node:module";
import { isIP } from "node:net";
import type { z as ZodNamespace, ZodType } from "zod";
import { parseFirebaseServiceAccount, parsePemKey } from "./pem";

type Zod = typeof ZodNamespace;

let cachedZ: Zod | undefined;

/** Loads `zod` synchronously on first schema access (works in Bun direct, Bun bundles, and Node 24 ESM). */
function zod(): Zod {
  if (!cachedZ) {
    const mod = (typeof require === "function" ? require("zod") : createRequire(import.meta.url)("zod")) as {
      z: Zod;
    };
    cachedZ = mod.z;
  }
  return cachedZ;
}

/**
 * Every environment variable DougBot reads is declared here, exactly once.
 *
 * This list is the single source of truth for:
 * - runtime validation (see `loadConfig`)
 * - `.env.example` (`bun run docs:env`, with prose in `./schema-docs.ts`)
 *
 * Adding a variable anywhere else is a bug (docs/adr/0004-configuration.md).
 */
type EnvVarSection =
  | "Server"
  | "Database"
  | "Security"
  | "Sign-in"
  | "Agents"
  | "Connectors"
  | "Search"
  | "Chat"
  | "Storage"
  | "Sandbox"
  | "Email"
  | "Composio"
  | "Email for agents"
  | "Push"
  | "Operator"
  | "Usage report"
  | "Observability"
  | "Legal";

export interface EnvVarDefinition<T extends ZodType = ZodType> {
  /** Zod schema that parses the raw string value. Include `.default()` for optional vars. */
  readonly schema: T;
  /** Shown in `.env.example` (stored in `./schema-docs.ts` to keep runtime imports light). */
  readonly description?: string;
  /** Grouping used in `.env.example`. */
  readonly section: EnvVarSection;
  /** Example value for docs. Never a real secret. */
  readonly example?: string;
  /** Secret values are never logged and are masked in diagnostics. */
  readonly secret?: boolean;
}

function lazyVar<T extends ZodType>(
  section: EnvVarSection,
  build: (z: Zod) => T,
  secret?: boolean,
): { readonly schema: T; readonly section: EnvVarSection; readonly secret?: boolean } {
  let cached: T | undefined;
  return {
    section,
    ...(secret ? { secret: true } : {}),
    get schema(): T {
      if (cached === undefined) cached = build(zod());
      return cached;
    },
  };
}

/** An absolute path on POSIX (`/…`) or Windows (`C:\…`, `C:/…`, `\\server\share\…`). */
const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/]|\\\\)/;

/** Days something is kept: forever (0), or a month at least, since the screens and reports read the last one. */
const keptDays = (z: Zod) =>
  z.coerce
    .number()
    .int()
    .refine((days) => days === 0 || days >= 30, "must be 0 (kept forever) or at least 30");

/** A Sentry DSN: `https://<public key>@<host>/<project id>`. */
const DSN = /^https?:\/\/[^@/\s]+@[^/\s]+\/(?:[^\s]*\/)?\d+$/;
const DSN_MESSAGE = "must be a DSN such as https://<key>@errors.example.com/1";

/** `host=secret` pairs: a bare lower-case host name, and a secret of 32 characters or more with no comma or space. */
const HOST_NAME = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*";
const HOST_SECRET = `${HOST_NAME}=[^\\s,]{32,}`;
const HOST_SECRETS = new RegExp(`^${HOST_SECRET}(?:,${HOST_SECRET})*$`);

/** Whether `value` is a web origin alone (http or https, host and port), the form a browser sends in `Origin`. */
function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

/** Claude model ids accepted as defaults. Prices live in `@dougbot/providers` (`MODEL_CATALOG`). */
const modelId = (z: Zod) => z.string().regex(/^[a-z0-9][a-z0-9.-]*$/, "must be a model id such as claude-sonnet-5-5");

/** DougBot's own browser extension (apps/extension) loaded unpacked: the id the key in its manifest gives it. */
export const DOUGBOT_EXTENSION_ID = "hildbhfekmjjhjfbhcjoofmmgnckbjnj";

/** The same extension installed from the Chrome Web Store, which gives it its own id (the store package has no key). */
export const DOUGBOT_STORE_EXTENSION_ID = "faacnnilogpdgohkdemnppmmbfjnfkgf";

export const envVars = {
  NODE_ENV: lazyVar("Server", (z) => z.enum(["development", "test", "production"]).default("development")),
  HOST: lazyVar("Server", (z) => z.string().default("0.0.0.0")),
  PORT: lazyVar("Server", (z) => z.coerce.number().int().min(1).max(65535).default(3000)),
  HOST_PORT: lazyVar("Server", (z) => z.coerce.number().int().min(1).max(65535).optional()),
  PUBLIC_URL: lazyVar("Server", (z) => z.url().default("http://localhost:3000")),
  PUBLIC_TUNNEL: lazyVar("Server", (z) => z.enum(["off", "on"]).default("off")),
  TUNNEL_RELAY_URL: lazyVar("Server", (z) =>
    z
      .string()
      .refine((value) => value.startsWith("https://") && isOrigin(value), "must be an HTTPS origin")
      .default("https://dougbot.app"),
  ),
  DOUG_COMPOSE_SERVICE: lazyVar("Server", (z) =>
    z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, "must be a compose service name, such as dougbot")
      .optional(),
  ),
  EXTRA_TRUSTED_ORIGINS: lazyVar("Server", (z) =>
    z
      .string()
      .optional()
      .transform((value) =>
        value
          ?.split(",")
          .map((entry) => entry.trim().replace(/\/+$/, ""))
          .filter(Boolean),
      )
      .pipe(
        z
          .array(
            z
              .string()
              .refine(isOrigin, "must be an http or https origin such as https://chat.example.com, with no path"),
          )
          .optional(),
      ),
  ),
  BROWSER_EXTENSION_IDS: lazyVar("Server", (z) =>
    z
      .string()
      // DougBot's own extension: from the Chrome Web Store, and unpacked from apps/extension (its manifest's key).
      .default(`${DOUGBOT_STORE_EXTENSION_ID},${DOUGBOT_EXTENSION_ID}`)
      .transform((value) =>
        value
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().regex(/^[a-p]{32}$/, "must be a Chrome extension id: 32 letters from a to p"))),
  ),
  LANDING_URL: lazyVar("Server", (z) => z.url().optional()),
  APP_VERSION: lazyVar("Server", (z) =>
    z
      .string()
      .regex(/^[\w.+-]{1,64}$/, "must be a version such as 2026.10.31.4")
      .optional(),
  ),
  DOUG_COMMIT: lazyVar("Server", (z) =>
    z
      .string()
      .regex(/^[0-9a-f]{7,40}$/, "must be a git commit")
      .optional(),
  ),
  DOUG_BUILT_AT: lazyVar("Server", (z) => z.iso.datetime({ offset: true }).optional()),
  DOUGBOT_IMAGE: lazyVar("Server", (z) => z.string().optional()),
  SERVER_UPDATE_CHECK: lazyVar("Server", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
  ),
  SERVER_UPDATE_URL: lazyVar("Server", (z) =>
    z
      .url()
      .refine((u) => u.startsWith("https://"), "must be an https URL")
      .transform((u) => new URL(u).origin)
      .default("https://dougbot.app"),
  ),
  UPDATES: lazyVar("Server", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
  ),
  UPDATE_IMAGE: lazyVar("Server", (z) =>
    z
      .string()
      .regex(/^[a-z0-9.-]+(:\d+)?\/[a-z0-9._/-]+:[\w.-]+$/, "must be an image such as ghcr.io/org/name:tag")
      .default("ghcr.io/dougbotapp/dougbot:latest"),
  ),
  // Mirror: PUBLIC_SOURCE_URL in packages/client/src/lib/about.ts.
  SOURCE_URL: lazyVar("Server", (z) => z.url().default("https://github.com/DougBotAPP/dougbot")),
  SOURCE_ARCHIVE: lazyVar("Server", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
  ),
  SOURCE_ARCHIVE_DIR: lazyVar("Server", (z) => z.string().default("./source-offer")),
  IOS_TESTFLIGHT_URL: lazyVar("Server", (z) =>
    z.union([z.literal("off"), z.url()]).default("https://testflight.apple.com/join/AEMk4kub"),
  ),
  ANDROID_APK_URL: lazyVar("Server", (z) =>
    z.union([z.literal("off"), z.url()]).default("https://baixar.dougbot.app/doug-android.apk"),
  ),
  WEB_DIR: lazyVar("Server", (z) => z.string().default("./public")),
  SHUTDOWN_DELAY_MS: lazyVar("Server", (z) => z.coerce.number().int().min(0).max(5_000).default(0)),
  OUTBOX_MAX_IN_FLIGHT: lazyVar("Server", (z) => z.coerce.number().int().min(1).default(48)),
  OUTBOX_QUICK_SLOTS: lazyVar("Server", (z) => z.coerce.number().int().min(0).default(12)),
  OUTBOX_MAX_IN_FLIGHT_CEILING: lazyVar("Server", (z) => z.coerce.number().int().min(1).optional()),
  SERVER_ROLE: lazyVar("Server", (z) => z.enum(["all", "worker"]).default("all")),
  DATABASE_URL: lazyVar(
    "Database",
    (z) =>
      z
        .string()
        .regex(
          /^(postgres(ql)?:\/\/|pglite:\/\/\/)/,
          "must be a postgres:// or postgresql:// URL, or pglite:/// and an absolute folder",
        ),
    true,
  ),
  DATABASE_POOL_MAX: lazyVar("Database", (z) => z.coerce.number().int().min(1).default(20)),
  RUN_MIGRATIONS_ON_BOOT: lazyVar("Database", (z) => z.stringbool().default(true)),
  DOUGBOT_SECRET: lazyVar(
    "Security",
    (z) => z.string().min(32, "must be at least 32 characters. Generate one with `openssl rand -base64 48`"),
    true,
  ),
  ALLOW_SIGNUP: lazyVar("Sign-in", (z) => z.stringbool().default(false)),
  OWNER_CLAIM_SHA256: lazyVar("Sign-in", (z) =>
    z
      .string()
      .regex(/^[0-9a-f]{64}$/, "must be 64 hex characters (the SHA-256 of the owner link's token)")
      .optional(),
  ),
  OWNER_KEY_SHA256: lazyVar("Sign-in", (z) =>
    z
      .string()
      .regex(/^[0-9a-f]{64}$/, "must be 64 hex characters (the SHA-256 of the owner key)")
      .optional(),
  ),
  TERMS_URL: lazyVar("Sign-in", (z) => z.url({ protocol: /^https?$/ }).optional()),
  PRIVACY_URL: lazyVar("Sign-in", (z) => z.url({ protocol: /^https?$/ }).optional()),
  TRUSTED_PROXIES: lazyVar("Sign-in", (z) =>
    z
      .string()
      .optional()
      .transform((value) =>
        value
          ?.split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      ),
  ),
  TRUSTED_PROXIES_STRICT: lazyVar("Sign-in", (z) => z.enum(["on", "off"]).default("off")),
  TURNSTILE_SITE_KEY: lazyVar("Sign-in", (z) => z.string().optional()),
  TURNSTILE_SECRET_KEY: lazyVar("Sign-in", (z) => z.string().optional(), true),
  GOOGLE_CLIENT_ID: lazyVar("Sign-in", (z) => z.string().optional()),
  GOOGLE_CLIENT_SECRET: lazyVar("Sign-in", (z) => z.string().optional(), true),
  GOOGLE_RELAY_URL: lazyVar("Sign-in", (z) =>
    z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => new URL(u).origin),
      ])
      .default("https://dougbot.app"),
  ),
  GOOGLE_RELAY_SERVE: lazyVar("Sign-in", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  GITHUB_CLIENT_ID: lazyVar("Sign-in", (z) => z.string().optional()),
  GITHUB_CLIENT_SECRET: lazyVar("Sign-in", (z) => z.string().optional(), true),
  APPLE_CLIENT_ID: lazyVar("Sign-in", (z) => z.string().optional()),
  APPLE_TEAM_ID: lazyVar("Sign-in", (z) => z.string().optional()),
  APPLE_KEY_ID: lazyVar("Sign-in", (z) => z.string().optional()),
  APPLE_PRIVATE_KEY: lazyVar(
    "Sign-in",
    (z) =>
      z
        .string()
        .optional()
        .transform((value, ctx) => {
          if (value === undefined) return value;
          try {
            return parsePemKey(value);
          } catch (error) {
            ctx.addIssue({ code: "custom", message: (error as Error).message });
            return z.NEVER;
          }
        }),
    true,
  ),
  APPLE_APP_BUNDLE_ID: lazyVar("Sign-in", (z) => z.string().optional()),
  ANDROID_APP_PACKAGE: lazyVar("Sign-in", (z) => z.string().optional()),
  ANDROID_APP_CERT_SHA256: lazyVar("Sign-in", (z) => z.string().optional()),
  AGENT_DEFAULT_MODEL: lazyVar("Agents", (z) => modelId(z).default("claude-sonnet-5-6")),
  ROUTER_ENABLED: lazyVar("Agents", (z) => z.stringbool().default(true)),
  ROUTER_MODEL: lazyVar("Agents", (z) => modelId(z).default("claude-haiku-5-5")),
  ROUTER_STRATEGY: lazyVar("Agents", (z) => z.enum(["jev", "llm"]).optional()),
  JEV_OPENCODE_GO_API_KEY: lazyVar("Agents", (z) => z.string().optional(), true),
  TYPESAFE_API_KEY: lazyVar("Agents", (z) => z.string().optional(), true),
  JEV_TIMEOUT_MS: lazyVar("Agents", (z) => z.coerce.number().int().min(200).max(30_000).default(2000)),
  JEV_VISION_MODEL: lazyVar("Agents", (z) =>
    z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)
      .default("jev-preview"),
  ),
  JEV_RELAY_URL: lazyVar("Agents", (z) =>
    z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => new URL(u).origin),
      ])
      .default("https://dougbot.app"),
  ),
  JEV_RELAY_SERVE: lazyVar("Agents", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  SERVER_BROWSER: lazyVar("Agents", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
  ),
  SERVER_BROWSER_BIN: lazyVar("Agents", (z) => z.string().regex(ABSOLUTE_PATH, "must be an absolute path").optional()),
  SERVER_BROWSER_DIR: lazyVar("Agents", (z) =>
    z.string().regex(ABSOLUTE_PATH, "must be an absolute path").default("/tmp/dougbot-browser"),
  ),
  FFMPEG_PATH: lazyVar("Server", (z) => z.string().regex(ABSOLUTE_PATH, "must be an absolute path").optional()),
  SERVER_BROWSER_SESSIONS: lazyVar("Agents", (z) => z.coerce.number().int().min(1).max(32).default(3)),
  NAVIGATOR_OPENROUTER_KEY: lazyVar("Agents", (z) => z.string().optional(), true),
  INCEPTION_API_KEY: lazyVar("Agents", (z) => z.string().optional(), true),
  NAVIGATOR_MODELS: lazyVar("Agents", (z) =>
    z
      .string()
      .regex(
        /^[a-z0-9~][\w.:~-]*\/[\w.:~-]+(,[a-z0-9~][\w.:~-]*\/[\w.:~-]+)*$/,
        "must be OpenRouter model ids, comma separated",
      )
      .default("inception/mercury-2.5,openai/gpt-oss-120b"),
  ),
  OPENAI_CHEAP_MODEL: lazyVar("Agents", (z) => modelId(z).default("gpt-6-luna")),
  ROUTER_MIN_SCORE: lazyVar("Agents", (z) => z.coerce.number().min(0).max(1).default(0.5)),
  ROUTER_MENTION_THRESHOLD: lazyVar("Agents", (z) => z.coerce.number().min(0).max(1).default(0.6)),
  READ_CACHE: lazyVar("Server", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
  ),
  QUICK_ACK: lazyVar("Agents", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  STATUS_JUDGE: lazyVar("Agents", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  CONDUCT_JUDGES: lazyVar("Agents", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
  ),
  AGENT_MAX_OUTPUT_TOKENS: lazyVar("Agents", (z) => z.coerce.number().int().min(256).max(128_000).default(16_000)),
  AGENT_MAX_TOOL_TURNS: lazyVar("Agents", (z) => z.coerce.number().int().min(1).max(200).default(200)),
  AGENT_WORK_MAX_PER_ORG: lazyVar("Agents", (z) => z.coerce.number().int().min(1).max(1000).default(10)),
  AGENT_CONTEXT_MESSAGES: lazyVar("Agents", (z) => z.coerce.number().int().min(1).max(500).default(30)),
  PROMPT_CACHE_TTL: lazyVar("Agents", (z) => z.enum(["auto", "1h", "5m"]).default("auto")),
  AGENT_MAX_HOPS: lazyVar("Agents", (z) => z.coerce.number().int().min(1).max(500).default(100)),
  PLATFORM_ANTHROPIC_API_KEY: lazyVar("Agents", (z) => z.string().optional(), true),
  PLATFORM_AI_USD_PER_MONTH: lazyVar("Agents", (z) => z.coerce.number().positive().optional()),
  PLATFORM_ANTHROPIC_WORKSPACE_ID: lazyVar("Agents", (z) => z.string().optional()),
  MODEL_ENDPOINTS_PRIVATE: lazyVar("Agents", (z) => z.stringbool().optional()),
  SUMMARY_MODEL: lazyVar("Agents", (z) => modelId(z).default("claude-haiku-5-5")),
  REFLECT_EVERY_MESSAGES: lazyVar("Agents", (z) => z.coerce.number().int().min(2).max(500).default(20)),
  REFLECT_IDLE_MINUTES: lazyVar("Agents", (z) => z.coerce.number().int().min(5).max(10_080).default(120)),
  REFLECT_MAX_PER_THREAD: lazyVar("Agents", (z) => z.coerce.number().int().min(1).max(100).default(5)),
  LEARN_MAX_PER_AGENT_DAY: lazyVar("Agents", (z) => z.coerce.number().int().min(0).max(1000).default(20)),
  LEARN_MIN_TOOL_CALLS: lazyVar("Agents", (z) => z.coerce.number().int().min(1).max(100).default(6)),
  LEARN_SKILL_AFTER: lazyVar("Agents", (z) => z.coerce.number().int().min(2).max(100).default(3)),
  EMBEDDINGS_PROVIDER: lazyVar("Search", (z) => z.enum(["none", "voyage", "openai"]).default("none")),
  VOYAGE_API_KEY: lazyVar("Search", (z) => z.string().optional(), true),
  EMBEDDINGS_URL: lazyVar("Search", (z) => z.url().optional()),
  EMBEDDINGS_API_KEY: lazyVar("Search", (z) => z.string().optional(), true),
  EMBEDDING_MODEL: lazyVar("Search", (z) => z.string().optional()),
  EMBEDDINGS_KINDS: lazyVar("Search", (z) =>
    z
      .string()
      .default("context_item")
      .transform((value) =>
        value
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.enum(["message", "context_item", "issue", "file", "wiki", "action"]))),
  ),
  EMBEDDINGS_QUERY_TIMEOUT_MS: lazyVar("Search", (z) => z.coerce.number().int().min(100).max(60_000).default(1500)),
  BRAVE_SEARCH_API_KEY: lazyVar("Search", (z) => z.string().optional(), true),
  SEARXNG_URL: lazyVar("Search", (z) => z.url().optional()),
  FIRECRAWL_LOCAL: lazyVar("Search", (z) => z.enum(["on", "off"]).default("off")),
  FIRECRAWL_LOCAL_BIN: lazyVar("Search", (z) => z.string().regex(ABSOLUTE_PATH, "must be an absolute path").optional()),
  FIRECRAWL_LOCAL_PORT: lazyVar("Search", (z) => z.coerce.number().int().min(0).max(65535).default(0)),
  FIRECRAWL_LOCAL_CLOUD: lazyVar("Search", (z) => z.enum(["off", "auto", "search"]).default("off")),
  FIRECRAWL_CHROME_PATH: lazyVar("Search", (z) =>
    z.string().regex(ABSOLUTE_PATH, "must be an absolute path").optional(),
  ),
  FIRECRAWL_API_KEY: lazyVar("Search", (z) => z.string().optional(), true),
  FIRECRAWL_URL: lazyVar("Search", (z) => z.url().optional()),
  COMPANY_INDEX_URL: lazyVar("Search", (z) =>
    z.string().default("https://pub-d5869872b1f7426ba9aacb30ed325b04.r2.dev/companies"),
  ),
  GOOGLE_PLACES_API_KEY: lazyVar("Search", (z) => z.string().optional(), true),
  MAP_TILES_URL: lazyVar("Search", (z) => z.string().optional()),
  APPROVAL_PORTAL_DOMAINS: lazyVar("Connectors", (z) =>
    z
      .string()
      .refine((value) => {
        const hosts = new Set<string>();
        return value.split(",").every((entry) => {
          const [id, host, extra] = entry.trim().split("=");
          if (!z.uuid().safeParse(id).success || !host || extra !== undefined || hosts.has(host)) return false;
          if (host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) return false;
          hosts.add(host);
          return true;
        });
      }, "use comma-separated workspace-uuid=lowercase.hostname pairs, each hostname only once")
      .optional(),
  ),
  APPROVAL_PORTAL_URL: lazyVar("Connectors", (z) => z.url().optional()),
  APPROVAL_PORTAL_TOKEN: lazyVar(
    "Connectors",
    (z) => z.string().min(24, "must be at least 24 characters").optional(),
    true,
  ),
  BACKUP_GOOGLE_DRIVE_FOLDER_ID: lazyVar("Connectors", (z) =>
    z
      .string()
      .regex(/^[A-Za-z0-9_-]{10,200}$/, "must be a Google Drive folder id (the end of the folder's address)")
      .optional(),
  ),
  BACKUP_GOOGLE_DRIVE_CLIENT_ID: lazyVar("Connectors", (z) => z.string().min(10).optional()),
  BACKUP_GOOGLE_DRIVE_CLIENT_SECRET: lazyVar("Connectors", (z) => z.string().min(10).optional(), true),
  BACKUP_GOOGLE_DRIVE_REFRESH_TOKEN: lazyVar("Connectors", (z) => z.string().min(20).optional(), true),
  ZIM_MEDIA_URL: lazyVar("Connectors", (z) => z.url({ protocol: /^https?$/ }).optional()),
  ZIM_MEDIA_SECRET: lazyVar("Connectors", (z) => z.string().min(32, "must be at least 32 characters").optional(), true),
  WALLET_RELAY_URL: lazyVar("Connectors", (z) =>
    z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => u.replace(/\/+$/, "")),
      ])
      .default("https://dougbot.app/api/wallet-relay/v1"),
  ),
  WALLET_RECOVERY_KEY: lazyVar(
    "Connectors",
    (z) => z.string().min(32, "must be at least 32 characters").optional(),
    true,
  ),
  MARKETPLACE_FEED_URL: lazyVar("Connectors", (z) =>
    z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => new URL(u).origin),
      ])
      .default("https://dougbot.app"),
  ),
  MODEL_FEED_URL: lazyVar("Connectors", (z) =>
    z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => new URL(u).origin),
      ])
      .default("https://dougbot.app"),
  ),
  MARKETPLACE_FEED_PUBLIC_KEY: lazyVar("Connectors", (z) => z.string().min(40).optional()),
  MARKETPLACE_FEED_SERVE: lazyVar("Connectors", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  MARKETPLACE_FEED_REVIEW: lazyVar("Connectors", (z) => z.enum(["auto", "people"]).default("auto")),
  MARKETPLACE_FEED_SIGNING_KEY: lazyVar("Connectors", (z) => z.string().min(40).optional(), true),
  WALLET_RELAY_SERVE: lazyVar("Connectors", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  WALLET_RELAY_HOUSE_VOICE: lazyVar("Connectors", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  WALLET_RELAY_MEETINGS: lazyVar("Connectors", (z) => z.coerce.number().int().min(0).max(50).default(0)),
  PHONE_SERVICE_URL: lazyVar("Connectors", (z) => z.url({ protocol: /^https?$/ }).optional()),
  PHONE_SERVICE_SECRET: lazyVar(
    "Connectors",
    (z) => z.string().min(16, "must be at least 16 characters").optional(),
    true,
  ),
  DOUG_TEAM_TEXTS: lazyVar("Connectors", (z) => z.string().min(1).optional()),
  DOUG_TEAM_TEXTS_TOKEN: lazyVar("Connectors", (z) => z.string().min(1).optional(), true),
  DOUG_TEAM_TEXTS_KEY: lazyVar("Connectors", (z) => z.string().min(1).optional(), true),
  DOUG_CRAFT_RELAY_KEY: lazyVar("Connectors", (z) => z.string().min(1).optional(), true),
  SONY_AUDIO_BANK_URL: lazyVar("Connectors", (z) => z.union([z.literal("off"), z.string().url()]).optional()),
  SONY_AUDIO_BANK_TOKEN: lazyVar("Connectors", (z) => z.string().min(1).optional(), true),
  SONY_AUDIO_BANK_DIR: lazyVar("Connectors", (z) => z.string().min(1).optional()),
  SONY_AUDIO_BANK_S3_ENDPOINT: lazyVar("Connectors", (z) => z.url({ protocol: /^https?$/ }).optional()),
  SONY_AUDIO_BANK_S3_REGION: lazyVar("Connectors", (z) => z.string().min(1).optional()),
  SONY_AUDIO_BANK_S3_BUCKET: lazyVar("Connectors", (z) => z.string().min(1).optional()),
  SONY_AUDIO_BANK_S3_ACCESS_KEY_ID: lazyVar("Connectors", (z) => z.string().min(1).optional()),
  SONY_AUDIO_BANK_S3_SECRET_ACCESS_KEY: lazyVar("Connectors", (z) => z.string().min(1).optional(), true),
  EMPIRIO_API_KEY: lazyVar("Connectors", (z) => z.string().optional(), true),
  LIVE_VOICE_OPENAI_KEY: lazyVar("Connectors", (z) => z.string().optional(), true),
  LIVE_VOICE_GEMINI_KEY: lazyVar("Connectors", (z) => z.string().optional(), true),
  GEMINI_LIVE_MODEL: lazyVar("Connectors", (z) => z.string().min(1).optional()),
  HOUSE_AI_DEEPSEEK_KEY: lazyVar("Connectors", (z) => z.string().optional(), true),
  GIPHY_API_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  WHATSAPP_GATEWAY_URL: lazyVar("Chat", (z) => z.url().optional()),
  WHATSAPP_GATEWAY_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  WHATSAPP_HOOK_URL: lazyVar("Chat", (z) => z.url().optional()),
  MEETING_BRIDGE_URL: lazyVar("Chat", (z) =>
    z
      .string()
      .optional()
      .transform((value) =>
        value
          ?.split(",")
          .map((entry) => entry.trim().replace(/\/+$/, ""))
          .filter(Boolean),
      )
      .pipe(z.array(z.url()).optional()),
  ),
  MEETING_BRIDGE_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  MEETING_EGRESS_PORTS: lazyVar("Chat", (z) => z.string().default("80,443")),
  MEETING_MAX_DURATION_MIN: lazyVar("Chat", (z) => z.coerce.number().int().min(5).max(240).default(240)),
  MEETING_LOBBY_TIMEOUT_SEC: lazyVar("Chat", (z) => z.coerce.number().int().min(30).max(900).default(600)),
  PORTAL_WHATSAPP_TOKEN: lazyVar("Chat", (z) => z.string().min(24, "must be at least 24 characters").optional(), true),
  PORTAL_WHATSAPP_FROM: lazyVar("Chat", (z) =>
    z
      .string()
      .regex(/^\d{8,15}$/, "must be the number's digits only, with its country code")
      .optional(),
  ),
  PORTAL_WHATSAPP_TO: lazyVar("Chat", (z) =>
    z
      .string()
      .regex(
        /^\s*\d{8,15}(\s*,\s*\d{8,15})*\s*$/,
        "must be phone numbers, digits only with country code, separated by commas",
      )
      .optional(),
  ),
  SPEECH_ENGINES: lazyVar("Chat", (z) => z.string().optional()),
  ASSEMBLYAI_API_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  ELEVENLABS_API_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  SONIOX_API_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  GROQ_API_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  OPENAI_SPEECH_API_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  DEEPINFRA_API_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  LOCAL_SPEECH_URL: lazyVar("Chat", (z) => z.url().optional()),
  LOCAL_SPEECH_MODEL: lazyVar("Chat", (z) => z.string().optional()),
  LOCAL_SPEECH_API_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  LOCAL_DICTATION_FALLBACK_URL: lazyVar("Chat", (z) => z.url().optional()),
  LOCAL_DICTATION_FALLBACK_MODEL: lazyVar("Chat", (z) => z.string().optional()),
  LOCAL_DICTATION_FALLBACK_API_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  LOCAL_SPEECH_POINTER: lazyVar("Chat", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  LOCAL_SPEECH_POINTER_URL: lazyVar("Chat", (z) => z.url().optional()),
  LOCAL_SPEECH_POINTER_API_KEY: lazyVar("Chat", (z) => z.string().optional(), true),
  LOCAL_SPEECH_WARM: lazyVar("Chat", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  VOICE_RETENTION_DAYS: lazyVar("Chat", (z) => z.coerce.number().int().min(0).default(90)),
  VOICE_LIMIT_PERSON_MINUTES_PER_DAY: lazyVar("Chat", (z) => z.coerce.number().int().min(0).default(60)),
  VOICE_LIMIT_ORG_MINUTES_PER_MEMBER: lazyVar("Chat", (z) => z.coerce.number().int().min(0).default(20)),
  VOICE_LIMIT_ORG_MIN_MINUTES_PER_DAY: lazyVar("Chat", (z) => z.coerce.number().int().min(0).default(300)),
  CONNECTOR_GITHUB_CLIENT_ID: lazyVar("Connectors", (z) => z.string().optional()),
  CONNECTOR_GITHUB_CLIENT_SECRET: lazyVar("Connectors", (z) => z.string().optional(), true),
  GITHUB_APP_ID: lazyVar("Connectors", (z) => z.string().optional()),
  GITHUB_APP_PRIVATE_KEY: lazyVar(
    "Connectors",
    (z) =>
      z
        .string()
        .optional()
        .transform((value, ctx) => {
          if (value === undefined) return value;
          try {
            return parsePemKey(value);
          } catch (error) {
            ctx.addIssue({ code: "custom", message: (error as Error).message });
            return z.NEVER;
          }
        }),
    true,
  ),
  GITHUB_APP_SLUG: lazyVar("Connectors", (z) => z.string().optional()),
  GITHUB_APP_CLIENT_ID: lazyVar("Connectors", (z) => z.string().optional()),
  GITHUB_APP_CLIENT_SECRET: lazyVar("Connectors", (z) => z.string().optional(), true),
  GITHUB_APP_WEBHOOK_SECRET: lazyVar("Connectors", (z) => z.string().optional(), true),
  CONNECTOR_SENTRY_CLIENT_ID: lazyVar("Connectors", (z) => z.string().optional()),
  CONNECTOR_SENTRY_CLIENT_SECRET: lazyVar("Connectors", (z) => z.string().optional(), true),
  CONNECTOR_LINEAR_CLIENT_ID: lazyVar("Connectors", (z) => z.string().optional()),
  CONNECTOR_LINEAR_CLIENT_SECRET: lazyVar("Connectors", (z) => z.string().optional(), true),
  CONNECTOR_X_CLIENT_ID: lazyVar("Connectors", (z) => z.string().optional()),
  CONNECTOR_X_CLIENT_SECRET: lazyVar("Connectors", (z) => z.string().optional(), true),
  CONNECTOR_X_CALLS_PER_MONTH: lazyVar("Connectors", (z) => z.coerce.number().int().min(0).default(0)),
  CONNECTOR_THREADS_APP_ID: lazyVar("Connectors", (z) => z.string().optional()),
  CONNECTOR_THREADS_APP_SECRET: lazyVar("Connectors", (z) => z.string().optional(), true),
  CONNECTOR_META_ADS_APP_ID: lazyVar("Connectors", (z) => z.string().optional()),
  CONNECTOR_META_ADS_APP_SECRET: lazyVar("Connectors", (z) => z.string().optional(), true),
  CONNECTOR_META_ADS_CONFIG_ID: lazyVar("Connectors", (z) => z.string().optional()),
  CONNECTOR_TIKTOK_CLIENT_KEY: lazyVar("Connectors", (z) => z.string().optional()),
  CONNECTOR_TIKTOK_CLIENT_SECRET: lazyVar("Connectors", (z) => z.string().optional(), true),
  CONNECTOR_GOOGLE_CLIENT_ID: lazyVar("Connectors", (z) => z.string().min(1).optional()),
  CONNECTOR_GOOGLE_CLIENT_SECRET: lazyVar("Connectors", (z) => z.string().min(1).optional(), true),
  CONNECTOR_GOOGLE_BUNDLES: lazyVar("Connectors", (z) => z.string().default("")),
  CONNECTOR_GOOGLE_PUBSUB_TOPIC: lazyVar("Connectors", (z) =>
    z
      .string()
      .regex(/^projects\/[a-z0-9-]+\/topics\/[A-Za-z0-9-_.~+%]+$/, "must be projects/<project>/topics/<topic>")
      .optional(),
  ),
  CONNECTOR_GOOGLE_WEBHOOK_AUDIENCE: lazyVar("Connectors", (z) => z.string().min(1).optional()),
  MCP_APPS: lazyVar("Connectors", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  MCP_CALLER_IDENTITY: lazyVar(
    "Connectors",
    (z) =>
      z
        .string()
        .regex(HOST_SECRETS, {
          error:
            "must be host=secret pairs separated by commas, with no spaces: a lower-case host name, and a secret of at least 32 characters",
        })
        .refine((value) => {
          const hosts = value.split(",").map((pair) => pair.slice(0, pair.indexOf("=")));
          return new Set(hosts).size === hosts.length;
        }, "names a host more than once")
        .optional(),
    true,
  ),
  MILLIONSEND_API_KEY: lazyVar("Email", (z) => z.string().optional(), true),
  MILLIONSEND_API_URL: lazyVar("Email", (z) => z.url().default("https://api.millionsend.com")),
  // Parsed, not only prefix-checked: nodemailer prints a URL it can't parse, password included, then throws at boot.
  SMTP_URL: lazyVar(
    "Email",
    (z) =>
      z
        .url({
          protocol: /^smtps?$/,
          error: "must be an smtp:// or smtps:// URL, with any / # ? in the user and password percent-encoded",
        })
        .optional(),
    true,
  ),
  EMAIL_FROM: lazyVar("Email", (z) => z.string().optional()),
  EMAIL_ART: lazyVar("Email", (z) => z.enum(["auto", "attach"]).default("auto")),
  COMPOSIO_API_KEY: lazyVar("Composio", (z) => z.string().optional(), true),
  COMPOSIO_WEBHOOK_SECRET: lazyVar("Composio", (z) => z.string().optional(), true),
  COMPOSIO_GMAIL_AUTH_CONFIG_ID: lazyVar("Composio", (z) => z.string().optional()),
  COMPOSIO_OUTLOOK_AUTH_CONFIG_ID: lazyVar("Composio", (z) => z.string().optional()),
  COMPOSIO_AUTH_CONFIGS: lazyVar("Composio", (z) =>
    z
      .string()
      .regex(/^\s*([a-z0-9_]+\s*=\s*ac_[A-Za-z0-9_-]+\s*)(,\s*[a-z0-9_]+\s*=\s*ac_[A-Za-z0-9_-]+\s*)*$/, {
        error: "must be toolkit=ac_… pairs separated by commas",
      })
      .optional(),
  ),
  COMPOSIO_CALLS_PER_MONTH: lazyVar("Composio", (z) => z.coerce.number().int().min(0).default(0)),
  COMPOSIO_RELAY_URL: lazyVar("Composio", (z) =>
    z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => u.replace(/\/+$/, "")),
      ])
      .default("https://dougbot.app/api/composio-relay/v1"),
  ),
  COMPOSIO_RELAY_SERVE: lazyVar("Composio", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  COMPOSIO_RELAY_CALLS_PER_MONTH: lazyVar("Composio", (z) => z.coerce.number().int().min(0).default(20000)),
  MAIL_IMAP_ENABLED: lazyVar("Email for agents", (z) => z.stringbool().default(true)),
  AGENT_MAIL_DOMAIN: lazyVar("Email for agents", (z) =>
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
        "must be a domain such as mail.example.com",
      )
      .optional(),
  ),
  AGENT_MAIL_SECRET: lazyVar(
    "Email for agents",
    (z) => z.string().min(32, "must be at least 32 characters").optional(),
    true,
  ),
  AGENT_MAIL_RELAY_URL: lazyVar("Email for agents", (z) =>
    z
      .union([
        z.literal("off"),
        z
          .url()
          .refine((u) => u.startsWith("https://"), "must be an https URL")
          .transform((u) => u.replace(/\/+$/, "")),
      ])
      .default("https://dougbot.app/api/agent-mail-relay/v1"),
  ),
  AGENT_MAIL_RELAY_SERVE: lazyVar("Email for agents", (z) => z.enum(["auto", "on", "off"]).default("auto")),
  MAIL_POLL_SECONDS: lazyVar("Email for agents", (z) => z.coerce.number().int().min(60).max(3600).default(300)),
  EMAIL_REPLY_TO: lazyVar("Email", (z) => z.string().optional()),
  APPROVAL_REMINDER_HOURS: lazyVar("Email", (z) => z.coerce.number().min(0.25).max(23).default(4)),
  FIREBASE_SERVICE_ACCOUNT: lazyVar(
    "Push",
    (z) =>
      z
        .string()
        .optional()
        .transform((value, ctx) => {
          if (value === undefined) return value;
          try {
            return parseFirebaseServiceAccount(value);
          } catch (error) {
            ctx.addIssue({ code: "custom", message: (error as Error).message });
            return z.NEVER;
          }
        }),
    true,
  ),
  APNS_KEY: lazyVar(
    "Push",
    (z) =>
      z
        .string()
        .optional()
        .transform((value, ctx) => {
          if (value === undefined) return value;
          try {
            const pem = parsePemKey(value);
            if (!pem.includes("BEGIN PRIVATE KEY"))
              throw new Error("must be the .p8 key (-----BEGIN PRIVATE KEY-----)");
            return pem;
          } catch (error) {
            ctx.addIssue({ code: "custom", message: (error as Error).message });
            return z.NEVER;
          }
        }),
    true,
  ),
  APNS_KEY_ID: lazyVar("Push", (z) =>
    z
      .string()
      .regex(/^[A-Z0-9]{10}$/, "must be the 10-character id of the APNs key")
      .optional(),
  ),
  APNS_TEAM_ID: lazyVar("Push", (z) =>
    z
      .string()
      .regex(/^[A-Z0-9]{10}$/, "must be the 10-character Apple team id")
      .optional(),
  ),
  APNS_APP_IDS: lazyVar("Push", (z) =>
    z
      .string()
      .default("app.dougbot,app.dougbot.preview,app.dougbot.development")
      .transform((value, ctx) => {
        const ids = value
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
        const bad = ids.find((id) => !/^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+){1,10}$/.test(id) || id.length > 155);
        if (ids.length === 0 || bad !== undefined) {
          ctx.addIssue({ code: "custom", message: `must be bundle ids separated by commas${bad ? ` (${bad})` : ""}` });
          return z.NEVER;
        }
        return ids;
      }),
  ),
  PUSH_SENDER: lazyVar("Push", (z) => z.enum(["auto", "direct", "relay", "off"]).default("auto")),
  PUSH_RELAY_URL: lazyVar("Push", (z) =>
    z
      .url()
      .refine((u) => u.startsWith("https://"), "must be an https URL")
      .default("https://dougbot.app/api/push-relay/v1"),
  ),
  PUSH_RELAY_SERVE: lazyVar("Push", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  WEB_PUSH: lazyVar("Push", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
  ),
  WEB_PUSH_VAPID_PUBLIC_KEY: lazyVar("Push", (z) =>
    z
      .string()
      .regex(/^[A-Za-z0-9_-]{86,88}={0,2}$/, "must be a base64url P-256 public key (65 bytes)")
      .optional(),
  ),
  WEB_PUSH_VAPID_PRIVATE_KEY: lazyVar(
    "Push",
    (z) =>
      z
        .string()
        .regex(/^[A-Za-z0-9_-]{42,44}={0,2}$/, "must be a base64url P-256 private key (32 bytes)")
        .optional(),
    true,
  ),
  // `/data/files`, or on Windows (the desktop app's server) `C:\…` or `\\server\share\…`.
  FILES_DIR: lazyVar("Storage", (z) => z.string().regex(ABSOLUTE_PATH, "must be an absolute path").optional()),
  S3_BACKUP_BUCKET: lazyVar("Storage", (z) => z.string().trim().min(1).optional()),
  S3_ENDPOINT: lazyVar("Storage", (z) => z.url().optional()),
  S3_REGION: lazyVar("Storage", (z) => z.string().default("auto")),
  S3_BUCKET: lazyVar("Storage", (z) => z.string().optional()),
  S3_ACCESS_KEY_ID: lazyVar("Storage", (z) => z.string().optional()),
  S3_SECRET_ACCESS_KEY: lazyVar("Storage", (z) => z.string().optional(), true),
  S3_PATH_STYLE: lazyVar("Storage", (z) => z.stringbool().default(false)),
  STORAGE_HOST_ENDPOINT: lazyVar("Storage", (z) => z.url().optional()),
  STORAGE_HOST_REGION: lazyVar("Storage", (z) => z.string().min(1).default("garage")),
  STORAGE_HOST_ADMIN_URL: lazyVar("Storage", (z) => z.url().optional()),
  STORAGE_HOST_ADMIN_TOKEN: lazyVar("Storage", (z) => z.string().min(16).optional(), true),
  STORAGE_HOST_NAME: lazyVar("Storage", (z) => z.string().min(1).max(60).default("Storage server")),
  HOST_COMPUTER_TOKEN: lazyVar(
    "Sandbox",
    (z) => z.string().min(32, "must be at least 32 characters. Generate one with `openssl rand -base64 48`").optional(),
    true,
  ),
  DESKTOP_RELEASES_TOKEN: lazyVar("Sandbox", (z) => z.string().optional(), true),
  DESKTOP_RELEASES_PUBLIC: lazyVar("Sandbox", (z) => z.stringbool().default(false)),
  DESKTOP_RELEASES_REPO: lazyVar("Sandbox", (z) =>
    z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/, "must be owner/repo")
      .default("DougBotAPP/dougbot"),
  ),
  DESKTOP_DOWNLOADS_REPO: lazyVar("Sandbox", (z) =>
    z
      .union([z.literal("off"), z.string().regex(/^[\w.-]+\/[\w.-]+$/, "must be owner/repo or off")])
      .default("DougBotAPP/dougbot"),
  ),
  DESKTOP_BRIDGE_MAC: lazyVar("Sandbox", (z) => z.stringbool().default(false)),
  DESKTOP_BRIDGE_LINUX: lazyVar("Sandbox", (z) => z.stringbool().default(false)),
  DESKTOP_BRIDGE_WINDOWS: lazyVar("Sandbox", (z) => z.stringbool().default(false)),
  DESKTOP_BRIDGE_TEST_IPS: lazyVar("Sandbox", (z) =>
    z
      .string()
      .optional()
      .transform((value, ctx) => {
        const entries = (value ?? "")
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean);
        for (const entry of entries) {
          const [address = "", bits, ...rest] = entry.split("/");
          const family = isIP(address);
          const max = family === 6 ? 128 : 32;
          const okBits = bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= max);
          if (!family || rest.length > 0 || !okBits) {
            ctx.addIssue({ code: "custom", message: `"${entry}" is not an IP address or a CIDR range` });
            return z.NEVER;
          }
        }
        return entries;
      }),
  ),
  PERSON_APPS_ENABLED: lazyVar("Sandbox", (z) => z.stringbool().default(false)),
  TUNNEL_RELAY_SERVE: lazyVar("Operator", (z) => z.enum(["off", "on"]).default("off")),
  TUNNEL_DOMAIN: lazyVar("Operator", (z) =>
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z]{2,63}$/, "must be a dedicated two-label DNS zone")
      .optional(),
  ),
  TUNNEL_RELAY_CAPACITY: lazyVar("Operator", (z) => z.coerce.number().int().min(1).max(10000).default(500)),
  CLOUDFLARE_ACCOUNT_ID: lazyVar("Operator", (z) =>
    z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .optional(),
  ),
  CLOUDFLARE_TUNNEL_ZONE_ID: lazyVar("Operator", (z) =>
    z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .optional(),
  ),
  CLOUDFLARE_TUNNEL_API_TOKEN: lazyVar("Operator", (z) => z.string().trim().min(1).optional(), true),
  OPERATOR_API_TOKEN: lazyVar(
    "Operator",
    (z) => z.string().min(32, "must be at least 32 characters. Generate one with `openssl rand -base64 48`").optional(),
    true,
  ),
  OPERATOR_API_READ_TOKEN: lazyVar(
    "Operator",
    (z) => z.string().min(32, "must be at least 32 characters. Generate one with `openssl rand -base64 48`").optional(),
    true,
  ),
  OPERATOR_API_PORT: lazyVar("Operator", (z) => z.coerce.number().int().min(1).max(65535).default(3001)),
  SUPPORT_EMAIL: lazyVar("Operator", (z) => z.email().optional()),
  SUPPORT_WHATSAPP: lazyVar("Operator", (z) =>
    z
      .string()
      .regex(/^\+?[0-9][0-9 ()-]{6,24}$/, "must be a phone number such as +55 11 99999-0000")
      .optional(),
  ),
  DOUG_PROJECT_MANAGEMENT: lazyVar("Operator", (z) => z.enum(["on", "off"]).default("on")),
  DOUG_CLIENT_CODE: lazyVar("Operator", (z) =>
    z
      .string()
      .regex(/^\d{3}$/, "must be a three-digit client code such as 064")
      .optional(),
  ),
  FEEDBACK_EMAIL: lazyVar("Operator", (z) => z.email().optional()),
  FEEDBACK_RELAY: lazyVar("Operator", (z) => z.stringbool().default(false)),
  BUG_REPORTS_ORG_ID: lazyVar("Operator", (z) => z.uuid().optional()),
  BUG_REPORTS_AGENT_ID: lazyVar("Operator", (z) => z.uuid().optional()),
  BUG_REPORTS_GITHUB_TOKEN: lazyVar("Operator", (z) => z.string().min(1).optional(), true),
  FEEDBACK_INBOX: lazyVar("Operator", (z) => z.stringbool().default(true)),
  FEEDBACK_URL: lazyVar("Operator", (z) => z.url().default("https://dougbot.app/api/feedback/inbox")),
  LANDING_PAGE: lazyVar("Operator", (z) => z.stringbool().optional()),
  COMPANY_REQUESTS_NOTIFY_EMAIL: lazyVar("Operator", (z) => z.email().optional()),
  COMPANY_REQUESTS_RETENTION_DAYS: lazyVar("Operator", (z) => z.coerce.number().int().min(1).default(365)),
  OUTBOX_RETENTION_DAYS: lazyVar("Operator", (z) => keptDays(z).default(90)),
  AGENT_RUN_STEPS_RETENTION_DAYS: lazyVar("Operator", (z) => keptDays(z).default(0)),
  OPS_REPORT_EMAIL: lazyVar("Operator", (z) =>
    z
      .string()
      .optional()
      .transform((value) =>
        value
          ?.split(",")
          .map((entry) => entry.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.email()).optional()),
  ),
  AUDIT_CHECKPOINT_SINK_URL: lazyVar("Operator", (z) => z.url({ protocol: /^https$/ }).optional()),
  BILLING_URL: lazyVar("Operator", (z) => z.url({ protocol: /^https$/ }).optional()),
  ADMIN_COMMAND_KEY: lazyVar(
    "Operator",
    (z) => z.string().min(32, "must be at least 32 characters; generate one with `openssl rand -base64 48`").optional(),
    true,
  ),
  BILLING_LINK_SECRET: lazyVar(
    "Operator",
    (z) => z.string().min(32, "must be at least 32 characters; generate one with `openssl rand -base64 48`").optional(),
    true,
  ),
  BILLING_HOLD_NEW_WORKSPACES: lazyVar("Operator", (z) => z.stringbool().default(false)),
  AI_ACCOUNT_STAND_IN: lazyVar("Operator", (z) => z.stringbool().default(false)),
  SESSION_SCREENING: lazyVar("Operator", (z) => z.stringbool().default(false)),
  LOCAL_APPS: lazyVar("Operator", (z) => z.stringbool().default(true)),
  APPS_HOSTING: lazyVar("Operator", (z) => z.stringbool().default(true)),
  APPS_DOMAIN: lazyVar("Operator", (z) =>
    z
      .string()
      .trim()
      .toLowerCase()
      .transform((v) => v.replace(/^\*\./, "").replace(/\.$/, ""))
      .optional(),
  ),
  APPS_HOST_PREFIX: lazyVar("Operator", (z) =>
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        /^[a-z0-9][a-z0-9-]{0,15}$/,
        "must be 1-16 lowercase letters, digits or hyphens, starting with a letter or digit",
      )
      .optional(),
  ),
  HOME_WIDGETS: lazyVar("Operator", (z) => z.stringbool().default(false)),
  MACHINE_PROVISIONING: lazyVar("Operator", (z) => z.enum(["off", "external", "server"]).default("off")),
  SERVER_SANDBOX_DIR: lazyVar("Operator", (z) => z.string().min(1).default("/var/lib/dougbot/sandboxes")),
  SERVER_SANDBOX_RUNNER: lazyVar("Operator", (z) => z.string().min(1).default("dougbot-runner")),
  CLI_SESSION_DEFAULT: lazyVar("Operator", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("off"),
  ),
  LAB_PATH_DEFAULT: lazyVar("Operator", (z) => z.enum(["off", "free"]).default("off")),
  TELEMETRY: lazyVar("Usage report", (z) =>
    z
      .stringbool()
      .transform((on) => (on ? "on" : "off") as "on" | "off")
      .default("on"),
  ),
  TELEMETRY_INVITE: lazyVar("Usage report", (z) =>
    z
      .string()
      .regex(/^[A-Za-z0-9_-]{8,64}$/)
      .optional(),
  ),
  TELEMETRY_URL: lazyVar("Usage report", (z) => z.url().default("https://painel.dougbot.app/v1/report")),
  INSTALL_MODE: lazyVar("Usage report", (z) => z.enum(["docker", "native", "desktop"]).optional()),
  LOG_LEVEL: lazyVar("Observability", (z) => z.enum(["debug", "info", "warn", "error"]).default("info")),
  LOG_FORMAT: lazyVar("Observability", (z) => z.enum(["json", "gcp"]).default("json")),
  SENTRY_DSN: lazyVar("Observability", (z) => z.string().regex(DSN, DSN_MESSAGE).optional(), true),
  SENTRY_WEB_DSN: lazyVar("Observability", (z) => z.string().regex(DSN, DSN_MESSAGE).optional()),
  SENTRY_MOBILE_DSN: lazyVar("Observability", (z) => z.string().regex(DSN, DSN_MESSAGE).optional()),
  SENTRY_ENVIRONMENT: lazyVar("Observability", (z) => z.string().min(1).max(64).default("production")),
  LEGAL_DRAFT: lazyVar("Legal", (z) => z.stringbool().default(true)),
  LEGAL_COMPANY_NAME: lazyVar("Legal", (z) => z.string().trim().min(1).max(200).optional()),
  LEGAL_COMPANY_TAX_ID: lazyVar("Legal", (z) => z.string().trim().min(1).max(40).optional()),
  LEGAL_COMPANY_ADDRESS: lazyVar("Legal", (z) => z.string().trim().min(1).max(300).optional()),
  LEGAL_DPO_NAME: lazyVar("Legal", (z) => z.string().trim().min(1).max(200).optional()),
  LEGAL_DPO_EMAIL: lazyVar("Legal", (z) => z.email().optional()),
  LEGAL_SERVER_LOCATION: lazyVar("Legal", (z) => z.string().trim().min(1).max(200).optional()),
  LEGAL_BACKUP_RETENTION_DAYS: lazyVar("Legal", (z) => z.coerce.number().int().min(0).default(14)),
  LEGAL_LOG_RETENTION: lazyVar("Legal", (z) => z.string().trim().min(1).max(120).optional()),
} satisfies Record<string, EnvVarDefinition>;

export type EnvVarName = keyof typeof envVars;

type ConfigSchemaShape = {
  [K in EnvVarName]: (typeof envVars)[K]["schema"];
};
type ConfigSchema = ZodNamespace.ZodObject<ConfigSchemaShape>;

let cachedConfigSchema: ConfigSchema | undefined;

function getConfigSchema(): ConfigSchema {
  if (!cachedConfigSchema) {
    const shape = Object.fromEntries(
      Object.entries(envVars).map(([key, def]) => [key, def.schema]),
    ) as ConfigSchemaShape;
    cachedConfigSchema = zod().object(shape);
  }
  return cachedConfigSchema;
}

export const configSchema: ConfigSchema = new Proxy({} as ConfigSchema, {
  get(_target, prop) {
    const target = getConfigSchema();
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
  has(_target, prop) {
    return Reflect.has(getConfigSchema(), prop);
  },
  ownKeys() {
    return Reflect.ownKeys(getConfigSchema());
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(getConfigSchema(), prop);
  },
  getPrototypeOf() {
    return Object.getPrototypeOf(getConfigSchema());
  },
});

export type Config = ZodNamespace.infer<ConfigSchema>;

/**
 * The variables read under agentes.chat's name too, when DougBot's is unset (docs/adr/doug-0210-dougbot-env-names.md):
 * a `.env`, a compose file or an operator's environment from before the rename. Never dropped: the master secret
 * opens every key stored in the database.
 */
export const LEGACY_ENV_NAMES = {
  DOUGBOT_SECRET: "AGENTES_SECRET",
} as const satisfies Partial<Record<EnvVarName, string>>;
