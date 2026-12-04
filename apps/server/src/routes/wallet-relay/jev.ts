import { randomUUID } from "node:crypto";
import {
  callJev,
  JEV_RELAY_LIMITS,
  type JevKey,
  JevOffError,
  jevCostOf,
  jevRelayRequest,
  ValidationError,
} from "@dougbot/engine";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  payable,
  relayError,
  requireOrg,
  type WalletRelayDeps,
  type WalletRelayEnv,
  type WalletRelayHints,
  walletRelayRouter,
} from "./kit";

/**
 * Jev at the wallet relay (docs/adr/doug-0135-doug-wallet.md §8.4): `POST jev/systemone`, TypeSafe's request as written
 * (checked by `jevRelayRequest`, as the courtesy week's relay does, docs/adr/doug-0105-jev-courtesy-relay.md), for the
 * workspace `x-dougbot-org` names. The wallet must be able to pay (402 `no_credit`); the call is made with this
 * server's own Jev key, and what it cost (`jevCostOf`) is charged to the workspace's wallet beside the answer, which
 * goes back as TypeSafe gave it. A request Jev refused as malformed is the installation's (400 `jev_rejected`, nothing
 * charged); our own key's trouble is 503 `jev_unavailable`. Served only while this server's key is one of its own
 * (`JevKey.own`), never a courtesy week's or the wallet's. Nothing of a request or an answer is stored or logged.
 */
export interface WalletRelayJevDeps {
  /** This server's own Jev key, which every relayed call is made with. */
  jevKey: Pick<JevKey, "key" | "report" | "usable" | "own">;
  /** Tests: TypeSafe answered by a fake. */
  fetch?: typeof fetch;
}

/** TypeSafe's own header for images Jev looks at: the only one passed on. */
const PASSED_HEADERS = ["typesafe-danger-zone-images"];

/** Calls per installation, every workspace together: the courtesy relay's limits, a busy server's peaks. */
export const WALLET_RELAY_JEV_LIMITS = {
  perMinute: JEV_RELAY_LIMITS.perMinute,
  perDay: JEV_RELAY_LIMITS.perDay,
} as const;

/** What `GET services` says of Jev: its price per input token (output tokens are free). */
export function walletRelayJevHints(deps: WalletRelayDeps): WalletRelayHints {
  const jev = deps.services?.jev;
  if (!jev?.jevKey.own()) return {};
  return { jev: { costNanoUsd: jevCostOf({ input_tokens: 1 }), unit: "input_token", model: "jev-latest" } };
}

export function walletRelayJevRoutes(deps: WalletRelayDeps) {
  const app = walletRelayRouter();
  app.use("/jev/*", requireOrg);
  app.use(
    "/jev/*",
    bodyLimit({
      maxSize: JEV_RELAY_LIMITS.bodyBytes,
      onError: (c) =>
        relayError(c, 413, "too_large", `The request is too large (max ${JEV_RELAY_LIMITS.bodyBytes} bytes)`),
    }),
  );

  app.post("/jev/systemone", async (c) => {
    const jev = deps.services?.jev;
    if (!jev?.jevKey.own()) return relayError(c, 404, "service_off", "This relay doesn't serve Jev");
    const installation = c.get("installation").id;
    for (const [kind, rule] of [
      ["m", WALLET_RELAY_JEV_LIMITS.perMinute],
      ["d", WALLET_RELAY_JEV_LIMITS.perDay],
    ] as const) {
      const taken = await deps.rateLimiter.consume(`wallet-relay:jev:${kind}:${installation}`, rule);
      if (!taken.allowed) return limited(c, taken.resetAt);
    }
    let request: ReturnType<typeof jevRelayRequest>;
    try {
      request = jevRelayRequest(await c.req.json().catch(() => null));
    } catch (error) {
      if (error instanceof ValidationError) return relayError(c, 400, error.code, error.message);
      throw error;
    }
    const refused = await payable(c);
    if (refused) return refused;
    const headers: Record<string, string> = {};
    for (const name of PASSED_HEADERS) {
      const value = c.req.header(name);
      if (value) headers[name] = value.slice(0, 200);
    }
    let answer: { usage?: { input_tokens?: number; cost?: unknown } } & Record<string, unknown>;
    try {
      answer = await callJev(jev.jevKey, {
        body: request,
        headers,
        timeoutMs: JEV_RELAY_LIMITS.timeoutMs,
        ...(jev.fetch ? { fetch: jev.fetch } : {}),
      });
    } catch (error) {
      // The request's own fault (an image of the wrong size, a malformed question) is the installation's: nothing is
      // charged, and it never reads as an outage there.
      const status = Number(/answered (\d{3})$/.exec(error instanceof Error ? error.message : "")?.[1]);
      if ([400, 413, 415, 422].includes(status)) {
        return relayError(c, 400, "jev_rejected", `Jev refused the request (${status})`);
      }
      // Our own key's trouble, never the installation's: it reads as an outage and its next step decides.
      const off = error instanceof JevOffError;
      deps.log?.warn("wallet relay: Jev didn't answer", { off, error: off ? undefined : String(error) });
      return relayError(c, 503, "jev_unavailable", "Jev isn't answering through DougBot right now", {
        retryable: true,
      });
    }
    // Charged once, by the call's own key, beside the answer (§6): the batch goes on the workers' tick.
    await deps.charges.charge({
      wallet: c.get("wallet"),
      service: "jev",
      costNanoUsd: jevCostOf(answer.usage),
      key: randomUUID(),
    });
    return c.json(answer, 200);
  });

  return app;
}

function limited(c: Context<WalletRelayEnv>, resetAt: Date) {
  c.header("retry-after", String(Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000))));
  return relayError(c, 429, "rate_limited", "Too many requests. Try again later", { retryable: true });
}
