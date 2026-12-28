import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { Hono } from "hono";
import { createApp } from "../src/app";
import { COMPRESS_MIN_BYTES, compressJson } from "../src/http/compress";
import { errorPages } from "../src/http/error-page";
import { domainErrorResponse, validationHook } from "../src/http/errors";
import { createReadCache } from "../src/http/read-cache";
import { type AppEnv, body, isUuid, json, OrgParams, parseQueryParams, sessionRoutes } from "../src/routes/app/context";
import { createTestServer } from "./harness";

const VALID_UUID = "0b6c7a8e-9d3f-4b8e-8a6e-3a1c2d4e5f60";
const UPPER_UUID = "0B6C7A8E-9D3F-4B8E-8A6E-3A1C2D4E5F60";
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";

function makePair() {
  const compiled = new OpenAPIHono<AppEnv>({ defaultHook: validationHook<AppEnv>() });
  const reference = new OpenAPIHono<AppEnv>({ defaultHook: validationHook<AppEnv>() });
  for (const app of [compiled, reference]) {
    app.onError((error, c) => {
      const mapped = domainErrorResponse(error, c);
      if (mapped) return mapped;
      return c.json({ error: { code: "internal_error", message: error.message } }, 500);
    });
  }
  return { compiled, reference, endpoints: sessionRoutes(compiled, ["Test"]) };
}

describe("compiled synchronous request validator for sessionRoutes", () => {
  test("isUuid matches Zod v4 z.uuid() exactly", () => {
    const schema = z.uuid();
    const cases = [
      VALID_UUID,
      UPPER_UUID,
      NIL_UUID,
      MAX_UUID,
      "0b6c7a8e-9d3f-0b8e-8a6e-3a1c2d4e5f60",
      "0b6c7a8e-9d3f-4b8e-0a6e-3a1c2d4e5f60",
      "0b6c7a8e-9d3f-9b8e-8a6e-3a1c2d4e5f60",
      "not-a-uuid",
      "",
      `${VALID_UUID}x`,
    ];
    for (const sample of cases) {
      expect(isUuid(sample)).toBe(schema.safeParse(sample).success);
    }
  });

  test("parseQueryParams matches Hono query parsing across edge cases", () => {
    expect(parseQueryParams("http://localhost/x")).toEqual(Object.create(null));
    expect(parseQueryParams("http://localhost/x?")).toEqual(Object.create(null));
    expect(parseQueryParams("http://localhost/x?#frag")).toEqual(Object.create(null));
    expect({ ...parseQueryParams("http://localhost/x?a=1&b=2") }).toEqual({ a: "1", b: "2" });
    expect({ ...parseQueryParams("http://localhost/x?tag=a&tag=b&tag=c") }).toEqual({ tag: ["a", "b", "c"] });
    expect({ ...parseQueryParams("http://localhost/x?a&b=") }).toEqual({ a: "", b: "" });
    expect({ ...parseQueryParams("http://localhost/x?q=hello+world&sym=%2B%26%3D") }).toEqual({
      q: "hello world",
      sym: "+&=",
    });
    expect({ ...parseQueryParams("http://localhost/x?a=1=2#ignore=3") }).toEqual({ a: "1=2" });
    expect({ ...parseQueryParams("http://localhost/x?bad=%E0%A4%A&ok=1") }).toEqual({ bad: "%E0%A4%A", ok: "1" });
    expect({ ...parseQueryParams("http://localhost/x?=&=1&x=2") }).toEqual({ x: "2" });
    const protoSafe = parseQueryParams("http://localhost/x?__proto__=polluted&toString=1");
    expect(Object.getPrototypeOf(protoSafe)).toBeNull();
    expect(protoSafe.toString as unknown).toBe("1");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("OrgParams valid and invalid UUIDs match OpenAPIHono byte-for-byte", async () => {
    const { compiled, reference, endpoints } = makePair();
    const spec = {
      request: { params: OrgParams },
      responses: { 200: json(z.object({ orgId: z.string() })) },
    };
    endpoints.get("/organizations/{orgId}/ping", spec, (c) => c.json(c.req.valid("param"), 200));
    reference.openapi(
      createRoute({ method: "get", path: "/organizations/{orgId}/ping", tags: ["Test"], ...spec }),
      (c) => c.json(c.req.valid("param"), 200),
    );

    for (const id of [
      VALID_UUID,
      UPPER_UUID,
      NIL_UUID,
      MAX_UUID,
      "not-a-uuid",
      "0b6c7a8e-9d3f-0b8e-8a6e-3a1c2d4e5f60",
    ]) {
      const a = await compiled.request(`/organizations/${id}/ping`);
      const b = await reference.request(`/organizations/${id}/ping`);
      expect(a.status).toBe(b.status);
      expect(await a.text()).toBe(await b.text());
    }
  });

  test("query defaults are cloned per request, and query + param validation order matches OpenAPIHono", async () => {
    const { compiled, reference, endpoints } = makePair();
    const Query = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(25),
      tag: z.union([z.string(), z.array(z.string())]).optional(),
    });
    const spec = {
      request: { params: OrgParams, query: Query },
      responses: { 200: json(z.object({ orgId: z.string(), limit: z.number(), tag: z.unknown().optional() })) },
    };
    endpoints.get("/organizations/{orgId}/items", spec, (c) => {
      const q = c.req.valid("query") as { limit: number; tag?: unknown };
      const limit = q.limit;
      // Mutate returned query object to verify cached empty-query defaults are cloned per request.
      q.limit = 9999;
      return c.json({ orgId: c.req.valid("param").orgId, limit, tag: q.tag }, 200);
    });
    reference.openapi(
      createRoute({ method: "get", path: "/organizations/{orgId}/items", tags: ["Test"], ...spec }),
      (c) => {
        const q = c.req.valid("query");
        return c.json({ orgId: c.req.valid("param").orgId, limit: q.limit, tag: q.tag }, 200);
      },
    );

    // Repeat query-less call twice to verify cached default isn't corrupted by handler mutation.
    for (let i = 0; i < 2; i++) {
      const r = await compiled.request(`/organizations/${VALID_UUID}/items`);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ orgId: VALID_UUID, limit: 25 });
    }

    const urls = [
      `/organizations/${VALID_UUID}/items?limit=10&tag=a&tag=b`,
      `/organizations/${VALID_UUID}/items?limit=0`,
      `/organizations/bad-id/items?limit=0`,
      `/organizations/bad-id/items`,
    ];
    for (const url of urls) {
      const a = await compiled.request(url);
      const b = await reference.request(url);
      expect(a.status).toBe(b.status);
      expect(await a.text()).toBe(await b.text());
    }
  });

  test("JSON body validation, malformed JSON 400, 415 media type, and optional body match OpenAPIHono", async () => {
    const { compiled, reference, endpoints } = makePair();
    const Body = z.object({ name: z.string().min(1).max(10), tags: z.array(z.string()).max(2).optional() });
    const reqSpec = {
      request: { params: OrgParams, body: body(Body) },
      responses: { 200: json(z.object({ ok: z.boolean(), name: z.string() })) },
    };
    endpoints.post("/organizations/{orgId}/create", reqSpec, (c) =>
      c.json({ ok: true, name: c.req.valid("json").name }, 200),
    );
    reference.openapi(
      createRoute({ method: "post", path: "/organizations/{orgId}/create", tags: ["Test"], ...reqSpec }),
      (c) => c.json({ ok: true, name: c.req.valid("json").name }, 200),
    );

    const optSpec = {
      request: {
        params: OrgParams,
        body: {
          required: false,
          content: { "application/json": { schema: z.object({ note: z.string().optional() }) } },
        },
      },
      responses: { 200: json(z.object({ body: z.unknown() })) },
    };
    endpoints.post("/organizations/{orgId}/optional", optSpec, (c) => c.json({ body: c.req.valid("json") }, 200));
    reference.openapi(
      createRoute({ method: "post", path: "/organizations/{orgId}/optional", tags: ["Test"], ...optSpec }),
      (c) => c.json({ body: c.req.valid("json") }, 200),
    );

    const cases: Array<[string, RequestInit]> = [
      [
        `/organizations/${VALID_UUID}/create`,
        { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: '{"name":"ok"}' },
      ],
      [
        `/organizations/${VALID_UUID}/create`,
        { method: "POST", headers: { "content-type": "application/json" }, body: '{"name":""}' },
      ],
      [
        `/organizations/${VALID_UUID}/create`,
        { method: "POST", headers: { "content-type": "application/json" }, body: '{"name":"too-long-name"}' },
      ],
      [
        `/organizations/${VALID_UUID}/create`,
        { method: "POST", headers: { "content-type": "application/json" }, body: "{not-json" },
      ],
      [
        `/organizations/${VALID_UUID}/create`,
        { method: "POST", headers: { "content-type": "text/plain" }, body: '{"name":"ok"}' },
      ],
      [`/organizations/${VALID_UUID}/create`, { method: "POST", body: '{"name":"ok"}' }],
      [`/organizations/${VALID_UUID}/create`, { method: "POST" }],
      [`/organizations/${VALID_UUID}/optional`, { method: "POST" }],
      [
        `/organizations/${VALID_UUID}/optional`,
        { method: "POST", headers: { "content-type": "application/json" }, body: '{"note":"hi"}' },
      ],
    ];
    for (const [url, init] of cases) {
      const a = await compiled.request(url, init);
      const b = await reference.request(url, init);
      expect(a.status).toBe(b.status);
      expect(await a.text()).toBe(await b.text());
    }
  });

  test("async Zod refinements fall back cleanly to safeParseAsync", async () => {
    const { compiled, endpoints } = makePair();
    const AsyncQuery = z.object({ code: z.string().refine(async (v) => v === "good", "bad code") });
    const AsyncBody = z.object({ value: z.string().refine(async (v) => v.startsWith("ok"), "must start ok") });
    endpoints.get(
      "/async-query",
      { request: { query: AsyncQuery }, responses: { 200: json(z.object({ code: z.string() })) } },
      (c) => c.json(c.req.valid("query"), 200),
    );
    endpoints.post(
      "/async-body",
      { request: { body: body(AsyncBody) }, responses: { 200: json(z.object({ value: z.string() })) } },
      (c) => c.json(c.req.valid("json"), 200),
    );

    expect((await compiled.request("/async-query?code=good")).status).toBe(200);
    const badQuery = await compiled.request("/async-query?code=bad");
    expect(badQuery.status).toBe(400);
    expect(await badQuery.json()).toMatchObject({ error: { code: "invalid_request", message: "code: bad code" } });

    const okBody = await compiled.request("/async-body", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"value":"ok-1"}',
    });
    expect(okBody.status).toBe(200);
    const badBody = await compiled.request("/async-body", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"value":"nope"}',
    });
    expect(badBody.status).toBe(400);
    expect(await badBody.json()).toMatchObject({ error: { code: "invalid_request", message: "value: must start ok" } });
  });

  test("multipart, headers, and routes with no request schema register OpenAPI identically", async () => {
    const { compiled, endpoints } = makePair();
    endpoints.get("/plain", { responses: { 200: json(z.object({ ok: z.boolean() })) } }, (c) =>
      c.json({ ok: true }, 200),
    );
    endpoints.post(
      "/upload",
      {
        request: {
          body: {
            required: true,
            content: { "multipart/form-data": { schema: z.object({ note: z.string() }) } },
          },
        },
        responses: { 200: json(z.object({ note: z.string() })) },
      },
      (c) => c.json({ note: String(c.req.valid("form").note) }, 200),
    );
    endpoints.get(
      "/with-header",
      {
        request: { headers: z.object({ "x-custom": z.string().min(1) }) },
        responses: { 200: json(z.object({ header: z.string() })) },
      },
      (c) => c.json({ header: c.req.valid("header")["x-custom"] }, 200),
    );

    expect(await (await compiled.request("/plain")).json()).toEqual({ ok: true });
    const form = new FormData();
    form.set("note", "hello");
    expect(await (await compiled.request("/upload", { method: "POST", body: form })).json()).toEqual({ note: "hello" });
    expect((await compiled.request("/with-header")).status).toBe(400);
    expect(await (await compiled.request("/with-header", { headers: { "x-custom": "yes" } })).json()).toEqual({
      header: "yes",
    });

    const doc = compiled.getOpenAPI31Document({ openapi: "3.1.0", info: { title: "t", version: "1" } });
    expect(Object.keys(doc.paths ?? {}).sort()).toEqual(["/plain", "/upload", "/with-header"]);
  });
});

describe("outer app dedup, merged headers, and errorPages sync short-circuit", () => {
  test("createApp outer instance is plain Hono without duplicate openAPIRegistry while /api/openapi.json works", async () => {
    const t = await createTestServer();
    try {
      expect("openAPIRegistry" in t.app).toBe(false);
      const res = await t.app.request("/api/openapi.json");
      expect(res.status).toBe(200);
      const doc = (await res.json()) as { openapi: string; paths: Record<string, unknown> };
      expect(doc.openapi).toBe("3.1.0");
      expect(Object.keys(doc.paths).length).toBeGreaterThan(1000);
    } finally {
      await t.close();
    }
  });

  test("merged outer middleware preserves header precedence for /api/* vs webDir HTML and static assets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dougbot-merged-hdr-"));
    try {
      mkdirSync(join(dir, "assets"));
      writeFileSync(join(dir, "index.html"), "<!doctype html><div id='root'></div>");
      writeFileSync(join(dir, "assets", "bundle.js"), "console.log(1)");
      writeFileSync(join(dir, "favicon.svg"), "<svg/>");
      const app = createApp({
        edition: "selfhost",
        version: "1",
        modules: [],
        pingDatabase: async () => {},
        webDir: dir,
      });

      const apiRes = await app.request("/api/health");
      expect(apiRes.headers.get("x-frame-options")).toBe("DENY");
      expect(apiRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(apiRes.headers.get("cache-control")).toBe("no-store");
      expect(apiRes.headers.get("x-robots-tag")).toBeNull();

      const htmlRes = await app.request("/");
      expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
      expect(htmlRes.headers.get("x-robots-tag")).toBe("noindex");
      expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(htmlRes.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(htmlRes.headers.get("cache-control")).toBe("no-cache");

      const assetRes = await app.request("/assets/bundle.js");
      expect(assetRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(assetRes.headers.get("x-robots-tag")).toBeNull();

      const iconRes = await app.request("/favicon.svg");
      expect(iconRes.headers.get("cache-control")).toBe("no-cache");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("errorPages short-circuits non-GET and non-navigation GET without altering JSON errors", async () => {
    const app = new Hono();
    app.use("*", errorPages("http://localhost:3000"));
    app.post("/mutate", (c) => c.json({ error: { code: "forbidden", message: "No" } }, 403));
    app.get("/api-read", (c) => c.json({ error: { code: "not_found", message: "Missing" } }, 404));

    const post = await app.request("/mutate", {
      method: "POST",
      headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", accept: "text/html" },
    });
    expect(post.status).toBe(403);
    expect(await post.json()).toEqual({ error: { code: "forbidden", message: "No" } });

    const jsonGet = await app.request("/api-read", { headers: { accept: "application/json" } });
    expect(jsonGet.status).toBe(404);
    expect(await jsonGet.json()).toEqual({ error: { code: "not_found", message: "Missing" } });

    const navGet = await app.request("/api-read", {
      headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", accept: "text/html" },
    });
    expect(navGet.status).toBe(404);
    expect(navGet.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });
});

describe("compressJson small-JSON zero-buffer path and readCache /models skip", () => {
  afterEach(() => {
    // Ensure any spy is restored even if an assertion fails.
  });

  test("compressJson skips arrayBuffer and re-wrapping for small c.json responses while compressing >= 1 KiB", async () => {
    const app = new Hono();
    let createdSmallRes: Response | undefined;
    let arrayBufferCalled = false;
    app.use("*", compressJson);
    app.get("/small", (c) => {
      const res = c.json({ ok: true });
      createdSmallRes = res;
      const origArrayBuffer = res.arrayBuffer.bind(res);
      Object.defineProperty(res, "arrayBuffer", {
        value: () => {
          arrayBufferCalled = true;
          return origArrayBuffer();
        },
      });
      return res;
    });
    // Multi-byte UTF-8 right over the 1024-byte threshold (each emoji is 4 UTF-8 bytes, 2 UTF-16 code units).
    app.get("/utf8-edge", (c) => c.json({ text: "🚀".repeat(260) }));
    app.get("/stream-json", () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ pad: "a".repeat(COMPRESS_MIN_BYTES + 50) })));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "application/json" } });
    });

    const small = await app.request("/small", { headers: { "accept-encoding": "gzip, zstd" } });
    expect(createdSmallRes).toBeDefined();
    expect(small === createdSmallRes).toBe(true);
    expect(arrayBufferCalled).toBe(false);
    expect(small.headers.get("content-encoding")).toBeNull();
    expect(small.headers.get("vary")).toContain("Accept-Encoding");
    expect(await small.json()).toEqual({ ok: true });

    const utf8 = await app.request("/utf8-edge", { headers: { "accept-encoding": "zstd, gzip" } });
    expect(utf8.headers.get("content-encoding")).toBe("zstd");
    expect(JSON.parse(zstdDecompressSync(Buffer.from(await utf8.arrayBuffer())).toString("utf8"))).toEqual({
      text: "🚀".repeat(260),
    });

    const streamed = await app.request("/stream-json", { headers: { "accept-encoding": "gzip" } });
    expect(streamed.headers.get("content-encoding")).toBe("gzip");
    expect(JSON.parse(gunzipSync(Buffer.from(await streamed.arrayBuffer())).toString("utf8"))).toEqual({
      pad: "a".repeat(COMPRESS_MIN_BYTES + 50),
    });
  });

  test("readCache skips JSON.parse on /api/app/models and /api/app/me/unread while still learning orgs from /api/app/me", async () => {
    const cache = createReadCache({ auth: {} as never, enabled: () => true });
    const app = new Hono();
    app.use("/api/*", async (c, next) => {
      c.set("user" as never, { id: "user-1", email: "u@example.com", name: "U" } as never);
      return cache.middleware(c, next);
    });
    const modelsJson = JSON.stringify({ models: Array.from({ length: 100 }, (_, i) => ({ id: `m-${i}` })) });
    const unreadJson = JSON.stringify({ organizations: [{ orgId: VALID_UUID, unread: 3, waiting: 0 }] });
    let meCalls = 0;
    app.get("/api/app/models", () => new Response(modelsJson, { headers: { "content-type": "application/json" } }));
    app.get("/api/app/me/unread", () => new Response(unreadJson, { headers: { "content-type": "application/json" } }));
    app.get("/api/app/me", () => {
      meCalls++;
      return new Response(JSON.stringify({ user: { id: "user-1" }, organizations: [{ id: VALID_UUID }] }), {
        headers: { "content-type": "application/json" },
      });
    });

    const parseSpy = spyOn(JSON, "parse");
    try {
      const m1 = await app.request("/api/app/models");
      expect(m1.headers.get("x-cache")).toBe("MISS");
      expect(parseSpy).not.toHaveBeenCalled();

      const u1 = await app.request("/api/app/me/unread");
      expect(u1.headers.get("x-cache")).toBe("MISS");
      expect(parseSpy).not.toHaveBeenCalled();

      const me1 = await app.request("/api/app/me");
      expect(me1.headers.get("x-cache")).toBe("MISS");
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const me2 = await app.request("/api/app/me");
      expect(me2.headers.get("x-cache")).toBe("HIT");
      expect(meCalls).toBe(1);

      // Because `/api/app/me` was learned, invalidating that org invalidates the person's `/api/app/me` entry.
      cache.invalidateOrg(VALID_UUID);
      const me3 = await app.request("/api/app/me");
      expect(me3.headers.get("x-cache")).toBe("MISS");
      expect(meCalls).toBe(2);
    } finally {
      parseSpy.mockRestore();
      cache.close();
    }
  });
});
