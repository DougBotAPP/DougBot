import { expect, test } from "bun:test";
import { API_BODY_BYTES, apiBodyMax } from "../src/http/body-limit";
import { MULTIPART_PATHS } from "../src/routes/app/context";
import { createTestServer, ORIGIN } from "./harness";

type Operation = { requestBody?: { content?: Record<string, unknown> }; security?: { session?: string[] }[] };
type Document = { paths: Record<string, Record<string, Operation>> };

// Browser navigations return to the app with an error when there is no state to finish.
const redirects = new Map([
  ["/app/connectors/oauth/callback", "connector_error=failed"],
  ["/app/github-app/callback", "github_app_error=failed"],
  ["/app/github-app/manifest/start", "github_app_error=expired"],
  ["/app/github-app/manifest/callback", "github_app_error=expired"],
]);

test("2c8b4bbccd 1044935536: every documented session operation checks the session or redirects a browser back with an error", async () => {
  const t = await createTestServer();
  try {
    const doc = (await (await t.app.request("/api/openapi.json")).json()) as Document;
    const visited = new Set<string>();
    const returned = new Set<string>();
    const uploads = new Set<RegExp>();
    for (const [path, methods] of Object.entries(doc.paths)) {
      if (!path.startsWith("/app/")) continue;
      const url = `/api${path.replace(/\{[^}]+\}/g, "00000000-0000-4000-8000-000000000001")}`;
      for (const [verb, operation] of Object.entries(methods)) {
        const method = verb.toUpperCase();
        const route = `${method} ${path}`;
        if (!operation.security) {
          // Widget metadata is mounted under requireSession but omits it from the document.
          if (route !== "GET /app/organizations/{orgId}/home-widgets/_meta") {
            expect(path.startsWith("/app/organizations/"), route).toBe(false);
            continue;
          }
        } else {
          expect(operation.security, route).toEqual([{ session: [] }]);
        }
        visited.add(route);
        const ask = (origin: string, type = "application/json") =>
          t.app.request(url, {
            method,
            headers: { origin, "content-type": type },
            body: method === "GET" ? undefined : "{}",
          });
        // f73824c52a 67c6b589f5 fb493ea54a: every documented upload passes the same
        // origin, media type and size gates regardless of which router owns it.
        const multipart = "multipart/form-data; boundary=example";
        if (operation.requestBody?.content?.["multipart/form-data"]) {
          const rule = MULTIPART_PATHS.find((pattern) => pattern.test(url));
          expect(rule, route).toBeDefined();
          if (rule) uploads.add(rule);
          expect(apiBodyMax(url), route).not.toBe(API_BODY_BYTES);
          expect(apiBodyMax(url.replace("/api/app/", "/api/auth/")), route).toBe(256 * 1024);
          expect((await ask(ORIGIN, multipart)).status, route).toBe(401);
          expect((await ask("https://unrelated.example.org", multipart)).status, route).toBe(403);
        } else if (method === "POST" || method === "PUT" || method === "PATCH") {
          expect((await ask(ORIGIN, multipart)).status, route).toBe(415);
        }
        const res = await ask(ORIGIN);
        const redirect = method === "GET" && redirects.get(path);
        if (redirect) {
          expect(res.status, route).toBe(302);
          expect(res.headers.get("location"), route).toBe(`${ORIGIN}/?${redirect}`);
          returned.add(path);
          continue;
        }
        expect(res.status, route).toBe(401);
        expect(await res.json(), route).toMatchObject({ error: { code: "unauthorized" } });
        if (method === "GET") continue;
        const invalid = await ask("https://unrelated.example.org");
        expect(invalid.status, route).toBe(403);
        expect(await invalid.json(), route).toMatchObject({ error: { code: "bad_origin" } });
        if (method === "DELETE") continue;
        const form = await ask(ORIGIN, "text/plain");
        expect(form.status, route).toBe(415);
        expect(await form.json(), route).toMatchObject({ error: { code: "unsupported_media_type" } });
      }
    }
    expect(visited.has("PUT /app/me/work-area")).toBe(true);
    expect(visited.size).toBeGreaterThan(1000);
    expect(returned).toEqual(new Set(redirects.keys()));
    expect(uploads).toEqual(new Set(MULTIPART_PATHS));
  } finally {
    await t.close();
  }
}, 30_000);
