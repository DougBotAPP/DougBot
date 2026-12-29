import type { PortalProvider } from "./approval-portal";
import type { BlobStore } from "./blob";
import type { DatabaseDriver } from "./database";
import type { EmailSender } from "./email";
import type { GifProvider } from "./gifs";
import type { HumanCheck } from "./human-check";
import type { ImapAdapterOptions, ImapConnectConfig, ImapSession, SmtpClient, SmtpConfig } from "./imap";
import type { KeyWrapper, PlatformCredentials } from "./keys";
import type { MailAdapters, MailConnectionTester, MailConnector, MailPoller } from "./mail";
import type { MeetingBridge } from "./meeting";
import type { Presence } from "./presence";
import type { PubSub } from "./pubsub";
import type { PushSender } from "./push";
import type { LiveActivitySender } from "./push-apns";
import type { RateLimiter } from "./rate-limiter";
import type { SearchIndexResolver } from "./search";
import type { BitwardenSourceOptions } from "./vault/bitwarden";
import type { OnePasswordSourceOptions } from "./vault/onepassword";
import type { VaultSource, VaultSourceDescriptor, VaultSources } from "./vault/source";
import type { WalletRelayClient } from "./wallet-relay";
import type { WebPushSender } from "./web-push";
import type { WhatsAppGateway } from "./whatsapp";
import type { ZimMedia } from "./zim-media";

export * from "./agent-mail";
export * from "./agent-mail-relay";
export * from "./approval-portal";
export * from "./audio-length";
export * from "./avatar-gif";
export * from "./blob";
export * from "./blob-disk";
export * from "./blob-postgres";
export * from "./command-policy";
export * from "./composio";
export { parseAddressList } from "./composio-mail";
export * from "./composio-relay";
export * from "./database";
export * from "./email";
export * from "./error-reports";
export * from "./error-scrub";
export * from "./ffmpeg";
export * from "./file-backup";
export * from "./gifs";
export { createGoogleMailAdapter } from "./google-mail";
export * from "./gpt-live-voice";
export {
  type ConcealedPart,
  cleanOutside,
  concealedParts,
  decodeEntities,
  disguisedSpans,
  foldDisguised,
  type HtmlHeading,
  htmlMediaTags,
  htmlToText,
  replaceDisguised,
  replaceSpans,
  withoutCode,
} from "./html-text";
export * from "./human-check";
export * from "./image-preview";
export type * from "./imap";
export * from "./keys";
export * from "./machine-protocol";
export * from "./mail";
export * from "./mail-fake";
export * from "./mail-presets";
export * from "./meeting";
export * from "./meeting-relay";
export * from "./outbound-url";
export * from "./picture-cut";
export * from "./presence";
export * from "./pubsub";
export * from "./push";
export * from "./push-apns";
export * from "./push-fcm";
export * from "./push-relay";
export * from "./rate-limiter";
export * from "./read-capped";
export * from "./redact";
export * from "./s3";
export * from "./s3-fake";
export * from "./sandbox";
export * from "./sandbox-launcher";
export * from "./search";
export * from "./secret-box";
export * from "./speech";
export * from "./standard-webhooks";
export * from "./stopwords";
export * from "./storage-host";
export * from "./studio-render";
export * from "./upstream-proxy";
export type { BitwardenSourceOptions } from "./vault/bitwarden";
export type { OnePasswordSourceOptions } from "./vault/onepassword";
export * from "./vault/site";
export * from "./vault/source";
export * from "./video-analysis";
export * from "./video-glance";
export * from "./video-light";
export * from "./voice-out";
export * from "./wallet-relay";
export * from "./web-push";
export * from "./whatsapp";
export * from "./whatsapp-media";
export * from "./whatsapp-meta";
export * from "./zim-media";
export * from "./zim-media-fake";

/**
 * Infrastructure the core talks to through interfaces, so each edition can
 * plug its own implementation (ADR 0002). The server builds
 * core defaults, then applies each module's overrides in order.
 */
export interface Adapters {
  search: SearchIndexResolver;
  pubsub: PubSub;
  presence: Presence;
  rateLimiter: RateLimiter;
  keyWrapper: KeyWrapper;
  /** Extra wrappers that can only unwrap (old keys during rotation). */
  legacyKeyWrappers: KeyWrapper[];
  platformCredentials: PlatformCredentials;
  /** Transactional email (sent from the `email.send` outbox job). */
  email: EmailSender;
  /**
   * Platform file storage (our bucket, a folder on disk, or Postgres). Orgs with
   * their own bucket are resolved on top of it by the engine.
   */
  platformBlobs: BlobStore;
  /** Push to the phone app (`push.send` outbox job, ADR 0035); null/absent = no push. */
  push?: PushSender | null;
  /**
   * Live Activities on iPhones (docs/adr/doug-0021-lock-screen.md): only with the server's own APNs key, never
   * through the push relay; null/absent = none.
   */
  liveActivities?: LiveActivitySender | null;
  /** Web Push to browsers (`push.send` outbox job, ADR 0071); null/absent = browsers get no push. */
  webPush?: WebPushSender | null;
  /** People's mailboxes for agents (ADR 0038); absent = no email connectors. */
  mail?: MailAdapters;
  /** People's Postgres databases for agents (ADR 0039); null/absent = no database connector. */
  databases?: DatabaseDriver | null;
  /** A bot check before public forms (ADR 0075): Turnstile when both of its keys are set; null/absent = none. */
  humanCheck?: HumanCheck | null;
  /**
   * GIF search (ADR 0091): GIPHY with `GIPHY_API_KEY`, or, on a server that isn't DougBot's own, the provider
   * that follows the installation's key (`createKeyedGifs`), whose `available()` says whether it has one now;
   * null/absent = no GIFs.
   */
  gifs?: GifProvider | null;
  /**
   * The approval portal (ADR 9001) each workspace has (docs/adr/doug-0214-every-workspace-has-gestao.md): the one kept
   * in this server's own database, or the installation's bridge (`APPROVAL_PORTAL_URL`) for the workspace it belongs
   * to. null/absent = no portal: no page, no tools.
   */
  approvalPortal?: PortalProvider | null;
  /** True when workspaces here keep their portal in this server's database: client links and their notices are wired. */
  approvalPortalEmbedded?: boolean;
  /**
   * The Vault's external sources by kind (ADR 0144): 1Password and Bitwarden by default, a module's merged by kind.
   * The built-in source is the engine's own. null/absent = only built-in items.
   */
  vaultSources?: VaultSources | null;
  /**
   * WhatsApp numbers people connect (`WHATSAPP_GATEWAY_URL` and `WHATSAPP_GATEWAY_KEY`); null/absent = no WhatsApp
   * anywhere in the app.
   */
  whatsapp?: WhatsAppGateway | null;
  /**
   * External meeting bot bridge (`MEETING_BRIDGE_URL` and `MEETING_BRIDGE_KEY`, docs/adr/doug-0126-meeting-bot.md);
   * null/absent = no external meetings anywhere in the app.
   */
  meeting?: MeetingBridge | null;
  /**
   * Image and video generation paid in credits (ADR doug-0011), through the Zim Mídia service (`ZIM_MEDIA_URL`,
   * `ZIM_MEDIA_SECRET`); null/absent = no media page, no wallet, no `generate_image`/`generate_video`.
   */
  zimMedia?: ZimMedia | null;
  /**
   * DougBot's wallet relay (docs/adr/doug-0135-doug-wallet.md §2): on a server without the wallet service's address and
   * secret, the wallet and the house services through dougbot.app; null/absent = none (a `direct` or an `off` server).
   */
  walletRelay?: WalletRelayClient | null;
}

// ---------------------------------------------------------------------------
// Lazy adapter loaders: keep heavy optional dependencies (imapflow, @noble/*,
// Bitwarden crypto, 1Password source) off the critical import path until
// first use while preserving 100% API compatibility.

let imapMod: Promise<typeof import("./imap")> | null = null;
const loadImap = () =>
  (imapMod ??= import("./imap").catch((err) => {
    imapMod = null;
    throw err;
  }));

export async function connectImapFlow(config: ImapConnectConfig): Promise<ImapSession> {
  return (await loadImap()).connectImapFlow(config);
}

export function createNodemailerSmtp(config: SmtpConfig): SmtpClient {
  let inner: Promise<SmtpClient> | null = null;
  let resolved: SmtpClient | null = null;
  let closed = false;
  const get = () => {
    if (!inner) {
      inner = loadImap()
        .then((m) => {
          const client = m.createNodemailerSmtp(config);
          resolved = client;
          if (closed) client.close();
          return client;
        })
        .catch((err) => {
          inner = null;
          throw err;
        });
    }
    return inner;
  };
  return {
    async send(envelope, raw) {
      return (await get()).send(envelope, raw);
    },
    async verify() {
      return (await get()).verify();
    },
    close() {
      closed = true;
      resolved?.close();
    },
  };
}

export function createImapMailConnector(options: ImapAdapterOptions = {}): MailConnector {
  let inner: Promise<MailConnector> | null = null;
  const get = () =>
    (inner ??= loadImap()
      .then((m) => m.createImapMailConnector(options))
      .catch((err) => {
        inner = null;
        throw err;
      }));
  return {
    async open(account) {
      return (await get()).open(account);
    },
  };
}

/**
 * The sent copy is the exact wire message (same Message-ID, Date, body) with
 * a Bcc header added on top, which the wire copy leaves out on purpose.
 */
export function withBcc(wire: Uint8Array, bcc: string[]): Uint8Array {
  const list = bcc.map((b) => b.replace(/[\r\n]/g, "").trim()).filter(Boolean);
  if (!list.length) return wire;
  const header = Buffer.from(`Bcc: ${list.join(", ")}\r\n`);
  return Buffer.concat([header, Buffer.from(wire)]);
}

export function createImapPoller(options: ImapAdapterOptions = {}): MailPoller {
  let inner: Promise<MailPoller> | null = null;
  const get = () =>
    (inner ??= loadImap()
      .then((m) => m.createImapPoller(options))
      .catch((err) => {
        inner = null;
        throw err;
      }));
  return {
    async newMessages(account, folder, state, pollOptions) {
      return (await get()).newMessages(account, folder, state, pollOptions);
    },
  };
}

export function createImapConnectionTester(options: ImapAdapterOptions = {}): MailConnectionTester {
  let inner: Promise<MailConnectionTester> | null = null;
  const get = () =>
    (inner ??= loadImap()
      .then((m) => m.createImapConnectionTester(options))
      .catch((err) => {
        inner = null;
        throw err;
      }));
  return {
    async test(account) {
      return (await get()).test(account);
    },
  };
}

const BITWARDEN_DESCRIPTOR: VaultSourceDescriptor = {
  kind: "bitwarden",
  name: "Bitwarden",
  kinds: ["login"],
  warning:
    "Use an account only for your agents. Its master password opens the whole account, so nothing personal should be in it.",
  steps: [
    "Create a Bitwarden account only for your agents and a folder named Agents with the logins they may use",
    "In that account, open Settings, Security, Keys and copy the API key",
    "Fill in the fields below",
  ],
  fields: [
    {
      id: "server",
      kind: "choice",
      label: "Server",
      required: true,
      initial: "bitwarden.com",
      choices: [
        { value: "bitwarden.com", label: "bitwarden.com" },
        { value: "bitwarden.eu", label: "bitwarden.eu" },
        { value: "self", label: "Self-hosted" },
      ],
    },
    {
      id: "serverUrl",
      kind: "url",
      label: "Server address",
      required: false,
      placeholder: "https://vault.acme.example",
    },
    { id: "clientId", kind: "text", label: "client_id", required: true, placeholder: "user.…" },
    { id: "clientSecret", kind: "secret", label: "client_secret", required: true },
    { id: "masterPassword", kind: "secret", label: "Master password", required: true },
    { id: "folder", kind: "text", label: "Folder", required: true, initial: "Agents" },
  ],
  helpUrl: "https://bitwarden.com/help/personal-api-key/",
};

const ONEPASSWORD_DESCRIPTOR: VaultSourceDescriptor = {
  kind: "onepassword",
  name: "1Password",
  kinds: ["login", "key"],
  steps: [
    "Create a vault in 1Password only for your agents and move into it the logins they may use",
    "Create a service account with access to that vault only (read and write, if your agents should save new logins there)",
    "Paste the service account token here",
  ],
  fields: [{ id: "token", kind: "secret", label: "Service account token", required: true, placeholder: "ops_…" }],
  helpUrl: "https://developer.1password.com/docs/service-accounts/get-started/",
};

let bitwardenMod: Promise<typeof import("./vault/bitwarden")> | null = null;
const loadBitwarden = () =>
  (bitwardenMod ??= import("./vault/bitwarden").catch((err) => {
    bitwardenMod = null;
    throw err;
  }));

export function createBitwardenSource(options: BitwardenSourceOptions = {}): VaultSource {
  let inner: Promise<VaultSource> | null = null;
  const get = () =>
    (inner ??= loadBitwarden()
      .then((m) => m.createBitwardenSource(options))
      .catch((err) => {
        inner = null;
        throw err;
      }));
  return {
    kind: "bitwarden",
    describe: () => structuredClone(BITWARDEN_DESCRIPTOR),
    async connect(input, signal, context) {
      return (await get()).connect(input, signal, context);
    },
    async list(connection, signal) {
      return (await get()).list(connection, signal);
    },
    async reveal(connection, ref, field, signal) {
      return (await get()).reveal(connection, ref, field, signal);
    },
    async createLogin(connection, login, signal) {
      const source = await get();
      if (!source.createLogin) throw new Error("Bitwarden source missing createLogin");
      return source.createLogin(connection, login, signal);
    },
  };
}

let onePasswordMod: Promise<typeof import("./vault/onepassword")> | null = null;
const loadOnePassword = () =>
  (onePasswordMod ??= import("./vault/onepassword").catch((err) => {
    onePasswordMod = null;
    throw err;
  }));

export function createOnePasswordSource(options: OnePasswordSourceOptions = {}): VaultSource {
  let inner: Promise<VaultSource> | null = null;
  const get = () =>
    (inner ??= loadOnePassword()
      .then((m) => m.createOnePasswordSource(options))
      .catch((err) => {
        inner = null;
        throw err;
      }));
  return {
    kind: "onepassword",
    describe: () => structuredClone(ONEPASSWORD_DESCRIPTOR),
    async connect(input, signal, context) {
      return (await get()).connect(input, signal, context);
    },
    async list(connection, signal) {
      return (await get()).list(connection, signal);
    },
    async reveal(connection, ref, field, signal) {
      return (await get()).reveal(connection, ref, field, signal);
    },
    async createLogin(connection, login, signal) {
      const source = await get();
      if (!source.createLogin) throw new Error("1Password source missing createLogin");
      return source.createLogin(connection, login, signal);
    },
    async updateLogin(connection, ref, change, signal) {
      const source = await get();
      if (!source.updateLogin) throw new Error("1Password source missing updateLogin");
      return source.updateLogin(connection, ref, change, signal);
    },
  };
}
