import { expect, test } from "bun:test";
import { createMemoryPubSub, type PubSub } from "@dougbot/adapters";
import { createTestDatabase } from "@dougbot/db/testing";
import { MachineRequestError } from "@dougbot/engine";
import type { ModuleContext } from "@dougbot/modules";
import { createApp } from "../src/app";
import { createLogger } from "../src/logger";
import { createMemoryHealth, SECOND_BRAIN_UNAVAILABLE_REPROBE_MS, workerHealth } from "../src/routes/health";
import { idlePace, outboxWakes, SLOW_BACKGROUND_JOB_MS, startWorkers, WAKE_TOPIC } from "../src/workers";
import { createTestServer } from "./harness";

test("health reports database state", async () => {
  const ok = createApp({
    edition: "selfhost",
    version: "1.2.3",
    modules: [{ name: "x" }],
    pingDatabase: async () => {},
  });
  const res = await ok.request("/api/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    status: "ok",
    version: "1.2.3",
    edition: "selfhost",
    database: "ok",
    secondBrain: "qmd",
    modules: ["x"],
  });
  const down = createApp({
    edition: "selfhost",
    version: "1",
    modules: [],
    pingDatabase: async () => Promise.reject(new Error("x")),
  });
  expect((await down.request("/api/health")).status).toBe(503);
});

test("the cloud API and its separate job workers both exercise the memory ranker", async () => {
  const deps = { edition: "cloud" as const, version: "1", modules: [], pingDatabase: async () => {} };
  const path = "/api/health";
  const api = await createApp(deps).request(path);
  const worker = await workerHealth(deps)(new Request(`http://localhost${path}`));
  for (const response of [api, worker]) {
    expect(await response.json()).toMatchObject({ edition: "cloud", status: "ok", secondBrain: "qmd" });
  }
});

test("health answers 503 once the server is shutting down, so a proxy stops sending requests first", async () => {
  let draining = false;
  const app = createApp({
    edition: "selfhost",
    version: "1",
    modules: [],
    pingDatabase: async () => {},
    draining: () => draining,
  });
  expect((await app.request("/api/health")).status).toBe(200);
  draining = true;
  const res = await app.request("/api/health");
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ status: "draining", database: "ok" });
});

test("health says whether a restart announced ahead may go now, staying 200 (ADR doug-0005)", async () => {
  let restart: "waiting" | "ready" | null = null;
  const app = createApp({
    edition: "selfhost",
    version: "1",
    modules: [],
    pingDatabase: async () => {},
    restart: () => restart,
  });
  expect(await (await app.request("/api/health")).json()).not.toHaveProperty("restart");
  restart = "waiting";
  let res = await app.request("/api/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ status: "ok", restart: "waiting" });
  restart = "ready";
  res = await app.request("/api/health");
  expect(await res.json()).toMatchObject({ status: "ok", restart: "ready" });
});

test("a worker process answers its health check alone, as the app does, so its container turns healthy", async () => {
  let up = true;
  let draining = false;
  const fetch = workerHealth({
    version: "1.2.3",
    edition: "selfhost",
    modules: [],
    pingDatabase: async () => (up ? undefined : Promise.reject(new Error("x"))),
    draining: () => draining,
  });
  const health = () => fetch(new Request("http://localhost:3000/api/health"));
  const res = await health();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    status: "ok",
    version: "1.2.3",
    edition: "selfhost",
    database: "ok",
    secondBrain: "qmd",
    modules: [],
  });
  expect((await fetch(new Request("http://localhost:3000/api/app/me"))).status).toBe(404);
  expect((await fetch(new Request("http://localhost:3000/"))).status).toBe(404);
  up = false;
  expect((await health()).status).toBe(503);
  up = true;
  draining = true;
  expect((await health()).status).toBe(503);
});

test("a computer's error is a 503 with its code: behind Cloudflare an origin's 502 never reaches the app", async () => {
  const app = createApp({
    edition: "selfhost",
    version: "1",
    pingDatabase: async () => {},
    moduleContext: {} as ModuleContext,
    modules: [
      {
        name: "computer",
        registerRoutes: (api) =>
          api.get("/computer/run", () => {
            throw new MachineRequestError("timeout", "The computer didn't answer in time");
          }),
      },
    ],
  });
  const res = await app.request("/api/computer/run");
  expect(res.status).toBe(503);
  expect(await res.json()).toEqual({
    error: { code: "machine.timeout", message: "The computer didn't answer in time" },
  });
});

test("unknown API routes return the JSON error shape", async () => {
  const app = createApp({ edition: "selfhost", version: "1", modules: [], pingDatabase: async () => {} });
  const res = await app.request("/api/nope");
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: { code: "not_found", message: "Route not found" } });
});

test("modules can register routes", async () => {
  const t = await createTestServer();
  const app = createApp({
    edition: "cloud",
    version: "1",
    pingDatabase: async () => {},
    modules: [
      { name: "cloud-billing", registerRoutes: (api) => api.get("/billing/ping", (c) => c.json({ pong: true })) },
    ],
    moduleContext: { config: t.config, db: t.db, edition: "cloud", version: "1", adapters: t.adapters },
  });
  expect(await (await app.request("/api/billing/ping")).json()).toEqual({ pong: true });
  await t.close();
});

test("the OpenAPI document lists the app API", async () => {
  const t = await createTestServer();
  const doc = (await (await t.app.request("/api/openapi.json")).json()) as { paths: Record<string, unknown> };
  for (const path of [
    "/app/me",
    "/app/organizations/{orgId}/agents",
    "/app/organizations/{orgId}/channels/{channelId}/messages",
    "/app/organizations/{orgId}/devices",
    "/app/organizations/{orgId}/devices/requests/{requestId}/approve",
  ]) {
    expect(Object.keys(doc.paths)).toContain(path);
  }
  await t.close();
});

test("the API explorer is served off production only; the OpenAPI document stays", async () => {
  const dev = await createTestServer();
  expect((await dev.app.request("/api/reference")).status).toBe(200);
  await dev.close();
  const prod = await createTestServer({ env: { NODE_ENV: "production" } });
  expect((await prod.app.request("/api/reference")).status).toBe(404);
  expect((await prod.app.request("/api/openapi.json")).status).toBe(200);
  await prod.close();
});

test("memoryHealth caches a working second-brain verdict for the process lifetime and re-probes unavailable after 60s", () => {
  let clock = 0;
  let calls = 0;
  let nextMode: "qmd" | "portable" | "unavailable" = "unavailable";
  const check = createMemoryHealth(
    () => {
      calls++;
      return nextMode;
    },
    () => clock,
  );

  // Unavailable is cached for 60s, then re-probed.
  expect(check()).toBe("unavailable");
  expect(calls).toBe(1);
  clock += SECOND_BRAIN_UNAVAILABLE_REPROBE_MS - 1;
  expect(check()).toBe("unavailable");
  expect(calls).toBe(1);

  clock += 1;
  nextMode = "qmd";
  expect(check()).toBe("qmd");
  expect(calls).toBe(2);

  // Once healthy, the verdict is cached for the lifetime of the process — no periodic SQLite probes.
  clock += SECOND_BRAIN_UNAVAILABLE_REPROBE_MS * 100;
  expect(check()).toBe("qmd");
  expect(calls).toBe(2);
});

test("idlePace: a look that finds nothing waits twice as long each time, up to its limit, and is quick again after", () => {
  const pace = idlePace(2_000, 8_000);
  let now = 0;
  const waits: number[] = [];
  for (let i = 0; i < 4; i++) {
    pace.looked(true, now);
    const from = now;
    while (!pace.due(now)) now += 2_000;
    waits.push(now - from);
  }
  expect(waits).toEqual([4_000, 8_000, 8_000, 8_000]);
  pace.looked(false, now);
  expect(pace.due(now)).toBe(true);
  // A job with no slower pace of its own never skips a turn.
  const steady = idlePace(1_000, 1_000);
  steady.looked(true, 0);
  expect(steady.due(0)).toBe(true);
});

test("startWorkers logs a structured warning when a background tick exceeds slowJobMs", async () => {
  expect(SLOW_BACKGROUND_JOB_MS).toBe(500);
  const { db, close } = await createTestDatabase();
  const warnings: { msg: string; fields?: Record<string, unknown> }[] = [];
  const baseLog = createLogger("error");
  const log = {
    ...baseLog,
    warn: (msg: string, fields?: Record<string, unknown>) => warnings.push({ msg, fields }),
  };
  let workers: ReturnType<typeof startWorkers> | undefined;
  try {
    workers = startWorkers({
      db,
      handlers: {},
      pubsub: createMemoryPubSub(),
      log,
      slowJobMs: 15,
      walletCharges: {
        async settle() {
          await Bun.sleep(30);
          return { batches: 0, entries: 0, credits: 0 };
        },
      },
    });
    const deadline = Date.now() + 2000;
    while (
      !warnings.some((w) => w.msg === "slow background job" && w.fields?.job === "walletCharges") &&
      Date.now() < deadline
    ) {
      await Bun.sleep(20);
    }
    const slow = warnings.find((w) => w.msg === "slow background job" && w.fields?.job === "walletCharges");
    expect(slow).toBeDefined();
    expect(slow?.fields?.job).toBe("walletCharges");
    expect(typeof slow?.fields?.ms).toBe("number");
    expect(slow?.fields?.ms as number).toBeGreaterThanOrEqual(15);
  } finally {
    await workers?.stop();
    await close();
  }
});

test("65bac48201 an outbox broadcast wakes its sender once and every other listener, even after reordering", async () => {
  for (const n of [1, 2, 5]) {
    const bus = createMemoryPubSub();
    const pending: (() => Promise<void>)[] = [];
    const queued: PubSub = {
      subscribe: bus.subscribe,
      async publish(topic, event) {
        pending.push(() => bus.publish(topic, event));
      },
    };
    const calls = Array.from({ length: n }, () => 0);
    const listeners = calls.map((_, i) =>
      outboxWakes(queued, () => {
        calls[i] = (calls[i] ?? 0) + 1;
      }),
    );
    for (const listener of listeners) {
      listener.wakeAll();
      listener.wakeAll();
    }
    expect(calls).toEqual(Array(n).fill(2));
    expect(pending).toHaveLength(2 * n);
    for (const deliver of pending.reverse()) await deliver();
    expect(calls).toEqual(Array(n).fill(2 * n));

    // Untagged messages from an older server still wake every subscriber.
    await bus.publish(WAKE_TOPIC, { type: "wake" });
    expect(calls).toEqual(Array(n).fill(2 * n + 1));
    for (const listener of listeners) listener.offWake();
    await bus.publish(WAKE_TOPIC, { type: "wake" });
    expect(calls).toEqual(Array(n).fill(2 * n + 1));
  }
});

test("a worker wakes locally even when publishing fails, and synchronous delivery adds no second wake", async () => {
  for (const failed of [false, true]) {
    const bus = createMemoryPubSub();
    if (failed)
      bus.publish = async () => {
        throw Error("offline");
      };
    let calls = 0;
    const listener = outboxWakes(bus, () => {
      calls++;
    });
    for (let i = 1; i <= 20; i++) {
      listener.wakeAll();
      expect(calls).toBe(i);
    }
    listener.offWake();
  }
});
