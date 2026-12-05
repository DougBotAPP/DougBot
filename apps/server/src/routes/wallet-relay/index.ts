import { ZimMediaError, zimMediaHmacTransport } from "@dougbot/adapters";
import {
  authenticateWalletRelay,
  registerWalletRelay,
  relayPassthrough,
  usedEarlierAt,
  WALLET_RELAY_LIMITS,
  WALLET_SERVICES,
  walletRelayRequestAllowed,
} from "@dougbot/engine";
import type { Context } from "hono";
import { requestLimitIp } from "../../http/client-ip";
import { walletRelayAiHints, walletRelayAiRoutes } from "./ai";
import { walletRelayJevHints, walletRelayJevRoutes } from "./jev";
import { relayError, type WalletRelayDeps, type WalletRelayEnv, walletRelayRouter } from "./kit";
import { walletRelaySpeechHints, walletRelaySpeechRoutes } from "./speech";
import { walletRelayVoiceHints, walletRelayVoiceRoutes } from "./voice";
import { walletRelayWebHints, walletRelayWebRoutes } from "./web";

export type { WalletRelayDeps } from "./kit";

/** How long the wallet service may take: a generation answers within the call, a reference video crosses twice. */
const SLOW_MS = 300_000;

/**
 * DougBot's wallet relay (docs/adr/doug-0135-doug-wallet.md §5), mounted at `/api/wallet-relay/v1` only with
 * `WALLET_RELAY_SERVE=on` on a server that reaches the wallet service itself. Server to server, no session or CSRF:
 * installations register on their own and then call with `Authorization: Bearer <id>.<secret>`; where a workspace pays,
 * `x-dougbot-org` names it. `wallet/v1/…` is the wallet service's own routes through an allowlist, with the
 * workspace's relayed key in place of its id; the metered services are one router each (`jev.ts`, `voice.ts`, `ai.ts`,
 * `speech.ts`, `web.ts`). Nothing of a request or an answer is logged or stored.
 */
export function walletRelayRoutes(deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  const { db, rateLimiter, log } = deps;
  const transport =
    deps.transport ??
    (deps.config.ZIM_MEDIA_URL && deps.config.ZIM_MEDIA_SECRET
      ? zimMediaHmacTransport({
          url: deps.config.ZIM_MEDIA_URL,
          secret: deps.config.ZIM_MEDIA_SECRET,
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
        })
      : null);

  app.post("/instances", async (c) => {
    const ip = requestLimitIp(c.req.raw.headers, deps.trustedProxies);
    const perIp = await rateLimiter.consume(`wallet-relay:register:${ip}`, WALLET_RELAY_LIMITS.registerPerIp);
    if (!perIp.allowed) return limited(c, perIp.resetAt);
    const total = await rateLimiter.consume("wallet-relay:register", WALLET_RELAY_LIMITS.registerTotal);
    if (!total.allowed) return limited(c, total.resetAt);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const created = await registerWalletRelay(db, { publicUrl: body.publicUrl, version: body.version });
    log?.info("wallet relay: installation registered", { instanceId: created.id, known: created.known });
    return c.json(created, 201);
  });

  app.use("*", async (c, next) => {
    const who = await authenticateWalletRelay(
      db,
      c.req.header("authorization") ?? c.req.header("x-api-key"),
      c.req.header("x-dougbot-public-url"),
    );
    if (who === "unauthorized") return relayError(c, 401, "unauthorized", "Unknown installation or wrong secret");
    if (who === "blocked")
      return relayError(c, 403, "blocked", "This installation is cut off from DougBot's wallet relay");
    const allowed = await walletRelayRequestAllowed(rateLimiter, who.id);
    if (!allowed.allowed) return limited(c, allowed.resetAt);
    c.set("installation", who);
    c.set("deps", deps);
    await next();
  });

  app.get("/services", async (c) => {
    const served = await Promise.all(WALLET_SERVICES.map(async (id) => ((await deps.wallet.served(id)) ? id : null)));
    // Each router says its own services' hints (their cost per unit, their model).
    const hints = {
      ...walletRelayJevHints(deps),
      ...walletRelayVoiceHints(deps),
      ...walletRelayAiHints(deps),
      ...walletRelaySpeechHints(deps),
      ...walletRelayWebHints(deps),
    };
    // While an older used installation has this one's address, the installation says so at every boot (§5).
    const installation = c.get("installation");
    const known = await usedEarlierAt(db, installation.publicUrl, installation.id);
    return c.json(
      {
        pricing: await deps.wallet.pricing(),
        services: served.filter((id) => id !== null).map((id) => ({ id, ...hints[id] })),
        ...(known ? { known } : {}),
      },
      200,
    );
  });

  app.all("/wallet/*", async (c) => {
    if (!transport) return relayError(c, 404, "service_off", "This relay has no wallet service");
    const path = c.req.path;
    const at = path.indexOf("/wallet/v1/");
    const url = new URL(c.req.url);
    const asked = at < 0 ? path : `${path.slice(at + "/wallet".length)}${url.search}`;
    const installation = c.get("installation");
    const pass = relayPassthrough(c.req.method, asked, installation.id);
    if (!pass.ok) return relayError(c, pass.status, pass.code, pass.message);
    if (pass.needsCredit && pass.wallet) {
      const left = await deps.charges.available(pass.wallet);
      if (left === null)
        return relayError(c, 503, "media_unavailable", "The wallet didn't answer. Try again later", {
          retryable: true,
        });
      if (left < 1)
        return relayError(c, 402, "no_credit", "The workspace's Doug Wallet has no credits", {
          balance: Math.max(0, Math.floor(left)),
        });
    }
    const hasBody = c.req.method !== "GET" && c.req.method !== "HEAD";
    const body = hasBody ? new Uint8Array(await c.req.arrayBuffer()) : undefined;
    if (pass.topup && !returnsHome(body, installation.publicUrl)) {
      return relayError(c, 400, "return_url", "A top-up returns to the installation's own address");
    }
    const slow =
      pass.needsCredit || (pass.method === "POST" && /\/generations$/.test(pass.path)) || /\/file$/.test(pass.path);
    try {
      const res = await transport(
        pass.method,
        pass.path,
        body && body.byteLength > 0 ? body : undefined,
        c.req.header("content-type") ?? undefined,
        slow ? SLOW_MS : 60_000,
      );
      // A write may have spent credits at the wallet service (a generation's reserve): the relay's next check reads
      // the balance again rather than the one it held (§6).
      if (pass.wallet && pass.method !== "GET") deps.charges.forgetBalance(pass.wallet);
      const headers = new Headers();
      const type = res.headers.get("content-type");
      if (type) headers.set("content-type", type);
      const length = res.headers.get("content-length");
      if (length) headers.set("content-length", length);
      return new Response(res.body, { status: res.status, headers });
    } catch (error) {
      if (!(error instanceof ZimMediaError)) throw error;
      // The wallet service's refusal, in its own shape and status.
      return c.json(
        {
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(error.needed !== undefined ? { needed: error.needed } : {}),
          ...(error.balance !== undefined ? { balance: error.balance } : {}),
        },
        error.status as 400,
      );
    }
  });

  app.route("/", walletRelayJevRoutes(deps));
  app.route("/", walletRelayVoiceRoutes(deps));
  app.route("/", walletRelayAiRoutes(deps));
  app.route("/", walletRelaySpeechRoutes(deps));
  app.route("/", walletRelayWebRoutes(deps));

  app.notFound((c) => relayError(c, 404, "not_found", "Route not found"));
  app.onError((error, c) => {
    log?.error("wallet relay: unhandled error", { path: c.req.routePath, error: String(error) });
    return relayError(c, 500, "internal_error", "Something went wrong on our side", { retryable: true });
  });
  return app;
}

/**
 * A top-up's checkout comes back to the installation's own address (§5, §8.1): the one it registered with, moved
 * only by its own authenticated calls (`x-dougbot-public-url`, kept by `authenticateWalletRelay`). This protects the
 * buyer from a mistyped return address, not the relay from the installation, which chooses its own address and may
 * send its buyers wherever it likes.
 */
function returnsHome(body: Uint8Array | undefined, publicUrl: string | null): boolean {
  if (!publicUrl || !body) return false;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { returnUrl?: unknown };
    return typeof parsed.returnUrl === "string" && new URL(parsed.returnUrl).origin === publicUrl;
  } catch {
    return false;
  }
}

function limited(c: Context<WalletRelayEnv>, resetAt: Date) {
  c.header("retry-after", String(Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000))));
  return relayError(c, 429, "rate_limited", "Too many requests. Try again later", { retryable: true });
}
