import { existsSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { join, resolve } from "node:path";
import {
  type Adapters,
  type ApprovalPortals,
  createAgentMailRelayClient,
  createBitwardenSource,
  createBridgeApprovalPortal,
  createComposioClient,
  createComposioMailConnector,
  createComposioRelayClient,
  createDiskBlobStore,
  createErrorReporter,
  createEvolutionGoGateway,
  createGiphyGifs,
  createGoogleMailAdapter,
  createHttpMeetingBridge,
  createImapConnectionTester,
  createImapMailConnector,
  createImapPoller,
  createKeyedGifs,
  createLogEmailSender,
  createMemoryPresence,
  createMemoryPubSub,
  createMemoryRateLimiter,
  createMillionSendSender,
  createOnePasswordSource,
  createPostgresBlobStore,
  createPostgresDatabaseDriver,
  createPostgresPubSub,
  createPostgresSearchResolver,
  createProcessSandboxLauncher,
  createRelayedGifs,
  createS3BlobStore,
  createSmtpEmailSender,
  createWalletRelayClient,
  createWebPushSender,
  createZimMedia,
  createZimMediaOver,
  type EmailSender,
  type ErrorReporter,
  envPlatformCredentials,
  type GifProvider,
  type KeyWrapper,
  MAIL_PRESETS,
  type MailAdapters,
  type PortalProvider,
  postgresJsNotifier,
  type WalletRelayClient,
  type WebPushSender,
  withRelayedMeetings,
} from "@dougbot/adapters";
import { cgroupMemoryHeld, cpuBudget } from "@dougbot/adapters/host-stats";
import {
  agentMailModeOf,
  agentMailRelayServing,
  type Config,
  ConfigError,
  composioAuthConfigs,
  loadConfig,
  redactConfig,
} from "@dougbot/config";
import {
  asc,
  createDatabase,
  type Database,
  type DatabaseHandle,
  ensureMessagePartitions,
  MigrationMismatchError,
  schema,
  sql,
} from "@dougbot/db";
import {
  APP_JOB_KINDS,
  activeRunCount,
  adoptRestoredOperatorEvents,
  agentMailRelayCredentials,
  allowPrivateOutbound,
  allowsPrivateEndpoints,
  annotateTwinLoop,
  archiveReviewsWithRemovedFiles,
  autoJoinDueMeetings,
  backfillMemoryTrust,
  cappedPlatformCredentials,
  chainEveryBackfill,
  composioRelayCredentials,
  composioUsageHook,
  createAgentMailAdapter,
  // The approval portal kept in this server's own database (docs/adr/doug-0031-embedded-approval-portal.md).
  createEmbeddedApprovalPortal,
  createGifKey,
  createLocalKeyWrapper,
  createMeetingSessionPoller,
  createRelayedAgentMailAdapter,
  createWebhookCheckpointSink,
  createWorkspacePortals,
  defaultEmailFrom,
  dougTeamTextsSource,
  drainActiveMeetingSpeech,
  drainLocalRuns,
  EMAIL_PICTURES,
  type EmbeddedPortalDeps,
  emailArtFor,
  enableAccountContacts,
  enableAccountStandIns,
  enableCaches,
  enableOperatorEvents,
  enableSvgRasterizer,
  ensureRightHands,
  fileTwinLoopIncidents,
  type GifKey,
  holdRunsForRestart,
  houseKeyStore,
  isAgentesCloud,
  isBlockedAddress,
  laneLimits,
  loadDougTeamTexts,
  loadModelFeed,
  MEETING_POLLER_WAKE_TOPIC,
  memoryBudget,
  meterComposio,
  moveIssueComments,
  noticeLendingComputers,
  portalOf,
  protectHouseMaterial,
  publicHttpsFetch,
  queueEmbeddingBackfill,
  resolveHostDns,
  retireHostTokens,
  retireMillionSendMailboxes,
  SealedTextsNeedKeyError,
  saveMissingTranscripts,
  serverLending,
  setCliSessionDefault,
  setDougTeamTexts,
  setDougTeamTrouble,
  setLabPathServerDefault,
  setMessageLinkBase,
  setPlatformCapDefault,
  setPortalCardFiles,
  setRestrictionNotices,
  setServerLending,
  setWorkspaceComputers,
  shareCacheInvalidations,
  surfaceRoomFiles,
  sweepMeetingActions,
  syncHouseAgentSkills,
  vapidKeys,
  vapidSubject,
  walletRecoveryKey,
  walletRelayCredentials,
  widenDmHowTos,
} from "@dougbot/engine";
import {
  ClientConfigError,
  type ClientOverrides,
  type DougBotModule,
  type Edition,
  loadClient,
  locateClient,
  type ModuleContext,
  overridesOf,
  resolveAdapters,
} from "@dougbot/modules";
import { createModelProviders, enableOpenRouterModels } from "@dougbot/providers";
import { createApp } from "./app";
import { createAppsSite } from "./apps-site";
import { createAuth } from "./auth";
import { clientVitals } from "./client-vitals";
import {
  type DougTextsFromRelay,
  dougTextsCounts,
  dougTextsWithoutSource,
  unlockDougTextsThroughRelay,
} from "./doug-texts-unlock";
import { buildEngine } from "./engine";
import { startFirecrawlLocal } from "./firecrawl-local";
import { startFreezeWatch } from "./freeze-watch";
import { FILE_UPLOAD_PATH, MACHINE_UPLOAD_PATH, PORTAL_SEND_PATH, SERVER_BODY_BYTES } from "./http/body-limit";
import { settleForwardedHeaders } from "./http/client-ip";
import { checkHumanCheckAtBoot, createHumanCheck } from "./http/human-check";
import { createRouteTimings } from "./http/route-timings";
import { createLogger, type Logger } from "./logger";
import { marketplaceFeedSourceOf } from "./marketplace-feed";
import { modelFeedSourceOf } from "./model-feed";
import { OPERATOR_API_PREFIX, serveOperatorApi } from "./operator/app";
import { isLoopbackUrl, peopleUrl } from "./people-url";
import { preparePublicTunnel } from "./public-tunnel";
import { apnsKeyGaps, createServerPushSenders, liveActivitySender } from "./push-senders";
import { createLiveSockets } from "./realtime/live";
import { createMachineSockets } from "./realtime/machines";
import { createStreamSockets } from "./realtime/streams";
import { createRealtime, type SocketData } from "./realtime/ws";
import { createRestartHold } from "./restart-hold";
import { carryDepsOf } from "./routes/app/carry";
import { workerHealth } from "./routes/health";
import { tunnelService } from "./routes/tunnel-relay/service";
import { walletRelayVoiceSockets } from "./routes/wallet-relay/voice";
import { startServerBrowser } from "./server-browser";
import { startServerUpdateCheck } from "./server-update-check";
import { startTelemetry } from "./telemetry";
import { prepareTempDir } from "./temp-dir";
import { releaseOf, version } from "./version";
import { startWorkers } from "./workers";

/** How often the API routes' timings go to the log. */
const ROUTE_TIMINGS_EVERY_MS = 10 * 60_000;
/** On SIGTERM, how long runs in progress get to finish before they are handed to the next instance. */
const RUN_DRAIN_MS = 20_000;
/** How long the other jobs running here get at least (as long as the runs take, if longer) before they go back. */
const JOB_DRAIN_MS = 5_000;

/** How long the `agentes` tool calls of computers' tasks still running here get at least to store their answers. */
const MCP_DRAIN_MS = 5_000;

/** How long error reports still on their way get before the process exits. */
const EXIT_FLUSH_MS = 2_000;

export interface StartOptions {
  edition: Edition;
  modules?: DougBotModule[];
  /**
   * Answer only requests addressed to this server's own names (`127.0.0.1:<PORT>`, `localhost:<PORT>`
   * and `PUBLIC_URL`'s host), with a 421 for any other: native mode listens on loopback, where a web
   * page that points a name of its own at 127.0.0.1 (DNS rebinding) would otherwise reach it.
   */
  ownHostsOnly?: boolean;
}

/**
 * The engine's process-wide switches this config sets, every one of them here: `startServer` sets them at boot, and a
 * test that boots like a given setup (the Cloud) sets them the same way.
 */
export function applyBootSwitches(config: Config) {
  // On agentes.chat Cloud a restriction names its kind and how to contest it, elsewhere it reads as before.
  setRestrictionNotices(config.PUBLIC_URL);
  // The links to messages that agents write and their tools return.
  setMessageLinkBase(config.PUBLIC_URL);
  // The operator API's events feed records only while that API is on (ADR 0056).
  enableOperatorEvents(Boolean(config.OPERATOR_API_TOKEN));
  // Where each workspace gets its own computer, the computers people bring are targets, never agents' homes.
  setWorkspaceComputers(config.MACHINE_PROVISIONING !== "off");
  // New agents as CLI sessions, where the server's flag says so and their workspace doesn't refuse it (doug-0068).
  setCliSessionDefault(config.CLI_SESSION_DEFAULT === "on");
  // Where a workspace that hasn't chosen runs its cheap API models as OpenCode on the agent's computer (doug-0109).
  setLabPathServerDefault(config.LAB_PATH_DEFAULT);
}

/**
 * Boots a DougBot server: config → database → migrations → adapters
 * (core defaults, then module overrides) → HTTP + WebSocket → workers.
 * Shared by the self-hosted entrypoint (`src/main.ts`) and any entrypoint
 * that adds public modules (ADR 0002); only `modules` differ.
 */
/** How long the cards' files are kept before the portal is read again: a card attached a minute ago opens. */
const PORTAL_CARD_FILES_MS = 30_000;

/**
 * The Drive files a workspace's portal cards carry, read from its portal at most every `PORTAL_CARD_FILES_MS` (a
 * bridge's is a call over the network). A client's finance cards carry none: what agents read of the portal never
 * includes it (ADR 9001 §21), whatever portal this is given.
 */
export function portalCardFilesOf(source: PortalProvider | null) {
  if (!source) return null;
  const kept = new Map<string, { at: number; files: Promise<ReadonlySet<string>> }>();
  return async (db: Database, orgId: string): Promise<ReadonlySet<string>> => {
    const known = kept.get(orgId);
    if (known && Date.now() - known.at <= PORTAL_CARD_FILES_MS) return known.files;
    const portal = await portalOf(db, source, orgId);
    if (!portal) return new Set();
    const files = portal
      .cards()
      .then((cards) => new Set(cards.flatMap((card) => (card.finance ? [] : card.files.map((f) => f.id)))));
    // A workspace nobody opened a file of since isn't kept.
    for (const [id, entry] of kept) if (Date.now() - entry.at > PORTAL_CARD_FILES_MS) kept.delete(id);
    kept.set(orgId, { at: Date.now(), files });
    // A failed read isn't kept: the next file asks again.
    files.catch(() => {
      if (kept.get(orgId)?.files === files) kept.delete(orgId);
    });
    return files;
  };
}

/**
 * The approval portals' adapters (docs/adr/doug-0214-every-workspace-has-gestao.md): each workspace's own, kept in
 * this server's database, and the installation's bridge for the one workspace it belongs to. `APPROVAL_PORTAL_URL`
 * without `APPROVAL_PORTAL_TOKEN` is a misconfiguration, never a reason to fall back to the embedded one: the server
 * says so (a warning, once) and keeps every portal off, since which workspace's clients live at the bridge isn't known.
 */
export function approvalPortalAdapters(
  config: Config,
  db: EmbeddedPortalDeps["db"],
  blobs: EmbeddedPortalDeps["blobs"],
  log: Logger,
): { approvalPortal: ApprovalPortals | null; approvalPortalEmbedded?: true } {
  if (config.APPROVAL_PORTAL_URL && !config.APPROVAL_PORTAL_TOKEN) {
    log.warn("APPROVAL_PORTAL_URL is set with no APPROVAL_PORTAL_TOKEN: no approval portal is on", {
      fix: "set APPROVAL_PORTAL_TOKEN, or unset APPROVAL_PORTAL_URL for the workspaces' own portals",
    });
    return { approvalPortal: null };
  }
  return {
    approvalPortal: createWorkspacePortals({
      db,
      bridge:
        config.APPROVAL_PORTAL_URL && config.APPROVAL_PORTAL_TOKEN
          ? createBridgeApprovalPortal({ url: config.APPROVAL_PORTAL_URL, token: config.APPROVAL_PORTAL_TOKEN })
          : null,
      own: (orgId) =>
        createEmbeddedApprovalPortal({
          db,
          blobs,
          publicUrl: config.PUBLIC_URL,
          secret: config.DOUGBOT_SECRET,
          orgId,
        }),
    }),
    approvalPortalEmbedded: true,
  };
}

export async function startServer(options: StartOptions) {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`${error.message}\n\nCopy .env.example to .env and fill in the required values.`);
      process.exit(1);
    }
    throw error;
  }

  const release = releaseOf(config);
  const errors = await createErrorReporter({
    dsn: config.SENTRY_DSN,
    environment: config.SENTRY_ENVIRONMENT,
    release,
    runtime: { name: "bun", version: Bun.version },
  });
  const log = createLogger(config.LOG_LEVEL, errors, config.LOG_FORMAT);
  try {
    const started = await boot(options, config, log, release, errors);
    // Once it serves: a boot's own long steps (migrations, the built-in database's start) aren't what it is for.
    startFreezeWatch(
      {
        logLevel: config.LOG_LEVEL,
        logFormat: config.LOG_FORMAT,
        ...(config.SENTRY_DSN
          ? { reports: { dsn: config.SENTRY_DSN, environment: config.SENTRY_ENVIRONMENT, release } }
          : {}),
      },
      log,
    );
    return started;
  } catch (error) {
    log.error("startup failed", { error, unhandled: true });
    await log.flush(EXIT_FLUSH_MS);
    throw error;
  }
}

/**
 * This client's customizations (ADR doug-0032): its overrides and, when it has a `client.ts`, its module. Read by the
 * boot and by every command that must build what the boot builds (`installationKeyWrappers`).
 */
async function clientCustomizations(
  config: Config,
  log: Logger,
): Promise<{ client: ClientOverrides | null; module: DougBotModule | null }> {
  try {
    const place = locateClient(config.DOUG_CLIENT_CODE);
    if (place?.kind === "no-folder") {
      log.info("client customizations: no folder for this code, running the shared code", {
        code: place.code,
        root: place.root,
      });
    } else if (place?.kind === "no-root") {
      log.warn(
        "client customizations: DOUG_CLIENT_CODE is set but this build carries no clients/ folder (a native package or a bundle made without one), so none loads",
      );
    } else {
      const loaded = await loadClient(config.DOUG_CLIENT_CODE);
      if (loaded) {
        log.info("client customizations", { code: loaded.code, dir: loaded.dir, module: loaded.module?.name ?? null });
        return { client: overridesOf(loaded), module: loaded.module ?? null };
      }
    }
  } catch (error) {
    if (error instanceof ClientConfigError) log.error("client customizations failed to load", { error: error.message });
    throw error;
  }
  return { client: null, module: null };
}

/**
 * The installation's key wrappers as the boot builds them: `DOUGBOT_SECRET`'s, unless a module gives its own, then
 * the module's older ones. For a command that seals what the server will open (`main.ts wallet-relay-attach`,
 * docs/adr/doug-0135-doug-wallet.md §5): sealed with `DOUGBOT_SECRET` alone, an identity would read on a server whose
 * module wraps keys as "sealed with a key this server doesn't have". `modules` are the entry's own, as `startServer`
 * gets them; the client's module is added here as the boot adds it. A command builds no other adapter, so a module's
 * `adapters` sees only the key wrappers among its `defaults`.
 */
export async function installationKeyWrappers(o: {
  config: Config;
  db: Database;
  edition: Edition;
  modules?: DougBotModule[];
  log: Logger;
}): Promise<KeyWrapper[]> {
  const customized = await clientCustomizations(o.config, o.log);
  const modules = [...(o.modules ?? []), ...(customized.module ? [customized.module] : [])];
  const keys = { keyWrapper: createLocalKeyWrapper(o.config.DOUGBOT_SECRET), legacyKeyWrappers: [] };
  const { adapters } = await resolveAdapters(
    modules,
    { config: o.config, db: o.db, edition: o.edition, version: releaseOf(o.config) },
    keys as unknown as Adapters,
    {},
  );
  return [adapters.keyWrapper, ...adapters.legacyKeyWrappers];
}

/** Everything of the boot after the config, so `startServer` can report what fails in it. */
async function boot(
  { edition, modules = [], ownHostsOnly = false }: StartOptions,
  config: Config,
  log: Logger,
  release: string,
  errors: ErrorReporter,
) {
  // This client's customizations (ADR doug-0032), read before anything serves: its config.json and, when it has one, its
  // client.ts as one more module. No DOUG_CLIENT_CODE: none of it, and the server behaves as the shared code does.
  // Where the code's folder is first: a code with no folder is the team's own installs (their stacks set the code and
  // ship no folder) and runs the shared code, so it is said and the boot goes on, never a server kept from starting.
  const customized = await clientCustomizations(config, log);
  const client = customized.client;
  if (customized.module) modules = [...modules, customized.module];
  log.info("starting DougBot", { version: release, edition, config: redactConfig(config) });
  // TMPDIR on the files' disk (docker-compose.yml): its folder, before anything writes a temp file there.
  const temp = await prepareTempDir(config.FILES_DIR).catch((error: unknown) => {
    log.warn("temp folder not ready: files written to it will fail", { error: String(error) });
    return null;
  });
  if (temp?.removed.length)
    log.info("temp files left by a stopped process removed", { dir: temp.dir, removed: temp.removed.length });
  log.info(
    "error reports",
    config.SENTRY_DSN
      ? { to: new URL(config.SENTRY_DSN).host, environment: config.SENTRY_ENVIRONMENT, release }
      : { reports: "off" },
  );
  if (
    config.NODE_ENV === "production" &&
    config.PUBLIC_TUNNEL === "off" &&
    config.PUBLIC_URL === "http://localhost:3000" &&
    !config.EXTRA_TRUSTED_ORIGINS?.length
  ) {
    log.warn(
      "PUBLIC_URL is http://localhost:3000 (the default): only a browser on this machine, at exactly that address, can sign in and save. Set PUBLIC_URL to the address people open (e.g. https://chat.example.com): sign-in cookies, the browser origin allowed to make changes (CSRF) and the links in emails all come from it, so from any other address sign-in and saving fail with bad_origin.",
    );
  }

  if (config.NODE_ENV === "production" && isLoopbackUrl(config.PUBLIC_URL) && peopleUrl(config) !== config.PUBLIC_URL) {
    log.warn(
      `PUBLIC_URL is ${config.PUBLIC_URL}, a loopback address, while people open this server at ${peopleUrl(config)}: links agents put in chat (Review cards) use ${peopleUrl(config)}, but emails and sign-in still use PUBLIC_URL. Set PUBLIC_URL to ${peopleUrl(config)} and restart.`,
    );
  }

  // The Doug team's texts, kept out of the repository (docs/adr/doug-0063-protected-house-material.md): before the
  // database steps, which turn rows made before into references to them. Without them the team is not offered.
  // Sealed texts (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md) open with `DOUG_TEAM_TEXTS_KEY`, on the
  // relay's own server with the key it hands out, else with the relay's unlock once its client exists (below).
  const dougTexts = dougTeamTextsSource(config.DOUG_TEAM_TEXTS);
  let dougTextsAwaitRelay: string | DougTextsFromRelay | null = null;
  // Why a server given the texts can't offer the team is told to its people too (`dougTeamTrouble`).
  setDougTeamTrouble(null);
  // No texts of its own (a server built from the repository): the sealed bundle comes from the wallet relay, or people
  // are told why the team is away (doug-0136 addendum 2026-12-06).
  const withoutSource = dougTexts ? null : dougTextsWithoutSource(config, walletModeOf(config));
  if (withoutSource === "relay_off") {
    setDougTeamTrouble("relay_off");
    log.warn(
      "this server has no Doug team texts and no wallet relay to fetch them from (WALLET_RELAY_URL): the team is not offered",
      { cause: "relay_off" },
    );
  } else if (withoutSource) dougTextsAwaitRelay = withoutSource;
  if (dougTexts) {
    try {
      const texts = await loadDougTeamTexts(dougTexts, {
        token: config.DOUG_TEAM_TEXTS_TOKEN,
        key: config.DOUG_TEAM_TEXTS_KEY ?? config.DOUG_CRAFT_RELAY_KEY,
      });
      setDougTeamTexts(texts);
      log.info("Doug team texts loaded", dougTextsCounts(texts));
    } catch (error) {
      if (error instanceof SealedTextsNeedKeyError && walletModeOf(config) === "relay") dougTextsAwaitRelay = dougTexts;
      else {
        const cause = error instanceof SealedTextsNeedKeyError ? "relay_off" : "unreadable";
        setDougTeamTrouble(cause);
        log.error(
          cause === "relay_off"
            ? "the Doug team's texts are sealed and this server has no key and no wallet relay (DOUG_TEAM_TEXTS_KEY, WALLET_RELAY_URL): the team is not offered"
            : "the Doug team's texts could not be read: the team is not offered",
          { cause, error },
        );
      }
    }
  }
  const database = createDatabase({ url: config.DATABASE_URL, poolMax: config.DATABASE_POOL_MAX });
  await prepareDatabase(database, log, config.RUN_MIGRATIONS_ON_BOOT);
  // Best effort: a replica that boots before the migrations ran (RUN_MIGRATIONS_ON_BOOT=false) still starts.
  await retireHostTokens(database.db, config.HOST_COMPUTER_TOKEN).then(
    (retired) =>
      retired > 0 && log.info("this server's computer: tokens of an earlier HOST_COMPUTER_TOKEN retired", { retired }),
    (error: unknown) => log.warn("couldn't check this server's computer's tokens", { error: String(error) }),
  );

  // Browser push's VAPID key is sealed with the installation's key wrappers, read once modules had their
  // say (`resolved`, ADR 0071).
  const localKeyWrapper = createLocalKeyWrapper(config.DOUGBOT_SECRET);
  const publicTunnel = await preparePublicTunnel({ db: database.db, config, key: localKeyWrapper, log });
  let resolved: Adapters | null = null;
  // The push relay's credentials are sealed the same way (ADR 0152).
  const keyWrappers = () => [resolved?.keyWrapper ?? localKeyWrapper, ...(resolved?.legacyKeyWrappers ?? [])];
  // Pushes straight to Firebase and to Apple, and the push relay this server may run, share one sender each: one
  // access token, one connection to APNs (ADR 0152, ADR 0178).
  const { direct, pushModes, relayed, push, pushRelaySender } = createServerPushSenders(config, {
    db: database.db,
    keyWrappers,
    version: release,
  });
  // The GIPHY key its owner may add in Settings (ADR 0091, amended 2026-10-31), made below once modules had their
  // say on the key wrappers; the GIF provider asks it on every call.
  let gifKey: GifKey | null = null;
  // The installation's own file store, made before the adapters that share it: the approval portal keeps a post's
  // files there (docs/adr/doug-0031-embedded-approval-portal.md).
  setPlatformCapDefault(config.PLATFORM_AI_USD_PER_MONTH);
  const platformBlobs = platformBlobStore(config, database.db);
  const walletMode = walletModeOf(config);
  const walletRelay =
    walletMode === "relay"
      ? createWalletRelayClient({
          url: config.WALLET_RELAY_URL,
          credentials: walletRelayCredentials(database.db, keyWrappers, config.WALLET_RELAY_URL),
          publicUrl: config.PUBLIC_URL,
          version: release,
          recoveryKey: walletRecoveryKey(config),
          log,
        })
      : null;
  // Asked once now, behind the scenes: until the relay has answered, the wallet's services read as unavailable
  // (docs/adr/doug-0135-doug-wallet.md §7), and no request waits on it.
  walletRelay?.available();
  let dougUnlock: ReturnType<typeof unlockDougTextsThroughRelay> | null = null;
  if (dougTextsAwaitRelay) {
    if (walletRelay)
      dougUnlock = unlockDougTextsThroughRelay({
        source: dougTextsAwaitRelay,
        relay: walletRelay,
        token: config.DOUG_TEAM_TEXTS_TOKEN,
        db: database.db,
        // The key is kept sealed, so a restart with the relay out of reach keeps the team (doug-0136).
        kept: houseKeyStore(database.db, keyWrappers),
        log,
      });
    else {
      setDougTeamTrouble("relay_off");
      log.error("the Doug team's texts are sealed and no key opens them: the team is not offered", {
        cause: "relay_off",
      });
    }
  }
  const defaults: Adapters = {
    search: createPostgresSearchResolver(database.db),
    // PGlite (native mode) is one process: nothing to tell other replicas. A break in delivery stops every app's live
    // updates, so it is reported as an error (ADR 0104), and its end says how long it lasted (ADR 0010).
    pubsub: database.client
      ? await createPostgresPubSub(postgresJsNotifier(database.client, database.listenClient), {
          onTrouble: (kind, detail) => {
            if (kind === "resumed") log.warn("realtime events reach their subscribers again", { kind, ...detail });
            else
              log.error("realtime events stopped reaching their subscribers", {
                kind,
                ...detail,
                error: detail.error ?? kind,
              });
          },
        })
      : createMemoryPubSub(),
    presence: createMemoryPresence(),
    rateLimiter: createMemoryRateLimiter(),
    keyWrapper: localKeyWrapper,
    legacyKeyWrappers: [],
    email: emailSender(config, log),
    // The server's own key, bounded per workspace by its platform cap (docs/adr/doug-0035-beta.md).
    platformCredentials: cappedPlatformCredentials(
      database.db,
      envPlatformCredentials({
        anthropic: { apiKey: config.PLATFORM_ANTHROPIC_API_KEY, workspaceId: config.PLATFORM_ANTHROPIC_WORKSPACE_ID },
      }),
    ),
    platformBlobs,
    // Phone app push (ADR 0035, ADR 0152, ADR 0178): only devices that registered get anything. Android straight
    // to Firebase and iPhones straight to Apple, or through the push relay (`PUSH_SENDER`).
    push,
    // Live Activities (docs/adr/doug-0021-lock-screen.md): straight to Apple only, never through the relay.
    liveActivities: liveActivitySender(direct, pushModes.ios),
    // Browser push (ADR 0071): the installation's own VAPID pair, made on first use.
    webPush: webPushSender(config, database.db, keyWrappers, log),
    // Each Composio call counts for its workspace before it is made (ADR 0107 §7).
    mail: mailAdapters(
      config,
      database.db,
      meterComposio({ db: database.db, cap: config.COMPOSIO_CALLS_PER_MONTH, pubsub: () => resolved?.pubsub }),
      keyWrappers,
      release,
    ),
    // People's Postgres databases for agents (ADR 0039): always on; every connection is checked and read-only.
    databases: createPostgresDatabaseDriver(),
    humanCheck: createHumanCheck(config, { log }),
    // GIFs in chat (ADR 0091), only with a key: without one nothing reaches GIPHY and the app shows no GIFs.
    gifs: gifProvider(config, () => gifKey?.key() ?? null, walletRelay, database.db),
    // WhatsApp numbers, only with a gateway and its key: without them nothing in the app says WhatsApp.
    whatsapp:
      config.WHATSAPP_GATEWAY_URL && config.WHATSAPP_GATEWAY_KEY
        ? createEvolutionGoGateway({ url: config.WHATSAPP_GATEWAY_URL, apiKey: config.WHATSAPP_GATEWAY_KEY })
        : null,
    // External meeting bot (docs/adr/doug-0126-meeting-bot.md), behind `MEETING_BRIDGE_URL` + `MEETING_BRIDGE_KEY`, which
    // the compose file sets in every install (addendum 2026-12-10).
    // An installation also reaches DougBot's own bot through the relay (addendum 2026-12-15).
    meeting: withRelayedMeetings(meetingBridgeOf(config, log), walletRelay),
    // Doug Wallet (docs/adr/doug-0135-doug-wallet.md §2): the credit wallet signed straight with the Zim Mídia service's
    // address and secret (`direct`), else the same calls through DougBot's wallet relay (`relay`), else none.
    zimMedia:
      walletMode === "direct"
        ? createZimMedia({ url: config.ZIM_MEDIA_URL as string, secret: config.ZIM_MEDIA_SECRET as string })
        : walletRelay
          ? createZimMediaOver(walletRelay.transport(), {
              mode: "relay",
              available: () => walletRelay.available(),
              known: () => walletRelay.registered(),
            })
          : null,
    walletRelay,
    // The approval portals (ADR 9001): each workspace's own, kept in this server's database, and the bridge for the one
    // workspace it belongs to (docs/adr/doug-0214-every-workspace-has-gestao.md).
    ...approvalPortalAdapters(config, database.db, platformBlobs, log),
    // The Vault's external sources (ADR 0144): nothing reaches them until a person connects one. A self-hosted
    // Bitwarden's address is typed by a person, so its requests go only to public addresses, pinned at connect time.
    vaultSources: Object.fromEntries(
      [createOnePasswordSource(), createBitwardenSource({ fetch: publicHttpsFetch() })].map((source) => [
        source.kind,
        source,
      ]),
    ),
  };
  log.info("platform file storage", { kind: defaults.platformBlobs.kind });
  log.info("transactional email", { sender: defaults.email.id });
  log.info("mail for agents", {
    composio: config.COMPOSIO_API_KEY ? "own key" : defaults.mail?.composio ? "DougBot's connector relay" : "off",
    imap: Boolean(defaults.mail?.imap),
  });
  if (composioRelayOn(config)) {
    // Said at every boot, so whoever runs the server knows what leaves it and how to stop it.
    log.info(
      "Apps through Composio (Instagram, Gmail, Drive, Slack…) go through DougBot's connector relay: their sign-ins are held in DougBot's Composio project and each call's arguments and answer pass through it, which keeps only counts. COMPOSIO_RELAY_URL=off turns it off; COMPOSIO_API_KEY uses a Composio project of your own.",
      { relay: new URL(config.COMPOSIO_RELAY_URL).host },
    );
  }
  log.info("Doug Wallet", { mode: walletMode });
  if (walletMode === "relay") {
    // Said at every boot, so whoever runs the server knows what leaves it and how to stop it (doug-0135 §7, §10).
    log.info(
      "Doug Wallet goes through DougBot's wallet relay: each workspace's credits, top-ups and the paid services that aren't an agent's brain (images and videos, the fixed IP and the house services) pass through DougBot's site, which keeps only what each call cost. Registering sends this server's PUBLIC_URL and version. WALLET_RELAY_URL=off turns it off.",
      { relay: new URL(config.WALLET_RELAY_URL).host },
    );
  }
  log.info("browser push", defaults.webPush ? { webPush: "on", contact: vapidSubject(config) } : { webPush: "off" });
  log.info("phone push", pushModes);
  if (relayed) {
    // Said at every boot, so whoever runs the server knows what leaves it and how to stop it (ADR 0152).
    log.info(
      "Phone pushes go through the push relay: each one's phone token, title, text and ids pass through it, which keeps none of them. PUSH_SENDER=off turns them off; FIREBASE_SERVICE_ACCOUNT sends Android's straight to Firebase and APNS_KEY the iPhone's straight to Apple.",
      {
        relay: new URL(config.PUSH_RELAY_URL).host,
        platforms: (["android", "ios"] as const).filter((platform) => pushModes[platform] === "relay"),
      },
    );
  }
  const unsent = (["android", "ios"] as const).filter((platform) => pushModes[platform] === "off");
  if (config.PUSH_SENDER === "auto" && unsent.length > 0) {
    // This server is the push relay and holds no credentials for these: there is nowhere to send them (ADR 0178).
    log.info("phone push: none sent where this server, the push relay itself, has no credentials", {
      platforms: unsent,
      needs: unsent.map((platform) => (platform === "ios" ? "APNS_KEY" : "FIREBASE_SERVICE_ACCOUNT")),
    });
  }
  const apnsGaps = apnsKeyGaps(config);
  if (apnsGaps.length > 0) {
    log.warn("APNS_KEY, APNS_KEY_ID and APNS_TEAM_ID work only together: iPhones are not pushed straight to Apple", {
      missing: apnsGaps,
    });
  }
  if (config.PUSH_SENDER === "direct" && !direct.android) {
    log.warn("PUSH_SENDER=direct without FIREBASE_SERVICE_ACCOUNT: Android phones get no push");
  }
  if (config.PUSH_SENDER === "direct" && !direct.ios) {
    log.warn("PUSH_SENDER=direct without APNS_KEY, APNS_KEY_ID and APNS_TEAM_ID: iPhones get no push");
  }
  if (config.PUSH_RELAY_SERVE === "on") {
    const platforms = (["android", "ios"] as const).filter((platform) => direct[platform]);
    log.info("push relay", {
      serving: platforms.length > 0 ? "/api/push-relay/v1" : "nothing (no FIREBASE_SERVICE_ACCOUNT, no APNS_KEY)",
      platforms,
    });
  }
  const base = { config, db: database.db, edition, version: release };
  const { adapters, modelProviders, overridden } = await resolveAdapters(
    modules,
    base,
    defaults,
    // A workspace's own model endpoint (ADR 0146): on agentes.chat Cloud every call connects only to public addresses.
    createModelProviders({
      endpointFetch: allowsPrivateEndpoints(config) ? undefined : publicHttpsFetch(),
      version: release,
    }),
  );
  if (overridden.length > 0) log.info("adapters overridden by modules", { overridden });
  resolved = adapters;
  // Agents' own mailboxes (docs/adr/doug-0134-agent-mailbox.md), with the email sender and file store modules left: at
  // this server's own domain, or at DougBot's mail relay where it has none (addendum 2026-12-11).
  const agentMailMode = agentMailModeOf(config);
  if (config.AGENT_MAIL_DOMAIN && config.AGENT_MAIL_SECRET && adapters.mail) {
    adapters.mail.agentMail = createAgentMailAdapter({
      db: database.db,
      blobs: adapters.platformBlobs,
      email: adapters.email,
      domain: config.AGENT_MAIL_DOMAIN,
      secret: config.AGENT_MAIL_SECRET,
    });
    log.info("agents' mailboxes", {
      mode: "direct",
      domain: config.AGENT_MAIL_DOMAIN,
      sends: adapters.email.delivers,
      relayServed: agentMailRelayServing(config),
    });
  } else if (agentMailMode === "relay" && adapters.mail) {
    if (config.AGENT_MAIL_DOMAIN || config.AGENT_MAIL_SECRET)
      log.warn("AGENT_MAIL_DOMAIN and AGENT_MAIL_SECRET go together: agents' mailboxes use DougBot's mail relay", {});
    // Registered on first use and asked only while some agent has a mailbox: a server that boots offline still starts,
    // and the mailboxes come on once the relay answers.
    adapters.mail.agentMail = createRelayedAgentMailAdapter({
      db: database.db,
      blobs: adapters.platformBlobs,
      client: createAgentMailRelayClient({
        url: config.AGENT_MAIL_RELAY_URL,
        credentials: agentMailRelayCredentials(database.db, keyWrappers, config.AGENT_MAIL_RELAY_URL),
        publicUrl: config.PUBLIC_URL,
        version: release,
        // The addresses claimed so far stay under the old identity at the relay until its operator moves them.
        onRegistered: (identity, previous) =>
          log.warn("mail relay: registered again, the relay refused this server's identity twice", {
            instanceId: identity.instanceId,
            previousInstanceId: previous?.instanceId ?? null,
          }),
      }),
    });
    log.info("agents' mailboxes", { mode: "relay", relay: config.AGENT_MAIL_RELAY_URL });
  } else if (config.AGENT_MAIL_DOMAIN || config.AGENT_MAIL_SECRET) {
    log.warn("agents' mailboxes are off: AGENT_MAIL_DOMAIN and AGENT_MAIL_SECRET go together", {});
  } else {
    log.info("agents' mailboxes", { mode: "off" });
  }
  if (!isAgentesCloud(config.PUBLIC_URL)) {
    // Sealed with the installation's key wrappers, like the Jev key (ADR 0073), and read before anything serves.
    gifKey = createGifKey({
      db: database.db,
      keyWrapper: adapters.keyWrapper,
      keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers],
      envKey: config.GIPHY_API_KEY,
    });
    await gifKey.ready();
  }
  log.info("WhatsApp numbers", { gateway: adapters.whatsapp?.name ?? "off" });
  log.info("GIFs in chat", { provider: adapters.gifs?.name ?? "off", available: adapters.gifs?.available() ?? false });
  try {
    await checkHumanCheckAtBoot(adapters.humanCheck, log);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const ctx: ModuleContext = { ...base, adapters };

  // Addresses a workspace names (custom MCP servers, its own bucket, pages agents read) are pinned to public ones at
  // every request, except where the operator lets workspaces reach this server's network.
  allowPrivateOutbound(allowsPrivateEndpoints(config));
  // ADR 0237: people's computers lend their internet to this server's own computer and its reads of web pages, except
  // where a provisioner makes the workspaces' computers (the Cloud), which borrow alone.
  setServerLending(config.MACHINE_PROVISIONING !== "external");
  // Per-process caches for agent/org/channel config, scopes, connections, credential rows (30 s TTL).
  enableCaches();
  enableAccountStandIns(config.AI_ACCOUNT_STAND_IN);
  // A write in any process (the app, a worker) clears what every process cached of it.
  shareCacheInvalidations(adapters.pubsub);
  // OpenRouter's public model list (ADR 0087): read only while a workspace has an OpenRouter key.
  enableOpenRouterModels(fetch);
  // The newest model list read before this start, before anything asks for a model (docs/adr/doug-0225-model-list-feed.md).
  const modelFeed = modelFeedSourceOf(config);
  if (modelFeed) {
    await loadModelFeed(database.db, modelFeed.publicKey).catch((error) =>
      log.warn("model list not loaded", { error: String(error) }),
    );
  }
  applyBootSwitches(config);
  enableAccountContacts(config.PUBLIC_URL, adapters.email);
  if (config.OPERATOR_API_TOKEN) {
    // Before the API serves a page: a caller restarting after a restore must find these rows first.
    const adopted = await adoptRestoredOperatorEvents(database.db);
    if (adopted > 0) log.info("operator events from a restored dump moved to the front of the feed", { adopted });
  }
  const webDir = resolve(config.WEB_DIR);
  const emailArt = await emailArtFor(config.PUBLIC_URL, existsSync(webDir) ? webDir : undefined, config.EMAIL_ART);
  const because = {
    attach: "EMAIL_ART=attach",
    blocked: "PUBLIC_URL's host is private",
    unreachable: "PUBLIC_URL's host didn't resolve, until a restart",
  };
  const pictures = {
    from: emailArt.base ?? "attached to each message",
    ...(emailArt.attached && { because: because[emailArt.attached] }),
  };
  // A failed lookup attaches them for the whole run, though the host may well be public.
  if (emailArt.attached === "unreachable") log.warn("email pictures", pictures);
  else log.info("email pictures", pictures);
  // One missing picture leaves them all linked, even where they should go attached (`emailArtFor`).
  const missing = EMAIL_PICTURES.filter((f) => !existsSync(join(webDir, "email", f)));
  if (missing.length > 0) {
    log.warn("emails' pictures not found: they won't show", { dir: join(webDir, "email"), missing });
  }
  // The Doug's browser on this server (docs/adr/doug-0062-doug-server-browser.md): off without agent-browser or Chrome.
  // Its pages may leave through the workspace's fixed IP (docs/adr/doug-0075-ip-fixo.md), read once the engine exists.
  let fixedIpOf: ReturnType<typeof buildEngine>["fixedIp"] | null = null;
  const serverBrowser = await startServerBrowser(config, log, {
    upstream: async (orgId) => (fixedIpOf ? fixedIpOf.upstream(orgId) : null),
    failing: (orgId) => void fixedIpOf?.failing(orgId).catch(() => undefined),
  }).catch((error: unknown) => {
    log.warn("server browser didn't start", { error: String(error) });
    return null;
  });
  // Firecrawl Local for agents' web reading (docs/adr/doug-0113-firecrawl-local.md): off without its program.
  const firecrawlLocal = await startFirecrawlLocal(config, log);
  const engine = buildEngine({
    db: database.db,
    config,
    adapters,
    modelProviders,
    serverBrowser,
    firecrawlLocal,
    onTiming: (name, ms, attrs) => log.info("latency", { metric: name, ms, ...attrs }),
    onRunProfile: (p) => log.debug("run profile", p),
    emailArt,
    log,
    errors,
  });
  fixedIpOf = engine.fixedIp;
  // The saved Jev key, before anything calls Jev (vision reads it synchronously); the saved GitHub App likewise.
  await engine.jevKey.ready();
  await engine.githubApp.ready();
  await engine.speech.ready();
  log.info("voice messages", { engines: engine.speech.chain().map((e) => e.id) });
  const vectors = engine.embeddings;
  if (config.EMBEDDINGS_PROVIDER !== "none" && !vectors) {
    const missing = config.EMBEDDINGS_PROVIDER === "voyage" ? "VOYAGE_API_KEY" : "EMBEDDINGS_URL";
    log.warn("search goes on words alone", {
      because: `EMBEDDINGS_PROVIDER=${config.EMBEDDINGS_PROVIDER} needs ${missing}`,
    });
  }
  // Boot backfills are assembled here and executed sequentially after `Bun.serve` is listening (guarded by a
  // non-blocking Postgres advisory lock + one-shot completion watermarks in `drizzle.__boot_backfills`) so startup
  // never stampedes the DB pool at T=0 or re-runs completed historical migrations on every deploy.
  const bootBackfillTasks: BootBackfillTask[] = [
    {
      // Calls MillionSend once per mailbox left from the withdrawn path (ADR 0102); only watermark once all webhooks clear.
      key: "retire_millionsend_mailboxes_v1",
      oneShot: true,
      run: async () => {
        const r = await retireMillionSendMailboxes({ db: database.db, keyWrappers: engine.mail.keyWrappers });
        if (r.checked > 0) {
          log.info("MillionSend mailboxes disconnected", { checked: r.checked, webhooksLeft: r.webhooksLeft });
        }
        return r.webhooksLeft.length === 0;
      },
      onError: (error) => log.warn("MillionSend mailboxes cleanup failed", { error: String(error) }),
    },
    {
      // Every workspace made before the right hand gets one (ADR 0137); one query once they all have it.
      key: "ensure_right_hands",
      oneShot: false,
      run: async () => {
        const made = await ensureRightHands(database.db);
        if (made > 0) log.info("right hands created", { made });
      },
      onError: (error) => log.warn("right hands backfill failed", { error: String(error) }),
    },
    {
      // Once (ADR 0167): untrusted memories saved from a person's own words are trusted again, and how-tos agents
      // worked out between themselves that name nobody reach their other work.
      key: "backfill_memory_trust_v1",
      oneShot: true,
      run: async () => {
        const r = await backfillMemoryTrust(database.db);
        if (Object.keys(r.changed).length > 0) log.info("memory trust re-derived", { ...r });
        const widened = await widenDmHowTos(database.db);
        if (widened > 0) log.info("how-tos out of agents' DMs", { widened });
      },
      onError: (error) => log.warn("memory backfill failed", { error: String(error) }),
    },
    ...(vectors?.kinds
      ? [
          {
            // What this model hasn't embedded yet gets its vectors, a reindex per workspace (ADR 0167).
            key: "queue_embedding_backfill",
            oneShot: false,
            run: async () => {
              const kinds = vectors.kinds;
              if (!kinds) return;
              const queued = await queueEmbeddingBackfill(database.db, {
                model: vectors.provider.model,
                kinds,
              });
              if (queued > 0) {
                log.info("embeddings backfill queued", { workspaces: queued, model: vectors.provider.model });
              }
            },
            onError: (error: unknown) => log.warn("embeddings backfill failed", { error: String(error) }),
          } satisfies BootBackfillTask,
        ]
      : []),
    {
      // Tasks' comments from before their conversations move into them once (ADR 0145).
      key: "move_issue_comments_v1",
      oneShot: true,
      run: async () => {
        const moved = await moveIssueComments(database.db);
        if (moved > 0) log.info("task comments moved to conversations", { moved });
      },
      onError: (error) => log.warn("task comments move failed", { error: String(error) }),
    },
    {
      // Files agents saved in rooms no person reads go to the person they worked for (ADR 0111).
      key: "surface_room_files",
      oneShot: false,
      run: async () => {
        const moved = await surfaceRoomFiles(database.db);
        if (moved > 0) log.info("files moved out of agent rooms", { moved });
      },
      onError: (error) => log.warn("files move out of agent rooms failed", { error: String(error) }),
    },
    ...(serverLending()
      ? [
          {
            // Where this server lends (ADR 0237), each owner of a computer paired before hears it once.
            key: "notice_lending_computers",
            oneShot: false,
            run: async () => {
              const told = await noticeLendingComputers(database.db);
              if (told > 0) log.info("lending computers' owners told", { told });
            },
            onError: (error: unknown) => log.warn("lending computers' notice failed", { error: String(error) }),
          } satisfies BootBackfillTask,
        ]
      : []),
    {
      // Idempotent: open reviews whose latest version's files were already trashed leave "Para ver".
      key: "archive_reviews_with_removed_files",
      oneShot: false,
      run: async () => {
        const archived = await archiveReviewsWithRemovedFiles(database.db);
        if (archived > 0) log.info("reviews archived for removed files", { archived });
      },
      onError: (error) => log.warn("reviews archive backfill failed", { error: String(error) }),
    },
    {
      // The audit trail's one-time chaining and twin-loop correction (doug-0152).
      key: "prepare_audit_trail_v1",
      oneShot: true,
      run: async () => {
        await prepareAuditTrail(database.db, log);
      },
      onError: (error) => log.error("audit trail preparation failed", { error }),
    },
  ];
  // A worker (`SERVER_ROLE=worker`) runs jobs only: no app, API, sockets or usage report, its health check alone. Its
  // runs reach computers through the process that holds their socket (`machine_rpc`).
  const worker = config.SERVER_ROLE === "worker";
  const slots = { quick: config.OUTBOX_QUICK_SLOTS, long: config.OUTBOX_MAX_IN_FLIGHT - config.OUTBOX_QUICK_SLOTS };
  const limitBytes = process.constrainedMemory() || totalmem();
  const containerLimit = limitBytes < totalmem();
  const memoryBytes = memoryBudget({
    limitBytes,
    rssBytes: process.memoryUsage().rss,
    freeBytes: freemem(),
  });
  const outbox = {
    maxInFlight: config.OUTBOX_MAX_IN_FLIGHT,
    quickSlots: config.OUTBOX_QUICK_SLOTS,
    ...(worker && { skipKinds: APP_JOB_KINDS }),
    // The built-in database is one process's, on one computer: its slots stay where they start.
    ...(database.client && {
      limits: laneLimits(
        slots,
        {
          memoryBytes,
          rssBytes: process.memoryUsage().rss,
          dbConnections: config.DATABASE_POOL_MAX,
          cpus: cpuBudget(),
        },
        config.OUTBOX_MAX_IN_FLIGHT_CEILING,
      ),
      memoryBytes,
      // With a limit of the container's own, the browsers and ffmpeg beside this process count against it too.
      ...(containerLimit && { memoryHeld: cgroupMemoryHeld }),
    }),
  };
  log.info("job slots", { start: slots, upTo: outbox.limits ?? "fixed", memoryBytes, role: config.SERVER_ROLE });
  // Files the portal's cards carry open for every agent of its workspace (docs/adr/doug-0071-doug-reads-everything.md).
  setPortalCardFiles(portalCardFilesOf(adapters.approvalPortal ?? null));
  // SVG pictures drawn as PNGs for exports and models (ADR 0196 §8); without it they are left out of those.
  if (!(await enableSvgRasterizer())) log.warn("svg pictures", { drawn: false, because: "resvg didn't load" });
  // The restart hold reads the workers (their long jobs) and the workers' pump reads the hold on its first turn,
  // before the hold below exists: declared first, nothing is held until it is made (ADR doug-0005).
  let restartHold: ReturnType<typeof createRestartHold> | undefined;
  // Each workspace's own computer on this host (docs/adr/doug-0068-agent-as-cli-session.md, addendum 2026-11-27).
  const sandboxes =
    config.MACHINE_PROVISIONING === "server"
      ? createProcessSandboxLauncher({
          root: config.SERVER_SANDBOX_DIR,
          serverUrl: config.PUBLIC_URL,
          command: config.SERVER_SANDBOX_RUNNER.split(/\s+/).filter(Boolean),
          log: (line) => log.info(line),
        })
      : undefined;
  const workers = startWorkers({
    db: database.db,
    marketplaceFeed: marketplaceFeedSourceOf(config),
    modelFeed,
    ...(sandboxes ? { sandboxes } : {}),
    house: engine.house,
    walletCharges: engine.walletCharges,
    walletRelayVoice: config.WALLET_RELAY_SERVE === "on" ? (engine.walletRelayServices.voice ?? null) : null,
    walletRelayServe: config.WALLET_RELAY_SERVE === "on",
    walletReclaim:
      config.WALLET_RELAY_SERVE === "on" && walletMode === "direct" && adapters.zimMedia
        ? {
            db: database.db,
            media: adapters.zimMedia,
            forgetBalances: (prefix) => engine.walletCharges?.forgetBalances(prefix),
            failed: (error, from, to) =>
              log.warn("wallet relay: credits not moved yet", { from, to, error: String(error) }),
          }
        : null,
    walletRelayHello: adapters.walletRelay ? async () => adapters.walletRelay?.hello() : null,
    phoneRelay: engine.phone.relay ? engine.phone : null,
    handlers: engine.handlers,
    pubsub: adapters.pubsub,
    context: engine.context,
    artifacts: engine.artifacts,
    feedbackFiles: { db: database.db, blobs: adapters.platformBlobs },
    voice: engine.voice,
    approvalDigest: { publicUrl: config.PUBLIC_URL, afterHours: config.APPROVAL_REMINDER_HOURS },
    mail: { deps: engine.mail, pollSeconds: config.MAIL_POLL_SECONDS },
    agentMailRelay: adapters.mail?.agentMail?.mode === "relay" ? adapters.mail.agentMail : null,
    agentMailRelayServe:
      adapters.mail?.agentMail?.mode === "direct" && agentMailRelayServing(config)
        ? { blobs: adapters.mail.agentMail.blobs }
        : null,
    approvalPortal: adapters.approvalPortal ?? undefined,
    ...(adapters.approvalPortalEmbedded ? { approvalPortalEmbedded: true } : {}),
    connectors: engine.connectorDeps,
    browserLive: engine.browserLive,
    desktops: engine.desktops,
    machines: engine.machineHub,
    ...(config.OPS_REPORT_EMAIL?.length
      ? { opsReport: { to: config.OPS_REPORT_EMAIL, publicUrl: config.PUBLIC_URL } }
      : {}),
    outbox,
    holdLong: () => restartHold?.held() ?? false,
    builtInDatabase: !database.client,
    companyRequestsRetentionDays: config.COMPANY_REQUESTS_RETENTION_DAYS,
    retention: { outboxDays: config.OUTBOX_RETENTION_DAYS, runStepsDays: config.AGENT_RUN_STEPS_RETENTION_DAYS },
    carry: carryDepsOf({
      db: database.db,
      config,
      adapters,
      blobs: engine.artifacts?.blobs,
      net: { allowPrivate: allowsPrivateEndpoints(config) },
    }),
    errors,
    liveActivities: adapters.liveActivities ?? null,
    auditCheckpoints: {
      keys: { keyWrapper: adapters.keyWrapper, keyWrappers: [adapters.keyWrapper, ...adapters.legacyKeyWrappers] },
      sink: config.AUDIT_CHECKPOINT_SINK_URL ? createWebhookCheckpointSink(config.AUDIT_CHECKPOINT_SINK_URL) : null,
    },
    log,
  });
  engine.liveVoice.wakeWorkers = workers.wakeAll;
  // A restart announced ahead (ADR doug-0005): no long job starts here, runs stop at their next step.
  const hold = createRestartHold({
    longInFlight: () => workers.longInFlight(),
    runsHere: activeRunCount,
    holdRuns: holdRunsForRestart,
    log,
  });
  restartHold = hold;
  const telemetry = worker ? null : startTelemetry({ db: database.db, config, log });
  const clientVitalsTimer = worker
    ? null
    : setInterval(() => {
        // The apps' starts, step by step and by build, in the log: what two builds did at start, side by side (ADR 0268).
        for (const line of clientVitals.takeStartups()) log.info("client startups", { ...line });
        const vitals = clientVitals.take();
        if (vitals) log.info("client vitals", { vitals });
      }, 60_000);
  clientVitalsTimer?.unref?.();
  // Each API route's p50/p95 in the log every 10 minutes: where the server's own time goes (`http/route-timings.ts`).
  const routeTimings = createRouteTimings({ log });
  const routeTimingsTimer = setInterval(() => {
    const routes = routeTimings.take();
    if (routes.length > 0) log.info("http route timings", { minutes: 10, routes });
  }, ROUTE_TIMINGS_EVERY_MS);
  routeTimingsTimer.unref?.();
  // Whether a newer DougBot server is out, once a day (docs/adr/doug-0071-outdated-server-notice.md).
  const serverCheck = worker ? null : startServerUpdateCheck({ db: database.db, config, log });

  const auth = createAuth({
    db: database.db,
    config,
    log,
    emailDelivers: adapters.email.delivers,
    rateLimiter: adapters.rateLimiter,
    humanCheck: adapters.humanCheck,
    pubsub: adapters.pubsub,
  });
  let stopping = false;
  const app = createApp({
    routeTimings,
    edition,
    version,
    modules,
    client,
    draining: () => stopping,
    restart: () => hold.state(),
    moduleContext: ctx,
    services: {
      db: database.db,
      auth,
      config,
      adapters,
      wakeWorkers: workers.wakeAll,
      firecrawlLocal,
      // Native mode alone answers only its own loopback names: it is a person's computer (doug-0154).
      personalComputer: ownHostsOnly,
      publicTunnelStatus: publicTunnel?.status,
      publicTunnelAlias: publicTunnel?.alias,
      reserveTunnelAlias: publicTunnel?.reserve,
      extras: {
        embed: engine.gateway.embed,
        storage: engine.storage,
        artifacts: engine.artifacts,
        context: engine.context,
        sandbox: engine.sandbox,
        browserLive: engine.browserLive,
        streams: engine.streams,
        router: engine.router,
        jevKey: engine.jevKey,
        gifKey: gifKey ?? undefined,
        githubApp: engine.githubApp,
        speech: engine.speech,
        voice: engine.voice,
        liveVoice: engine.liveVoice,
        house: engine.house,
        wallet: engine.wallet,
        walletRelayServices: engine.walletRelayServices,
        fixedIp: engine.fixedIp,
        phone: engine.phone,
        meetings: engine.meetings,
        meetingsHub: engine.meetingsHub,
        videoReviews: engine.videoReviews,
        whatsappAgent: engine.whatsappAgent,
        gitProxy: engine.gitProxy,
        pushRelaySender,
        live: engine.live,
        liveDeps: engine.liveDeps,
      },
    },
    log,
    pingDatabase: database.ping,
    webDir: existsSync(webDir) ? webDir : undefined,
  });
  if (!worker && !existsSync(webDir)) log.warn("web app not found; serving API only", { webDir });

  // Live files' sockets (ADR 0196 §3): one per open spreadsheet, presentation or canvas.
  const liveSockets = createLiveSockets({
    db: database.db,
    auth,
    config,
    pubsub: adapters.pubsub,
    rateLimiter: adapters.rateLimiter,
    docs: engine.live,
    artifacts: engine.artifacts,
    log,
  });
  // The wallet relay's voice sockets (docs/adr/doug-0135-doug-wallet.md §8.2, §8.3), only where the relay is mounted.
  const ownWallet = engine.wallet?.wallet;
  const walletRelayVoice =
    config.WALLET_RELAY_SERVE === "on" && ownWallet?.charges && ownWallet.mode === "direct"
      ? walletRelayVoiceSockets({
          db: database.db,
          config,
          charges: ownWallet.charges,
          media: ownWallet.media,
          wallet: ownWallet,
          rateLimiter: adapters.rateLimiter,
          log,
          services: engine.walletRelayServices,
        })
      : null;
  const realtime = createRealtime({
    db: database.db,
    auth,
    config,
    log,
    ...adapters,
    machines: createMachineSockets(engine.machineHub),
    browserLive: engine.browserLive,
    liveVoice: engine.liveVoice,
    streams: createStreamSockets({ db: database.db, auth, config, broker: engine.streams }),
    live: liveSockets,
    ...(walletRelayVoice ? { walletRelayVoice } : {}),
    typing: (where) => void engine.cliPrewarm.typing(where).catch(() => undefined),
  });
  const appsSite = createAppsSite({
    db: database.db,
    config,
    adapters,
    webDir: existsSync(webDir) ? webDir : undefined,
    log,
  });
  const publicUrl = new URL(config.PUBLIC_URL);
  const ownHosts = ownHostsOnly
    ? new Set([`127.0.0.1:${config.PORT}`, `localhost:${config.PORT}`, publicUrl.host])
    : null;
  /**
   * A 421 for a name not its own; and a page opened at another of its own names goes to `PUBLIC_URL`,
   * the only origin that sign-in and saving accept. Temporary: `PUBLIC_URL` changes with Tailscale.
   */
  const ownHostAnswer = (req: Request) => {
    const host = req.headers.get("host") ?? "";
    if (!ownHosts || host === publicUrl.host) return null;
    if (!ownHosts.has(host)) return new Response("This server answers only at its own address.\n", { status: 421 });
    if (req.method !== "GET" || !req.headers.get("accept")?.includes("text/html")) return null;
    const { pathname, search } = new URL(req.url);
    return Response.redirect(new URL(pathname + search, publicUrl).href, 302);
  };
  // A worker answers its health check alone: the image's check reads it, and a deploy waits for it.
  const server = worker
    ? Bun.serve({
        hostname: config.HOST,
        port: config.PORT,
        fetch: workerHealth({
          version,
          edition,
          modules: modules.map((m) => m.name),
          pingDatabase: database.ping,
          draining: () => stopping,
          restart: () => hold.state(),
        }),
      })
    : Bun.serve<SocketData>({
        hostname: config.HOST,
        port: config.PORT,
        // Bun's default (10 s) cuts a request still waiting on its answer: opening a site in an agent's
        // browser waits for the page, and a closed browser starts first (up to 90 s on the computer).
        idleTimeout: 120,
        // A conversation's file streams in up to 2 GB; each route still caps its own body (`apiBodyLimit`).
        maxRequestBodySize: SERVER_BODY_BYTES,
        fetch: (req, srv) => {
          // Before anything reads it: who the client is, as the connection says unless a proxy opened it.
          settleForwardedHeaders(
            req.headers,
            srv.requestIP(req)?.address,
            config.TRUSTED_PROXIES,
            config.TRUSTED_PROXIES_STRICT === "on",
          );
          // A published app's address (docs/adr/doug-0191-published-apps.md): all of it answered there, so no route, page
          // or socket of the workspace is ever at it.
          if (appsSite.ownsHost(req)) return appsSite.fetch(req);
          // A conversation's file of up to 2 GB or a portal send streaming a large video can outlast the idle limit.
          const pathname = new URL(req.url).pathname;
          if (req.method === "POST" && (FILE_UPLOAD_PATH.test(pathname) || PORTAL_SEND_PATH.test(pathname))) {
            srv.timeout(req, 0);
          }
          // A computer's file: its bytes are stored before the answer, which a large video can keep quiet past the limit.
          if (req.method === "PUT" && MACHINE_UPLOAD_PATH.test(pathname)) srv.timeout(req, 0);
          return publicTunnel?.guard(req) ?? ownHostAnswer(req) ?? realtime.fetch(req, srv, (r) => app.fetch(r));
        },
        websocket: realtime.websocket,
        // What the HTTP app doesn't answer itself: a WebSocket upgrade that failed before the socket opened.
        error(error) {
          log.error("request failed", { error, stack: error.stack });
          return new Response("Something went wrong on our side\n", { status: 500 });
        },
      });
  log.info(worker ? "running jobs only, answering /api/health alone (SERVER_ROLE=worker)" : "listening", {
    url: `http://${config.HOST}:${config.PORT}`,
  });
  const relay = !worker && config.TUNNEL_RELAY_SERVE === "on" ? tunnelService(database.db, config) : null;
  let sweeping = false;
  const sweepTimer = relay
    ? setInterval(() => {
        if (sweeping || stopping) return;
        sweeping = true;
        void relay
          .sweep()
          .then((failed) => {
            if (failed) log.warn("tunnel cleanup will be retried", { failed });
          })
          .catch(() => log.warn("could not check inactive tunnels"))
          .finally(() => {
            sweeping = false;
          });
      }, 60_000)
    : null;
  // Listening first: run all boot backfills sequentially behind a non-blocking advisory lock after a short defer so
  // `/api/health` and first requests never contend with startup table scans.
  let bootBackfillsInFlight: Promise<unknown> | null = null;
  const bootBackfillsTimer = setTimeout(() => {
    if (stopping) return;
    bootBackfillsInFlight = runBootBackfills({
      db: database.db,
      client: database.client,
      log,
      shouldStop: () => stopping,
      tasks: bootBackfillTasks,
    })
      .catch((error: unknown) => log.warn("boot backfills failed", { error: String(error) }))
      .finally(() => {
        bootBackfillsInFlight = null;
      });
  }, 1_000);
  bootBackfillsTimer.unref?.();
  const operator = worker
    ? null
    : serveOperatorApi({
        db: database.db,
        config,
        version: release,
        log,
        pubsub: adapters.pubsub,
        hub: engine.machineHub,
        emails: adapters.email.delivers,
        humanCheck: adapters.humanCheck,
        sessions: engine.sessions,
        composio: config.COMPOSIO_API_KEY ? (adapters.mail?.composio?.client ?? null) : null,
      });
  if (operator) {
    log.info("operator API listening", { url: `http://${config.HOST}:${operator.port}${OPERATOR_API_PREFIX}` });
  }
  if (engine.sessions) log.info("session screening on: screens are read while people are in control (ADR 0076)");

  for (const module of modules) await module.onStart?.(ctx);

  // External meeting bot pull loop (docs/adr/doug-0126-meeting-bot.md, doug-0238): independent per-session polling
  // tasks so one quiet 8 s long-poll never delays another active call's wake-word detection or cancellation. Auto-join
  // and missing transcript recovery run on a separate 30 s maintenance timer.
  const meetingPoller = createMeetingSessionPoller(engine.meetings, engine.machineHub.replicaId, {
    waitSec: 8,
    maxConcurrent: 10,
    isPaused: () => stopping || hold.held(),
  });
  meetingPoller.start(1_500);

  const MEETING_MAINT_BASE_MS = 30_000;
  const MEETING_MAINT_MAX_MS = 300_000;
  let meetingMaintDelay = MEETING_MAINT_BASE_MS;
  let meetingMaintScheduledDelay = 0;
  let meetingMaintTimer: ReturnType<typeof setTimeout> | null = null;
  let meetingMaintInFlight: Promise<void> | null = null;
  const scheduleMeetingMaint = (delayMs: number) => {
    if (stopping) return;
    if (meetingMaintTimer) {
      clearTimeout(meetingMaintTimer);
      meetingMaintTimer = null;
    }
    meetingMaintScheduledDelay = delayMs;
    meetingMaintTimer = setTimeout(() => {
      meetingMaintTimer = null;
      meetingMaintScheduledDelay = 0;
      if (stopping) return;
      if (hold.held()) {
        scheduleMeetingMaint(5_000);
        return;
      }
      let worked = 0;
      let hasUpcoming = false;
      meetingMaintInFlight = (async () => {
        worked += await saveMissingTranscripts(engine.meetings).catch((error: unknown) => {
          log.warn("saving missing transcripts failed", { error: String(error) });
          return 0;
        });
        if (!stopping && !hold.held()) {
          worked += await sweepMeetingActions(engine.meetings).catch(() => {
            log.warn("meeting action sweep failed");
            return 0;
          });
        }
        if (!stopping && !hold.held() && adapters.meeting) {
          worked += await autoJoinDueMeetings(engine.meetingsHub, {
            onUpcoming: () => {
              hasUpcoming = true;
            },
          }).catch((error: unknown) => {
            log.warn("meeting auto-join failed", { error: String(error) });
            return 0;
          });
        }
      })().finally(() => {
        meetingMaintInFlight = null;
        if (worked > 0 || hasUpcoming) {
          meetingMaintDelay = MEETING_MAINT_BASE_MS;
          scheduleMeetingMaint(MEETING_MAINT_BASE_MS);
        } else {
          const nextDelay = meetingMaintDelay;
          meetingMaintDelay = Math.min(MEETING_MAINT_MAX_MS, meetingMaintDelay * 2);
          scheduleMeetingMaint(nextDelay);
        }
      });
    }, delayMs);
    meetingMaintTimer.unref?.();
  };
  const offMeetingMaintWake = adapters.pubsub.subscribe(MEETING_POLLER_WAKE_TOPIC, () => {
    if (stopping) return;
    meetingMaintDelay = MEETING_MAINT_BASE_MS;
    if (meetingMaintTimer && meetingMaintScheduledDelay > MEETING_MAINT_BASE_MS) {
      scheduleMeetingMaint(MEETING_MAINT_BASE_MS);
    }
  });
  scheduleMeetingMaint(15_000);

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    clearTimeout(bootBackfillsTimer);
    offMeetingMaintWake();
    if (meetingMaintTimer) clearTimeout(meetingMaintTimer);
    if (sweepTimer) clearInterval(sweepTimer);
    await publicTunnel?.stop().catch(() => log.warn("could not stop the public address connector"));
    log.info("shutting down", { signal });
    // No new jobs, from now on: one started during the delay below would be cut by the drain.
    workers.stop();
    sandboxes?.stopAll();
    // The switch is the process's: a server started after this one sets its own.
    allowPrivateOutbound(false);
    setServerLending(false);
    // `/api/health` answers 503 from now on: the proxy's health check takes this instance out before it stops
    // listening, and holds new requests for the next one instead of failing them.
    if (config.SHUTDOWN_DELAY_MS > 0) await Bun.sleep(config.SHUTDOWN_DELAY_MS);
    // HTTP stops taking requests (the new deploy serves them). Not awaited: the
    // promise resolves only once every socket is closed, and browser tabs never close theirs.
    telemetry?.stop();
    if (clientVitalsTimer) clearInterval(clientVitalsTimer);
    clearInterval(routeTimingsTimer);
    serverCheck?.stop();
    dougUnlock?.stop();
    void server?.stop();
    void operator?.stop();
    // Runners reconnect to the next instance, and people's desktops and terminals open again there.
    await engine.machineHub.stop();
    engine.streams.stop();
    // People's live files open again on the next instance; what their apps sent that isn't stored yet goes again from
    // their state vectors there. The documents stay here for the agents' tools in the runs still finishing.
    liveSockets.stop();
    // Runs in progress get up to 20 s to finish; the rest are checkpointed and resume on the next instance. The other
    // jobs running here get as long, 5 s at least, then go back to the queue, due at once, instead of waiting out
    // their lease. A task's call cut by the stop is sent again to the next instance, which answers it from what is
    // stored: the calls still running here get as long too, 5 s at least, to store their answers. All at once, so the
    // whole stop fits the container's stop grace (40 s in docker-compose.yml).
    const runs = drainLocalRuns(RUN_DRAIN_MS);
    const [interrupted, handed] = await Promise.all([
      runs,
      workers.drain(Promise.all([runs, Bun.sleep(JOB_DRAIN_MS)])).catch((error: unknown) => {
        log.warn("couldn't hand this instance's jobs back: they come back when their lease ends", {
          error: String(error),
        });
        return 0;
      }),
      engine.machineHub.drain(MCP_DRAIN_MS),
    ]);
    if (interrupted.length > 0) log.info("runs handed back for the next instance", { runs: interrupted });
    if (handed > 0) log.info("jobs handed back for the next instance", { jobs: handed });
    // What live files hold that isn't stored yet is stored, now that no run here changes them (ADR 0196 §4).
    await engine.live.stop().catch((error: unknown) => log.warn("live files' last changes failed", { error }));
    // Drain active meeting polls and speech lanes so in-flight wallet charges settle cleanly before DB close.
    await Promise.allSettled([
      meetingPoller.stopAndDrain(4_000),
      drainActiveMeetingSpeech(4_000),
      ...(meetingMaintInFlight ? [Promise.race([meetingMaintInFlight, Bun.sleep(4_000)])] : []),
      ...(bootBackfillsInFlight ? [Promise.race([bootBackfillsInFlight, Bun.sleep(2_000)])] : []),
    ]);
    engine.closeMeetingResources();
    // Browser tabs, left open so they saw those runs finish, reconnect to the next instance.
    await server?.stop(true);
    for (const module of modules) await module.onStop?.();
    // The Doug's Chromes close with the server; their profiles stay for the next one.
    await serverBrowser?.close().catch(() => undefined);
    await firecrawlLocal?.close().catch(() => undefined);
    await adapters.pubsub.close?.();
    await database.close();
    await log.flush(EXIT_FLUSH_MS);
    process.exit(0);
  };
  const stop = (signal: string) =>
    void shutdown(signal).catch(async (error: unknown) => {
      log.error("shutdown failed", { error });
      await log.flush(EXIT_FLUSH_MS);
      process.exit(1);
    });
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  // The deploy announces its restart ahead (ADR doug-0005); Windows has no SIGUSR2 (the desktop app's server).
  if (process.platform !== "win32") process.on("SIGUSR2", () => hold.hold());
  // Once it serves, a stray rejection or exception (a database blip under a callback nobody awaits) is logged
  // instead of ending the process with every run in progress. Not before: a failed boot must still exit, and a
  // rejected top-level `await startServer()` would come here and leave the process hanging.
  process.on("unhandledRejection", (reason) =>
    log.error("unhandled rejection", { error: reason, stack: (reason as Error | null)?.stack, unhandled: true }),
  );
  process.on("uncaughtException", (error) =>
    log.error("uncaught exception", { error, stack: error.stack, unhandled: true }),
  );

  void publicTunnel?.start();
  return { server, config };
}

/**
 * The exit code of a database another build (agentes.chat, a fork) migrated: no version of this one will ever open it,
 * so the desktop app stops trying and asks what to do with it (`OTHER_BUILD` in its `local-server.ts`).
 */
export const EXIT_OTHER_BUILD = 6;

/**
 * The database steps of boot, shared with `main.ts migrate`: pending
 * migrations (unless `migrate` is false), then the upcoming `messages`
 * partitions. Exits 1 when the database's migrations don't match this build,
 * `EXIT_OTHER_BUILD` when another build migrated it.
 */
export async function prepareDatabase(database: DatabaseHandle, log: Logger, migrate = true) {
  if (migrate) {
    log.info("applying database migrations");
    try {
      await database.migrate();
    } catch (error) {
      if (error instanceof MigrationMismatchError) {
        // Never re-run or skip a changed migration against a real database.
        log.error("refusing to migrate: the database's migrations don't match this build", {
          reason: error.message,
          error,
        });
        await log.flush(EXIT_FLUSH_MS);
        process.exit(error.kind === "other_build" ? EXIT_OTHER_BUILD : 1);
      }
      throw error;
    }
  }
  await ensureMessagePartitions(database.db);
  // The Doug team's material out of rows made before it was kept by reference (docs/adr/doug-0063-protected-house-material.md).
  const protectedNow = await protectHouseMaterial(database.db);
  if (protectedNow.agents + protectedNow.skills > 0) log.info("house material kept by reference", protectedNow);
  const synced = await syncHouseAgentSkills(database.db);
  if (synced.created + synced.linked + synced.descriptions > 0) log.info("house agent skills synced", synced);
}

export interface BootBackfillTask {
  key: string;
  /** When true, completion is persisted in `drizzle.__boot_backfills` so warm restarts skip the scan. */
  oneShot: boolean;
  /** Return `false` to indicate incomplete work (e.g. partial remote cleanup) so the watermark is not recorded yet. */
  run: () => Promise<boolean> | Promise<void>;
  onError?: (error: unknown) => void;
}

export interface BootBackfillsResult {
  ran: string[];
  skippedCompleted: string[];
  skippedStopped: string[];
  skippedByLock: boolean;
}

const BOOT_BACKFILLS_LOCK_CLASS = 20261229;
const BOOT_BACKFILLS_LOCK_KEY = 701;

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[];
}

/**
 * Runs server boot backfills strictly sequentially behind a non-blocking Postgres advisory lock and skips already
 * completed one-shot historical backfills recorded in `drizzle.__boot_backfills`.
 */
export async function runBootBackfills(input: {
  db: DatabaseHandle["db"];
  client?: DatabaseHandle["client"];
  log: Pick<Logger, "warn" | "info">;
  shouldStop?: () => boolean;
  tasks: BootBackfillTask[];
}): Promise<BootBackfillsResult> {
  const result: BootBackfillsResult = {
    ran: [],
    skippedCompleted: [],
    skippedStopped: [],
    skippedByLock: false,
  };
  if (input.shouldStop?.() || input.tasks.length === 0) return result;

  const executeTasks = async () => {
    await input.db.execute(sql`create schema if not exists drizzle`);
    await input.db.execute(sql`
      create table if not exists drizzle.__boot_backfills (
        key text primary key,
        completed_at timestamptz not null default now()
      )
    `);
    const existing = rowsOf<{ key: string }>(await input.db.execute(sql`select key from drizzle.__boot_backfills`));
    const completed = new Set(existing.map((r) => r.key));
    for (const task of input.tasks) {
      if (input.shouldStop?.()) {
        result.skippedStopped.push(task.key);
        continue;
      }
      if (task.oneShot && completed.has(task.key)) {
        result.skippedCompleted.push(task.key);
        continue;
      }
      try {
        const done = await task.run();
        result.ran.push(task.key);
        if (task.oneShot && done !== false) {
          await input.db.execute(
            sql`insert into drizzle.__boot_backfills (key) values (${task.key}) on conflict (key) do nothing`,
          );
          completed.add(task.key);
        }
      } catch (error: unknown) {
        if (task.onError) task.onError(error);
        else input.log.warn("boot backfill task failed", { key: task.key, error: String(error) });
      }
    }
  };

  if (!input.client) {
    await executeTasks();
    return result;
  }

  const reserved = await input.client.reserve();
  try {
    const [lockRow] = await reserved<{ locked: boolean }[]>`
      select pg_try_advisory_lock(${BOOT_BACKFILLS_LOCK_CLASS}, ${BOOT_BACKFILLS_LOCK_KEY}) as locked
    `;
    if (!lockRow?.locked) {
      result.skippedByLock = true;
      return result;
    }
    try {
      await executeTasks();
    } finally {
      await reserved`select pg_advisory_unlock(${BOOT_BACKFILLS_LOCK_CLASS}, ${BOOT_BACKFILLS_LOCK_KEY})`.catch(
        () => undefined,
      );
    }
  } finally {
    reserved.release();
  }
  return result;
}

/**
 * The audit trail's chain over rows written before it, then the correction of the 2026-11-17 twin loop, each once
 * (docs/adr/doug-0152-auditable-ai-governance.md). Run after the server listens, in the background: a long trail
 * takes a while, and nothing waits on it. Rows written meanwhile chain on the head as usual and the older rows are
 * chained after them under the same lock, so the workspace still has one chain (`chainBackfill`).
 */
export async function prepareAuditTrail(db: DatabaseHandle["db"], log: Logger) {
  const chained = await chainEveryBackfill(db);
  if (chained > 0) log.info("audit rows chained", { rows: chained });
  const annotated = await annotateTwinLoop(db);
  if (annotated > 0) log.info("audit trail annotated: 2026-11-17 twin loop", { workspaces: annotated });
  // ...and filed once in each such workspace's AI incident register, linked to those annotations.
  const filed = await fileTwinLoopIncidents(db);
  if (filed > 0) log.info("AI incident filed: 2026-11-17 twin loop", { workspaces: filed });
}

/** MillionSend (or another Resend-compatible API) when keyed, else SMTP when `SMTP_URL` is set, else only the log. */
function emailSender(config: Config, log: Logger): EmailSender {
  const from = config.EMAIL_FROM ?? defaultEmailFrom(config.PUBLIC_URL);
  const replyTo = config.EMAIL_REPLY_TO;
  if (config.MILLIONSEND_API_KEY) {
    return createMillionSendSender({
      apiKey: config.MILLIONSEND_API_KEY,
      baseURL: config.MILLIONSEND_API_URL,
      from,
      replyTo,
    });
  }
  if (config.SMTP_URL) return createSmtpEmailSender({ url: config.SMTP_URL, from, replyTo });
  return createLogEmailSender((line, data) => log.info(line, data));
}

/** Our bucket (S3_*) when configured, else a folder on this server (FILES_DIR), else Postgres. */
export function platformBlobStore(config: Config, db: Database) {
  const { S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = config;
  if (!S3_ENDPOINT || !S3_BUCKET || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) {
    return config.FILES_DIR ? createDiskBlobStore(config.FILES_DIR) : createPostgresBlobStore(db);
  }
  return createS3BlobStore({
    endpoint: S3_ENDPOINT,
    region: config.S3_REGION,
    bucket: S3_BUCKET,
    accessKeyId: S3_ACCESS_KEY_ID,
    secretAccessKey: S3_SECRET_ACCESS_KEY,
    pathStyle: config.S3_PATH_STYLE,
  });
}

/** At most one log line this often about push services refusing this server's signature. */
const WEB_PUSH_REFUSED_LOG_MS = 10 * 60_000;

/**
 * Browser push, unless `WEB_PUSH=off`. Endpoints come from browsers, so hosts on our own network are refused;
 * a DNS that doesn't answer is a failure to retry (`resolveHostDns` throws), never a refused host.
 */
function webPushSender(config: Config, db: Database, wrappers: () => KeyWrapper[], log: Logger): WebPushSender | null {
  if (config.WEB_PUSH === "off") return null;
  const sender = createWebPushSender({
    vapid: () => vapidKeys(db, wrappers(), config),
    checkHost: async (host) => {
      const addresses = await resolveHostDns(host);
      if (addresses.length === 0) throw new Error(`no address for ${host}`);
      return !addresses.some(isBlockedAddress);
    },
  });
  // A push service refusing the signature (401/403) keeps the subscription (ADR 0071) and is the operator's to
  // see: for a while after the key changed it's expected, all the time it's this server's key or contact.
  let loggedAt = 0;
  return {
    id: sender.id,
    async send(message) {
      const result = await sender.send(message);
      if (result.unauthorized && Date.now() - loggedAt > WEB_PUSH_REFUSED_LOG_MS) {
        loggedAt = Date.now();
        log.warn("a browser's push service refused this server's Web Push signature", {
          pushService: new URL(message.endpoint).host,
          error: result.error,
          contact: vapidSubject(config),
        });
      }
      return result;
    },
  };
}

/**
 * GIF search (ADR 0091): on DougBot's own servers GIPHY only with `GIPHY_API_KEY`; elsewhere a provider that
 * follows the installation's key (`GIPHY_API_KEY`, or the one its owner adds in Settings), there while it has one,
 * and on a server on DougBot's wallet relay, the relay's GIFs while it has none (docs/adr/doug-0135-doug-wallet.md,
 * addendum 2026-12-11).
 */
function gifProvider(
  config: Config,
  key: () => string | null,
  relay: WalletRelayClient | null,
  db: Database,
): GifProvider | null {
  if (!isAgentesCloud(config.PUBLIC_URL))
    return createKeyedGifs({
      key,
      fallback: relay ? createRelayedGifs({ relay, orgIdProvider: firstWorkspace(db) }) : null,
    });
  return config.GIPHY_API_KEY ? createGiphyGifs({ apiKey: config.GIPHY_API_KEY }) : null;
}

/**
 * The installation's oldest workspace, which a free relayed call names (`x-dougbot-org`, required by the relay and
 * charged nothing): read once it exists, then kept.
 */
function firstWorkspace(db: Database): () => Promise<string | null> {
  let found: string | null = null;
  return async () => {
    if (found) return found;
    const [row] = await db
      .select({ id: schema.organizations.id })
      .from(schema.organizations)
      .orderBy(asc(schema.organizations.createdAt))
      .limit(1);
    found = row?.id ?? null;
    return found;
  };
}

/**
 * Whether this server reaches Composio's apps through DougBot's connector relay: no key of its own, the relay not
 * turned off, and the relay not this server itself (docs/adr/doug-0072-connectors-via-dougbot.md).
 */
export function composioRelayOn(
  config: Pick<Config, "COMPOSIO_API_KEY" | "COMPOSIO_RELAY_URL" | "PUBLIC_URL">,
): config is typeof config & { COMPOSIO_RELAY_URL: string } {
  if (config.COMPOSIO_API_KEY || config.COMPOSIO_RELAY_URL === "off") return false;
  try {
    return new URL(config.COMPOSIO_RELAY_URL).host !== new URL(config.PUBLIC_URL).host;
  } catch {
    return false;
  }
}

/**
 * The meeting bot's bridge (docs/adr/doug-0126-meeting-bot.md), or none. The compose file fills the key from
 * `POSTGRES_PASSWORD` in every install (addendum 2026-12-10), and `meeting-egress` refuses one under 16 characters, so a
 * short one leaves the meeting bot off with a line in the log instead of keeping the app from starting.
 */
export function meetingBridgeOf(
  config: Pick<Config, "MEETING_BRIDGE_URL" | "MEETING_BRIDGE_KEY">,
  log: Pick<Logger, "warn">,
): ReturnType<typeof createHttpMeetingBridge> | null {
  const key = config.MEETING_BRIDGE_KEY?.trim();
  if (!config.MEETING_BRIDGE_URL?.length || !key) return null;
  if (key.length < MEETING_KEY_MIN) {
    log.warn("meeting bot off: MEETING_BRIDGE_KEY must be at least 16 characters", { length: key.length });
    return null;
  }
  return createHttpMeetingBridge({ workerUrls: config.MEETING_BRIDGE_URL, apiKey: key });
}
const MEETING_KEY_MIN = 16;

/**
 * How this server reaches Doug Wallet (docs/adr/doug-0135-doug-wallet.md §2): `direct` with the wallet service's
 * address and secret; else `relay` through DougBot's wallet relay, unless it is turned off or is this server itself;
 * else `off`.
 */
export function walletModeOf(
  config: Pick<Config, "ZIM_MEDIA_URL" | "ZIM_MEDIA_SECRET" | "WALLET_RELAY_URL" | "PUBLIC_URL">,
): "direct" | "relay" | "off" {
  if (config.ZIM_MEDIA_URL && config.ZIM_MEDIA_SECRET) return "direct";
  if (config.WALLET_RELAY_URL === "off") return "off";
  try {
    return new URL(config.WALLET_RELAY_URL).host !== new URL(config.PUBLIC_URL).host ? "relay" : "off";
  } catch {
    return "off";
  }
}

/**
 * People's mailboxes for agents (ADR 0038): Gmail/Outlook through Composio when keyed, IMAP unless turned off. The same
 * Composio client serves the connectors that go through it (ADR 0107).
 */
function mailAdapters(
  config: Config,
  db: Database,
  beforeToolCall: (call: { slug: string; userId: string }) => Promise<void>,
  keyWrappers: () => KeyWrapper[],
  version: string,
): MailAdapters {
  const composio = config.COMPOSIO_API_KEY
    ? createComposioClient({
        apiKey: config.COMPOSIO_API_KEY,
        webhookSecret: config.COMPOSIO_WEBHOOK_SECRET,
        gmailAuthConfigId: config.COMPOSIO_GMAIL_AUTH_CONFIG_ID,
        outlookAuthConfigId: config.COMPOSIO_OUTLOOK_AUTH_CONFIG_ID,
        // What Composio bills, counted per workspace (ADR 0103): it has no usage API to read back.
        onExecute: composioUsageHook(db),
        authConfigs: composioAuthConfigs(config),
        beforeToolCall,
      })
    : composioRelayOn(config)
      ? // No key of its own: the same apps through DougBot's connector relay
        // (docs/adr/doug-0072-connectors-via-dougbot.md), behind the same client.
        createComposioRelayClient({
          url: config.COMPOSIO_RELAY_URL,
          credentials: composioRelayCredentials(db, keyWrappers, config.COMPOSIO_RELAY_URL),
          publicUrl: config.PUBLIC_URL,
          version,
          onExecute: composioUsageHook(db),
          beforeToolCall,
        })
      : null;
  // A mail server named by a person never resolves to our network (private, loopback, metadata).
  const checkHost = async (host: string) => {
    const addresses = await resolveHostDns(host);
    if (addresses.length === 0 || addresses.some(isBlockedAddress)) throw new Error("blocked host");
  };
  const imapOptions = { checkHost };
  return {
    composio: composio ? { client: composio, connector: createComposioMailConnector(composio) } : null,
    google: createGoogleMailAdapter(),
    imap: config.MAIL_IMAP_ENABLED
      ? {
          connector: createImapMailConnector(imapOptions),
          poller: createImapPoller(imapOptions),
          tester: createImapConnectionTester(imapOptions),
          presets: MAIL_PRESETS,
        }
      : null,
  };
}
