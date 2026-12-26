import { eq, schema } from "@dougbot/db";
import {
  answerScrollTest,
  ConflictError,
  SCROLL_TEST_LIMITS,
  STANDING_COLUMNS,
  scrollTestFeed,
  scrollTestFile,
  scrollTestOfToken,
  workRefusal,
} from "@dougbot/engine";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import { requestLimitIp } from "../http/client-ip";
import { compressJson } from "../http/compress";
import { apiError } from "../http/errors";
import type { AppDeps } from "./app/context";

export const SCROLL_FEED_PER_IP = { limit: 60, windowMs: 60_000 };
export const SCROLL_FILE_PER_IP = { limit: 300, windowMs: 60_000 };
export const SCROLL_ANSWER_PER_IP = { limit: 10, windowMs: 60_000 };

const TOKEN = z.string().regex(/^[A-Za-z0-9_-]{20,64}$/);

const Answer = z
  .object({
    respondent: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
    recall: z
      .string()
      .max(SCROLL_TEST_LIMITS.answerChars * 2)
      .nullish(),
    seen: z.enum(["yes", "no", "unsure"]),
    understood: z
      .string()
      .max(SCROLL_TEST_LIMITS.answerChars * 2)
      .nullish(),
    dwellMs: z.number().min(0).max(1e9).nullish(),
  })
  .strict();

/**
 * A scroll test's respondent side (docs/adr/doug-0191-scroll-test.md): the page `/f/<token>` reads `/f/api/<token>`,
 * mounted outside `/api/` like the client portal's, with no session. The token is the whole access and opens one
 * piece and its caption: never the conversation, the file's name, the workspace or what the maker wants it to say.
 * A revoked link, a file its maker can't read any more and a closed workspace all answer `404`.
 */
export function registerScrollTestPublicRoutes(app: OpenAPIHono, deps: AppDeps) {
  app.use("/f/api/*", compressJson);
  const { db, adapters, config } = deps;
  const limited = async (c: { req: { raw: Request } }, rule: { limit: number; windowMs: number }, key: string) => {
    const ip = requestLimitIp(c.req.raw.headers, config.TRUSTED_PROXIES);
    return !(await adapters.rateLimiter.consume(`scroll-test:${key}:${ip}`, rule)).allowed;
  };
  const notFound = () =>
    new Response("Not found", { status: 404, headers: { "cache-control": "no-store", "x-robots-tag": "noindex" } });
  const open = async (token: string) => {
    if (!TOKEN.safeParse(token).success) return null;
    const test = await scrollTestOfToken(db, token, config.DOUGBOT_SECRET);
    if (!test) return null;
    const [org] = await db
      .select(STANDING_COLUMNS)
      .from(schema.organizations)
      .where(eq(schema.organizations.id, test.orgId));
    if (!org || workRefusal(org)) return null;
    return test;
  };
  const files = () => {
    const artifacts = deps.extras?.artifacts;
    return artifacts ? { db, blobs: artifacts.blobs } : null;
  };

  app.get("/f/api/:token", async (c) => {
    if (await limited(c, SCROLL_FEED_PER_IP, "feed")) return apiError(c, 429, "rate_limited", "Slow down");
    const test = await open(c.req.param("token"));
    const read = files();
    if (!test || !read) return notFound();
    const feed = await scrollTestFeed(read, test);
    if (!feed) return notFound();
    return c.json(feed, 200, { "cache-control": "no-store", "x-robots-tag": "noindex" });
  });

  app.get("/f/api/:token/piece", async (c) => {
    if (await limited(c, SCROLL_FILE_PER_IP, "file")) return apiError(c, 429, "rate_limited", "Slow down");
    const test = await open(c.req.param("token"));
    const read = files();
    if (!test || !read) return notFound();
    const file = await scrollTestFile(read, test, c.req.header("range"));
    if (!file) return notFound();
    if ("bad" in file) {
      return new Response(null, {
        status: 416,
        headers: { "cache-control": "no-store", "content-range": `bytes */${file.size}` },
      });
    }
    const headers: Record<string, string> = {
      "content-type": file.contentType,
      // Revoking stops the link at once: nothing of it is kept by a browser or a cache in between.
      "cache-control": "no-store",
      "accept-ranges": "bytes",
      "content-disposition": "inline",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex",
    };
    const body = file.body as Uint8Array<ArrayBuffer>;
    if (!file.part) return new Response(body, { headers: { ...headers, "content-length": String(body.length) } });
    return new Response(body, {
      status: 206,
      headers: {
        ...headers,
        "content-length": String(body.length),
        "content-range": `bytes ${file.part.start}-${file.part.end}/${file.size}`,
      },
    });
  });

  app.post("/f/api/:token/answers", async (c) => {
    if (await limited(c, SCROLL_ANSWER_PER_IP, "answer")) return apiError(c, 429, "rate_limited", "Slow down");
    const length = Number(c.req.header("content-length") ?? 0);
    if (length > 16 * 1024) return apiError(c, 413, "too_large", "The answer is too large");
    const test = await open(c.req.param("token"));
    if (!test) return notFound();
    const text = await c.req.text();
    if (text.length > 16 * 1024) return apiError(c, 413, "too_large", "The answer is too large");
    let input: unknown = null;
    try {
      input = JSON.parse(text);
    } catch {
      input = null;
    }
    const parsed = Answer.safeParse(input);
    if (!parsed.success) return apiError(c, 400, "invalid", "Check what you sent");
    try {
      const result = await answerScrollTest(db, test, parsed.data);
      return c.json(result, 200, { "cache-control": "no-store" });
    } catch (error) {
      if (error instanceof ConflictError) return apiError(c, 409, error.code, error.message);
      throw error;
    }
  });
}
