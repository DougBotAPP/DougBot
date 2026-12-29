/**
 * The pure parts of the setup: options, .env editing, what Tailscale's status and Docker's errors mean,
 * the plan and the next steps. Everything that touches the disk, Docker or the terminal is in cli.ts.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { renderUnicodeCompact } from "uqr";
import { dougbotEnv } from "./env";
import { askedLang, type Lang, parseLang, t } from "./lang";
import { en } from "./text/en";

/**
 * The one-line installer (install.sh at the repository's root, which calls it INSTALL_URL too). DougBot's: served by
 * dougbot.app, which runs the official DougBot repository's main (docs/adr/doug-0044-dougbot-official-repo.md).
 */
export const INSTALL_URL = "https://dougbot.app/install";
/** Every instance serves its own build's compose file there; DougBot's follows main, so it can be ahead of `:latest`. */
export const COMPOSE_URL = `${INSTALL_URL}/docker-compose.yml`;
/** `INSTALL_DOCS_URL` in @dougbot/i18n, as text: this MIT package bundles none of the AGPL workspace. */
export const GUIDE_URL = "https://dougbot.app/docs/install-on-a-server";
export const ISSUES_URL = "https://github.com/DougBotAPP/dougbot/issues";
/** The desktop app for Mac and Windows, and the iPhone app's public TestFlight link (doug-0055). */
export const DOWNLOAD_URL = "https://dougbot.app/download";
export const TESTFLIGHT_URL = "https://testflight.apple.com/join/AEMk4kub";
/** The Android app before Google Play lists it: the server's own default (`ANDROID_APK_URL`). */
export const ANDROID_APK_URL = "https://baixar.dougbot.app/doug-android.apk";
/** DougBot's image, published by dougbot.app's update once it runs healthy there (ADR doug-0044). */
export const IMAGE = "ghcr.io/dougbotapp/dougbot:latest";
/**
 * DougBot: the setup's words name this product, not the project it comes from (SYNC-DOUG.md, "Marca"). The same rule
 * as `brandText` in @dougbot/i18n, copied because this MIT package bundles none of the AGPL workspace: "agentes.chat"
 * as a word, never inside an address (`https://agentes.chat/…`, `ping@agentes.chat`, `app.agentes.chat`).
 */
export const BRAND_NAME = "DougBot";
const UPSTREAM_WORD = /(^|[^\w@./:-])agentes\.chat(?![\w/-]|\.\w)/g;
export const brandText = (text: string): string =>
  text.replace(UPSTREAM_WORD, (_match, before: string) => `${before}${BRAND_NAME}`);
/** The compose file's Tailscale serve config is inline (`configs.content`), which Compose reads from 2.23.1 on. */
export const MIN_COMPOSE = "2.23.1";
export const DEFAULT_HOSTNAME = "dougbot";
export const DEFAULT_TAG = "tag:dougbot";
/** The name the compose file gave the server on the tailnet before the setup wrote one (`TS_HOSTNAME`'s default there). */
export const LEGACY_HOSTNAME = "agentes";
export const DEFAULT_TIMEOUT_S = 300;
export const DEFAULT_EMAIL_API_URL = "https://api.millionsend.com";
/** The names Compose looks for, in the order it prefers them: the setup reads the file Compose runs. */
export const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"] as const;
/** Whether a download is a compose file, not a web page or an error some server sent instead. */
export const isComposeFile = (text: string) => /^services:/m.test(text);

/** Tailscale admin console pages the steps send people to. */
export const TS = {
  signup: "https://login.tailscale.com/start",
  dns: "https://console.tailscale.com/admin/dns",
  keys: "https://console.tailscale.com/admin/settings/keys",
  machines: "https://console.tailscale.com/admin/machines",
  users: "https://console.tailscale.com/admin/users",
  policy: "https://console.tailscale.com/admin/acls",
  trust: "https://console.tailscale.com/admin/settings/trust-credentials",
  download: "https://tailscale.com/download",
} as const;

export const NETWORKS = ["dougbot", "domain", "tailscale", "local"] as const;
/** The ways in the setup sets up, or "proxy": a PUBLIC_URL of your own (nginx, a tunnel), which it keeps. */
export type Network = (typeof NETWORKS)[number] | "proxy";
export const EMAIL_CHOICES = ["skip", "smtp", "api"] as const;
export type EmailChoice = (typeof EMAIL_CHOICES)[number];
const YES_NO = ["yes", "no"] as const;
const ON_OFF = ["on", "off"] as const;
export type OnOff = (typeof ON_OFF)[number];

/** A check that failed, said so that a person or an agent can act on it. */
export interface Problem {
  check: string;
  error: string;
  fix: string;
}

// ── Options ─────────────────────────────────────────────────────────────────

export interface Options {
  /** `--lang`: the language asked for by flag or DOUGBOT_SETUP_LANG (`detectLang` also reads the locale). */
  lang?: Lang;
  mydoug?: boolean;
  /** A fresh VPS or a rerun of its public setup. Never convert an existing private server. */
  vps?: boolean;
  network?: (typeof NETWORKS)[number];
  tailscaleKey?: string;
  tailscaleTag: string;
  hostname?: string;
  domain?: string;
  email?: EmailChoice;
  smtpUrl?: string;
  emailApiKey?: string;
  emailApiUrl?: string;
  emailFrom?: string;
  computer?: (typeof YES_NO)[number];
  computerCommands?: (typeof YES_NO)[number];
  /** `--requirements`: what to install for the agents without asking (`[]`: nothing); absent, asked. */
  requirements?: Requirement[];
  telemetry?: OnOff;
  typesafeKey?: string;
  /** `--owner-claim`: the SHA-256 of the owner link's token, as OWNER_CLAIM_SHA256 (doug-0055). */
  ownerClaim?: string;
  /** `--invite`: the code of the DougBot invitation this install came from, as TELEMETRY_INVITE (the usage report). */
  invite?: string;
  /** `--operator-port`: the host port the operator API is published on, 127.0.0.1 only (doug-0055). */
  operatorPort?: string;
  start: boolean;
  tailscaleStatus?: string;
  timeout: number;
  dryRun: boolean;
  json: boolean;
  help: boolean;
}

const OPTIONS = {
  lang: { type: "string" },
  mydoug: { type: "boolean" },
  vps: { type: "boolean" },
  network: { type: "string" },
  "tailscale-key": { type: "string" },
  "tailscale-tag": { type: "string" },
  hostname: { type: "string" },
  domain: { type: "string" },
  email: { type: "string" },
  "smtp-url": { type: "string" },
  "email-api-key": { type: "string" },
  "email-api-url": { type: "string" },
  "email-from": { type: "string" },
  computer: { type: "string" },
  "computer-commands": { type: "string" },
  requirements: { type: "string" },
  telemetry: { type: "string" },
  "typesafe-key": { type: "string" },
  "owner-claim": { type: "string" },
  invite: { type: "string" },
  "operator-port": { type: "string" },
  "no-start": { type: "boolean" },
  "tailscale-status": { type: "string" },
  timeout: { type: "string" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

type OptionName = keyof typeof OPTIONS;

/** `tailscale-key` → `DOUGBOT_SETUP_TAILSCALE_KEY`: the shortcut --mydoug is command-line only. */
export const envName = (option: string): `DOUGBOT_${string}` =>
  `DOUGBOT_SETUP_${option.toUpperCase().replaceAll("-", "_")}`;

/** An option's variable, `DOUGBOT_SETUP_*`, or `AGENTES_SETUP_*` as scripts written before the DougBot name set it. */
export const optionEnv = (env: Record<string, string | undefined>, option: string): string | undefined =>
  dougbotEnv(env, envName(option));

/** Flags first, then `DOUGBOT_SETUP_*` variables; every value checked the way a typed answer is. */
export function parseOptions(
  argv: string[],
  env: Record<string, string | undefined>,
): { options: Options } | { error: string } {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: false }));
  } catch (error) {
    return { error: unreadableOptions(error as Error & { code?: string }) };
  }
  const text = (name: OptionName): string | undefined => {
    const value = typeof values[name] === "string" ? (values[name] as string) : optionEnv(env, name);
    return value?.trim() || undefined;
  };
  const flag = (name: OptionName) =>
    values[name] === true || /^(1|true|yes)$/i.test(optionEnv(env, name)?.trim() ?? "");
  const words = t().options;

  const langText = text("lang");
  const lang = langText === undefined ? undefined : parseLang(langText);
  if (lang === null) return { error: words.lang };
  const asked = askedLang(argv, env);
  if (asked !== undefined && !parseLang(asked)) return { error: words.langEnv };
  // Publishing a server without asking requires the explicit shortcut on the command line.
  const vps = values.vps === true;
  const mydoug = vps || values.mydoug === true;
  const network = text("network") ?? (mydoug ? "dougbot" : undefined);
  if (mydoug && network !== "dougbot") return { error: vps ? words.vps : words.mydoug };
  if (network !== undefined && !isOneOf(network, NETWORKS)) return { error: words.network };
  const email = text("email");
  if (email !== undefined && !isOneOf(email, EMAIL_CHOICES)) return { error: words.email };
  const computer = text("computer");
  if (computer !== undefined && !isOneOf(computer, YES_NO)) return { error: words.computer };
  const commands = text("computer-commands");
  if (commands !== undefined && !isOneOf(commands, YES_NO)) return { error: words.computerCommands };
  const requirementsText = text("requirements");
  const requirements = requirementsText === undefined ? undefined : parseRequirements(requirementsText);
  if (requirements === null) return { error: words.requirements(REQUIREMENTS.join(", ")) };
  const telemetry = text("telemetry");
  if (telemetry !== undefined && !isOneOf(telemetry, ON_OFF)) return { error: words.telemetry };
  const timeoutText = text("timeout");
  const timeout = timeoutText === undefined ? DEFAULT_TIMEOUT_S : Number(timeoutText);
  if (!Number.isInteger(timeout) || timeout < 1) return { error: words.timeout };

  const checks: [OptionName, string | undefined, (value: string) => string | null][] = [
    ["tailscale-key", text("tailscale-key"), tailscaleKeyProblem],
    ["tailscale-tag", text("tailscale-tag"), tagProblem],
    ["hostname", text("hostname"), hostnameProblem],
    ["domain", text("domain"), (v) => domainProblem(normalizeDomain(v))],
    ["smtp-url", text("smtp-url"), smtpUrlProblem],
    ["email-api-url", text("email-api-url"), httpUrlProblem],
    ["email-from", text("email-from"), emailFromProblem],
    ["typesafe-key", text("typesafe-key"), jevKeyProblem],
    ["owner-claim", text("owner-claim"), ownerClaimProblem],
    ["invite", text("invite"), inviteProblem],
    ["operator-port", text("operator-port"), portProblem],
  ];
  for (const [name, value, problem] of checks) {
    const found = value === undefined ? null : problem(value);
    if (found) return { error: `--${name}: ${found}` };
  }
  const domain = text("domain");
  return {
    options: {
      ...(lang ? { lang } : {}),
      ...(mydoug ? { mydoug } : {}),
      ...(vps ? { vps } : {}),
      ...(network ? { network } : {}),
      ...optional("tailscaleKey", text("tailscale-key")),
      tailscaleTag: text("tailscale-tag") ?? DEFAULT_TAG,
      ...optional("hostname", text("hostname")),
      ...optional("domain", domain === undefined ? undefined : normalizeDomain(domain)),
      ...(email ? { email } : {}),
      ...optional("smtpUrl", text("smtp-url")),
      ...optional("emailApiKey", text("email-api-key")),
      ...optional("emailApiUrl", text("email-api-url")),
      ...optional("emailFrom", text("email-from")),
      ...(computer ? { computer } : {}),
      ...(commands ? { computerCommands: commands } : {}),
      ...(requirements ? { requirements } : {}),
      ...(telemetry ? { telemetry } : {}),
      ...optional("typesafeKey", text("typesafe-key")),
      ...optional("ownerClaim", text("owner-claim")?.toLowerCase()),
      ...optional("invite", text("invite")),
      ...optional("operatorPort", text("operator-port")),
      start: !flag("no-start"),
      ...optional("tailscaleStatus", text("tailscale-status")),
      timeout,
      dryRun: flag("dry-run"),
      json: flag("json"),
      help: flag("help"),
    },
  };
}

/** Node's and Bun's refusal of the command line, said in the run's language. */
function unreadableOptions(error: Error & { code?: string }): string {
  const words = t().options;
  if (error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    const option = /'([^']+)'/.exec(error.message)?.[1];
    if (option) return words.unknown(option);
  }
  if (error.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") return words.value(error.message);
  if (error.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") {
    return words.unexpected(error.message.split(". ")[0] ?? error.message);
  }
  return words.unreadable(error.message);
}

const optional = <K extends string>(key: K, value: string | undefined) =>
  (value === undefined ? {} : { [key]: value }) as Partial<Record<K, string>>;

function isOneOf<T extends string>(value: string, list: readonly T[]): value is T {
  return (list as readonly string[]).includes(value);
}

/** A problem said as a sentence of its own: the options' messages start lowercase, after `--flag: `. */
export const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A command's output line as the line under a wait shows it: no colors, and no mark of the DougBot look,
 * in its ASCII form too (where the font lacks the marks, they are followed by two spaces).
 */
export const outputLine = (line: string) =>
  line
    // biome-ignore lint/suspicious/noControlCharactersInRegex: a terminal's escapes are what it leaves out
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/^\s*(?:[◇◆●○▲■◒◐◓◑│]\s+|[ox?*!-] {2})?/u, "")
    .trim();

/** What a command said last: its last line with words, as `outputLine` shows it (a failure's reason). */
export const lastLine = (output: string) =>
  output
    .split(/\r\n|\r|\n/)
    .map(outputLine)
    .filter(Boolean)
    .pop() ?? "";

/** A step whose command is on a line of its own (`\n$ `), as one plain sentence: `--json` returns it that way. */
export const plainStep = (step: string) => step.replaceAll("\n$ ", " ");

/** A typed answer to a numbered list: its number, or the value itself (`2` or `domain`). */
export function resolveChoice<T extends string>(answer: string, values: readonly T[]): T | null {
  const typed = answer.trim().toLowerCase();
  const byNumber = /^\d+$/.test(typed) ? values[Number(typed) - 1] : undefined;
  return byNumber ?? (isOneOf(typed, values) ? typed : null);
}

// ── Answers ─────────────────────────────────────────────────────────────────

export function tailscaleKeyProblem(key: string): string | null {
  if (key.startsWith("tskey-api-")) return t().answers.tailscaleApiToken;
  if (!/^tskey-(auth|client)-[A-Za-z0-9-]{8,}(\?[A-Za-z0-9=&]+)?$/.test(key)) return t().answers.tailscaleKey;
  return null;
}

export const tagProblem = (tag: string) => (/^tag:[A-Za-z0-9][A-Za-z0-9-]*$/.test(tag) ? null : t().answers.tag);

export const hostnameProblem = (name: string) =>
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name) ? null : t().answers.hostname;

/** "https://Chat.Example.com/" → "chat.example.com": people paste addresses as often as names. */
export const normalizeDomain = (input: string) =>
  input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/?#].*$/, "");

export function domainProblem(domain: string): string | null {
  // An address, with or without its port: no certificate comes for one, so it says what to do instead.
  if (isIP(domain.replace(/^\[(.*)\](:\d+)?$/, "$1")) || isIP(domain.replace(/:\d+$/, ""))) {
    return t().answers.domainAddress(t().ui.reachLocal);
  }
  if (domain.endsWith(".ts.net")) return t().answers.domainTailnet;
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(domain)) {
    return t().answers.domain;
  }
  return null;
}

export function smtpUrlProblem(url: string): string | null {
  const parsed = parseUrl(url);
  return parsed && (parsed.protocol === "smtp:" || parsed.protocol === "smtps:") && parsed.hostname
    ? null
    : t().answers.smtpUrl;
}

export function httpUrlProblem(url: string): string | null {
  const parsed = parseUrl(url);
  return parsed && (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.hostname
    ? null
    : t().answers.httpUrl;
}

/** The name every email is sent under: the server's own default sender's (`SENDER_NAME` in packages/engine/src/email.ts). */
const SENDER_NAME = "DougBot";

/** A sender at `domain`, as the server's default one reads. */
export const senderAt = (domain: string) => `${SENDER_NAME} <ping@${domain}>`;

/** The sender the setup offers: at a public domain only, which a provider can verify (a ts.net name or localhost no). */
export const senderFor = (network: Network, domain: string | null) =>
  network === "domain" && domain ? senderAt(domain) : undefined;

/**
 * Written beside `EMAIL_FROM`: the domain whose default sender the setup put there, "" for one the person chose. A
 * later run with another domain moves only a default one: the domain may have left .env since (a certificate that
 * never came, a way in without a domain).
 */
export const SENDER_DOMAIN_KEY = "EMAIL_FROM_DOMAIN";

/** Every default sender the setup has written at a domain, under the names it has had. */
const defaultSenders = (domain: string) => [
  senderAt(domain),
  `agentes.chat <ping@${domain}>`,
  `agentes.chat <ola@${domain}>`,
];

/** The domain .env's sender is the default of; null where the person chose it, or there is none. */
export function senderDomain(content: string | null): string | null {
  const from = envValue(content, "EMAIL_FROM");
  // An install from before the setup noted it: the domain .env names is the one its default would be of.
  const domain = envValue(content, SENDER_DOMAIN_KEY) ?? envValue(content, "DOMAIN");
  return from && domain && defaultSenders(domain).includes(from) ? domain : null;
}

/** Whether mail from `sender` goes out under `domain`: its address is at it, or at a domain above it. */
function sendsFrom(sender: string, domain: string) {
  const host = /@([^\s<>@]+?)>?$/.exec(sender)?.[1]?.toLowerCase();
  return Boolean(host && (domain === host || domain.endsWith(`.${host}`)));
}

/**
 * What a run writes about the sender once the way in is chosen. `--email-from` is the person's choice. A default
 * sender follows a new public domain (`moved`, the sender before); one the person chose stays, and is said (`kept`)
 * where it isn't at the domain.
 */
export function senderFollows(input: {
  content: string | null;
  network: Network;
  domain: string | null;
  /** `--email-from`. */
  given?: string | undefined;
  /** The sender this run's email questions wrote, where .env had none. */
  asked?: string | undefined;
}): { entries: Record<string, string>; moved?: string; kept?: string } {
  const domain = input.network === "domain" ? input.domain : null;
  const noted = (from: string, chosen: boolean) => ({
    EMAIL_FROM: from,
    [SENDER_DOMAIN_KEY]: !chosen && domain && from === senderAt(domain) ? domain : "",
  });
  if (input.given) return { entries: noted(input.given, true) };
  if (input.asked) return { entries: noted(input.asked, false) };
  const now = envValue(input.content, "EMAIL_FROM");
  if (!now) return { entries: {} };
  const of = senderDomain(input.content);
  if (of && domain && of !== domain) return { entries: noted(senderAt(domain), false), moved: now };
  // Noted before a way in without a domain takes DOMAIN out of .env, so the next domain still finds it.
  if (of) return { entries: envValue(input.content, SENDER_DOMAIN_KEY) === of ? {} : { [SENDER_DOMAIN_KEY]: of } };
  return { entries: {}, ...(domain && !sendsFrom(now, domain) ? { kept: now } : {}) };
}

/** The sender .env had before a run, to put back when the new domain doesn't go live; null where it had none. */
export function senderBefore(content: string | null): Record<string, string> | null {
  const from = envValue(content, "EMAIL_FROM");
  return from ? { EMAIL_FROM: from, [SENDER_DOMAIN_KEY]: senderDomain(content) ?? "" } : null;
}

/** The shapes `EMAIL_FROM` takes: a bare address, or `Name <address>`. */
export const emailFromProblem = (from: string) =>
  /^(?:[^<>]+<)?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?$/.test(from) ? null : t().answers.emailFrom(senderAt("example.com"));

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

// ── .env ────────────────────────────────────────────────────────────────────

/** The top of a .env the setup creates. */
export const envHeader = () => t().envHeader(GUIDE_URL);

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

/**
 * Every `KEY=value` of a .env as Compose reads them: the last line of a key wins, as in
 * `cp .env.example .env` followed by appended values.
 */
export function envEntries(content: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const line of content.split("\n")) {
    const match = ENV_LINE.exec(line);
    if (match?.[1]) entries.set(match[1], unquoteEnvValue((match[2] ?? "").trim()));
  }
  return entries;
}

/** The value of `KEY=` (`envEntries`). Null when the line is absent, "" when it is empty. */
export function envValue(content: string | null, key: string): string | null {
  return envEntries(content ?? "").get(key) ?? null;
}

/**
 * Rewrites a key where it first appears, drops its other lines so the new value is the one Compose
 * reads, and appends the keys the file lacks. Comments and every other line stay as they are.
 */
export function upsertEnv(content: string, entries: Record<string, string>): string {
  const wanted = new Map(Object.entries(entries));
  const written = new Set<string>();
  const lines: string[] = [];
  for (const line of content.split("\n")) {
    const key = ENV_LINE.exec(line)?.[1];
    const value = key === undefined ? undefined : wanted.get(key);
    if (key === undefined || value === undefined) lines.push(line);
    else if (!written.has(key)) {
      written.add(key);
      lines.push(`${key}=${quoteEnvValue(value)}`);
    }
  }
  const missing = [...wanted].filter(([key]) => !written.has(key));
  if (missing.length > 0) {
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    for (const [key, value] of missing) lines.push(`${key}=${quoteEnvValue(value)}`);
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * A value Compose reads back unchanged: as is when it has only plain characters, else in single quotes
 * (nothing is interpolated inside them), else double quotes. A line break would start a new key.
 */
export function quoteEnvValue(value: string): string {
  const flat = value.replace(/[\r\n]/g, "");
  if (/^[\w@%+=:,./-]*$/.test(flat)) return flat;
  if (!flat.includes("'")) return `'${flat}'`;
  // ponytail: a "$" inside double quotes is left for Compose to interpolate; no value the setup writes has both quote kinds.
  return `"${flat.replace(/[\\"]/g, "\\$&")}"`;
}

export function unquoteEnvValue(raw: string): string {
  const quote = raw[0];
  if ((quote === "'" || quote === '"') && raw.length >= 2 && raw.endsWith(quote)) {
    const inner = raw.slice(1, -1);
    return quote === '"' ? inner.replace(/\\([\\"])/g, "$1") : inner;
  }
  // Unquoted, " #" starts a comment.
  return raw.replace(/\s+#.*$/, "");
}

/**
 * Takes the folder's .env out of `env`: Bun loads it into the setup's own environment as it starts, and Compose lets a
 * variable of the environment win over the same line of .env. Left there, the values from before a run undid what it
 * wrote, and choosing another way in changed nothing. The .env is what the setup writes and Compose is to read.
 */
export function forgetDotEnv(env: Record<string, string | undefined>, content: string | null): void {
  for (const key of envEntries(content ?? "").keys()) delete env[key];
}

const list = (value: string | null) =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** How a .env says people reach the instance; null for a .env that says nothing yet. */
export function networkOf(content: string | null): Network | null {
  if (envValue(content, "PUBLIC_TUNNEL") === "on") return "dougbot";
  const profiles = list(envValue(content, "COMPOSE_PROFILES"));
  if (profiles.includes("tailscale")) return "tailscale";
  if (profiles.includes("https") || envValue(content, "DOMAIN")) return "domain";
  const url = envValue(content, "PUBLIC_URL");
  return !url ? null : isLocalUrl(url) ? "local" : "proxy";
}

type Profile = "tailscale" | "https" | null;

export function tunnelOrigin(url: unknown): url is string {
  if (typeof url !== "string") return false;
  const parsed = parseUrl(url);
  return parsed?.protocol === "https:" && !parsed.port && parsed.origin === url && !domainProblem(parsed.hostname);
}

/**
 * What a run writes about the way in before anything starts: the .env lines (PUBLIC_URL only when it
 * changes) and the profile in COMPOSE_PROFILES. Tailscale's address is written once it has joined, a
 * public domain stays on localhost without Caddy until its owner exists (the first sign-up owns the
 * instance), and your own proxy's address is kept.
 */
export function wayIn(
  content: string | null,
  network: Network,
  domain: string | null,
): { entries: Record<string, string>; profile: Profile } {
  const now = envValue(content, "PUBLIC_URL");
  const local = `http://localhost:${envValue(content, "HOST_PORT") || "3000"}`;
  const entries: Record<string, string> = {};
  const managed = networkOf(content) === "dougbot";
  if (network === "dougbot") entries.PUBLIC_TUNNEL = "on";
  else if (managed) entries.PUBLIC_TUNNEL = "off";
  if (network === "domain") {
    const live = !managed && now === `https://${domain}`;
    if (domain) entries.DOMAIN = domain;
    if (!live && now !== local) entries.PUBLIC_URL = local;
    return {
      entries,
      profile: live ? "https" : null,
    };
  }
  // A DOMAIN left behind would take the next run back to the public domain.
  if (envValue(content, "DOMAIN")) entries.DOMAIN = "";
  if (network === "dougbot" && !(managed && tunnelOrigin(now))) entries.PUBLIC_URL = local;
  if (network === "local" && !isLocalUrl(now)) entries.PUBLIC_URL = local;
  if (network === "tailscale" && managed) entries.PUBLIC_URL = local;
  return { entries, profile: network === "tailscale" ? "tailscale" : null };
}

/**
 * The command that removes the containers of a way in the .env drops: `docker compose up` leaves a
 * service of a disabled profile running, so a switch to Tailscale would keep Caddy serving the public
 * domain. Null when nothing is dropped.
 */
export function stopCommand(content: string | null, profile: Profile): string[] | null {
  const enabled = list(envValue(content, "COMPOSE_PROFILES"));
  const off = (["tailscale", "https"] as const).filter((name) => name !== profile && enabled.includes(name));
  if (off.length === 0) return null;
  const service = { tailscale: "tailscale", https: "caddy" };
  return ["compose", ...off.flatMap((name) => ["--profile", name]), "rm", "-sf", ...off.map((name) => service[name])];
}

/**
 * `COMPOSE_PROFILES` with one way in: `tailscale`, `https` (Caddy) or neither. Other profiles stay. The
 * content comes back unchanged when the profiles already match.
 */
export function withNetworkProfile(content: string, profile: Profile): string {
  const current = list(envValue(content, "COMPOSE_PROFILES"));
  const next = [...current.filter((p) => p !== "tailscale" && p !== "https"), ...(profile ? [profile] : [])];
  return next.join(",") === current.join(",") ? content : upsertEnv(content, { COMPOSE_PROFILES: next.join(",") });
}

/** What the compose file needs and the .env lacks: the master secret and the database password. */
export function secretEntries(content: string | null): Record<string, string> {
  return {
    // AGENTES_SECRET is an older install's name for it (packages/config reads both): never a second one beside it.
    ...(envValue(content, "DOUGBOT_SECRET") || envValue(content, "AGENTES_SECRET")
      ? {}
      : { DOUGBOT_SECRET: randomBytes(48).toString("base64") }),
    // Hex: the compose file puts it inside the database URL.
    ...(envValue(content, "POSTGRES_PASSWORD") ? {} : { POSTGRES_PASSWORD: randomBytes(24).toString("hex") }),
  };
}

/** Where the wallet's recovery key is kept: the person's home, so it outlives the server's folder. */
export const recoveryKeyFile = (home: string) => join(home, ".config", "dougbot", "wallet-recovery-key");

/**
 * What proves this is the same server after someone deletes its folder and database and installs again, so the credits
 * its workspaces bought come back by themselves (`WALLET_RECOVERY_KEY`): the one kept in the home, else the .env's, else
 * a new one. The copy is best effort: a home that can't be written never stops the setup.
 */
export function walletRecoveryKey(home: string, current: string | null): string {
  const file = recoveryKeyFile(home);
  let kept: string | null = null;
  try {
    kept = readFileSync(file, "utf8").trim();
  } catch {}
  const key = current || (kept && kept.length >= 32 ? kept : randomBytes(32).toString("hex"));
  if (kept !== key) {
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, `${key}\n`, { mode: 0o600 });
    } catch {}
  }
  return key;
}

/** Compose's memory limits when .env names none (docker-compose.yml), in MiB. */
const COMPOSE_MEMORY = {
  DOUGBOT_MEMORY: 8192,
  POSTGRES_MEMORY: 2048,
  WHATSAPP_MEMORY: 1024,
  MEETING_BOT_MEMORY: 2048,
  SPEECH_MEMORY: 4096,
  EMBEDDINGS_MEMORY: 3072,
} as const;
/** `EMBEDDINGS_MEMORY` when unset, under the `embeddings-fast` profile, in MiB. */
const FAST_EMBEDDINGS_MEMORY = 2048;
/** The updater's and meeting-egress's limits, fixed in docker-compose.yml (256m each), in MiB. */
const FIXED_MEMORY = 512;
/** The WhatsApp gateway and the meeting bot on a machine with little room: still enough for one call or a few numbers. */
const SMALL_SIDECARS = { WHATSAPP_MEMORY: 512, MEETING_BOT_MEMORY: 1024 } as const;
/** Below this the app would be starved by sidecars that are idle most of the time: they get the small limits. */
const APP_COMFORT_MEMORY = 3072;
const APP_MIN_MEMORY = 1024;

/** A size as Compose reads it ("512m", "2g", "1gb"), in MiB; null when absent or unreadable. */
function mebibytes(value: string | null): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec((value ?? "").trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? "").toLowerCase();
  return Math.floor(unit === "g" ? n * 1024 : unit === "m" ? n : unit === "k" ? n / 1024 : n / 1024 ** 2);
}

/** Compose's PostgreSQL 18 memory tuning defaults when .env names none (docker-compose.yml). */
export const COMPOSE_POSTGRES_TUNING = {
  POSTGRES_SHARED_BUFFERS: "256MB",
  POSTGRES_EFFECTIVE_CACHE_SIZE: "768MB",
  POSTGRES_WORK_MEM: "8MB",
  POSTGRES_MAINTENANCE_WORK_MEM: "128MB",
} as const;

function resolveMemoryBudget(content: string | null, memory: number) {
  const machine = Math.floor(memory / 1024 ** 2);
  const set = (key: keyof typeof COMPOSE_MEMORY) =>
    mebibytes(envValue(content, key)) ??
    (key === "DOUGBOT_MEMORY" ? mebibytes(envValue(content, "AGENTES_MEMORY")) : null);
  const system = Math.max(512, Math.floor(machine * 0.1));
  const profiles = list(envValue(content, "COMPOSE_PROFILES"));
  const optional =
    (profiles.includes("speech") ? (set("SPEECH_MEMORY") ?? COMPOSE_MEMORY.SPEECH_MEMORY) : 0) +
    (profiles.includes("embeddings") ? (set("EMBEDDINGS_MEMORY") ?? COMPOSE_MEMORY.EMBEDDINGS_MEMORY) : 0) +
    (profiles.includes("embeddings-fast") ? (set("EMBEDDINGS_MEMORY") ?? FAST_EMBEDDINGS_MEMORY) : 0);
  const chosen: Record<keyof typeof COMPOSE_MEMORY, number> = { ...COMPOSE_MEMORY };
  chosen.POSTGRES_MEMORY = set("POSTGRES_MEMORY") ?? Math.min(2048, Math.max(512, Math.floor(machine / 8)));
  chosen.WHATSAPP_MEMORY = set("WHATSAPP_MEMORY") ?? COMPOSE_MEMORY.WHATSAPP_MEMORY;
  chosen.MEETING_BOT_MEMORY = set("MEETING_BOT_MEMORY") ?? COMPOSE_MEMORY.MEETING_BOT_MEMORY;
  const others = () =>
    FIXED_MEMORY + optional + chosen.POSTGRES_MEMORY + chosen.WHATSAPP_MEMORY + chosen.MEETING_BOT_MEMORY;
  const room = () => machine - system - others();
  // An app's limit the .env sets is what the others make room for.
  const app = set("DOUGBOT_MEMORY");
  if (room() < Math.max(APP_COMFORT_MEMORY, app ?? 0))
    for (const key of ["WHATSAPP_MEMORY", "MEETING_BOT_MEMORY"] as const)
      if (set(key) === null) chosen[key] = SMALL_SIDECARS[key];
  if (app !== null && set("POSTGRES_MEMORY") === null && room() < app)
    chosen.POSTGRES_MEMORY = Math.max(512, chosen.POSTGRES_MEMORY - (app - room()));
  chosen.DOUGBOT_MEMORY = app ?? Math.min(COMPOSE_MEMORY.DOUGBOT_MEMORY, Math.max(APP_MIN_MEMORY, room()));
  return { chosen, set };
}

/**
 * The memory limits for a machine without room for Compose's defaults. A limit only fires while the machine
 * still has memory: when the services' limits add up to more than the machine, the kernel's OOM killer picks among
 * every process, Postgres included, instead of Docker restarting the one container that went over. So the limits
 * written here add up to the machine less a tenth of it (at least 512 MiB) for the system, Docker and the proxies:
 * Postgres an eighth of the machine (512 MiB to 2 GiB), the updater's and meeting-egress's fixed 256m, the WhatsApp
 * gateway and the meeting bot (smaller where the app would get under 3 GiB), the speech and embeddings servers when
 * their profile is on, and the app what is left, 1 GiB to 8 GiB. A limit the .env sets is never replaced and counts as
 * set; only the limits that differ from Compose's defaults are written. Nothing on a machine with room for them all.
 */
export function memoryEntries(content: string | null, memory: number): Record<string, string> {
  const { chosen, set } = resolveMemoryBudget(content, memory);
  const entries: Record<string, string> = {};
  for (const key of ["DOUGBOT_MEMORY", "POSTGRES_MEMORY", "WHATSAPP_MEMORY", "MEETING_BOT_MEMORY"] as const)
    if (set(key) === null && chosen[key] !== COMPOSE_MEMORY[key]) entries[key] = `${chosen[key]}m`;
  return entries;
}

/**
 * PostgreSQL 18 OLTP memory tuning sized from the host RAM profile (or explicit `POSTGRES_MEMORY` in .env):
 * `shared_buffers` at 25% of Postgres's budget (16 MB steps, 128 MB–4096 MB), `effective_cache_size` at 75%
 * (384 MB–12288 MB), conservative per-sort `work_mem` (4 MB–16 MB) and `maintenance_work_mem` at 1/8 (64 MB–512 MB).
 * Existing keys in .env are never replaced, and keys matching Compose's defaults are omitted.
 */
export function postgresTuningEntries(content: string | null, memory: number): Record<string, string> {
  const { chosen } = resolveMemoryBudget(content, memory);
  const pgMiB = Math.max(512, chosen.POSTGRES_MEMORY);
  const sharedMb = Math.max(128, Math.min(4096, Math.floor(pgMiB / 4 / 16) * 16));
  const effectiveCacheMb = Math.max(384, Math.min(12288, Math.floor((pgMiB * 3) / 4 / 16) * 16));
  const workMb = pgMiB < 768 ? 4 : pgMiB < 2048 ? 8 : 16;
  const maintenanceMb = Math.max(64, Math.min(512, Math.floor(pgMiB / 8 / 64) * 64));
  const desired: Record<keyof typeof COMPOSE_POSTGRES_TUNING, string> = {
    POSTGRES_SHARED_BUFFERS: `${sharedMb}MB`,
    POSTGRES_EFFECTIVE_CACHE_SIZE: `${effectiveCacheMb}MB`,
    POSTGRES_WORK_MEM: `${workMb}MB`,
    POSTGRES_MAINTENANCE_WORK_MEM: `${maintenanceMb}MB`,
  };
  const entries: Record<string, string> = {};
  for (const key of Object.keys(COMPOSE_POSTGRES_TUNING) as (keyof typeof COMPOSE_POSTGRES_TUNING)[]) {
    if (!envValue(content, key) && desired[key] !== COMPOSE_POSTGRES_TUNING[key]) entries[key] = desired[key];
  }
  return entries;
}

/**
 * The .env lines for a pasted key. An OAuth client secret registers a tagged device that stays (not
 * ephemeral) and needs no approval; the tag must be one the OAuth client was created with.
 */
export function tailscaleKeyEntries(key: string, tag: string, extraArgs: string | null): Record<string, string> {
  if (!key.startsWith("tskey-client-")) return { TS_AUTHKEY: key };
  const args = (extraArgs ?? "").split(/\s+/).filter((arg) => arg && !arg.startsWith("--advertise-tags"));
  return {
    TS_AUTHKEY: key.includes("?") ? key : `${key}?ephemeral=false&preauthorized=true`,
    TS_EXTRA_ARGS: [...args, `--advertise-tags=${tag}`].join(" "),
  };
}

/** A yes/no value as the server reads it (Zod's `stringbool` words); null when absent, empty or neither. */
export function envFlag(content: string | null, key: string): boolean | null {
  const value = (envValue(content, key) ?? "").trim().toLowerCase();
  if (["true", "1", "yes", "on", "y", "enabled"].includes(value)) return true;
  if (["false", "0", "no", "off", "n", "disabled"].includes(value)) return false;
  return null;
}

/** The .env lines for signing in with a link instead of a key: no key, and no tag an OAuth secret asked for. */
export function linkEntries(content: string, extraArgs: string | null): Record<string, string> {
  const kept = (extraArgs ?? "").split(/\s+/).filter((arg) => arg && !arg.startsWith("--advertise-tags"));
  return {
    ...(envValue(content, "TS_AUTHKEY") ? { TS_AUTHKEY: "" } : {}),
    ...(extraArgs ? { TS_EXTRA_ARGS: kept.join(" ") } : {}),
  };
}

/** `tailscale up` for a sign-in by link: what the service's entrypoint passes with a key. */
export const tailscaleUpArgs = (hostname: string, extraArgs: string | null) => [
  "up",
  `--hostname=${hostname}`,
  "--accept-dns=false",
  ...(extraArgs ?? "").split(/\s+/).filter(Boolean),
];

export type TailnetLogin = { kind: "starting" } | { kind: "login"; url: string | null } | { kind: "in" };

/** Where `tailscale status --json` stands in a sign-in: the link to open while it waits for one. */
export function readTailscaleLogin(raw: string): TailnetLogin {
  let status: { BackendState?: unknown; AuthURL?: unknown };
  try {
    status = JSON.parse(raw);
  } catch {
    return { kind: "starting" };
  }
  if (status.BackendState === "Running" || status.BackendState === "NeedsMachineAuth") return { kind: "in" };
  if (status.BackendState !== "NeedsLogin") return { kind: "starting" };
  const url = typeof status.AuthURL === "string" && /^https?:\/\//.test(status.AuthURL) ? status.AuthURL : null;
  return { kind: "login", url };
}

export const isTailnetUrl = (url: string | null) => /^https:\/\/[^/]+\.ts\.net\/?$/i.test(url ?? "");

/** Whether Tailscale is already the way in: its profile on, and an address it gave. Such a server is never taken off. */
export const onTailnet = (content: string | null) =>
  networkOf(content) === "tailscale" && isTailnetUrl(envValue(content, "PUBLIC_URL"));

/**
 * A .env whose Tailscale didn't come up: the way in of before (`wayBefore`, unless it already named Tailscale) or this
 * machine alone, with no key of Tailscale's and no tag an OAuth secret asked for.
 */
export function withoutTailnet(content: string, before: Record<string, string> | null): string {
  const kept = before && !list(before.COMPOSE_PROFILES ?? null).includes("tailscale") ? before : null;
  const next = kept
    ? upsertEnv(content, kept)
    : upsertEnv(withNetworkProfile(content, null), wayIn(content, "local", null).entries);
  return upsertEnv(next, linkEntries(next, envValue(next, "TS_EXTRA_ARGS")));
}

/**
 * The server's name on the tailnet: the .env's `TS_HOSTNAME`; else, for a server an older compose file put on one,
 * that file's default it joined under (kept, so its address doesn't change); else DougBot's.
 */
export function tailnetHostname(content: string | null, legacy = false): string {
  const set = envValue(content, "TS_HOSTNAME");
  if (set) return set;
  return legacy && isTailnetUrl(envValue(content, "PUBLIC_URL")) ? LEGACY_HOSTNAME : DEFAULT_HOSTNAME;
}

/** The app's service in the compose file. */
export const APP_SERVICE = "dougbot";
/** Its name in the compose files before the DougBot name: an install that still has one keeps it. */
export const LEGACY_APP_SERVICE = "agentes";
export const appServiceOf = (compose: string | null): string =>
  compose !== null &&
  new RegExp(`^ {2}${LEGACY_APP_SERVICE}:`, "m").test(compose) &&
  !new RegExp(`^ {2}${APP_SERVICE}:`, "m").test(compose)
    ? LEGACY_APP_SERVICE
    : APP_SERVICE;

/**
 * The original project's app image (`ghcr.io/agentes-chat/agentes`, any tag or digest), never DougBot's: a folder an
 * install of that project left (`~/agentes`, which install.sh takes for one of DougBot's from before the rename) names
 * it in its compose file and its .env, and running it shows that project's screens instead of DougBot's.
 */
const UPSTREAM_APP_IMAGE = /agentes-chat\/agentes(?![\w/-])/;
export const namesUpstreamImage = (text: string | null): boolean => text !== null && UPSTREAM_APP_IMAGE.test(text);

/**
 * A folder the original project made (its compose file names that project's image): DougBot never opens its database,
 * so the setup changes nothing there (docs/adr/doug-0044-dougbot-official-repo.md, addendum of 2026-12-08).
 */
export const upstreamFolderProblem = (dir: string): Problem => ({
  check: "folder.upstream",
  error: t().app.upstreamFolderError(dir),
  fix: t().app.upstreamFolderFix,
});

/** The app's image this .env holds, if it is DougBot's: an image of the original project counts as none. */
export const appImageOf = (content: string | null): string =>
  [envValue(content, "DOUGBOT_IMAGE"), envValue(content, "AGENTES_IMAGE")].find(
    (image) => image && !namesUpstreamImage(image),
  ) ?? IMAGE;

/**
 * The original project's images of the compose file's backup and speech services, which DougBot publishes as its own
 * since its update does (docs/adr/doug-0044-dougbot-official-repo.md, addendum 2026-12-07).
 */
const UPSTREAM_SERVICE_IMAGE = /agentes-chat\/(backup|speech)(?![\w/-])/;
const namesUpstreamServiceImage = (text: string | null): boolean => text !== null && UPSTREAM_SERVICE_IMAGE.test(text);
/** DougBot's image of each of those services, under the .env name that holds it. */
export const SERVICE_IMAGES = {
  DOUGBOT_BACKUP_IMAGE: "ghcr.io/dougbotapp/backup:latest",
  DOUGBOT_SPEECH_IMAGE: "ghcr.io/dougbotapp/speech:latest",
} as const;

/**
 * The WhatsApp gateway's image, which DougBot publishes since its old instructions' hand-built one stopped receiving
 * (docs/adr/doug-0001-whatsapp-numbers.md, addendum 2026-12-07), and the name those instructions gave the hand-built one.
 */
export const WHATSAPP_GATEWAY_IMAGE = "ghcr.io/dougbotapp/whatsapp:latest";
const HAND_BUILT_WHATSAPP_IMAGE = "evolution-go:local";

/**
 * A .env that holds an image of the original project, the app's or a service's, gets DougBot's instead; so does one
 * that names the WhatsApp gateway built by hand from the old instructions.
 */
export const ownImageEntries = (content: string | null): Record<string, string> => {
  const entries: Record<string, string> = {};
  if (namesUpstreamImage(envValue(content, "DOUGBOT_IMAGE"))) entries.DOUGBOT_IMAGE = IMAGE;
  for (const [key, image] of Object.entries(SERVICE_IMAGES)) {
    if (namesUpstreamServiceImage(envValue(content, key))) entries[key] = image;
  }
  if (envValue(content, "WHATSAPP_GATEWAY_IMAGE") === HAND_BUILT_WHATSAPP_IMAGE) {
    entries.WHATSAPP_GATEWAY_IMAGE = WHATSAPP_GATEWAY_IMAGE;
  }
  return entries;
};

/** The .env names an older compose file read, each with the one the current file reads. */
const RENAMED_KEYS = ["IMAGE", "MEMORY", "BACKUP_IMAGE", "SPEECH_IMAGE"].map((key) => [
  `AGENTES_${key}`,
  `DOUGBOT_${key}`,
]);

/**
 * What an install made by an older compose file (`legacy`, `appServiceOf`) needs in .env to keep running on the
 * current one: the database's user and name it was made with, and its settings under their new names. Only what
 * isn't there yet; nothing for a new install.
 */
export function legacyEntries(content: string | null, legacy: boolean): Record<string, string> {
  if (content === null || !legacy) return {};
  const entries: Record<string, string> = {};
  if (!envValue(content, "POSTGRES_USER")) entries.POSTGRES_USER = LEGACY_APP_SERVICE;
  if (!envValue(content, "POSTGRES_DB")) entries.POSTGRES_DB = LEGACY_APP_SERVICE;
  for (const [before, now] of RENAMED_KEYS) {
    const value = envValue(content, before as string);
    // The original project's images are never carried over: they would run that project's code instead of DougBot's.
    if (value && !envValue(content, now as string) && !namesUpstreamImage(value) && !namesUpstreamServiceImage(value)) {
      entries[now as string] = value;
    }
  }
  return entries;
}

export const isLocalUrl = (url: string | null) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(url ?? "");

// ── Tailscale ───────────────────────────────────────────────────────────────

/** A tailnet setting's fix doesn't say "run the setup again": on a terminal, the setup waits for the click. */
export const PROBLEMS = {
  get magicDns(): Problem {
    const words = t().tailscale;
    return { check: "tailscale.magicdns", error: words.magicDnsError, fix: words.magicDnsFix(TS.dns) };
  },
  get https(): Problem {
    const words = t().tailscale;
    return { check: "tailscale.https", error: words.httpsError, fix: words.httpsFix(TS.dns) };
  },
  get key(): Problem {
    const words = t().tailscale;
    return { check: "tailscale.key", error: words.keyError, fix: words.keyFix(TS.keys) };
  },
  get keyMissing(): Problem {
    const words = t().tailscale;
    return { check: "tailscale.key", error: words.keyMissingError, fix: words.keyMissingFix(TS.keys) };
  },
  get approval(): Problem {
    const words = t().tailscale;
    return { check: "tailscale.approval", error: words.approvalError, fix: words.approvalFix(TS.machines) };
  },
};

export const tagProblemFor = (tag: string): Problem => ({
  check: "tailscale.tag",
  error: t().tailscale.tagError(tag),
  fix: t().tailscale.tagFix(TS.policy),
});

export type TailnetState =
  | { kind: "ready"; url: string; keyExpiry: string | null }
  | { kind: "waiting"; reason: "starting" | "approval" | "login" }
  | { kind: "problem"; problem: Problem };

/** What `tailscale status --json` says: on the tailnet with HTTPS (and the address), still on its way, or why not. */
export function readTailscaleStatus(raw: string): TailnetState {
  let status: {
    BackendState?: unknown;
    CurrentTailnet?: { MagicDNSEnabled?: unknown } | null;
    CertDomains?: unknown;
    Self?: { KeyExpiry?: unknown } | null;
  };
  try {
    status = JSON.parse(raw);
  } catch {
    return { kind: "waiting", reason: "starting" };
  }
  if (status.BackendState === "NeedsMachineAuth") return { kind: "waiting", reason: "approval" };
  if (status.BackendState === "NeedsLogin") return { kind: "waiting", reason: "login" };
  if (status.BackendState !== "Running") return { kind: "waiting", reason: "starting" };
  if (status.CurrentTailnet?.MagicDNSEnabled === false) return { kind: "problem", problem: PROBLEMS.magicDns };
  const domain = Array.isArray(status.CertDomains) ? status.CertDomains[0] : undefined;
  if (typeof domain !== "string" || !domain) return { kind: "problem", problem: PROBLEMS.https };
  const expiry = status.Self?.KeyExpiry;
  return { kind: "ready", url: `https://${domain}`, keyExpiry: typeof expiry === "string" ? expiry : null };
}

/** The latest thing the tailscale container's log says went wrong, or that it waits for approval. */
export function diagnoseTailscaleLogs(logs: string, tag: string): Problem | "approval" | null {
  for (const line of logs.split("\n").reverse()) {
    if (/invalid key|unable to validate API key|key (has )?expired/i.test(line)) return PROBLEMS.key;
    if (/tags?\b.*\b(invalid|not permitted)/i.test(line)) return tagProblemFor(tag);
    if (/machine authorization required/i.test(line)) return "approval";
    if (/ensure that HTTPS is enabled|HTTPS cert support is not enabled/i.test(line)) return PROBLEMS.https;
  }
  return null;
}

// ── Docker ──────────────────────────────────────────────────────────────────

/** `2.29.7`, `v2.29.7-desktop.1` and the like, compared by their first three numbers. */
export function versionAtLeast(version: string, min: string): boolean {
  const parse = (v: string) => /(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number) ?? null;
  const [have, need] = [parse(version), parse(min)];
  if (!have || !need) return false;
  for (let i = 0; i < 3; i++) {
    if (have[i] !== need[i]) return (have[i] ?? 0) > (need[i] ?? 0);
  }
  return true;
}

export type Platform = "linux" | "darwin" | "win32" | string;

const desktopUrl = (platform: Platform) =>
  platform === "win32"
    ? "https://docs.docker.com/desktop/setup/install/windows-install/"
    : "https://docs.docker.com/desktop/setup/install/mac-install/";

export const dockerProblems = (platform: Platform) => {
  const words = t().docker;
  const linux = platform === "linux";
  const mac = platform === "darwin";
  return {
    missing: {
      check: "docker",
      error: words.missingError,
      fix: linux ? words.missingFixLinux : words.missingFixDesktop(desktopUrl(platform)),
    },
    compose: {
      check: "docker.compose",
      error: words.composeError,
      // A Mac's Docker may be any of three: its fix says each one's way.
      fix: linux ? words.composeFixLinux : mac ? words.composeFixMac : words.composeFixWindows,
    },
    composeOld: (version: string): Problem => ({
      check: "docker.compose",
      error: words.oldError(version, MIN_COMPOSE),
      fix: linux ? words.oldFixLinux : mac ? words.composeFixMac : words.oldFixWindows,
    }),
    down: {
      check: "docker.daemon",
      error: words.downError,
      fix: linux ? words.downFixLinux : mac ? words.downFixMac : words.downFixWindows,
    },
    permission: { check: "docker.permission", error: words.permissionError, fix: words.permissionFix },
  };
};

/** Why `docker version` failed: not running, or not allowed. */
export function diagnoseDocker(output: string, platform: Platform): Problem {
  const problems = dockerProblems(platform);
  return /permission denied/i.test(output) ? problems.permission : problems.down;
}

export const domainDnsProblem = (domain: string, address: string | null = null): Problem => ({
  check: "domain.dns",
  error: t().domain.dnsError(domain),
  fix: address ? t().domain.dnsFixAt(domain, address.includes(":") ? "AAAA" : "A", address) : t().domain.dnsFix(domain),
});

// ── A domain's certificate ──────────────────────────────────────────────────

/** Why Let's Encrypt's certificate didn't come, from Caddy's log; "unknown" when it doesn't say. */
export type CertificateFailure = "dns" | "ports" | "elsewhere" | "ratelimit" | "refused" | "caa" | "unknown";

const ACME_ERRORS: Record<string, CertificateFailure> = {
  dns: "dns",
  connection: "ports",
  tls: "ports",
  unauthorized: "elsewhere",
  incorrectResponse: "elsewhere",
  rejectedIdentifier: "refused",
  caa: "caa",
};

/**
 * What stopped the certificate, read in Caddy's log (its last ACME answer; a rate limit anywhere, since nothing after
 * it is tried), or "obtained" when Caddy has it and only this server couldn't open its own address.
 */
export function certificateOutcome(logs: string, domain: string): CertificateFailure | "obtained" {
  if (logs.split("\n").some((line) => line.includes("certificate obtained successfully") && line.includes(domain))) {
    return "obtained";
  }
  if (/acme:error:rateLimited|too many (certificates|failed authorizations|requests)|HTTP 429/i.test(logs)) {
    return "ratelimit";
  }
  const types = [...logs.matchAll(/acme:error:(\w+)/g)].map((m) => m[1] ?? "");
  return ACME_ERRORS[types.pop() ?? ""] ?? "unknown";
}

/** The certificate's failure as a person reads it: the real reason, what to do, and the way out without the domain. */
export function certificateProblem(domain: string, why: CertificateFailure, address: string | null = null): Problem {
  const words = t().certificate;
  const said = words[why];
  return {
    check: why === "unknown" ? "domain.https" : `domain.${why}`,
    error: words.error(domain, said.reason),
    fix: words.fix(said.fix(words.thisAddress(address)), t().ui.reachLocal),
  };
}

/** The .env lines of a way in. */
const WAY_KEYS = ["PUBLIC_URL", "DOMAIN", "COMPOSE_PROFILES", "PUBLIC_TUNNEL"] as const;

/**
 * The way people reached this server before a run, to put back when a new one doesn't come up: the .env lines about
 * it. Null where there was none from outside (a new folder, or this machine only): nothing to lose.
 */
export function wayBefore(content: string | null): Record<string, string> | null {
  const url = envValue(content, "PUBLIC_URL");
  if (!url || isLocalUrl(url)) return null;
  return Object.fromEntries(
    WAY_KEYS.map((key) => [key, envValue(content, key) ?? (key === "PUBLIC_TUNNEL" ? "off" : "")]),
  );
}

/** A port another program already listens on, and what to do about it. */
export function portBusy(port: string, platform: Platform): Problem {
  const who = platform === "darwin" ? `lsof -nP -iTCP:${port} -sTCP:LISTEN` : `sudo ss -ltnp 'sport = :${port}'`;
  const words = t().docker;
  return port === "80" || port === "443"
    ? { check: "port", error: words.portWebError(port), fix: words.portWebFix(who) }
    : { check: "port", error: words.portError(port), fix: words.portFix(who) };
}

/** A `docker compose` failure people hit often, said with its fix; null for anything else. */
export function diagnoseCompose(output: string, platform: Platform): Problem | null {
  // A registry that refuses an image (a private one, or one this computer isn't signed in to): Compose then also says
  // the other images are missing, which isn't the cause. Docker names it on the image's line ("Image <ref> Error …
  // denied") or in the registry's address (".../v2/<name>/manifests/<tag>": denied).
  const named = /Image (\S+) Error\b[^\n]*\b(?:denied|unauthorized)\b/i.exec(output)?.[1];
  const url = /https:\/\/([^/\s"]+)\/v2\/([^\s"]+)\/manifests\/([^\s"]+)"?:\s*(?:denied|unauthorized)/i.exec(output);
  const ref = named ?? (url ? `${url[1]}/${url[2]}:${url[3]}` : undefined);
  const unnamed =
    /error from registry: (denied|unauthorized)|pull access denied|requested access to the resource is denied/i.test(
      output,
    );
  if (ref || unnamed) {
    const first = ref?.split("/")[0] ?? "";
    const registry = /[.:]/.test(first) ? first : "<registry>";
    const words = t().docker;
    return { check: "image", error: words.refusedError(ref ?? words.anImage), fix: words.refusedFix(registry) };
  }
  const busy = output.split("\n").find((line) => /port is already allocated|address already in use/i.test(line));
  if (busy !== undefined) {
    const port = /:(\d{2,5})(?!\d)/.exec(busy)?.[1] ?? "3000";
    return portBusy(port, platform);
  }
  if (/permission denied[^\n]*docker\.sock/i.test(output)) return dockerProblems(platform).permission;
  if (/Cannot connect to the Docker daemon/i.test(output)) return dockerProblems(platform).down;
  if (outOfSpace(output)) return noSpaceProblem(platform);
  return null;
}

// ── Disk ────────────────────────────────────────────────────────────────────

/**
 * What an image takes on Docker's disk once pulled, in MiB: measured on a fresh Debian 12 with Docker 29, whose
 * containerd store keeps the download beside the unpacked layers (2026-12: the app 5088, Postgres 612, the updater's
 * docker:cli 230).
 */
const IMAGE_DISK_MB: [RegExp, number][] = [
  [/(^|\/)dougbot(:|@|$)/, 5200],
  [/(^|\/)pgvector[/:]/, 650],
  [/(^|\/)docker:[^/]*cli/, 250],
];
const OTHER_IMAGE_MB = 200;
/** Left over once the images are in: the database, people's files and the logs. */
export const DISK_SPARE_MB = 1000;

/** The free space a start needs to download `missing`, the images this computer doesn't have; 0 with none missing. */
export function diskNeededMb(missing: string[]): number {
  if (missing.length === 0) return 0;
  const sizes = missing.map((ref) => IMAGE_DISK_MB.find(([name]) => name.test(ref))?.[1] ?? OTHER_IMAGE_MB);
  return sizes.reduce((sum, mb) => sum + mb, DISK_SPARE_MB);
}

/** The free MiB in `df -Pk <path>`'s answer; null when it isn't one. */
export function dfAvailableMb(output: string): number | null {
  const kb = Number(output.trim().split("\n").pop()?.trim().split(/\s+/)[3]);
  return Number.isFinite(kb) ? Math.floor(kb / 1024) : null;
}

export const outOfSpace = (output: string) => /no space left on device|\bENOSPC\b/i.test(output);

/** How to get room on Docker's disk, which on a Mac and Windows is a virtual machine's own. */
const roomFix = (platform: Platform) => (platform === "linux" ? t().disk.roomLinux : t().disk.roomDesktop);

/** MiB as gigabytes with one decimal, without the unit. */
export const gigabytes = (mb: number) => t().number((mb / 1024).toFixed(1));

export const diskProblem = (freeMb: number, needMb: number, platform: Platform): Problem => ({
  check: "disk",
  error: t().disk.lowError(gigabytes(freeMb), gigabytes(needMb)),
  fix: t().disk.lowFix(roomFix(platform)),
});

export const noSpaceProblem = (platform: Platform): Problem => ({
  check: "disk",
  error: t().disk.fullError,
  fix: t().disk.fullFix(roomFix(platform)),
});

/** The lines after "Invalid configuration" in the app's log (read without Compose's prefix): what to fix in .env. */
export function diagnoseAppLogs(logs: string, service = APP_SERVICE, platform: Platform = "linux"): Problem | null {
  if (outOfSpace(logs)) return noSpaceProblem(platform);
  // The boot guard (packages/db/src/migration-guard.ts) on a database another lineage migrated: its `other_build`, or
  // the `changed` a database of the same length gets, since the histories split on a migration of the same number.
  if (/refusing to migrate/.test(logs) && /another build|changed after it was applied/.test(logs)) {
    return { check: "database.other_build", error: t().app.otherBuildError, fix: t().app.otherBuildFix(service) };
  }
  const refused = /password authentication failed(?: for user \\?"([\w.-]+))?|\b28P01\b/.exec(logs);
  if (refused) return databasePasswordProblem(refused[1] ?? "dougbot", service);
  const at = logs.lastIndexOf("Invalid configuration");
  if (at < 0) return null;
  const issues = [...logs.slice(at).matchAll(/^\s+- (.+)$/gm)].map((m) => (m[1] ?? "").trim()).slice(0, 5);
  const words = t().app;
  return {
    check: "app.config",
    error: issues.length ? words.configErrorWith(issues.join(". ")) : words.configError,
    fix: words.configFix(service),
  };
}

/**
 * A database from an earlier install whose password isn't the one in .env (a new .env over an old volume). The old
 * .env comes first: its DOUGBOT_SECRET is also what reads the keys saved in that database. Never by erasing data.
 */
export const databasePasswordProblem = (user: string, service = APP_SERVICE): Problem => ({
  check: "database.password",
  error: t().app.passwordError,
  fix: t().app.passwordFix(user, service),
});

// ── Usage statistics ────────────────────────────────────────────────────────

/** The usage statistics question in English; the run asks it in its own language (`t().telemetry`). */
export const TELEMETRY_TEXT = en.telemetry.text;

export function telemetryOf(content: string | null): OnOff | null {
  const on = envFlag(content, "TELEMETRY");
  return on === null ? null : on ? "on" : "off";
}

/**
 * The usage statistics: the flag, else what .env says, else the person's answer, yes by default (`ask`:
 * no flag and nothing in .env, so a terminal asks). Either answer goes into .env, so a run again keeps
 * it and asks nothing.
 */
export function decideTelemetry(p: { flag?: OnOff; content: string | null; answer?: boolean }) {
  const now = telemetryOf(p.content);
  const value: OnOff = p.flag ?? now ?? (p.answer === false ? "off" : "on");
  return { ask: !p.flag && !now, value, kept: value === now, entries: value === now ? {} : { TELEMETRY: value } };
}

// ── Managed installs ────────────────────────────────────────────────────────
// A server someone else provisions over SSH, without a terminal (docs/adr/doug-0055-plug-and-play-install.md): the
// first account only through the owner link they hand over, and the operator API for their own panel on this machine.

export const ownerClaimProblem = (value: string): string | null =>
  /^[0-9a-f]{64}$/i.test(value) ? null : t().answers.ownerClaim;

export const OWNER_LINK_FILE = ".env.owner-link";

const claimHash = (token: string) => createHash("sha256").update(token).digest("hex");

export function newOwnerClaim() {
  const token = randomBytes(32).toString("base64url");
  return { hash: claimHash(token), path: `/owner#claim=${token}` };
}

export function privateOwnerLink(file: string | null, hash: string, url: string): string | null {
  const match = /\/owner#claim=([\w-]{43})$/.exec(file?.trim() ?? "");
  return match?.[1] && claimHash(match[1]) === hash ? `${url}${match[0]}` : null;
}

export const inviteProblem = (value: string): string | null =>
  /^[A-Za-z0-9_-]{8,64}$/.test(value) ? null : t().answers.invite;

export const portProblem = (value: string): string | null =>
  /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535 ? null : t().answers.port;

/**
 * What the managed flags write into .env: OWNER_CLAIM_SHA256 when it differs, and an operator token only when .env has
 * none, so a run again changes nothing and the panel's token stays the one it read.
 */
export function managedEntries(
  content: string | null,
  p: { ownerClaim?: string; operatorPort?: string; invite?: string },
) {
  return {
    ...(p.invite && envValue(content, "TELEMETRY_INVITE") !== p.invite ? { TELEMETRY_INVITE: p.invite } : {}),
    ...(p.ownerClaim && envValue(content, "OWNER_CLAIM_SHA256") !== p.ownerClaim
      ? { OWNER_CLAIM_SHA256: p.ownerClaim }
      : {}),
    ...(p.operatorPort && !envValue(content, "OPERATOR_API_TOKEN")
      ? { OPERATOR_API_TOKEN: randomBytes(48).toString("base64") }
      : {}),
  } as Record<string, string>;
}

/** The first line of the override `--operator-port` writes: a file without it is the person's own, never replaced. */
export const OVERRIDE_MARK = "# Written by the DougBot setup (--operator-port).";

/** Compose's override beside a compose file: `docker-compose.override.yml` beside `docker-compose.yml`. */
export const overrideFileOf = (composeFile: string) => composeFile.replace(/\.(ya?ml)$/, ".override.$1");

/** The operator API's listener (OPERATOR_API_PORT, 3001 by default) published on this machine's loopback only. */
export function operatorOverride(hostPort: string, containerPort: string, service = APP_SERVICE): string {
  return `${OVERRIDE_MARK}
# The operator API (OPERATOR_API_TOKEN in .env) for automation on this machine only. It reaches every workspace:
# never publish it past 127.0.0.1 nor put it behind your reverse proxy (SELF_HOSTING.md, Operator API).
services:
  ${service}:
    ports:
      - "127.0.0.1:${hostPort}:${containerPort}"
`;
}

/** The iPhone app's TestFlight link the server offers (IOS_TESTFLIGHT_URL, DougBot's when unset) and its code. */
export function testflightOf(content: string | null): { url: string; code: string } | null {
  const url = envValue(content, "IOS_TESTFLIGHT_URL") || TESTFLIGHT_URL;
  if (url === "off") return null;
  try {
    const code = new URL(url).pathname.split("/").filter(Boolean).pop();
    return code ? { url, code } : null;
  } catch {
    return null;
  }
}

/** The Android APK the server offers (ANDROID_APK_URL, DougBot's when unset); null with `off`. */
export function androidApkOf(content: string | null): string | null {
  const url = envValue(content, "ANDROID_APK_URL") || ANDROID_APK_URL;
  return url === "off" ? null : url;
}

// ── Jev ─────────────────────────────────────────────────────────────────────

/** TypeSafe's console, and its page where keys are made. */
export const TYPESAFE_CONSOLE = "https://console.typesafe.ai";
export const TYPESAFE_KEYS = `${TYPESAFE_CONSOLE}/keys`;
/** OpenRouter's pages for Jev through it (ADR 0073 §9): its keys, and its credit. */
const OPENROUTER_KEYS = "https://openrouter.ai/keys";
const OPENROUTER_CREDITS = "https://openrouter.ai/settings/credits";

/** Where a key calls Jev, as the server reads it (`jevViaOf`): an OpenRouter key (`sk-or-…`) through OpenRouter. */
const throughOpenRouter = (key: string) => key.startsWith("sk-or-");

/** A whole key is printable ASCII: a pasted curly quote or space can't go in a request, which would read as no answer. */
export const jevKeyProblem = (key: string) =>
  /^[\x21-\x7E]{8,512}$/.test(key) ? null : t().answers.jevKey(TYPESAFE_KEYS, OPENROUTER_KEYS);

/**
 * What an answer says about a key, first match first, as the server reads it (`jevStateOf` in
 * packages/engine/src/jev-key.ts). The setup is standalone, so it keeps this copy: the same fixture table in both
 * packages' tests keeps the two alike. Null: the request's own fault, which says nothing about the key.
 */
export function jevStateOf(status: number, body?: unknown, via: "typesafe" | "openrouter" = "typesafe") {
  if (status >= 200 && status < 300) return "ok" as const;
  const b = body as
    | { detail?: { error_type?: unknown; message?: unknown } | string; error?: { message?: unknown } }
    | null
    | undefined;
  const detail = b?.detail;
  const words = `${typeof detail === "string" ? detail : `${detail?.error_type ?? ""} ${detail?.message ?? ""}`} ${
    typeof b?.error?.message === "string" ? b.error.message : ""
  }`;
  if (status === 402) return "no_credit" as const;
  // A rate limit or an outage passes whatever its words say ("add credits" in a 429 is no empty account).
  if (status === 429) return "rate_limited" as const;
  if (status >= 500) return "down" as const;
  if (/credit|balance|billing|payment|funds/i.test(words)) return "no_credit" as const;
  if (via === "openrouter") {
    if (status === 403 && /key limit/i.test(words)) return "no_credit" as const;
    if (status === 403 && /flagged|moderation/i.test(words)) return null;
    if (status === 404) return "down" as const;
  }
  // 403 is TypeSafe's answer to a request without a key.
  if (status === 401 || status === 403) return "invalid" as const;
  return null;
}

export type JevCheck = "ok" | "invalid" | "no_credit" | "unchecked";

/**
 * One tiny call (about 50 tokens), as the server's check: only a real call says a key has no credit. An OpenRouter key
 * asks the same Jev through OpenRouter's Decisions route.
 */
export async function checkJevKey(key: string, fetchFn: typeof fetch = fetch): Promise<JevCheck> {
  const question = {
    type: "noul",
    instructions: "Is the state the word ok?",
    criteria: { true: "The state is the word ok.", false: "The state is something else." },
  };
  const openRouter = throughOpenRouter(key);
  try {
    const res = await fetchFn(
      openRouter ? "https://openrouter.ai/api/alpha/decisions" : "https://api.typesafe.ai/v1/systemone",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          ...(openRouter ? { "HTTP-Referer": "https://dougbot.app", "X-OpenRouter-Title": "DougBot" } : {}),
        },
        body: JSON.stringify({
          model: openRouter ? "~typesafe/jev-latest" : "jev-latest",
          state: "ok",
          questions: { ok: question },
        }),
        signal: AbortSignal.timeout(5000),
      },
    );
    const state = jevStateOf(res.status, await res.json().catch(() => null), openRouter ? "openrouter" : "typesafe");
    return state === "ok" || state === "invalid" || state === "no_credit" ? state : "unchecked";
  } catch {
    return "unchecked";
  }
}

export type JevChoice = JevCheck | "kept" | "off";

/**
 * Jev's key: `--typesafe-key` is checked with TypeSafe (never in a dry run) and goes into .env unless TypeSafe
 * refuses it, which writes nothing. Without it, or with the key .env already has, .env stays as it is: the app
 * asks the server's owner after the setup.
 */
export async function jevStep(p: {
  flag?: string;
  content: string | null;
  dryRun: boolean;
  check: (key: string) => Promise<JevCheck>;
}): Promise<
  { problem: Problem } | { value: JevChoice; entries: Record<string, string>; said?: { ok: boolean; text: string } }
> {
  const now = envValue(p.content, "TYPESAFE_API_KEY");
  if (!p.flag || p.flag === now) return { value: now ? "kept" : "off", entries: {} };
  if (p.dryRun) return { value: "unchecked", entries: {} };
  const state = await p.check(p.flag);
  // An OpenRouter key is OpenRouter's to accept, and its credit is there.
  const openRouter = throughOpenRouter(p.flag);
  const who = openRouter ? "OpenRouter" : "TypeSafe";
  const words = t().jev;
  if (state === "invalid") {
    return {
      problem: {
        check: "jev",
        error: words.refused(who),
        fix: words.refusedFix(openRouter ? OPENROUTER_KEYS : TYPESAFE_KEYS),
      },
    };
  }
  const said = {
    ok: { ok: true, text: words.ok },
    no_credit: { ok: false, text: words.noCredit(openRouter ? OPENROUTER_CREDITS : TYPESAFE_CONSOLE) },
    unchecked: { ok: false, text: words.unchecked(who) },
  }[state];
  return { value: state, entries: { TYPESAFE_API_KEY: p.flag }, said };
}

// ── The agents' computer ────────────────────────────────────────────────────

/** Beside .env: the service that runs agents here reads HOST_COMPUTER_TOKEN from it, never from its own command line. */
export const HOST_TOKEN_FILE = "host-computer-token";
/** A "4 GB" server reports a little less: the kernel keeps some memory for itself. */
const COMPUTER_MIN_MEMORY = 3.5 * 1024 ** 3;
export const COMPUTER_WAIT_S = 90;

export interface ThisMachine {
  platform: Platform;
  /** `process.arch`: on Linux on ARM the agents' browser is Chromium (ADR 0153). */
  arch: string;
  /** In bytes. */
  memory: number;
  root: boolean;
  /** Whether systemd runs it: on Linux the agents' computer is a systemd unit. */
  systemd: boolean;
  /**
   * Whether that systemd is built with BPF_FRAMEWORK (`systemctl --version`): each agent's user is kept off the
   * others' ports with it, and no agent's process starts without it.
   */
  bpf: boolean;
  /** Whether apt-get is here: the computers' installer installs the screens' and browsers' packages with it. */
  apt: boolean;
  /** Whether it's already connected to a DougBot as a computer (`connectedConfig`). */
  connected: boolean;
}

/**
 * `simple`: Linux without systemd's BPF_FRAMEWORK (Ubuntu), where agents can't each be a user of their own: offered
 * in simple mode instead, all of them as one user without sudo (`SIMPLE_USER`, ADR 0153 §5).
 */
export type ComputerOffer = { mac: boolean; simple: boolean; yes: boolean; why: string | null } | { problem: Problem };

/**
 * A setting the server refuses to start with alongside HOST_COMPUTER_TOKEN (packages/config, `loadConfig`),
 * and the value that lifts it; null when there's none.
 */
export function hostTokenConflict(content: string | null): { now: string; off: string } | null {
  if (envFlag(content, "ALLOW_SIGNUP")) return { now: "ALLOW_SIGNUP=true", off: "ALLOW_SIGNUP=false" };
  if (envValue(content, "MACHINE_PROVISIONING") === "external") {
    return { now: "MACHINE_PROVISIONING=external", off: "MACHINE_PROVISIONING=off" };
  }
  return null;
}

/**
 * Whether this machine can be its agents' computer, and the answer when nobody gives one: yes, except on
 * a Linux machine too small for agents' screens or without apt-get for their packages, which `why` says.
 * `dir` is the folder the setup runs in, where a run as root goes on.
 */
export function computerOffer(
  machine: ThisMachine,
  content: string | null,
  image: boolean,
  dir: string,
): ComputerOffer {
  const no = (error: string, fix: string): ComputerOffer => ({ problem: { check: "computer", error, fix } });
  const words = t().computer;
  if (image) return no(words.imageError, words.imageFix(GUIDE_URL));
  const conflict = hostTokenConflict(content);
  if (conflict?.off === "ALLOW_SIGNUP=false") return no(words.signupError, words.signupFix(words.later));
  if (conflict) return no(words.provisionedError, words.provisionedFix);
  const mac = machine.platform === "darwin";
  if (!mac && machine.platform !== "linux") return no(words.platformError, words.laterFix(words.later));
  // Simple mode needs root as well: it makes the user the agents share.
  if (!mac && !machine.root) {
    return no(words.rootError, words.rootFix(INSTALL_URL, quoteEnvValue(dir), words.later));
  }
  if (!mac && !machine.systemd) return no(words.systemdError, words.laterFix(words.later));
  const simple = !mac && !machine.bpf;
  if (machine.connected) {
    // Its service would be replaced, and the server it's connected to would lose this computer.
    return no(words.connectedError, words.connectedFix(words.later));
  }
  if (mac) return { mac, simple: false, yes: true, why: null };
  if (!machine.apt) return { mac, simple, yes: false, why: words.noApt };
  if (machine.memory >= COMPUTER_MIN_MEMORY) return { mac, simple, yes: true, why: null };
  const gb = t().number(String(Number((machine.memory / 1024 ** 3).toFixed(1))));
  return { mac, simple, yes: false, why: words.smallMemory(gb) };
}

/** Whether a runner's config.json is a connected computer's: it has a token (the computers' installer checks the same). */
export function connectedConfig(text: string | null): boolean {
  try {
    const token = (JSON.parse(text ?? "null") as { token?: unknown } | null)?.token;
    return typeof token === "string" && token !== "";
  } catch {
    return false;
  }
}

/** What .env says: on (a token), off (answered no: the key, empty, which the server reads as unset), or never asked. */
export function computerOf(content: string | null): OnOff | null {
  const token = envValue(content, "HOST_COMPUTER_TOKEN");
  return token === null ? null : token ? "on" : "off";
}

/**
 * Where this machine reaches DougBot: the address the compose file publishes it on (`BIND_ADDRESS`,
 * `HOST_PORT`), loopback when that's every address. Root runs the installer that answers there.
 */
export function appOnThisMachine(content: string | null): string {
  const bind = envValue(content, "BIND_ADDRESS") || "127.0.0.1";
  const host = bind === "0.0.0.0" || bind === "[::]" ? "127.0.0.1" : bind;
  return `http://${host}:${envValue(content, "HOST_PORT") || "3000"}`;
}

/**
 * Simple mode (`ComputerOffer.simple`): the user every agent works as, without sudo, its home, and the token file its
 * service reads (a copy of `HOST_TOKEN_FILE` it owns).
 */
export const SIMPLE_USER_NAME = "dougbot";
export const LEGACY_SIMPLE_USER = "agentes";

/** Keep these in sync with the computer installers and runner/names.ts. */
export const RUNNER_NAMES = {
  dougbot: { command: "dougbot-runner", dir: ".dougbot-runner", bundle: "dougbot-runner.mjs" },
  legacy: { command: "agentes-runner", dir: ".agentes-runner", bundle: "agentes-runner.mjs" },
} as const;
export type RunnerNames = (typeof RUNNER_NAMES)[keyof typeof RUNNER_NAMES];
// A folder, launcher or config alone may belong to agentes.chat. Old DougBot bundles contain the service description.
function runnerFile(file: string): string | null {
  try {
    const stat = lstatSync(file);
    return stat.isFile() && stat.size <= 64 * 1024 * 1024 ? readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

export function runnerNamesIn(
  home: string,
  exists: (file: string) => boolean = existsSync,
  read = runnerFile,
): RunnerNames {
  const current = join(home, RUNNER_NAMES.dougbot.dir);
  const old = join(home, RUNNER_NAMES.legacy.dir);
  return !exists(join(current, RUNNER_NAMES.dougbot.bundle)) &&
    !exists(join(current, "config.json")) &&
    read(join(old, RUNNER_NAMES.legacy.bundle))?.includes("DougBot runner")
    ? RUNNER_NAMES.legacy
    : RUNNER_NAMES.dougbot;
}

// Never give a new server's token to a user chosen by a file in that user's own home.
export function simpleUserOn(exists: (file: string) => boolean = existsSync, read = runnerFile) {
  const old = `/home/${LEGACY_SIMPLE_USER}`;
  if (
    exists(`/home/${SIMPLE_USER_NAME}/${RUNNER_NAMES.dougbot.dir}/${RUNNER_NAMES.dougbot.bundle}`) ||
    (!exists(join(old, RUNNER_NAMES.dougbot.dir, RUNNER_NAMES.dougbot.bundle)) &&
      runnerNamesIn(old, exists, read) !== RUNNER_NAMES.legacy)
  )
    return SIMPLE_USER_NAME;
  const token = envValue(read(".env"), "HOST_COMPUTER_TOKEN");
  return token && token === read(join(old, HOST_TOKEN_FILE))?.trim() ? LEGACY_SIMPLE_USER : SIMPLE_USER_NAME;
}

export const SIMPLE_USER = simpleUserOn();
export const SIMPLE_HOME = `/home/${SIMPLE_USER}`;
export const SIMPLE_RUNNER_NAMES = runnerNamesIn(SIMPLE_HOME);
export const SIMPLE_RUNNER_HOME = `${SIMPLE_HOME}/${SIMPLE_RUNNER_NAMES.dir}`;
export const SIMPLE_TOKEN_FILE = `${SIMPLE_HOME}/${HOST_TOKEN_FILE}`;

/** What the question about simple mode says: why not each agent its own user, and what sharing one means. */
export const simpleModeWhy = () => t().computer.simpleWhy(SIMPLE_USER);

export interface ComputerInstall {
  /** Where this machine reaches DougBot. */
  server: string;
  script: string;
  args: string[];
  /** Simple mode: run as this user, not root. */
  user?: string;
}

/**
 * The server's own installer for computers, run on this machine once DougBot answers, from where
 * this machine reaches it (`appOnThisMachine`): it may not reach the address people use (a tailnet name
 * served from a container). On Linux each agent gets a user and a screen; on a Mac agents work as the person.
 */
export function computerInstall(p: {
  mac: boolean;
  simple?: boolean;
  server: string;
  tokenFile: string;
  commands: boolean;
}): ComputerInstall {
  return {
    server: p.server,
    script: `${p.server}/api/machines/install.sh`,
    args: [
      ...(p.mac || p.simple ? [] : ["--system", "--desktop"]),
      "--server",
      p.server,
      "--host-token-file",
      p.simple ? SIMPLE_TOKEN_FILE : p.tokenFile,
      ...(p.commands ? [] : ["--no-exec"]),
    ],
    ...(p.simple ? { user: SIMPLE_USER } : {}),
  };
}

export const computerCommand = (install: ComputerInstall) =>
  `curl -fsSL ${install.script} | ${install.user ? `runuser -u ${install.user} -- ` : ""}sh -s -- ${install.args.map(quoteEnvValue).join(" ")}`;

// ── What the agents need on this machine ───────────────────────────────────

/** What the requirements step can install (the computers' installer's `--requirements`, ADR 0153 §6). */
export const REQUIREMENTS = ["browser", "desktop", "claude", "codex", "opencode", "antigravity", "box"] as const;
export type Requirement = (typeof REQUIREMENTS)[number];

/** `--requirements`: `all`, `none`, or a comma-separated list; null when it isn't one of those. */
export function parseRequirements(text: string): Requirement[] | null {
  const value = text.trim().toLowerCase();
  if (value === "all") return [...REQUIREMENTS];
  if (value === "none") return [];
  const list = value.split(",").map((v) => v.trim());
  if (!list.every((v) => isOneOf(v, REQUIREMENTS))) return null;
  return REQUIREMENTS.filter((r) => list.includes(r));
}

export interface RequirementCheck {
  id: Requirement;
  /** What people call it. */
  label: string;
  present: boolean;
  /** System mode's own installer brings it (`--system --desktop`): not asked. */
  withComputer: boolean;
}

/**
 * What the agents need on this Linux machine and whether it's there, where the runner looks for each: the browser
 * (Google Chrome, or Chromium on ARM), the packages for their screens, the coding CLIs on an agent's PATH
 * (/usr/local/bin or /usr/bin; root's own home is none), and, in simple mode only (system mode keeps each agent as a user of its own), the
 * three tools the runner's box is made of: its coding CLIs then work with full access inside it, safely. On a Mac,
 * the coding CLIs alone, where the runner finds them there (`home`'s ~/.local/bin, where the installer puts
 * them, or Homebrew's): the agents run as the person, with their browser.
 */
export function checkRequirements(m: {
  mac: boolean;
  simple: boolean;
  arch: string;
  exists: (path: string) => boolean;
  home?: string;
  /** AppArmor refuses the box's pasta a user namespace (`pastaRefused`, box.ts): its tools alone make no box. */
  refused?: boolean;
}): RequirementCheck[] {
  const any = (paths: string[]) => paths.some(m.exists);
  const words = t().requirements;
  if (m.mac) {
    const at = (name: string) => [
      ...(m.home ? [`${m.home}/.local/bin/${name}`] : []),
      `/opt/homebrew/bin/${name}`,
      `/usr/local/bin/${name}`,
    ];
    return [
      {
        id: "claude",
        label: words.claude,
        present: any(at("claude")),
        withComputer: false,
      },
      {
        id: "codex",
        label: words.codex,
        present: any(at("codex")),
        withComputer: false,
      },
      {
        id: "opencode",
        label: words.opencode,
        present: any(at("opencode")),
        withComputer: false,
      },
      {
        id: "antigravity",
        label: words.antigravity,
        present: any(at("agy")),
        withComputer: false,
      },
    ];
  }
  const arm = m.arch === "arm64";
  return [
    {
      id: "browser",
      label: arm ? words.chromium : words.chrome,
      present: any(["/opt/google/chrome/chrome", ...(arm ? ["/usr/bin/chromium", "/snap/bin/chromium"] : [])]),
      withComputer: !m.simple,
    },
    {
      id: "desktop",
      label: words.desktop,
      present: any(["/usr/bin/Xtigervnc"]) && any(["/usr/bin/xfce4-session"]),
      withComputer: !m.simple,
    },
    {
      id: "claude",
      label: words.claude,
      present: any(["/usr/local/bin/claude", "/usr/bin/claude"]),
      withComputer: false,
    },
    {
      id: "codex",
      label: words.codex,
      present: any(["/usr/local/bin/codex", "/usr/bin/codex"]),
      withComputer: false,
    },
    {
      id: "opencode",
      label: words.opencode,
      present: any(["/usr/local/bin/opencode", "/usr/bin/opencode"]),
      withComputer: false,
    },
    {
      id: "antigravity",
      label: words.antigravity,
      present: any(["/usr/local/bin/agy", "/usr/bin/agy"]),
      withComputer: false,
    },
    ...(m.simple
      ? [
          {
            id: "box" as const,
            label: words.box,
            present:
              !m.refused &&
              any(["/usr/bin/bwrap", "/bin/bwrap"]) &&
              any(["/usr/bin/pasta", "/bin/pasta"]) &&
              any(["/usr/sbin/nft", "/usr/bin/nft", "/sbin/nft"]),
            withComputer: false,
          },
        ]
      : []),
  ];
}

/** What of the requirements asked for is really here, looked at again after installing (`checkRequirements`). */
export function requirementsOutcome(asked: Requirement[], after: RequirementCheck[]) {
  const missing = after.filter((c) => asked.includes(c.id) && !c.present);
  return { installed: asked.filter((id) => !missing.some((c) => c.id === id)), missing };
}

/** A requirement's short name: its label up to the parenthesis. */
export const shortName = (check: RequirementCheck) => check.label.split(" (")[0] as string;

export function requirementsMissingText(missing: RequirementCheck[], apt: boolean): string {
  const words = t().requirements;
  const names = missing.map(shortName).join(", ");
  const many = missing.length > 1;
  if (apt) return many ? words.missingAptMany(names) : words.missingApt(names);
  const text = many ? words.missingNoAptMany(names) : words.missingNoApt(names);
  return missing.some((c) => c.id === "box") ? `${text} ${words.noBox}` : text;
}

/**
 * The requirements a line may name as here or as installed: never the box, which only its own check can say anything
 * of (`settleBox`, box.ts).
 */
export const announced = <T extends Requirement | RequirementCheck>(list: T[]): T[] =>
  list.filter((r) => (typeof r === "string" ? r : r.id) !== "box");

/** The requirements to ask about: missing and not brought by the computer's own installer. */
export const askableRequirements = (checks: RequirementCheck[]) => checks.filter((c) => !c.present && !c.withComputer);

/** The computers' installer run for the requirements chosen, as root. */
export const requirementsCommand = (install: ComputerInstall, list: Requirement[]) =>
  `curl -fsSL ${install.script} | sh -s -- --requirements ${list.join(",")}`;

/** What the run does about the agents' computer (a dry run takes the answers' defaults). */
export type ComputerPlan =
  | {
      state: "on";
      mac: boolean;
      /** Simple mode: every agent as `SIMPLE_USER` (`ComputerOffer.simple`). */
      simple: boolean;
      commands: boolean;
      install: ComputerInstall;
      /** On before this run, and nothing asked to change it: set up again only when it needs to be. */
      kept: boolean;
    }
  /** `wasOn`: this run turns it off. */
  | { state: "off"; wasOn: boolean }
  | { state: "skipped"; why: string };

export type ComputerDecision =
  | { ask: "computer" | "commands"; yes: boolean }
  | { plan: ComputerPlan; entries: Record<string, string> }
  | { problem: Problem };

/**
 * The agents' computer, from the flags, what .env says, what's installed and the person's answers so far:
 * the next question to ask with its default, or the plan and what .env gets. .env remembers the answer,
 * a token for yes and the key left empty for no, so a run again asks nothing; whether agents run
 * commands is read back from the installed service.
 */
export function decideComputer(p: {
  offer: ComputerOffer;
  content: string | null;
  computer?: "yes" | "no";
  commands?: "yes" | "no";
  /** Commands in the service installed here (`installedCommands`); null when there's none. */
  installed: boolean | null;
  answers: { on?: boolean; commands?: boolean };
  server: string;
  tokenFile: string;
}): ComputerDecision {
  const now = computerOf(p.content);
  const off = (): ComputerDecision => ({
    plan: { state: "off", wasOn: now === "on" },
    entries: now === "off" ? {} : { HOST_COMPUTER_TOKEN: "" },
  });
  if ("problem" in p.offer) {
    if (p.computer === "yes") return { problem: p.offer.problem };
    if (p.computer === "no" || now === "off") return off();
    const conflict = hostTokenConflict(p.content);
    if (now === "on" && conflict) {
      return {
        problem: {
          check: "computer",
          error: t().computer.conflictError(conflict.now),
          fix: t().computer.conflictFix(conflict.off),
        },
      };
    }
    return { plan: { state: "skipped", why: `${p.offer.problem.error} ${p.offer.problem.fix}` }, entries: {} };
  }
  const on = p.computer ? p.computer === "yes" : now ? now === "on" : p.answers.on;
  if (on === undefined) return { ask: "computer", yes: p.offer.yes };
  if (!on) return off();
  const { mac, simple } = p.offer;
  // Commands start on everywhere (product decision). On a Mac agents work as the person, so the question is still
  // asked there, with yes as its answer by default.
  const unsaid = mac ? (now === "on" ? true : p.answers.commands) : true;
  const commands = p.commands ? p.commands === "yes" : (p.installed ?? unsaid);
  if (commands === undefined) return { ask: "commands", yes: true };
  return {
    plan: {
      state: "on",
      mac,
      simple,
      commands,
      install: computerInstall({ mac, simple, server: p.server, tokenFile: p.tokenFile, commands }),
      kept: now === "on" && !p.computer && !p.commands,
    },
    entries: now === "on" ? {} : { HOST_COMPUTER_TOKEN: randomBytes(48).toString("base64") },
  };
}

/**
 * The service that runs agents here: its unit or launchd plist, and its runner, as the computers' installer puts them,
 * under DougBot's names (docs/adr/doug-0211-runner-names.md) or the earlier ones a computer set up before keeps until
 * its service is installed again (`hostRunnerNames`).
 */
export const HOST_SERVICE: string = RUNNER_NAMES.dougbot.command;
export const HOST_LAUNCHD_LABEL = "app.dougbot.runner";
/** The launchd label before DougBot's names, also the agentes.chat runner's. */
export const LEGACY_HOST_LAUNCHD_LABEL = "chat.agentes.runner";
/** The root runner's home on Linux: a computer connected in system mode has its token in its config.json. */
export const SYSTEM_RUNNER_HOME = "/var/lib/dougbot-runner";
/** The same before DougBot's names: a computer set up in system mode then keeps its folders. */
export const LEGACY_SYSTEM_RUNNER_HOME = "/var/lib/agentes-runner";
const SYSTEM_DIRS = { dougbot: "/opt/dougbot-runner", legacy: "/opt/agentes-runner" };

/**
 * Which names this server's computer has on a Mac or in system mode: the earlier ones only while its service is
 * still the one installed before DougBot's, with this server's token file (never another runner's under those names).
 */
export function hostRunnerNames(
  mac: boolean,
  home: string,
  tokenFile: string,
  read: (path: string) => string | null,
): RunnerNames {
  const service = (names: RunnerNames) =>
    mac
      ? join(
          home,
          "Library",
          "LaunchAgents",
          `${names === RUNNER_NAMES.dougbot ? HOST_LAUNCHD_LABEL : LEGACY_HOST_LAUNCHD_LABEL}.plist`,
        )
      : `/etc/systemd/system/${names.command}.service`;
  if (read(service(RUNNER_NAMES.dougbot)) !== null) return RUNNER_NAMES.dougbot;
  return read(service(RUNNER_NAMES.legacy))?.includes(tokenFile) ? RUNNER_NAMES.legacy : RUNNER_NAMES.dougbot;
}

/** The runner's home on a Mac for the person running the setup, as the computers' installer picks it. */
export const macRunnerHome = (home: string, names: RunnerNames, env = dougbotEnv(process.env, "DOUGBOT_RUNNER_HOME")) =>
  env || join(home, names.dir);

export function computerFiles(
  mac: boolean,
  home: string,
  simple = false,
  names: RunnerNames = simple ? SIMPLE_RUNNER_NAMES : RUNNER_NAMES.dougbot,
  exists: (path: string) => boolean = existsSync,
) {
  const unit: string = names.command;
  if (simple) {
    const runner = `${SIMPLE_HOME}/${names.dir}`;
    return {
      unit,
      service: `${SIMPLE_HOME}/.config/systemd/user/${unit}.service`,
      bundle: `${runner}/${names.bundle}`,
      command: `${runner}/bin/${unit}`,
      log: null,
    };
  }
  if (mac) {
    const runnerHome = macRunnerHome(home, names);
    return {
      unit: names.command as string,
      service: join(
        home,
        "Library",
        "LaunchAgents",
        `${names === RUNNER_NAMES.legacy ? LEGACY_HOST_LAUNCHD_LABEL : HOST_LAUNCHD_LABEL}.plist`,
      ),
      bundle: join(runnerHome, names.bundle),
      command: join(runnerHome, "bin", names.command),
      log: hostLogFile(runnerHome),
    };
  }
  // A computer set up before DougBot's names keeps its folder, its file taking DougBot's name with its service.
  const dir = exists(SYSTEM_DIRS.dougbot) || !exists(SYSTEM_DIRS.legacy) ? SYSTEM_DIRS.dougbot : SYSTEM_DIRS.legacy;
  return {
    unit: names.command as string,
    service: `/etc/systemd/system/${names.command}.service`,
    bundle: `${dir}/${names.bundle}`,
    command: `/usr/local/bin/${names.command}`,
    log: null,
  };
}

export const hostLogFile = (runnerHome: string) => join(runnerHome, "runner.log");

/**
 * What takes this server's computer's service away once `--computer no` turned it off. Simple mode's is the shared
 * user's own unit, removed as that user and without `--host`, which on Linux means system mode's root unit.
 */
export function removeComputerCommand(p: { mac: boolean; simple: boolean; root: boolean; command: string }) {
  if (p.mac) return `${p.command} service uninstall --host`;
  const sudo = p.root ? "" : "sudo ";
  if (!p.simple) return `${sudo}${p.command} service uninstall --host`;
  return `${sudo}runuser -u ${SIMPLE_USER} -- env HOME=${SIMPLE_HOME} XDG_RUNTIME_DIR=/run/user/$(id -u ${SIMPLE_USER}) ${p.command} service uninstall`;
}

/** Whether the service installed here lets agents run commands; null when it isn't this server's computer's. */
export function installedCommands(service: string | null): boolean | null {
  // The unit's ExecStart, or the plist's ProgramArguments.
  const args =
    /^ExecStart=(.*)$/m.exec(service ?? "")?.[1] ??
    /<key>ProgramArguments<\/key>([\s\S]*?)<\/array>/.exec(service ?? "")?.[1];
  if (!args || !/(^|[\s>"])host(?=[\s<"]|$)/.test(args)) return null;
  return !args.includes("--no-exec");
}

/**
 * Whether a computer kept on from an earlier run is fine as it is: running, answering the server, with the
 * runner the server serves. Setting it up again restarts it, which interrupts its agents.
 */
export const computerUpToDate = (p: {
  kept: boolean;
  running: boolean;
  state: HostState | null;
  /** The runner installed here, and the one the server serves now. */
  installed: string | null;
  served: string | null;
}) => p.kept && p.running && p.state === "on" && p.installed !== null && p.installed === p.served;

export type HostState = "on" | "off" | "refused" | "unreachable" | "no_token";

/** The lines `agentes-runner host` logs when its state changes (`host.ts`), after their time stamp. */
const HOST_LINES: [HostState, RegExp][] = [
  ["on", /^\S+ serving \d+ organizations?$/],
  ["off", /^\S+ the server has this computer turned off\b/],
  ["refused", /^\S+ the server refused this computer's token\b/],
  ["unreachable", /^\S+ can't reach .*; trying again$/],
  ["no_token", /^\S+ no HOST_COMPUTER_TOKEN to show the server\b/],
];

/** The state the agents' computer last logged; null before its first sync with the server. */
export function hostState(log: string): HostState | null {
  let state: HostState | null = null;
  for (const line of log.split("\n")) {
    const found = HOST_LINES.find(([, pattern]) => pattern.test(line.trim()));
    if (found) state = found[0];
  }
  return state;
}

export const COMPUTER_PROBLEMS = {
  get off(): Problem {
    return { check: "computer.off", error: t().computer.offError, fix: t().computer.offFix };
  },
  get refused(): Problem {
    return { check: "computer.token", error: t().computer.tokenRefusedError, fix: t().computer.tokenRefusedFix };
  },
  get no_token(): Problem {
    return { check: "computer.token", error: t().computer.noTokenError, fix: t().computer.tokenRefusedFix };
  },
};

// ── An SSH tunnel ───────────────────────────────────────────────────────────

/** Where an SSH tunnel to this server logs in: a user, the domain or this server's address, and the SSH port. */
export interface SshTarget {
  user: string;
  host: string | null;
  /** Null for 22, or when unknown. */
  port: string | null;
}

/** RFC 1918, Tailscale's 100.64.0.0/10, and IPv6 unique local and link-local addresses. */
const PRIVATE_ADDRESS =
  /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i;

/** An address the rest of the internet can reach: not this machine's own, a private network's or a tailnet's. */
export const isPublicAddress = (address: string) => {
  const family = isIP(address);
  // IPv6's public addresses are 2000::/3; the rest (local, unique local, the old site local) reach nobody outside.
  if (family === 6) return /^[23][0-9a-f]{3}:/i.test(address);
  return family === 4 && !PRIVATE_ADDRESS.test(address) && !/^(0\.|127\.|169\.254\.)/.test(address);
};

/**
 * This server's public address as the machine itself shows it, where nothing outside could be asked: the one the SSH
 * session came in on, else a public one on an interface. Null behind NAT, where neither knows it.
 */
export function localPublicAddress(
  env: Record<string, string | undefined>,
  interfaces: Record<string, { address: string; family: string | number; internal: boolean }[] | undefined>,
): string | null {
  const ssh = env.SSH_CONNECTION?.trim().split(/\s+/)[2];
  if (ssh && isPublicAddress(ssh)) return ssh;
  const reachable = Object.values(interfaces)
    .flatMap((list) => list ?? [])
    .filter((i) => !i.internal && isPublicAddress(i.address));
  // IPv4 first: the record most providers ask for.
  return (reachable.find((i) => isIP(i.address) === 4) ?? reachable[0])?.address ?? null;
}

/**
 * The tunnel's login, from the setup's environment. The user: the person behind sudo, else this user; a
 * placeholder when neither is set (inside the image, where Docker sets neither), never a guess like root, which
 * cloud images refuse. The address and port the SSH session running the setup came in on (SSH_CONNECTION is
 * "client port server port"; sudo drops it): no address behind NAT, where a public client reached a private
 * address it never typed.
 */
export function sshTarget(env: Record<string, string | undefined>): SshTarget {
  const [client, , server, port] = env.SSH_CONNECTION?.trim().split(/\s+/) ?? [];
  const natted = !!server && PRIVATE_ADDRESS.test(server) && !PRIVATE_ADDRESS.test(client ?? "");
  return {
    user: env.SUDO_USER || env.USER || env.LOGNAME || t().ssh.user,
    host: client && server && !natted ? server : null,
    port: port && port !== "22" ? port : null,
  };
}

/**
 * The tunnel from the person's computer to the app on this server's localhost. The same port on both ends:
 * the browser's address has to be PUBLIC_URL, http://localhost:<port>, the only origin the app accepts.
 */
export const sshTunnel = (port: string, to: SshTarget) =>
  `ssh ${to.port ? `-p ${to.port} ` : ""}-L ${port}:localhost:${port} ${to.user}@${to.host ?? t().ssh.server}`;

/**
 * Whether a public domain starts privately first (`privateStart`): only while PUBLIC_URL isn't the domain yet and
 * nothing but a tunnel keeps a stranger from making the first account. With an owner link (OWNER_CLAIM_SHA256, from
 * `--owner-claim`) the server already refuses every other sign-up, and the link itself is on the domain, so the
 * domain goes live at once: waiting for an account through a tunnel would wait for one the link can't make.
 */
export const startsPrivately = (envContent: string | null, domain: string) =>
  envValue(envContent, "PUBLIC_URL") !== `https://${domain}` && !envValue(envContent, "OWNER_CLAIM_SHA256");

/**
 * A public domain's first start: private (PUBLIC_URL http://localhost:<port>) until the owner's account
 * exists, created through an SSH tunnel to the domain so nobody else can claim the instance; then the domain
 * goes live. The tunnel's command is a line of its own (`$ `), to copy whole.
 */
export function privateStart(p: { domain: string; port: string; ssh: SshTarget }) {
  return {
    steps: [t().next.tunnel(sshTunnel(p.port, { ...p.ssh, host: p.domain })), t().next.tunnelAccount(p.port, p.domain)],
  };
}

// ── The end ─────────────────────────────────────────────────────────────────

/**
 * The link the DougBot phone and desktop apps open on this server (the phone from the QR code). The web
 * app's "Abrir no celular" adds `&token=` for a one-time sign-in. SELF_HOSTING.md, "Your phone".
 * `dougbot://` is the scheme both apps register first; an app that predates it still takes the old one.
 */
export const appLink = (origin: string) => `dougbot://connect?${new URLSearchParams({ server: origin })}`;

/** The phone app opens https servers only (a phone also reaches only its own localhost). */
export const hasAppLink = (url: string) => url.startsWith("https://");

/** What the end shows and what `--json` returns, with the agents' computer's failure, if it failed. */
export function theEnd(p: {
  network: Network;
  url: string;
  app: { health: Record<string, unknown>; firstRun: boolean; dougTeam?: string | undefined } | null;
  keyExpiry: string | null;
  choices: { computer: ComputerPlan["state"]; telemetry: OnOff; jev: JevChoice } | null;
  first?: string[];
  failed: Problem | null;
  ssh: SshTarget;
  /** The iPhone app's TestFlight link and code (`testflightOf`); null: none to offer. */
  testflight?: { url: string; code: string } | null;
  /** The Android app's APK (`androidApkOf`); null: none to offer. */
  androidApk?: string | null;
  claimed?: boolean;
  ownerLinkFile?: string | null;
  /** What became of the agents' computer's box (`boxSaid`, box.ts): when it is off, why and what to type. */
  box?: { last: string | null; result: object } | null;
}) {
  const link = hasAppLink(p.url) ? appLink(p.url) : null;
  const testflight = p.testflight ?? null;
  const steps = [
    ...(p.first ?? []),
    ...nextSteps({
      network: p.network,
      url: p.url,
      firstRun: p.app?.firstRun ?? null,
      keyExpiry: p.keyExpiry,
      ssh: p.ssh,
      testflight,
      androidApk: p.androidApk ?? null,
      claimed: p.claimed ?? false,
      ownerLinkFile: p.ownerLinkFile,
    }),
    ...(p.box?.last ? [p.box.last] : []),
  ];
  return {
    link,
    steps,
    result: {
      // DougBot is up either way, so its address and links still follow a failure of its computer.
      ok: p.failed === null,
      ...p.failed,
      network: p.network,
      url: p.url,
      health: p.app?.health ?? null,
      ...(p.app?.dougTeam ? { dougTeam: p.app.dougTeam } : {}),
      ownerExists: p.app ? !p.app.firstRun : null,
      ...(p.ownerLinkFile ? { ownerLinkFile: p.ownerLinkFile } : {}),
      appLink: link,
      phoneLink: link,
      desktopDownload: DOWNLOAD_URL,
      testflight,
      androidApk: p.androidApk ?? null,
      ...p.choices,
      ...(p.box ? { box: p.box.result } : {}),
      nextSteps: steps,
    },
  };
}

/**
 * What the end says of the Doug team, by where the server says its texts stand (`house`) and why they aren't there
 * (`cause`): here, on their way with the first account, or not opened and what to check. Null: a server never given the
 * team.
 */
export function dougTeamEnd(house: string | undefined, cause: string | undefined) {
  const words = t().dougTeam;
  if (!cause) return house === "ready" ? { tone: "ok" as const, text: words.ready } : null;
  // The relay answers, and hands the key for a workspace: the first account makes one.
  if (cause === "no_workspace") return { tone: "ok" as const, text: words.withAccount };
  if (cause === "relay_off") return { tone: "warn" as const, text: words.off };
  if (cause === "relay_refused" || cause === "unreadable") return { tone: "warn" as const, text: words.refused };
  return { tone: "warn" as const, text: words.unreachable };
}

/** A QR code in half blocks, light modules drawn: on a terminal it needs light on dark (cli.ts sets the colors). */
export const qrCode = (text: string) => renderUnicodeCompact(text, { border: 2 });

export interface PlanInput {
  /** What's wrong with Docker, and its fix. Null when it's fine (the run says so above the plan) or not checked. */
  docker: string | null;
  /** What a run without --dry-run asks, when nothing else answers it. */
  questions: string[];
  envExists: boolean;
  newSecrets: string[];
  network: Network;
  /** PUBLIC_URL in .env now, and what the run writes before starting (null: unchanged). */
  publicUrl: { now: string | null; next: string | null };
  /** stopCommand's: the containers of the way in the run drops. */
  stop: string[] | null;
  hostname: string;
  /** Where the Tailscale key comes from. */
  tailscale: "given" | "env" | "joined" | "ask" | "missing";
  domain: string | null;
  email: EmailChoice | "set";
  computer: ComputerPlan;
  /** What the agents need here: what's there already, and what the run installs (`--requirements`). */
  requirements: { present: string[]; install: Requirement[] };
  /** The usage statistics' answer, and whether .env already had it. */
  telemetry: { value: OnOff; kept: boolean };
  /** Jev's key: `--typesafe-key` to check, kept from .env, or none. */
  jev: JevChoice;
  compose: string | null;
  start: boolean;
  image: boolean;
}

function computerStep(c: ComputerPlan): string {
  const words = t().plan;
  if (c.state === "off" && c.wasOn) return words.computerStops(HOST_TOKEN_FILE);
  if (c.state === "off") return words.computerOff;
  if (c.state === "skipped") return words.computerSkipped(c.why);
  const who = c.mac
    ? c.commands
      ? words.computerMac
      : words.computerMacNoCommands
    : c.simple
      ? c.commands
        ? words.computerSimple(SIMPLE_USER)
        : words.computerSimpleNoCommands(SIMPLE_USER)
      : words.computerSystem;
  return words.computerOn(who, HOST_TOKEN_FILE);
}

function telemetryStep(kept: boolean, value: OnOff): string {
  if (kept) return t().plan.telemetryKept(value);
  return value === "on" ? t().plan.telemetryOn : t().plan.telemetryOff;
}

/** What the setup is about to do, step by step: the --dry-run output and the live run say the same. */
export function planSteps(p: PlanInput): string[] {
  const words = t().plan;
  const steps: string[] = [];
  if (p.image) steps.push(words.image);
  else if (p.docker) steps.push(p.docker);
  if (p.questions.length) steps.push(words.asks(p.questions.join(", ")));
  steps.push(
    p.envExists
      ? p.newSecrets.length
        ? words.envKeepAdd(p.newSecrets.join(", "))
        : words.envKeep
      : words.envCreate(p.newSecrets.join(words.and)),
  );
  if (p.network === "dougbot") {
    steps.push(words.publicTunnel);
  } else if (p.network === "tailscale") {
    steps.push(words.tailscale(p.hostname));
    steps.push(
      {
        given: words.tailscaleGiven,
        env: words.tailscaleEnv,
        joined: words.tailscaleJoined,
        ask: words.tailscaleAsk,
        missing: words.tailscaleMissing,
      }[p.tailscale],
    );
  } else if (p.network === "domain") {
    steps.push(words.publicDomain(p.domain ?? words.asked));
  } else if (p.network === "proxy") {
    steps.push(words.proxy(String(p.publicUrl.now)));
  } else {
    steps.push(words.local);
  }
  if (p.publicUrl.next) {
    steps.push(p.publicUrl.now ? words.urlReplacing(p.publicUrl.next, p.publicUrl.now) : words.url(p.publicUrl.next));
  }
  steps.push({ skip: words.emailSkip, smtp: words.emailSmtp, api: words.emailApi, set: words.emailSet }[p.email]);
  steps.push(computerStep(p.computer));
  if (p.requirements.present.length) steps.push(words.present(p.requirements.present.join(", ")));
  steps.push(telemetryStep(p.telemetry.kept, p.telemetry.value));
  if (p.jev === "kept") steps.push(words.jevKept);
  else if (p.jev !== "off") steps.push(words.jevGiven);
  steps.push(p.compose ? words.composeUse(p.compose) : words.composeDownload(COMPOSE_URL));
  if (p.image || !p.start) {
    steps.push(words.printCommands);
    return steps;
  }
  if (p.stop) steps.push(words.stop(p.stop.join(" ")));
  if (p.network === "dougbot") {
    steps.push(words.startTunnel);
  } else if (p.network === "tailscale") {
    steps.push(words.startTailscale, words.tailnetUrl, words.startCertificate);
  } else if (p.network === "domain" && p.publicUrl.now === `https://${p.domain}`) {
    steps.push(words.startDomain(String(p.domain)));
  } else if (p.network === "domain") {
    steps.push(words.startPrivately, words.owner, words.domainLive(p.domain ?? words.anyDomain));
  } else {
    steps.push(words.start);
  }
  if (p.computer.state === "on" && p.requirements.install.length) {
    steps.push(words.install(requirementsCommand(p.computer.install, p.requirements.install)));
  }
  if (p.computer.state === "on" && p.computer.simple) {
    steps.push(words.simpleUser(SIMPLE_USER, SIMPLE_TOKEN_FILE));
  }
  if (p.computer.state === "on") {
    const wait = p.computer.kept ? words.keptComputer : words.runComputer;
    steps.push(wait(computerCommand(p.computer.install), String(COMPUTER_WAIT_S)));
  }
  const linked = p.network === "proxy" ? hasAppLink(p.publicUrl.now ?? "") : p.network !== "local";
  steps.push(linked ? words.finishLinked : words.finish);
  return steps;
}

/** What the person does once the setup is done. */
export function nextSteps(p: {
  network: Network;
  url: string;
  firstRun: boolean | null;
  keyExpiry: string | null;
  ssh: SshTarget;
  testflight?: { url: string; code: string } | null;
  androidApk?: string | null;
  /** OWNER_CLAIM_SHA256 is set: only the owner link makes the first account (doug-0055). */
  claimed?: boolean;
  ownerLinkFile?: string | null;
}): string[] {
  const words = t().next;
  const steps: string[] = [];
  const account = p.firstRun === false ? words.signIn : p.claimed ? words.claim : words.create;
  // The iPhone app before the App Store lists it (doug-0055), then the desktop app opened on this server.
  const stores = [
    p.testflight ? words.iphone(p.testflight.url, p.testflight.code) : null,
    p.androidApk ? words.android(p.androidApk) : null,
  ].filter(Boolean);
  const phoneApp = stores.length ? words.phoneAppFrom(stores.join("; ")) : words.phoneApp;
  const desktop = words.desktop(DOWNLOAD_URL);
  const open = p.ownerLinkFile ? t().publicTunnel.ownerFile(p.ownerLinkFile) : words.open(p.url, account);
  if (p.network === "tailscale") {
    steps.push(words.tailnetComputer(TS.download, p.url, account));
    steps.push(words.tailnetPhone(TS.download, phoneApp, words.scan));
    steps.push(desktop);
    steps.push(words.tailnetPeople(TS.users, TS.machines));
    if (p.keyExpiry) steps.push(words.keyExpiry(TS.machines, p.keyExpiry.slice(0, 10)));
  } else if (p.network === "domain" || p.network === "proxy" || p.network === "dougbot") {
    steps.push(open);
    if (hasAppLink(p.url)) {
      steps.push(words.phone(phoneApp, words.scan));
      steps.push(desktop);
    }
  } else {
    const port = new URL(p.url).port || "80";
    steps.push(open);
    steps.push(words.localTunnel(sshTunnel(port, p.ssh)));
    // A phone reaches only its own localhost: how to let it in, since this machine only is the default.
    steps.push(words.localPhone);
  }
  return steps;
}
