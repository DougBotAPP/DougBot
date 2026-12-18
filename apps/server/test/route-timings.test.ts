import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { requestId } from "hono/request-id";
import { createApp } from "../src/app";
import {
  createRouteTimings,
  MAX_ROUTES,
  OTHER_ROUTE,
  SAMPLES_PER_ROUTE,
  SLOW_REQUEST_MS,
} from "../src/http/route-timings";

describe("each API route's time to answer", () => {
  test("is kept by the route as registered, never by a path with ids", async () => {
    let clock = 0;
    const timings = createRouteTimings({ now: () => clock });
    const app = new Hono();
    app.use("/api/*", timings.middleware);
    app.get("/api/orgs/:orgId/channels/:channelId", (c) => {
      clock += Number(c.req.query("ms"));
      return c.json({ ok: true });
    });
    app.post("/api/orgs/:orgId/fail", () => {
      clock += 7;
      throw new Error("boom");
    });
    app.onError((_e, c) => c.json({ error: true }, 500));

    for (let i = 1; i <= 20; i++) await app.request(`/api/orgs/org-${i}/channels/ch-${i}?ms=${i * 10}`);
    await app.request("/api/orgs/o1/fail", { method: "POST" });

    const rows = timings.snapshot();
    const channels = rows.find((r) => r.route === "/api/orgs/:orgId/channels/:channelId");
    expect(channels).toMatchObject({
      method: "GET",
      count: 20,
      statuses: { "2xx": 20 },
      p50Ms: 100,
      p95Ms: 190,
      maxMs: 200,
    });
    expect(rows.find((r) => r.route === "/api/orgs/:orgId/fail")).toMatchObject({
      method: "POST",
      count: 1,
      statuses: { "5xx": 1 },
      p95Ms: 7,
    });
    // No id reaches what is kept.
    expect(JSON.stringify(rows)).not.toContain("org-1");
    expect(JSON.stringify(rows)).not.toContain("ch-");
  });

  test("the app times every /api request when given the timings, and a dump empties them", async () => {
    const timings = createRouteTimings();
    const app = createApp({
      edition: "selfhost",
      version: "1",
      modules: [],
      pingDatabase: async () => {},
      routeTimings: timings,
    });
    await app.request("/api/health");
    await app.request("/api/health");
    await app.request("/api/no-such/abc123");
    const taken = timings.take();
    expect(taken.find((r) => r.route === "/api/health")).toMatchObject({
      method: "GET",
      count: 2,
      statuses: { "2xx": 2 },
    });
    const missing = taken.find((r) => r.statuses["4xx"] === 1);
    expect(missing?.route).not.toContain("abc123");
    expect(timings.snapshot()).toEqual([]);
  });

  test("memory is bounded: samples per route and the number of routes", () => {
    const timings = createRouteTimings();
    for (let i = 0; i < SAMPLES_PER_ROUTE * 3; i++)
      timings.record("GET", "/api/x", 200, i < SAMPLES_PER_ROUTE * 2 ? 1000 : 1);
    // The newest samples replaced the oldest; the count and the max keep everything.
    expect(timings.snapshot()[0]).toMatchObject({ count: SAMPLES_PER_ROUTE * 3, p95Ms: 1, maxMs: 1000 });
    for (let i = 0; i < MAX_ROUTES + 50; i++) timings.record("GET", `/api/r${i}`, 200, 1);
    const rows = timings.snapshot();
    expect(rows.length).toBe(MAX_ROUTES + 1);
    expect(rows.find((r) => r.route === OTHER_ROUTE)?.count).toBe(51);
  });

  test("logs a structured warning when a request reaches SLOW_REQUEST_MS, without ids or PII", async () => {
    let clock = 0;
    const warnings: { msg: string; fields?: Record<string, unknown> }[] = [];
    const timings = createRouteTimings({
      now: () => clock,
      log: { warn: (msg, fields) => warnings.push({ msg, fields }) },
    });
    const app = new Hono();
    app.use("/api/*", timings.middleware);
    app.use("/api/*", requestId());
    app.post("/api/orgs/:orgId/messages", (c) => {
      clock += Number(c.req.query("ms"));
      return c.json({ ok: true }, 201);
    });

    await app.request("/api/orgs/org-secret/messages?ms=120", { method: "POST" });
    expect(warnings).toHaveLength(0);

    const slowRes = await app.request("/api/orgs/org-secret/messages?ms=520", { method: "POST" });
    expect(SLOW_REQUEST_MS).toBe(500);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toEqual({
      msg: "slow http request",
      fields: {
        method: "POST",
        route: "/api/orgs/:orgId/messages",
        status: 201,
        ms: 520,
        requestId: slowRes.headers.get("x-request-id"),
      },
    });
    expect(JSON.stringify(warnings)).not.toContain("org-secret");
  });
});
