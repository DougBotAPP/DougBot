import { createECDH } from "node:crypto";
import { parse } from "tldts";
import { type Config, configSchema, type EnvVarName, envVars, LEGACY_ENV_NAMES } from "./schema";

export {
  type ConnectorOAuthApp,
  composioAuthConfigs,
  connectorOAuthApps,
  GOOGLE_BUNDLES,
  type GoogleBundle,
  githubAppConfig,
  mcpCallerIdentity,
  parseGoogleBundles,
} from "./connectors";
export {
  type Config,
  DOUGBOT_EXTENSION_ID,
  DOUGBOT_STORE_EXTENSION_ID,
  type EnvVarDefinition,
  type EnvVarName,
  envVars,
  LEGACY_ENV_NAMES,
} from "./schema";

/**
 * DougBot's own servers: their legal pages are their own, and their mail goes out from them. `dougbot.app` is this
 * instance's; the `agentes.chat` hosts stay for a server still on the project this one comes from, whose mail keeps
 * that domain.
 */
const OFFICIAL_HOSTS = new Set([
  "dougbot.app",
  "app.dougbot.app",
  "www.dougbot.app",
  "agentes.chat",
  "app.agentes.chat",
  "www.agentes.chat",
]);

/** The domain an official host's mail goes out from: its own, so dougbot.app sends as dougbot.app. */
const mailDomainOf = (hostname: string) => {
  const parts = hostname.split(".");
  return parts.length > 2 && parts[0] === "www" ? parts.slice(1).join(".") : hostname.replace(/^app\./, "");
};

/**
 * DougBot: the name a person reads as the sender. This package imports no other of the workspace, so it holds the
 * name as text; `BRAND_NAME` in `@dougbot/i18n/brand` is the one to change, and a test keeps the two equal
 * (`apps/server/test/brand.test.ts`).
 */
export const BRAND_NAME = "DougBot";

/** Whether a VAPID public key (an uncompressed P-256 point) belongs to this private key (`d`), both base64url. */
function vapidPairMatches(publicKey: string, privateKey: string): boolean {
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(privateKey.replace(/=+$/, ""), "base64url"));
    return ecdh.getPublicKey().equals(Buffer.from(publicKey.replace(/=+$/, ""), "base64url"));
  } catch {
    return false;
  }
}

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/**
 * Why `domain` can't hold published apps' own addresses, or null (docs/adr/doug-0191-published-apps.md). Only ICANN's
 * suffixes count here: once the domain is on the public suffix list's private part, as it should be, it is a suffix
 * itself and must stay accepted.
 */
export function appsDomainProblem(domain: string, publicUrl: string): string | null {
  const read = parse(domain, { allowPrivateDomains: false });
  if (read.hostname !== domain || read.isIp || !read.domain || !read.isIcann || !/^[a-z0-9.-]+$/.test(domain))
    return "must be a registered domain name (for example example.net), with no scheme, port or path";
  const site = new URL(publicUrl).hostname.toLowerCase();
  if (domain === site || domain.endsWith(`.${site}`) || site.endsWith(`.${domain}`))
    return `can't be PUBLIC_URL's host (${site}), nor a name above or under it: an app's address would share its cookies`;
  return null;
}

/**
 * One variable's value, empty counting as unset (`FOO=` in a .env falls back to the default): under DougBot's name,
 * else under the one agentes.chat gave it (`LEGACY_ENV_NAMES`). DougBot's wins when both are set.
 */
export function envValue(env: Record<string, string | undefined>, key: EnvVarName): string | undefined {
  const own = env[key];
  if (own !== undefined && own !== "") return own;
  const legacy: string | undefined = (LEGACY_ENV_NAMES as Partial<Record<EnvVarName, string>>)[key];
  const old = legacy === undefined ? undefined : env[legacy];
  return old === "" ? undefined : old;
}

/**
 * Parses and validates configuration from environment variables.
 * Throws `ConfigError` listing every problem at once, so a self-hoster can fix
 * their `.env` in a single pass.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // Treat empty strings as unset so `FOO=` in a .env file falls back to the default.
  const raw = Object.fromEntries(Object.keys(envVars).map((key) => [key, envValue(env, key as EnvVarName)]));
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => {
        const key = String(issue.path[0]);
        const missing = raw[key] === undefined;
        return missing ? `${key} is required` : `${key}: ${issue.message}`;
      }),
    );
  }
  const config: Config = { ...result.data };
  // Only a real installation goes to DougBot's wallet relay without being told to (docs/adr/doug-0135-doug-wallet.md,
  // addendum 2026-12-05): a test, a harness or a development server on this machine would register itself on
  // production. Not told apart by address: an install for this machine only runs at localhost too.
  if (raw.WALLET_RELAY_URL === undefined && config.NODE_ENV !== "production") config.WALLET_RELAY_URL = "off";
  // The same for the Marketplace feed (docs/adr/doug-0151-marketplace-feed.md): a test reads no catalog off the internet.
  if (raw.MARKETPLACE_FEED_URL === undefined && config.NODE_ENV !== "production") config.MARKETPLACE_FEED_URL = "off";
  // And for the models' list (docs/adr/doug-0225-model-list-feed.md).
  if (raw.MODEL_FEED_URL === undefined && config.NODE_ENV !== "production") config.MODEL_FEED_URL = "off";
  // And for agents' mailboxes through DougBot's mail relay (docs/adr/doug-0134-agent-mailbox.md, addendum 2026-12-11).
  if (raw.AGENT_MAIL_RELAY_URL === undefined && config.NODE_ENV !== "production") config.AGENT_MAIL_RELAY_URL = "off";
  if (config.HOST_COMPUTER_TOKEN && config.ALLOW_SIGNUP) {
    throw new ConfigError([
      "HOST_COMPUTER_TOKEN can't be set with ALLOW_SIGNUP=true: this server's computer runs agents on the machine itself, so people join only by invitation",
    ]);
  }
  // Its requests are read only through the operator API: without it every workspace would wait forever.
  if (config.MACHINE_PROVISIONING === "external" && !config.OPERATOR_API_TOKEN) {
    throw new ConfigError(["MACHINE_PROVISIONING=external needs OPERATOR_API_TOKEN"]);
  }
  // The screen's text leaves only through the operator API's review door: without it nobody could read it.
  if (config.SESSION_SCREENING && !config.OPERATOR_API_TOKEN) {
    throw new ConfigError(["SESSION_SCREENING needs OPERATOR_API_TOKEN"]);
  }
  // The listener exists only with the full token: alone, the read-only one would open nothing, in silence.
  if (config.OPERATOR_API_READ_TOKEN && !config.OPERATOR_API_TOKEN) {
    throw new ConfigError(["OPERATOR_API_READ_TOKEN needs OPERATOR_API_TOKEN"]);
  }
  // Equal, the token that should only read would hold every operator power.
  if (config.OPERATOR_API_READ_TOKEN && config.OPERATOR_API_READ_TOKEN === config.OPERATOR_API_TOKEN) {
    throw new ConfigError(["OPERATOR_API_READ_TOKEN must differ from OPERATOR_API_TOKEN"]);
  }
  if (config.MACHINE_PROVISIONING === "server" && config.HOST_COMPUTER_TOKEN) {
    throw new ConfigError([
      "HOST_COMPUTER_TOKEN can't be set with MACHINE_PROVISIONING=server: this server already starts each workspace's own computer",
    ]);
  }
  if (config.MACHINE_PROVISIONING === "external" && config.HOST_COMPUTER_TOKEN) {
    throw new ConfigError([
      "HOST_COMPUTER_TOKEN can't be set with MACHINE_PROVISIONING=external: every workspace gets its own computer, and no other computer joins it",
    ]);
  }
  if (Boolean(config.APPROVAL_PORTAL_URL) !== Boolean(config.APPROVAL_PORTAL_TOKEN)) {
    throw new ConfigError(["APPROVAL_PORTAL_URL and APPROVAL_PORTAL_TOKEN go together: set both or neither"]);
  }
  const backup = [
    config.BACKUP_GOOGLE_DRIVE_FOLDER_ID,
    config.BACKUP_GOOGLE_DRIVE_CLIENT_ID,
    config.BACKUP_GOOGLE_DRIVE_CLIENT_SECRET,
    config.BACKUP_GOOGLE_DRIVE_REFRESH_TOKEN,
  ].filter(Boolean).length;
  if (backup !== 0 && backup !== 4) {
    throw new ConfigError([
      "BACKUP_GOOGLE_DRIVE_FOLDER_ID, _CLIENT_ID, _CLIENT_SECRET and _REFRESH_TOKEN go together: set all four or none",
    ]);
  }
  if (Boolean(config.ZIM_MEDIA_URL) !== Boolean(config.ZIM_MEDIA_SECRET)) {
    throw new ConfigError(["ZIM_MEDIA_URL and ZIM_MEDIA_SECRET go together: set both or neither"]);
  }
  if (Boolean(config.PHONE_SERVICE_URL) !== Boolean(config.PHONE_SERVICE_SECRET)) {
    throw new ConfigError(["PHONE_SERVICE_URL and PHONE_SERVICE_SECRET go together: set both or neither"]);
  }
  if (Boolean(config.BILLING_URL) !== Boolean(config.BILLING_LINK_SECRET)) {
    throw new ConfigError(["BILLING_URL and BILLING_LINK_SECRET go together: set both or neither"]);
  }
  // Only the billing service lifts that hold, through the operator API: without them a new workspace would wait forever.
  if (config.BILLING_HOLD_NEW_WORKSPACES && !(config.BILLING_URL && config.OPERATOR_API_TOKEN)) {
    throw new ConfigError([
      "BILLING_HOLD_NEW_WORKSPACES=true needs BILLING_URL, BILLING_LINK_SECRET and OPERATOR_API_TOKEN",
    ]);
  }
  // With no slot left over, no agent run would ever start.
  if (config.OUTBOX_QUICK_SLOTS >= config.OUTBOX_MAX_IN_FLIGHT) {
    throw new ConfigError(["OUTBOX_QUICK_SLOTS must be below OUTBOX_MAX_IN_FLIGHT: agents' runs need the slots left"]);
  }
  if (
    config.OUTBOX_MAX_IN_FLIGHT_CEILING !== undefined &&
    config.OUTBOX_MAX_IN_FLIGHT_CEILING < config.OUTBOX_MAX_IN_FLIGHT
  ) {
    throw new ConfigError([
      "OUTBOX_MAX_IN_FLIGHT_CEILING can't be below OUTBOX_MAX_IN_FLIGHT, where the job slots start",
    ]);
  }
  // A worker shares the server's database; the built-in one belongs to one process.
  if (config.SERVER_ROLE === "worker" && config.DATABASE_URL.startsWith("pglite:")) {
    throw new ConfigError([
      "SERVER_ROLE=worker needs a PostgreSQL DATABASE_URL: the built-in database serves one process",
    ]);
  }
  // Half a pair means the bot check was meant to be on: it never runs quietly off.
  if (Boolean(config.TURNSTILE_SITE_KEY) !== Boolean(config.TURNSTILE_SECRET_KEY)) {
    throw new ConfigError(["TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY go together: set both, or neither"]);
  }
  // A key pair or nothing (ADR 0071): half a pair can't sign.
  if (Boolean(config.WEB_PUSH_VAPID_PUBLIC_KEY) !== Boolean(config.WEB_PUSH_VAPID_PRIVATE_KEY)) {
    throw new ConfigError([
      "WEB_PUSH_VAPID_PUBLIC_KEY and WEB_PUSH_VAPID_PRIVATE_KEY go together: set both or neither",
    ]);
  }
  // Halves of two pairs would get every push refused, with nothing at boot to say why.
  if (
    config.WEB_PUSH_VAPID_PUBLIC_KEY &&
    config.WEB_PUSH_VAPID_PRIVATE_KEY &&
    !vapidPairMatches(config.WEB_PUSH_VAPID_PUBLIC_KEY, config.WEB_PUSH_VAPID_PRIVATE_KEY)
  ) {
    throw new ConfigError(["WEB_PUSH_VAPID_PUBLIC_KEY isn't the public half of WEB_PUSH_VAPID_PRIVATE_KEY"]);
  }
  if (config.APPS_DOMAIN !== undefined) {
    const problem = appsDomainProblem(config.APPS_DOMAIN, config.PUBLIC_URL);
    if (problem) throw new ConfigError([`APPS_DOMAIN: ${problem}`]);
  }
  const site = new URL(config.PUBLIC_URL);
  if (config.TUNNEL_RELAY_SERVE === "on") {
    const domain = config.TUNNEL_DOMAIN;
    if (
      !domain ||
      !config.CLOUDFLARE_ACCOUNT_ID ||
      !config.CLOUDFLARE_TUNNEL_ZONE_ID ||
      !config.CLOUDFLARE_TUNNEL_API_TOKEN
    ) {
      throw new ConfigError([
        "TUNNEL_RELAY_SERVE=on needs TUNNEL_DOMAIN, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_TUNNEL_ZONE_ID and CLOUDFLARE_TUNNEL_API_TOKEN",
      ]);
    }
    if (
      config.PUBLIC_TUNNEL === "on" ||
      site.protocol !== "https:" ||
      [site.hostname, ...OFFICIAL_HOSTS, "dougbot.app", "agentes.chat"].some(
        (host) => host === domain || host.endsWith(`.${domain}`),
      )
    ) {
      throw new ConfigError([
        "The tunnel relay needs its own HTTPS site and a dedicated TUNNEL_DOMAIN separate from the product",
      ]);
    }
  }
  if (OFFICIAL_HOSTS.has(site.hostname)) {
    config.TERMS_URL ??= `${site.origin}/terms`;
    config.PRIVACY_URL ??= `${site.origin}/privacy`;
    config.EMAIL_FROM ??= `${BRAND_NAME} <ping@${mailDomainOf(site.hostname)}>`;
  }
  // DougBot ships its own Terms and Privacy Policy (`docs/legal/`, `/termos` and `/privacidade`). A server that names the
  // company running it (`LEGAL_COMPANY_NAME`) and sets no address of its own links them on the sign-in screen; one
  // that does neither keeps the sign-in screen as it was, with no legal links.
  if (config.LEGAL_COMPANY_NAME) {
    config.TERMS_URL ??= `${site.origin}/termos`;
    config.PRIVACY_URL ??= `${site.origin}/privacidade`;
  }
  return config;
}

/**
 * How this server gives agents their own mailboxes (docs/adr/doug-0134-agent-mailbox.md, addendum 2026-12-11):
 * `direct` with a domain and its Worker's secret of its own, which always win; else `relay` through DougBot's mail
 * relay, unless it is turned off or is this server itself; else `off`.
 */
export function agentMailModeOf(
  config: Pick<Config, "AGENT_MAIL_DOMAIN" | "AGENT_MAIL_SECRET" | "AGENT_MAIL_RELAY_URL" | "PUBLIC_URL">,
): "direct" | "relay" | "off" {
  if (config.AGENT_MAIL_DOMAIN && config.AGENT_MAIL_SECRET) return "direct";
  if (config.AGENT_MAIL_RELAY_URL === "off") return "off";
  try {
    return new URL(config.AGENT_MAIL_RELAY_URL).host !== new URL(config.PUBLIC_URL).host ? "relay" : "off";
  } catch {
    return "off";
  }
}

/**
 * Whether this server runs DougBot's mail relay for other installations: it needs a domain and a Worker of its own;
 * `auto` serves it where the wallet relay is served too, so DougBot's own site serves it with no setting of its own.
 */
export function agentMailRelayServing(
  config: Pick<Config, "AGENT_MAIL_RELAY_SERVE" | "AGENT_MAIL_DOMAIN" | "AGENT_MAIL_SECRET" | "WALLET_RELAY_SERVE">,
): boolean {
  if (config.AGENT_MAIL_RELAY_SERVE === "off" || !config.AGENT_MAIL_DOMAIN || !config.AGENT_MAIL_SECRET) return false;
  return config.AGENT_MAIL_RELAY_SERVE === "on" || config.WALLET_RELAY_SERVE === "on";
}

/** Returns a copy of the config safe to log: secret values are masked. */
export function redactConfig(config: Config): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => {
      const def = envVars[key as keyof typeof envVars] as { secret?: boolean };
      return [key, def.secret ? "********" : value];
    }),
  );
}

/**
 * Config for tests: fixed secret, no real database. Never use outside tests.
 * Lets `bun test` run with no `.env` present.
 */
export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://unused/test",
    DOUGBOT_SECRET: "test-secret-".padEnd(48, "x"),
    PUBLIC_URL: "http://localhost:3000",
    ...overrides,
  });
}
