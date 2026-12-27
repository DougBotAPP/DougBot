import {
  actStudio,
  getStudio,
  listStudio,
  startStudio,
  studioBoard,
  studioEdit,
  studioMetrics,
  studioStart,
  TooManyError,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { errorResponse } from "../../http/errors";
import { createRouteCache, weakEtagFrom } from "../../http/w20-route-cache";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";

const summary = z.object({
  id: z.uuid(),
  revision: z.number(),
  title: z.string(),
  client: z.string(),
  stage: z.enum(["planning", "draft", "quoting", "quoted", "generating", "rendering", "ready", "failed", "stopped"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  cadence: z.enum(["off", "daily", "weekly"]),
  nextAt: z.string().optional(),
});
const details = summary
  .extend({
    input: studioStart,
    sources: z.array(z.object({ name: z.string(), durationMs: z.number() })),
    board: studioBoard.optional(),
    memory: z.string(),
    metrics: studioMetrics.optional(),
    frames: z.array(z.uuid().nullable()).optional(),
    framesOnly: z.boolean().optional(),
    prices: z
      .array(z.object({ model: z.string(), quality: z.string(), seconds: z.number(), credits: z.number() }).nullable())
      .optional(),
    clips: z.array(z.uuid().nullable()),
    spent: z.number(),
    outputs: z.array(
      z.object({
        artifactId: z.uuid(),
        coverId: z.uuid().optional(),
        reviewId: z.uuid(),
        version: z.number(),
        durationMs: z.number(),
        aspect: studioStart.shape.aspect,
        kind: z.enum(["master", "short", "trailer", "translation"]),
        createdAt: z.string(),
      }),
    ),
    error: z.string().optional(),
    review: z
      .object({
        status: z.string(),
        scenes: z.array(z.object({ startMs: z.number(), endMs: z.number(), label: z.string(), approved: z.boolean() })),
        notes: z.array(z.string()),
      })
      .optional(),
  })
  .openapi("VideoProduction");
const params = OrgParams.extend({ id: z.uuid() });
const path = "/organizations/{orgId}/video-studio";
const responses = { 200: json(details), ...errors, 429: errorResponse("Too many production requests") };
export function videoStudioRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const api = sessionRoutes(app, ["Video studio"]);
  app.use("/organizations/*", requireSession(deps.auth));
  const listCache = createRouteCache<Awaited<ReturnType<typeof listStudio>>>({
    prefix: "vsl",
    ttlMs: 2_000,
    max: 512,
    pubsub: deps.adapters.pubsub,
    etag: (items) =>
      items.length === 0
        ? 'W/"vsl-0"'
        : weakEtagFrom("vsl", items.map((d) => `${d.id}:${d.revision}:${d.updatedAt}:${d.stage}`).join("|")),
  });
  const detailCache = createRouteCache<Awaited<ReturnType<typeof getStudio>>>({
    prefix: "vs",
    ttlMs: 2_000,
    max: 512,
    pubsub: deps.adapters.pubsub,
    etag: (d) =>
      `W/"vs-${d.id}-${d.revision}-${d.updatedAt}-${d.stage}-${d.outputs.length}-${d.review?.status ?? ""}-${d.review?.scenes.length ?? 0}-${d.review?.notes.length ?? 0}"`,
  });
  const limit = async (userId: string) => {
    if (!(await deps.adapters.rateLimiter.consume(`video-studio:${userId}`, { windowMs: 60000, limit: 30 })).allowed)
      throw new TooManyError("Try again shortly.");
  };
  api.get(
    path,
    {
      summary: "The signed-in creator's productions",
      request: { params: OrgParams },
      responses: { 200: json(z.array(summary)), ...errors },
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      return listCache.respond(c, `${orgId}:${userId}:list`, () => listStudio(deps.db, orgId, userId));
    },
  );
  api.post(
    path,
    {
      summary: "Plan an episode or cut existing footage",
      request: { params: OrgParams, body: body(studioStart) },
      responses,
    },
    async (c) => {
      const { orgId } = c.req.valid("param");
      const userId = c.get("user").id;
      await limit(userId);
      try {
        return c.json(await startStudio(deps.db, orgId, userId, c.req.valid("json")), 200);
      } finally {
        listCache.invalidate(`${orgId}:${userId}:list`);
      }
    },
  );
  api.get(
    `${path}/{id}`,
    { summary: "The working storyboard and its rendered versions", request: { params }, responses },
    async (c) => {
      const { orgId, id } = c.req.valid("param");
      const userId = c.get("user").id;
      return detailCache.respond(c, `${orgId}:${userId}:${id}`, () => getStudio(deps.db, orgId, userId, id));
    },
  );
  api.post(
    `${path}/{id}`,
    {
      summary: "Edit, quote or confirm a production at the given revision",
      request: { params, body: body(studioEdit) },
      responses,
    },
    async (c) => {
      const { orgId, id } = c.req.valid("param");
      const userId = c.get("user").id;
      if (c.req.valid("json").action.kind !== "stop") await limit(userId);
      try {
        return c.json(await actStudio(deps.db, orgId, userId, id, c.req.valid("json")), 200);
      } finally {
        detailCache.invalidate(`${orgId}:${userId}:${id}`);
        listCache.invalidate(`${orgId}:${userId}:list`);
      }
    },
  );
  return app;
}
