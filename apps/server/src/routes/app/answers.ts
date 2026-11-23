import { answerCardForViewer, answerPicture, mapTile, requirePermission, tileOf } from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { apiError } from "../../http/errors";
import { imageFile } from "../../http/image-file";
import { type AppDeps, createAppRouter, requireSession } from "./context";

/** Pictures one person may load: a conversation full of cards, not a script using us as a proxy. */
export const ANSWER_PICTURES_PER_PERSON = { limit: 600, windowMs: 60_000 };
/** Map tiles one person may load: a few maps opened and moved around. */
export const MAP_TILES_PER_PERSON = { limit: 1200, windowMs: 60_000 };

const CARD_ID = /^[wpi]\d{1,4}$/;

/**
 * Rich answers (docs/adr/doug-0054-rich-answers.md): a reply's card pictures and its maps' tiles, through the server.
 * A picture is a card of a run whose conversation the person sees; a tile is any member's. Neither names who asks to
 * the site or the tile service.
 */
export function answerRoutes(deps: AppDeps) {
  const { db, adapters, config } = deps;
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));

  // A card's picture (its own, or its page's): what the card's `<img>` loads. Kept by the browser for a day.
  app.get("/organizations/:orgId/runs/:runId/cards/:cardId/picture", async (c) => {
    const { orgId, runId, cardId } = c.req.param();
    if (!z.uuid().safeParse(orgId).success || !z.uuid().safeParse(runId).success || !CARD_ID.test(cardId)) {
      return apiError(c, 400, "invalid_request", "Not a card");
    }
    const user = c.get("user");
    if (!(await adapters.rateLimiter.consume(`answer-pictures:${user.id}`, ANSWER_PICTURES_PER_PERSON)).allowed) {
      return apiError(c, 429, "rate_limited", "Slow down");
    }
    const card = await answerCardForViewer(db, { userId: user.id, orgId }, runId, cardId);
    if (!card) return apiError(c, 404, "not_found", "Card not found");
    const picture = await answerPicture(`${runId}:${cardId}`, card, {
      googlePlacesKey: config.GOOGLE_PLACES_API_KEY,
      resolveHost: deps.extras?.resolveHost,
    });
    if (!picture) return apiError(c, 404, "not_found", "No picture");
    return imageFile(
      { body: picture.bytes, contentType: picture.contentType },
      { "cache-control": "private, max-age=86400" },
    );
  });

  // One tile of a map, for members. Kept by the browser for a week.
  app.get("/organizations/:orgId/map-tiles/:z/:x/:y", async (c) => {
    const { orgId, z: zoom, x } = c.req.param();
    const y = c.req.param("y").replace(/\.png$/, "");
    const tile = tileOf(zoom, x, y);
    if (!z.uuid().safeParse(orgId).success || !tile) return apiError(c, 400, "invalid_request", "Not a tile");
    const user = c.get("user");
    await requirePermission(db, user.id, orgId, "read");
    if (!(await adapters.rateLimiter.consume(`map-tiles:${user.id}`, MAP_TILES_PER_PERSON)).allowed) {
      return apiError(c, 429, "rate_limited", "Slow down");
    }
    const got = await mapTile(tile, { template: config.MAP_TILES_URL });
    if (!got) return apiError(c, 404, "maps.off", "No map here");
    return imageFile({ body: got.bytes, contentType: got.contentType }, { "cache-control": "private, max-age=604800" });
  });

  return app;
}
