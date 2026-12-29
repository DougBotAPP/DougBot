import { expect, test } from "bun:test";
import { testConfig } from "@dougbot/config";
import type { Database } from "@dougbot/db";
import type { ModuleContext } from "@dougbot/modules";
import { createApp } from "../src/app";
import { createLogger } from "../src/logger";
import { createOperatorApp, OPERATOR_API_PREFIX } from "../src/operator/app";

function instance(version: string) {
  let builds = 0;
  let expected = "";
  const app = createApp({
    edition: "selfhost",
    version,
    pingDatabase: async () => {},
    moduleContext: {} as ModuleContext,
    modules: [
      {
        name: version,
        registerRoutes(api) {
          api.openAPIRegistry.registerPath({
            method: "get",
            path: `/module-${version}`,
            responses: { 200: { description: version } },
          });
          const generate = api.getOpenAPI31Document;
          api.getOpenAPI31Document = (...args) => {
            if (++builds === 1) throw new Error("transient");
            const doc = generate(...args);
            expected = JSON.stringify(doc);
            return doc;
          };
        },
      },
    ],
  });
  return { app, version, builds: () => builds, expected: () => expected };
}

test("a0467b695a 6f875fd550 692d6b64be: one successful document per registry, fresh security and request headers per read", async () => {
  const path = "/api/openapi.json";
  const instances = [instance("alpha"), instance("beta")] as const;
  for (const { app, builds } of instances) {
    expect(builds()).toBe(0);
    expect((await app.request(path)).status).toBe(500);
  }
  await Promise.all(
    Array.from({ length: 48 }, async (_, i) => {
      const { app, version, expected } = instances[i % 2 ? 1 : 0];
      const method = i % 3 ? "GET" : "HEAD";
      const id = `read-${i}`;
      const res = await app.request(`${path}?q=${i}`, { method, headers: { "x-request-id": id } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.headers.get("x-request-id")).toBe(id);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      const csp = res.headers.get("content-security-policy");
      for (const rule of ["frame-ancestors 'none'", "base-uri 'self'", "frame-src 'self' blob: data:"])
        expect(csp).toContain(rule);
      res.headers.set("x-request-id", "changed");
      const body = await res.text();
      expect(body).toBe(method === "GET" ? expected() : "");
      if (method === "GET") {
        const doc = JSON.parse(body);
        expect(doc.info.version).toBe(version);
        expect(Object.keys(doc.paths).filter((p) => p.startsWith("/module-"))).toEqual([`/module-${version}`]);
      }
    }),
  );
  expect(instances.map((it) => it.builds())).toEqual([2, 2]);
});

test("ac4e5b9cec: every operator document request authenticates again, including a warm HEAD", async () => {
  for (const version of ["first", "second"]) {
    const token = crypto.randomUUID();
    const read = crypto.randomUUID();
    const app = createOperatorApp(
      { db: {} as Database, config: testConfig(), log: createLogger("error"), version },
      token,
      read,
    );
    const path = `${OPERATOR_API_PREFIX}/openapi.json`;
    let expected = "";
    for (const method of ["GET", "HEAD", "POST", "GET"]) {
      for (const given of [token, "", read, token.slice(1)]) {
        const res = await app.request(path, { method, headers: given ? { authorization: `Bearer ${given}` } : {} });
        const status = given !== read && given !== token ? 401 : method !== "POST" ? 200 : given === read ? 403 : 404;
        expect(res.status).toBe(status);
        const body = await res.text();
        if (method === "HEAD") expect(body).toBe("");
        else if (status === 200) {
          expect(JSON.parse(body).info.version).toBe(version);
          expected ||= body;
          expect(body).toBe(expected);
        } else expect(body).not.toContain('"openapi"');
      }
    }
  }
});
