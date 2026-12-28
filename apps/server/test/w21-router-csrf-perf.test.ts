import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ModuleContext } from "@dougbot/modules";
import type { Result } from "hono/router";
import type { SmartRouter } from "hono/router/smart-router";
import { TrieRouter } from "hono/router/trie-router";
import { createApp, ShardedRegExpRouter } from "../src/app";
import { BOOT_PARTS } from "../src/routes/app/boot";
import { APP_CLIENT_HEADER, isAppMiddleware, LEGACY_APP_CLIENT_HEADER, MOBILE_CLIENT } from "../src/routes/app/context";
import { browser, createTestServer, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

type MatchedTuple = [unknown, { method: string; path: string; handler: unknown }];
type SmartAppRouter = SmartRouter<MatchedTuple>;

function resolveMatch(res: Result<MatchedTuple>) {
  const [list, stash] = res;
  return list.map(([tuple, params]) => {
    const decoded: Record<string, string> = {};
    for (const key in params) {
      const val = stash
        ? stash[(params as Record<string, number>)[key] ?? -1]
        : (params as Record<string, string>)[key];
      if (val !== undefined) decoded[key] = val;
    }
    return { route: tuple[1], params: decoded };
  });
}

let t: TestServer | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

describe("app router deduplication and RegExpRouter resolution", () => {
  test("mounts appCsrf exactly once across all /api/app/* routes and keeps route count bounded", async () => {
    t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const app = t.app;
    const router = app.router as unknown as SmartAppRouter;

    // Trigger SmartRouter resolution on a representative /api/app/* request.
    const probe = await app.request("/api/app/legal");
    expect(probe.status).toBe(200);

    // SmartRouter must resolve to our RegExpRouter-backed router, never falling back to TrieRouter.
    expect(router.name).toContain("RegExpRouter");
    expect(router.name).not.toContain("TrieRouter");
    expect(router.activeRouter).toBeInstanceOf(ShardedRegExpRouter);

    // Exactly one appCsrf middleware is registered on the app (not duplicated across sub-routers).
    const csrfEntries = app.routes.filter((r) => isAppMiddleware(r.handler, "csrf"));
    expect(csrfEntries).toHaveLength(1);
    expect(csrfEntries[0]?.method).toBe("ALL");
    expect(csrfEntries[0]?.path).toBe("/api/app/*");

    // Route table stays bounded (~1 entry per unique method+path rather than ~4,300+ duplicated entries).
    const uniqueMethodPaths = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
    expect(app.routes.length).toBeLessThan(2200);
    expect(app.routes.length).toBeLessThanOrEqual(Math.ceil(uniqueMethodPaths.size * 1.1));

    // Matched handlers on routes mounted early, middle, late, and across all 13 /boot parts each include appCsrf once.
    const orgId = "00000000-0000-4000-8000-000000000001";
    const checkedRoutes: Array<[string, string]> = [
      ["GET", "/api/app/legal"],
      ["POST", "/api/app/sign-in-options"],
      ["GET", `/api/app/organizations/${orgId}/channels`],
      ["POST", `/api/app/organizations/${orgId}/channels`],
      ["GET", `/api/app/organizations/${orgId}/artifacts/week`],
      ["GET", `/api/app/organizations/${orgId}/github-app`],
      ["GET", `/api/app/organizations/${orgId}/boot`],
    ];
    for (const [method, path] of checkedRoutes) {
      const matched = router.match(method, path)[0];
      const csrfCount = matched.filter(([[fn]]) => isAppMiddleware(fn, "csrf")).length;
      expect(csrfCount, `${method} ${path}`).toBe(1);
      expect(matched.length, `${method} ${path}`).toBeLessThanOrEqual(20);
    }
    let totalBootPartCsrf = 0;
    for (const partPath of Object.values(BOOT_PARTS)) {
      const path = `/api/app/organizations/${orgId}${partPath}`;
      const matched = router.match("GET", path)[0];
      const csrfCount = matched.filter(([[fn]]) => isAppMiddleware(fn, "csrf")).length;
      expect(csrfCount, `GET ${path}`).toBe(1);
      expect(matched.length, `GET ${path}`).toBeLessThanOrEqual(20);
      totalBootPartCsrf += csrfCount;
    }
    expect(totalBootPartCsrf).toBe(Object.keys(BOOT_PARTS).length);
  });

  test("executes appCsrf once dynamically on mutating /api/app/* requests", async () => {
    t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const req = new Request("http://localhost:3000/api/app/nonexistent-endpoint", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: "{}",
    });
    let originReads = 0;
    const origGet = Headers.prototype.get;
    const spy = spyOn(Headers.prototype, "get").mockImplementation(function (this: Headers, name: string) {
      if (name.toLowerCase() === "origin") originReads++;
      return origGet.call(this, name);
    });
    try {
      const res = await t.app.fetch(req);
      expect(res.status).toBe(404);
      // Only the single appCsrf middleware reads Origin (previously 111x).
      expect(originReads).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  test("preserves exact CSRF protection semantics across mutating and safe methods", async () => {
    t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "csrf-owner@example.com");
    const { orgId } = await seedOrg(owner);
    const cookie = owner.cookie();
    const channelsUrl = `/api/app/organizations/${orgId}/channels`;

    // Cross-origin mutating methods are refused with 403 bad_origin.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const res = await t.app.request(channelsUrl, {
        method,
        headers: { origin: "https://evil.example", "content-type": "application/json", cookie },
        body: method === "DELETE" ? undefined : "{}",
      });
      expect(res.status, `cross-origin ${method}`).toBe(403);
      expect(await res.json(), `cross-origin ${method}`).toMatchObject({ error: { code: "bad_origin" } });
    }

    // Missing Origin and missing mobile client header are refused with 403 bad_origin.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const res = await t.app.request(channelsUrl, {
        method,
        headers: { "content-type": "application/json", cookie },
        body: method === "DELETE" ? undefined : "{}",
      });
      expect(res.status, `missing origin ${method}`).toBe(403);
      expect(await res.json(), `missing origin ${method}`).toMatchObject({ error: { code: "bad_origin" } });
    }

    // Non-JSON Content-Type on POST/PUT/PATCH with valid origin is refused with 415 unsupported_media_type.
    for (const method of ["POST", "PUT", "PATCH"] as const) {
      const res = await t.app.request(channelsUrl, {
        method,
        headers: { origin: ORIGIN, "content-type": "text/plain", cookie },
        body: "plain",
      });
      expect(res.status, `text/plain ${method}`).toBe(415);
      expect(await res.json(), `text/plain ${method}`).toMatchObject({ error: { code: "unsupported_media_type" } });
    }

    // Valid origin + JSON POST succeeds (201), and mobile headers without Origin also pass CSRF.
    const created = await t.app.request(channelsUrl, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "router-check" }),
    });
    expect(created.status).toBe(201);
    const channelId = ((await created.json()) as { id: string }).id;

    for (const header of [APP_CLIENT_HEADER, LEGACY_APP_CLIENT_HEADER]) {
      const mobilePost = await t.app.request(channelsUrl, {
        method: "POST",
        headers: { [header]: MOBILE_CLIENT, "content-type": "application/json", cookie },
        body: JSON.stringify({ name: `mobile-${header.slice(2, 6)}` }),
      });
      expect(mobilePost.status, `mobile header ${header}`).toBe(201);
    }

    // DELETE with valid origin and no Content-Type passes CSRF and deletes the created channel.
    const deleted = await t.app.request(`${channelsUrl}/${channelId}`, {
      method: "DELETE",
      headers: { origin: ORIGIN, cookie },
    });
    expect(deleted.status).toBe(204);

    // Safe GET and HEAD methods are allowed even with a cross-origin Origin header.
    const safeGet = await t.app.request(channelsUrl, {
      method: "GET",
      headers: { origin: "https://evil.example", cookie },
    });
    expect(safeGet.status).toBe(200);
    const safeHead = await t.app.request(channelsUrl, {
      method: "HEAD",
      headers: { origin: "https://evil.example", cookie },
    });
    expect(safeHead.status).toBe(200);

    // Multipart upload path allows multipart/form-data from a valid origin, but still blocks cross-origin.
    const uploadUrl = `/api/app/organizations/${orgId}/artifacts/files`;
    const badUpload = await t.app.request(uploadUrl, {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "multipart/form-data; boundary=x", cookie },
      body: "--x--",
    });
    expect(badUpload.status).toBe(403);
    const okOriginUpload = await t.app.request(uploadUrl, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "multipart/form-data; boundary=x", cookie },
      body: "--x--",
    });
    expect(okOriginUpload.status).not.toBe(403);
    expect(okOriginUpload.status).not.toBe(415);
  });

  test("matches TrieRouter identically across every registered route, static/param siblings, and edge paths", async () => {
    t = await createTestServer();
    const appWithWeb = createApp({
      edition: "selfhost",
      version: "1.0.0",
      modules: [],
      pingDatabase: async () => {},
      services: { db: t.db, auth: t.auth, config: t.config, adapters: t.adapters },
      webDir: "/tmp",
    });

    for (const [label, app] of [
      ["api-only", t.app],
      ["with-webDir", appWithWeb],
    ] as const) {
      const router = app.router as unknown as SmartAppRouter;

      // Trigger SmartRouter resolution and verify RegExpRouter-backed execution even with webDir SPA routes.
      await app.request("/api/health");
      expect(router.name, label).toContain("RegExpRouter");
      expect(router.name, label).not.toContain("TrieRouter");

      const reference = new TrieRouter<MatchedTuple>();
      for (const route of app.routes) {
        reference.add(route.method, route.path, [route.handler, route]);
      }

      const orgId = "00000000-0000-4000-8000-000000000001";
      const otherId = "00000000-0000-4000-8000-000000000002";
      const probes: Array<[string, string]> = [
        ["GET", `/api/app/organizations/${orgId}`],
        ["GET", `/api/app/organizations/${orgId}/`],
        ["GET", `/api/app/organizations/${orgId}/__proto__`],
        ["GET", `/api/app/organizations/${orgId}/constructor`],
        ["GET", `/api/app/organizations/${orgId}/nonexistent`],
        ["GET", `/api/app/organizations/${orgId}/channels/nonexistent/deep`],
        ["GET", `/api/app/organizations/${orgId}/artifacts/week`],
        ["GET", `/api/app/organizations/${orgId}/artifacts/${otherId}`],
        ["GET", `/api/app/organizations/${orgId}/issues/by-number/42`],
        ["GET", `/api/app/organizations/${orgId}/issues/${otherId}/activity`],
        ["GET", `/api/app/organizations/${orgId}/agents/${otherId}/access`],
        ["GET", `/api/app/organizations/${orgId}/agents/${otherId}/memories`],
        ["POST", `/api/app/organizations/${orgId}/approvals/decide`],
        ["POST", `/api/app/organizations/${orgId}/approvals/${otherId}/approve`],
        ["POST", "/api/webhooks/google"],
        ["POST", "/api/webhooks/github/endpoint-1"],
        ["GET", "/api/desktop/download/latest"],
        ["GET", "/api/desktop/download/v1.0.0/DougBot.dmg"],
        ["OPTIONS", "/api/oauth/token"],
        ["PROPFIND", `/api/app/organizations/${orgId}/channels`],
        ["GET", "/api/does-not-exist"],
        ["GET", "/org/workspace/chat"],
      ];
      for (const route of app.routes) {
        const concretePath = route.path
          .replace(/:([a-zA-Z0-9_]+)(\{[^}]+\})?/g, (_match, name: string) =>
            name.toLowerCase().includes("id") ? orgId : `sample-${name}`,
          )
          .replace(/\*$/, "extra/tail");
        const methods = route.method === "ALL" ? ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] : [route.method];
        for (const method of methods) probes.push([method, concretePath]);
      }

      const seen = new Set<string>();
      for (const [method, path] of probes) {
        const key = `${method} ${path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const expected = resolveMatch(reference.match(method, path));
        const actual = resolveMatch(router.match(method, path));
        expect(actual.length, `${key} (${label})`).toBe(expected.length);
        for (let i = 0; i < expected.length; i++) {
          expect(actual[i]?.route, `${key}[${i}] route`).toBe(expected[i]?.route);
          expect(actual[i]?.params, `${key}[${i}] params`).toEqual(expected[i]?.params);
        }
      }
    }
  });

  test("falls back cleanly to TrieRouter if a module registers a regex unsupported by RegExpRouter", async () => {
    const app = createApp({
      edition: "selfhost",
      version: "1.0.0",
      pingDatabase: async () => {},
      moduleContext: {} as ModuleContext,
      modules: [
        {
          name: "exotic-regex",
          registerRoutes: (api) => {
            api.get("/exotic/:rest{.*}", (c) => c.json({ rest: c.req.param("rest") }));
          },
        },
      ],
    });
    const res = await app.request("/api/exotic/a/b/c");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rest: "a/b/c" });
    expect(app.router.name).toBe("SmartRouter + TrieRouter");
  });
});
