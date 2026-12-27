import {
  createScrollTest,
  listScrollTests,
  revokeScrollTest,
  SCROLL_TEST_LIMITS,
  scrollTestResults,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { createRouteCache, type RouteCacheInvalidator } from "../../http/w20-route-cache";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, sessionRoutes } from "./context";

const tags = ["Artifacts"];

const Summary = z
  .object({
    answers: z.number().int(),
    seen: z.object({ yes: z.number().int(), no: z.number().int(), unsure: z.number().int() }),
    recalled: z.number().int(),
    understood: z.number().int(),
    medianDwellMs: z.number().int().nullable(),
    dwellMeasured: z.number().int(),
  })
  .openapi("ScrollTestSummary");

const ScrollTest = z
  .object({
    id: z.uuid(),
    artifactId: z.uuid(),
    artifactVersion: z.number().int(),
    media: z.enum(["image", "video"]),
    caption: z.string(),
    offer: z.string(),
    createdAt: z.string(),
    revokedAt: z.string().nullable(),
    url: z.string().nullable().openapi({ description: "The link to share; null once revoked." }),
    summary: Summary,
  })
  .openapi("ScrollTest");

const ScrollTestAnswer = z
  .object({
    id: z.uuid(),
    recall: z.string().nullable(),
    seen: z.enum(["yes", "no", "unsure"]),
    understood: z.string().nullable(),
    dwellMs: z.number().int().nullable(),
    createdAt: z.string(),
  })
  .openapi("ScrollTestAnswer");

const FileParams = OrgParams.extend({ artifactId: z.uuid() });
const TestParams = OrgParams.extend({ testId: z.uuid() });

const onArtifactEvent = (_topic: string, event: Record<string, unknown>, target: RouteCacheInvalidator) => {
  if (typeof event.type !== "string" || !event.type.startsWith("artifact.")) return;
  const artifact = event.artifact as { orgId?: unknown } | undefined;
  const orgId =
    typeof event.orgId === "string" ? event.orgId : typeof artifact?.orgId === "string" ? artifact.orgId : null;
  if (orgId) target.invalidateOrg(orgId);
  else target.clear();
};

/**
 * Scroll tests (docs/adr/doug-0191-scroll-test.md): the maker's own links for a picture or video, made only by their
 * press, shared by their own hand, and revoked by them. Nobody else lists, reads or revokes them.
 */
export function scrollTestRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const endpoints = sessionRoutes(app, tags);
  app.use("/organizations/*", requireSession(deps.auth));
  let cachedMakerDeps: {
    db: AppDeps["db"];
    blobs: NonNullable<NonNullable<AppDeps["extras"]>["artifacts"]>["blobs"];
    secret: string;
    publicUrl: string;
  } | null = deps.extras?.artifacts
    ? {
        db: deps.db,
        blobs: deps.extras.artifacts.blobs,
        secret: deps.config.DOUGBOT_SECRET,
        publicUrl: deps.config.PUBLIC_URL,
      }
    : null;
  const makerDeps = () => {
    if (cachedMakerDeps) return cachedMakerDeps;
    const artifacts = deps.extras?.artifacts;
    if (!artifacts) throw new Error("artifacts are not configured on this server");
    cachedMakerDeps = {
      db: deps.db,
      blobs: artifacts.blobs,
      secret: deps.config.DOUGBOT_SECRET,
      publicUrl: deps.config.PUBLIC_URL,
    };
    return cachedMakerDeps;
  };
  const listCache = createRouteCache<{ tests: Awaited<ReturnType<typeof listScrollTests>> }>({
    prefix: "stl",
    ttlMs: 10_000,
    max: 512,
    pubsub: deps.adapters.pubsub,
    onPublish: onArtifactEvent,
  });
  const resultsCache = createRouteCache<Awaited<ReturnType<typeof scrollTestResults>>>({
    prefix: "str",
    ttlMs: 10_000,
    max: 512,
    pubsub: deps.adapters.pubsub,
    onPublish: onArtifactEvent,
  });

  endpoints.get(
    "/organizations/{orgId}/artifacts/{artifactId}/scroll-tests",
    {
      summary: "Your scroll tests of a file",
      request: { params: FileParams },
      responses: { 200: json(z.object({ tests: z.array(ScrollTest) })), ...errors },
    },
    async (c) => {
      const { orgId, artifactId } = c.req.valid("param");
      const userId = c.get("user").id;
      return listCache.respond(c, `${orgId}:${userId}:file:${artifactId}`, async () => ({
        tests: await listScrollTests(makerDeps(), userId, orgId, artifactId),
      }));
    },
  );

  endpoints.post(
    "/organizations/{orgId}/artifacts/{artifactId}/scroll-tests",
    {
      summary: "Make a scroll test link",
      description:
        "A link that shows this picture or video in a feed and asks whoever opens it what they remember and understood. Nothing is sent: the person shares the link. The respondents never see `offer` or the conversation.",
      request: {
        params: FileParams,
        body: body(
          z.object({
            caption: z
              .string()
              .max(SCROLL_TEST_LIMITS.captionChars * 2)
              .nullish(),
            offer: z
              .string()
              .min(1)
              .max(SCROLL_TEST_LIMITS.offerChars * 2),
          }),
        ),
      },
      responses: { 200: json(z.object({ test: ScrollTest })), ...errors },
    },
    async (c) => {
      const { orgId, artifactId } = c.req.valid("param");
      const userId = c.get("user").id;
      const input = c.req.valid("json");
      try {
        const test = await createScrollTest(makerDeps(), userId, orgId, artifactId, input);
        return c.json({ test }, 200);
      } finally {
        listCache.invalidate(`${orgId}:${userId}:file:${artifactId}`);
      }
    },
  );

  endpoints.get(
    "/organizations/{orgId}/scroll-tests/{testId}",
    {
      summary: "A scroll test's results",
      request: { params: TestParams },
      responses: {
        200: json(z.object({ test: ScrollTest, answers: z.array(ScrollTestAnswer) })),
        ...errors,
      },
    },
    async (c) => {
      const { orgId, testId } = c.req.valid("param");
      const userId = c.get("user").id;
      return resultsCache.respond(c, `${orgId}:${userId}:test:${testId}`, () =>
        scrollTestResults(makerDeps(), userId, orgId, testId),
      );
    },
  );

  endpoints.delete(
    "/organizations/{orgId}/scroll-tests/{testId}",
    {
      summary: "Revoke a scroll test link",
      description: "The link opens nothing from now on. Its answers stay.",
      request: { params: TestParams },
      responses: { 200: json(z.object({ test: ScrollTest })), ...errors },
    },
    async (c) => {
      const { orgId, testId } = c.req.valid("param");
      const userId = c.get("user").id;
      try {
        const test = await revokeScrollTest(makerDeps(), userId, orgId, testId);
        return c.json({ test }, 200);
      } finally {
        resultsCache.invalidate(`${orgId}:${userId}:test:${testId}`);
        listCache.invalidatePrefix(`${orgId}:${userId}:`);
      }
    },
  );

  return app;
}
