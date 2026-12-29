import * as adaptersPkg from "@dougbot/adapters";
import { loadConfig } from "@dougbot/config";
import { ensureMessagePartitions } from "@dougbot/db";
import { createBenchmarkDatabase } from "@dougbot/db/testing";
import * as enginePkg from "@dougbot/engine";
import type { ModelProvider } from "@dougbot/providers";
import { PROVIDER_IDS } from "@dougbot/providers";
import { createApp } from "../src/app";
import { createAuth } from "../src/auth";
import { buildEngine } from "../src/engine";
import type { RouteTimings } from "../src/http/route-timings";
import { createLogger } from "../src/logger";
import { applyBootSwitches } from "../src/start";

/** Imported after the network guard in the busy-workspace benchmark. */
export async function benchmarkServer(origin: string, provider: ModelProvider, filesDir?: string) {
  const { db, close } = await createBenchmarkDatabase();
  try {
    await ensureMessagePartitions(db);
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: "pglite:///bench",
      DOUGBOT_SECRET: "bench-secret-".padEnd(48, "x"),
      PUBLIC_URL: origin,
      ROUTER_ENABLED: "false",
      FEEDBACK_RELAY: "false",
      WALLET_RELAY_URL: "off",
      COMPOSIO_RELAY_URL: "off",
      PUSH_SENDER: "off",
      TELEMETRY: "off",
      SERVER_UPDATE_CHECK: "off",
      SERVER_BROWSER: "off",
      LOG_LEVEL: "error",
    });
    const log = createLogger("error");
    const keyWrapper = enginePkg.createLocalKeyWrapper(config.DOUGBOT_SECRET);
    const platformBlobs = filesDir ? adaptersPkg.createDiskBlobStore(filesDir) : adaptersPkg.createMemoryBlobStore();
    const adapters = {
      search: adaptersPkg.createPostgresSearchResolver(db),
      pubsub: adaptersPkg.createMemoryPubSub(),
      presence: adaptersPkg.createMemoryPresence(),
      rateLimiter: adaptersPkg.createMemoryRateLimiter(),
      keyWrapper,
      legacyKeyWrappers: [],
      platformCredentials: adaptersPkg.noPlatformCredentials,
      email: adaptersPkg.createFakeEmailSender(),
      platformBlobs,
      push: adaptersPkg.createFakePushSender(),
      webPush: adaptersPkg.createFakeWebPushSender(),
      liveActivities: null,
      databases: null,
      humanCheck: null,
      gifs: null,
      whatsapp: null,
      meeting: null,
      // The installation's own approval portal, as `start.ts` makes it with no bridge.
      approvalPortal: enginePkg.createWorkspacePortals({
        db,
        own: (orgId) =>
          enginePkg.createEmbeddedApprovalPortal({
            db,
            blobs: platformBlobs,
            publicUrl: config.PUBLIC_URL,
            secret: config.DOUGBOT_SECRET,
            orgId,
          }),
      }),
      approvalPortalEmbedded: true,
      zimMedia: null,
      walletRelay: null,
    };
    const judge = enginePkg.createFakeJudge();
    const engine = buildEngine({
      db,
      config,
      adapters,
      modelProviders: Object.fromEntries(PROVIDER_IDS.map((id) => [id, provider])),
      judge,
      schedules: enginePkg.createFakeScheduleReader({}),
      routerQuietMs: 0,
      log,
    });
    const prepare = () => {
      enginePkg.enableCaches();
      enginePkg.shareCacheInvalidations(adapters.pubsub);
      applyBootSwitches(config);
    };
    const auth = createAuth({
      db,
      config,
      log,
      emailDelivers: adapters.email.delivers,
      rateLimiter: adapters.rateLimiter,
      humanCheck: adapters.humanCheck,
      pubsub: adapters.pubsub,
    });
    const app = (timings?: RouteTimings, wakeWorkers?: () => void) =>
      createApp({
        ...(timings ? { routeTimings: timings } : {}),
        edition: "selfhost",
        version: "bench",
        modules: [],
        client: null,
        draining: () => false,
        pingDatabase: async () => {},
        services: {
          db,
          auth,
          config,
          adapters,
          ...(wakeWorkers ? { wakeWorkers } : {}),
          firecrawlLocal: null,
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
            live: engine.live,
            liveDeps: engine.liveDeps,
          },
        },
        log,
      });
    return { db, close, config, adapters, engine, judge, log, auth, app, prepare };
  } catch (error) {
    await close();
    throw error;
  }
}
