import {
  createScrollTest,
  listScrollTests,
  revokeScrollTest,
  SCROLL_TEST_LIMITS,
  scrollTestResults,
} from "@dougbot/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";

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

/**
 * Scroll tests (docs/adr/doug-0191-scroll-test.md): the maker's own links for a picture or video, made only by their
 * press, shared by their own hand, and revoked by them. Nobody else lists, reads or revokes them.
 */
export function scrollTestRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const makerDeps = () => {
    const artifacts = deps.extras?.artifacts;
    if (!artifacts) throw new Error("artifacts are not configured on this server");
    return {
      db: deps.db,
      blobs: artifacts.blobs,
      secret: deps.config.AGENTES_SECRET,
      publicUrl: deps.config.PUBLIC_URL,
    };
  };
  const FileParams = OrgParams.extend({ artifactId: z.uuid() });
  const TestParams = OrgParams.extend({ testId: z.uuid() });

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/artifacts/{artifactId}/scroll-tests",
      tags,
      security,
      summary: "Your scroll tests of a file",
      request: { params: FileParams },
      responses: { 200: json(z.object({ tests: z.array(ScrollTest) })), ...errors },
    }),
    async (c) => {
      const { orgId, artifactId } = c.req.valid("param");
      const tests = await listScrollTests(makerDeps(), c.get("user").id, orgId, artifactId);
      return c.json({ tests }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/artifacts/{artifactId}/scroll-tests",
      tags,
      security,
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
    }),
    async (c) => {
      const { orgId, artifactId } = c.req.valid("param");
      const input = c.req.valid("json");
      const test = await createScrollTest(makerDeps(), c.get("user").id, orgId, artifactId, input);
      return c.json({ test }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/scroll-tests/{testId}",
      tags,
      security,
      summary: "A scroll test's results",
      request: { params: TestParams },
      responses: {
        200: json(z.object({ test: ScrollTest, answers: z.array(ScrollTestAnswer) })),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId, testId } = c.req.valid("param");
      const result = await scrollTestResults(makerDeps(), c.get("user").id, orgId, testId);
      return c.json(result, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/scroll-tests/{testId}",
      tags,
      security,
      summary: "Revoke a scroll test link",
      description: "The link opens nothing from now on. Its answers stay.",
      request: { params: TestParams },
      responses: { 200: json(z.object({ test: ScrollTest })), ...errors },
    }),
    async (c) => {
      const { orgId, testId } = c.req.valid("param");
      const test = await revokeScrollTest(makerDeps(), c.get("user").id, orgId, testId);
      return c.json({ test }, 200);
    },
  );

  return app;
}
