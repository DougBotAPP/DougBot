import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createWalletRelayClient, walletRelayRetryAfterMs } from "@dougbot/adapters";
import { createTestDatabase } from "@dougbot/db/testing";
import { dougTeamTexts, dougTextsState, setDougTeamTexts, setDougTeamTrouble } from "@dougbot/engine";
import { unlockDougTextsThroughRelay } from "../src/doug-texts-unlock";
import { createLogger } from "../src/logger";

let original: ReturnType<typeof dougTeamTexts>;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let opening: ReturnType<typeof unlockDougTextsThroughRelay> | undefined;
const log = createLogger("error");
const org = crypto.randomUUID();
const calls: string[] = [];
const relay = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    calls.push(new URL(req.url).pathname);
    return Response.json({ error: { code: "rate_limited" } }, { status: 429, headers: { "Retry-After": "1800" } });
  },
});

beforeAll(async () => {
  database = await createTestDatabase();
});
beforeEach(() => {
  original = dougTeamTexts();
  setDougTeamTexts(null);
  calls.length = 0;
});
afterEach(() => {
  opening?.stop();
  setDougTeamTrouble(null);
  setDougTeamTexts(original);
});
afterAll(async () => {
  relay.stop(true);
  await database.close();
});

function client(get: Parameters<typeof createWalletRelayClient>[0]["credentials"]["get"], now = Date.now) {
  return createWalletRelayClient({
    url: relay.url.href,
    publicUrl: "http://localhost:3000",
    credentials: { get, save: async (value) => value },
    version: "test",
    now,
  });
}

test("4ef8970d08: dates and delta seconds agree up to the two-hour registration limit", () => {
  const at = Date.UTC(2026, 11, 22);
  const delay = (v: string) => walletRelayRetryAfterMs(new Response(null, { headers: { "Retry-After": v } }), at);
  for (const n of [-5, 0, 1, 15, 60, 300, 1800, 7199, 7200, 7201, 86_400]) {
    const expected = Math.min(7200, Math.max(n, 0)) * 1000;
    expect(delay(String(n))).toBe(expected);
    expect(delay(new Date(at + n * 1000).toUTCString())).toBe(expected);
  }
  for (const invalid of ["", "soon", "1.5s", "0x45", "1e6", "Wed, invalid GMT"]) expect(delay(invalid)).toBe(0);
});

for (const evenIfAway of [false, true]) {
  test(`e851c6545a 4ef8970d08: a late credential read respects a concurrent registration deadline (${evenIfAway})`, async () => {
    let time = Date.now();
    const gate = Promise.withResolvers<void>();
    let first = true;
    const r = client(
      async () => {
        if (first) {
          first = false;
          await gate.promise;
        }
        return null;
      },
      () => time,
    );
    const delayed = r.request("services", { evenIfAway }).catch(() => null);
    await expect(r.request("services")).rejects.toMatchObject({ status: 429 });
    gate.resolve();
    await delayed;
    time += 1_799_999;
    await expect(r.request("services", { evenIfAway })).rejects.toThrow();
    expect(calls).toEqual(["/instances"]);
    time++;
    await expect(r.request("services", { evenIfAway })).rejects.toMatchObject({ status: 429 });
    expect(calls).toEqual(["/instances", "/instances"]);
  });
}

test.each(["no workspace", "registration", "bundle"] as const)(
  "4ef8970d08 319be64816: a blocked %s never advertises a retry earlier than the relay permits",
  async (step) => {
    const r = client(async () => (step === "bundle" ? { instanceId: org, secret: "test" } : null));
    const before = Date.now();
    opening = unlockDougTextsThroughRelay({
      source: { fromRelay: true },
      db: database.db,
      relay: r,
      org: async () => (step === "no workspace" ? null : org),
      log,
      askNowMs: 0,
    });
    await opening.first;
    const after = Date.now();
    await Promise.all([opening.retryNow(), opening.retryNow()]);
    expect(calls).toEqual([step === "bundle" ? "/craft/bundle" : "/instances"]);
    const state = dougTextsState();
    if (state?.state !== "waiting" || !state.nextTryAt) throw new Error("Missing retry date");
    expect(state.nextTryAt.getTime()).toBeGreaterThanOrEqual(before + 1_800_000);
    expect(state.nextTryAt.getTime()).toBeLessThanOrEqual(after + 1_800_000);
  },
);

test("4ef8970d08: a manual retry that outlasts the timer cannot consume the last automatic retry", async () => {
  let count = 0;
  const second = Promise.withResolvers<void>();
  const third = Promise.withResolvers<void>();
  opening = unlockDougTextsThroughRelay({
    source: { fromRelay: true },
    db: database.db,
    org: async () => org,
    relay: {
      request: async () => {
        if (++count === 2) await second.promise;
        if (count === 3) third.resolve();
        return new Response(null, { status: 503 });
      },
    },
    log,
    retryMs: 50,
    askNowMs: 0,
  });
  await opening.first;
  const manual = opening.retryNow();
  await Bun.sleep(100);
  expect(count).toBe(2);
  second.resolve();
  await manual;
  await Promise.race([third.promise, Bun.sleep(1200)]);
  expect(count).toBeGreaterThanOrEqual(3);
});
