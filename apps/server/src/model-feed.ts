import type { Config } from "@dougbot/config";
import { DOUGBOT_FEED_PUBLIC_KEY, type ModelFeedSource, signedModelFeed } from "@dougbot/engine";
import { CATALOG_REVISION } from "@dougbot/providers";
import { Hono } from "hono";
import { type PreencodedJson, preencodeJson, servePreencodedJson } from "./http/compress";
import { apiError } from "./http/errors";

/**
 * Where this server's newer model lists come from (docs/adr/doug-0225-model-list-feed.md); null where it serves its own,
 * with `MODEL_FEED_URL=off`, or when that names this server itself.
 */
export function modelFeedSourceOf(
  config: Pick<Config, "MODEL_FEED_URL" | "MARKETPLACE_FEED_PUBLIC_KEY" | "MARKETPLACE_FEED_SERVE" | "PUBLIC_URL">,
  fetchImpl?: typeof fetch,
): ModelFeedSource | null {
  if (config.MARKETPLACE_FEED_SERVE === "on" || config.MODEL_FEED_URL === "off") return null;
  if (new URL(config.MODEL_FEED_URL).host === new URL(config.PUBLIC_URL).host) return null;
  return {
    url: config.MODEL_FEED_URL,
    publicKey: config.MARKETPLACE_FEED_PUBLIC_KEY ?? DOUGBOT_FEED_PUBLIC_KEY,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  };
}

/**
 * `GET /api/model-feed/v1/models?have=<number>`, only with `MARKETPLACE_FEED_SERVE=on`: the model list this server's code
 * carries, signed; 204 when the asking server's is as new. Public, with no session: the list is in the source.
 */
export function modelFeedRoutes(deps: { signingKey: string | undefined }) {
  const app = new Hono();
  // The list only changes with the code, so it is signed and pre-encoded once per process.
  let encoded: PreencodedJson | null = null;
  app.get("/models", (c) => {
    if (!deps.signingKey) return apiError(c, 503, "feed_unsigned", "This server has no key to sign the list with");
    const have = /^\d{1,9}$/.test(c.req.query("have") ?? "") ? Number(c.req.query("have")) : null;
    if (have !== null && have >= CATALOG_REVISION.number) return c.body(null, 204);
    encoded ??= preencodeJson(signedModelFeed(deps.signingKey));
    return servePreencodedJson(c, encoded, "public, max-age=60");
  });
  return app;
}
