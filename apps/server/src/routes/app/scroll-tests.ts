import {
  createScrollTest,
  listScrollTests,
  revokeScrollTest,
  SCROLL_TEST_LIMITS,
  scrollTestResults,
} from "@dougbot/engine";
import { z } from "@hono/zod-openapi";
import { type AppDeps, described, OrgParams, objectBody, organizationRoutes, returns, scalar } from "./context";

const tags = ["Artifacts"];

const Summary = z
  .object({
    answers: scalar.integer,
    seen: z.object({ yes: scalar.integer, no: scalar.integer, unsure: scalar.integer }),
    recalled: scalar.integer,
    understood: scalar.integer,
    medianDwellMs: scalar.nullableInteger,
    dwellMeasured: scalar.integer,
  })
  .openapi("ScrollTestSummary");

const ScrollTest = z
  .object({
    id: scalar.uuid,
    artifactId: scalar.uuid,
    artifactVersion: scalar.integer,
    media: z.enum(["image", "video"]),
    caption: scalar.text,
    offer: scalar.text,
    createdAt: scalar.text,
    revokedAt: scalar.nullableText,
    url: described.nullableText("The link to share; null once revoked."),
    summary: Summary,
  })
  .openapi("ScrollTest");

const ScrollTestAnswer = z
  .object({
    id: scalar.uuid,
    recall: scalar.nullableText,
    seen: z.enum(["yes", "no", "unsure"]),
    understood: scalar.nullableText,
    dwellMs: scalar.nullableInteger,
    createdAt: scalar.text,
  })
  .openapi("ScrollTestAnswer");

/**
 * Scroll tests (docs/adr/doug-0191-scroll-test.md): the maker's own links for a picture or video, made only by their
 * press, shared by their own hand, and revoked by them. Nobody else lists, reads or revokes them.
 */
export function scrollTestRoutes(deps: AppDeps) {
  const { app, workspace } = organizationRoutes(deps, tags);
  const makerDeps = () => {
    const artifacts = deps.extras?.artifacts;
    if (!artifacts) throw new Error("artifacts are not configured on this server");
    return {
      db: deps.db,
      blobs: artifacts.blobs,
      secret: deps.config.DOUGBOT_SECRET,
      publicUrl: deps.config.PUBLIC_URL,
    };
  };
  const FileParams = OrgParams.extend({ artifactId: scalar.uuid });
  const TestParams = OrgParams.extend({ testId: scalar.uuid });

  workspace.get(
    "/artifacts/{artifactId}/scroll-tests",
    {
      summary: "Your scroll tests of a file",
      params: FileParams,
      responses: returns.object({ tests: z.array(ScrollTest) }),
    },
    async (c, { orgId, artifactId }, userId) => {
      const tests = await listScrollTests(makerDeps(), userId, orgId, artifactId);
      return c.json({ tests }, 200);
    },
  );

  workspace.post(
    "/artifacts/{artifactId}/scroll-tests",
    {
      summary: "Make a scroll test link",
      description:
        "A link that shows this picture or video in a feed and asks whoever opens it what they remember and understood. Nothing is sent: the person shares the link. The respondents never see `offer` or the conversation.",
      params: FileParams,
      body: objectBody({
        caption: z
          .string()
          .max(SCROLL_TEST_LIMITS.captionChars * 2)
          .nullish(),
        offer: z
          .string()
          .min(1)
          .max(SCROLL_TEST_LIMITS.offerChars * 2),
      }),
      responses: returns.object({ test: ScrollTest }),
    },
    async (c, { orgId, artifactId }, userId) => {
      const input = c.req.valid("json");
      const test = await createScrollTest(makerDeps(), userId, orgId, artifactId, input);
      return c.json({ test }, 200);
    },
  );

  workspace.get(
    "/scroll-tests/{testId}",
    {
      summary: "A scroll test's results",
      params: TestParams,
      responses: returns.object({ test: ScrollTest, answers: z.array(ScrollTestAnswer) }),
    },
    async (c, { orgId, testId }, userId) => {
      const result = await scrollTestResults(makerDeps(), userId, orgId, testId);
      return c.json(result, 200);
    },
  );

  workspace.delete(
    "/scroll-tests/{testId}",
    {
      summary: "Revoke a scroll test link",
      description: "The link opens nothing from now on. Its answers stay.",
      params: TestParams,
      responses: returns.object({ test: ScrollTest }),
    },
    async (c, { orgId, testId }, userId) => {
      const test = await revokeScrollTest(makerDeps(), userId, orgId, testId);
      return c.json({ test }, 200);
    },
  );

  return app;
}
