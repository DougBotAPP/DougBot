import { afterEach, beforeEach, expect, test } from "bun:test";
import { clientVitals, createClientVitals } from "../src/client-vitals";
import { browser, createTestServer, ORIGIN, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
});
afterEach(() => t.close());

test("createClientVitals summarizes platform metrics and separates cold vs warm startups", () => {
  const store = createClientVitals();
  store.add({
    platform: "web",
    coldStartMs: 420,
    firstRowsMs: 500,
    jsLagP95Ms: 18,
    jsLagMaxMs: 44,
    getsPerReturn: 3,
    reconnects: 1,
    startup: {
      build: "1.0.0 (10)",
      launchedMs: 410,
      firstRowsMs: 500,
      snapshotHit: true,
      snapshotBytes: 12_000,
      snapshotParseMs: 8,
      warm: false,
    },
  });
  store.add({
    platform: "web",
    coldStartMs: 120,
    startup: { build: "1.0.0 (10)", launchedMs: 110, snapshotHit: false, warm: true },
  });

  const vitals = store.take();
  expect(vitals?.web?.reports).toBe(2);
  expect(vitals?.web?.coldStartMs).toEqual({ n: 2, p50: 420, p95: 420, max: 420 });
  expect(vitals?.web?.reconnects).toEqual({ n: 1, p50: 1, p95: 1, max: 1 });

  const startups = store.takeStartups();
  expect(startups.find((s) => s.platform === "web" && !s.warm)).toMatchObject({
    build: "1.0.0 (10)",
    starts: 1,
    snapshotHits: 1,
  });
  expect(startups.find((s) => s.platform === "web" && s.warm)).toMatchObject({
    build: "1.0.0 (10)",
    starts: 1,
    snapshotHits: 0,
  });
  expect(store.take()).toBeNull();
  expect(store.takeStartups()).toEqual([]);
});

test("POST /api/app/client-vitals requires auth, returns 204, and enforces per-user rate limit", async () => {
  expect(
    (
      await t.app.request("/api/app/client-vitals", {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ platform: "web" }),
      })
    ).status,
  ).toBe(401);

  const user = browser(t);
  await signUp(user, "vitals@example.com");
  clientVitals.take();
  clientVitals.takeStartups();

  const ok = await user("/api/app/client-vitals", {
    json: { platform: "web", coldStartMs: 250, startup: { snapshotHit: true } },
  });
  expect(ok.status).toBe(204);

  for (let i = 0; i < 32; i++) {
    const r = await user("/api/app/client-vitals", { json: { platform: "web" } });
    expect(r.status).toBe(204);
  }
  const summary = clientVitals.take();
  expect(summary?.web?.reports).toBe(30);
  clientVitals.takeStartups();
});
