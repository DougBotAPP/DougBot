import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ComposioRelayCredentials,
  type ComposioRelayIdentity,
  createComposioRelayClient,
} from "../src/composio-relay";
import { cgroupMemoryHeld, LoadWindow, meminfoBytes, TrafficWindow, vmStatAvailable } from "../src/host-stats";
import { ComposioSignatureError } from "../src/mail";

function signWebhook(secret: string, id: string, tsSec: number, body: string): Headers {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${tsSec}.${body}`).digest("base64");
  return new Headers({
    "webhook-id": id,
    "webhook-timestamp": String(tsSec),
    "webhook-signature": `v1,${sig}`,
  });
}

describe("composio-relay credential caching and rotation", () => {
  const mkCreds = (
    initial: ComposioRelayIdentity | null,
    delayMs = 0,
  ): ComposioRelayCredentials & {
    gets: number;
    saves: number;
    clears: number;
    setRow: (c: ComposioRelayIdentity | null) => void;
  } => {
    let row = initial;
    let gets = 0;
    let saves = 0;
    let clears = 0;
    return {
      get gets() {
        return gets;
      },
      get saves() {
        return saves;
      },
      get clears() {
        return clears;
      },
      setRow(c) {
        row = c;
      },
      async get() {
        gets++;
        if (delayMs > 0) await Bun.sleep(delayMs);
        return row;
      },
      async save(c) {
        saves++;
        row = c;
      },
      async clear() {
        clears++;
        row = null;
      },
    };
  };

  test("caches credentials across steady-state RPCs and deduplicates concurrent initial loads", async () => {
    const initial: ComposioRelayIdentity = {
      instanceId: "inst-1",
      secret: "sec-1",
      webhookSecret: `whsec_${Buffer.from("secret-one-32-bytes-long-padding").toString("base64")}`,
    };
    const creds = mkCreds(initial, 5);
    const fakeFetch = (async () => Response.json({ tools: [{ slug: "T1" }] })) as unknown as typeof fetch;
    const client = createComposioRelayClient({
      url: "https://relay.example",
      publicUrl: "https://self.example",
      credentials: creds,
      fetch: fakeFetch,
    });

    await Promise.all(Array.from({ length: 10 }, () => client.listTools("instagram", "1")));
    for (let i = 0; i < 40; i++) await client.listTools("instagram", "1");

    expect(creds.gets).toBe(1);
    expect(creds.saves).toBe(0);
    expect(creds.clears).toBe(0);
  });

  test("refreshes rotated credentials on 401 without clearing or re-registering", async () => {
    const oldCreds: ComposioRelayIdentity = {
      instanceId: "inst-old",
      secret: "sec-old",
      webhookSecret: `whsec_${Buffer.from("old-webhook-secret-32-bytes-pad!").toString("base64")}`,
    };
    const newCreds: ComposioRelayIdentity = {
      instanceId: "inst-new",
      secret: "sec-new",
      webhookSecret: `whsec_${Buffer.from("new-webhook-secret-32-bytes-pad!").toString("base64")}`,
    };
    const creds = mkCreds(oldCreds);
    const seenAuth: string[] = [];
    let registrations = 0;
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/instances")) {
        registrations++;
        return Response.json(newCreds, { status: 201 });
      }
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seenAuth.push(auth);
      if (auth === `Bearer ${newCreds.instanceId}.${newCreds.secret}`) {
        return Response.json({ tools: [{ slug: "OK" }] });
      }
      return Response.json({ error: { code: "unauthorized", message: "stale" } }, { status: 401 });
    }) as unknown as typeof fetch;

    const client = createComposioRelayClient({
      url: "https://relay.example",
      publicUrl: "https://self.example",
      credentials: creds,
      fetch: fakeFetch,
    });

    // Warm cache with oldCreds on a call that initially accepts oldCreds? Let's instead simulate another replica rotating:
    creds.setRow(oldCreds);
    // Prime cache by succeeding once or let 401 happen after another replica rotated DB:
    let acceptOld = true;
    const client2 = createComposioRelayClient({
      url: "https://relay.example",
      publicUrl: "https://self.example",
      credentials: creds,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        if (acceptOld) {
          acceptOld = false;
          return Response.json({ tools: [{ slug: "WARM" }] });
        }
        return fakeFetch(url, init);
      }) as unknown as typeof fetch,
    });
    expect(await client2.listTools("instagram", "1")).toEqual([{ slug: "WARM" }] as never);
    expect(creds.gets).toBe(1);

    // Another replica rotated credentials in DB while this client holds oldCreds in memory.
    creds.setRow(newCreds);
    const tools = await client2.listTools("instagram", "1");
    expect(tools).toEqual([{ slug: "OK" }] as never);
    expect(seenAuth).toEqual(["Bearer inst-old.sec-old", "Bearer inst-new.sec-new"]);
    expect(creds.gets).toBe(2);
    expect(creds.clears).toBe(0);
    expect(registrations).toBe(0);

    // Subsequent calls use the refreshed in-memory cache with zero extra DB reads.
    await client2.listTools("instagram", "1");
    expect(creds.gets).toBe(2);
    void client;
  });

  test("verifyWebhook uses cache on steady state, refreshes once on rotated secret, and rejects forged payloads", async () => {
    const nowMs = 1_750_000_000_000;
    const tsSec = Math.floor(nowMs / 1000);
    const oldCreds: ComposioRelayIdentity = {
      instanceId: "inst-1",
      secret: "sec-1",
      webhookSecret: `whsec_${Buffer.from("wh-old-secret-bytes-padding-1234").toString("base64")}`,
    };
    const newCreds: ComposioRelayIdentity = {
      instanceId: "inst-2",
      secret: "sec-2",
      webhookSecret: `whsec_${Buffer.from("wh-new-secret-bytes-padding-5678").toString("base64")}`,
    };
    const creds = mkCreds(oldCreds);
    const client = createComposioRelayClient({
      url: "https://relay.example",
      publicUrl: "https://self.example",
      credentials: creds,
      fetch: (async () => Response.json({ tools: [] })) as unknown as typeof fetch,
      now: () => nowMs,
    });

    const body = JSON.stringify({ type: "composio.connected_account.expired", data: { id: "ca_1" } });
    // First webhook populates cache (1 DB read).
    expect(await client.verifyWebhook(signWebhook(oldCreds.webhookSecret, "m1", tsSec, body), body)).toEqual({
      type: "account.expired",
      connectedAccountId: "ca_1",
    });
    expect(creds.gets).toBe(1);

    // Second webhook uses cached secret (0 DB reads).
    expect(await client.verifyWebhook(signWebhook(oldCreds.webhookSecret, "m2", tsSec, body), body)).toEqual({
      type: "account.expired",
      connectedAccountId: "ca_1",
    });
    expect(creds.gets).toBe(1);

    // Credentials rotated in DB; webhook signed with new secret triggers single refresh and succeeds.
    creds.setRow(newCreds);
    expect(await client.verifyWebhook(signWebhook(newCreds.webhookSecret, "m3", tsSec, body), body)).toEqual({
      type: "account.expired",
      connectedAccountId: "ca_1",
    });
    expect(creds.gets).toBe(2);

    // Next webhook signed with new secret hits cache (0 additional DB reads).
    expect(await client.verifyWebhook(signWebhook(newCreds.webhookSecret, "m4", tsSec, body), body)).toEqual({
      type: "account.expired",
      connectedAccountId: "ca_1",
    });
    expect(creds.gets).toBe(2);

    // Forged signature is rejected.
    const badSecret = `whsec_${Buffer.from("completely-wrong-secret-padding!").toString("base64")}`;
    await expect(client.verifyWebhook(signWebhook(badSecret, "m5", tsSec, body), body)).rejects.toBeInstanceOf(
      ComposioSignatureError,
    );
  });
});

describe("host-stats parsers and single-pass windows", () => {
  test("meminfoBytes and vmStatAvailable handle edge cases and match regex semantics", () => {
    const sample = [
      "MemTotal:       32768000 kB",
      "MemFree:\t8192000 kB",
      "MemAvailable:   24576000 kB",
      "NoSpace:1234 kB",
      "NoUnit:         9999",
      "SwapTotal:       4096000 kB\r",
    ].join("\n");
    expect(meminfoBytes(sample, "MemAvailable")).toBe(24576000 * 1024);
    expect(meminfoBytes(sample, "MemFree")).toBe(8192000 * 1024);
    expect(meminfoBytes(sample, "SwapTotal")).toBe(4096000 * 1024);
    expect(meminfoBytes(sample, "NoSpace")).toBeNull();
    expect(meminfoBytes(sample, "NoUnit")).toBeNull();
    expect(meminfoBytes(sample, "Missing")).toBeNull();

    const vmStat = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:       100.",
      "Pages inactive:   200.",
      "Pages speculative: 50.",
    ].join("\n");
    expect(vmStatAvailable(vmStat)).toBe(350 * 16384);
    expect(vmStatAvailable("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 10.\n")).toBeNull();
  });

  test("cgroupMemoryHeld ignores prefix-colliding keys and handles missing/invalid files", () => {
    const dir = mkdtempSync(join(tmpdir(), "cg-held-"));
    writeFileSync(join(dir, "memory.current"), "2000\n");
    writeFileSync(
      join(dir, "memory.stat"),
      "inactive_file_extra 999\ninactive_file bad\ninactive_file 500\nactive_file 100\n",
    );
    expect(cgroupMemoryHeld(dir)).toBe(1500);

    const zeroDir = mkdtempSync(join(tmpdir(), "cg-zero-"));
    writeFileSync(join(zeroDir, "memory.current"), "0\n");
    expect(cgroupMemoryHeld(zeroDir)).toBeNull();
  });

  test("LoadWindow and TrafficWindow handle >70k samples in one pass without stack overflow", () => {
    const t0 = 1_700_000_000_000;
    const init = Array.from({ length: 75_000 }, (_, i) => ({
      at: t0 + i,
      load: i === 50_000 ? 3.5 : 0.5,
      memory: i === 60_000 ? 0.95 : 0.4,
      oomKills: Math.floor(i / 10_000),
    }));
    const lw = new LoadWindow(init);
    lw.add({ load: 1.0, memory: 0.5, oomKills: 8 }, t0 + 80_000);
    expect(lw.summary()).toMatchObject({ loadPeak: 3.5, memoryPeak: 0.95, oomKills: 8, hours: 24 });

    const tw = new TrafficWindow();
    for (let i = 0; i < 300; i++) tw.add({ up: 10, down: 20 }, t0 + i * 1000);
    expect(tw.summary()).toEqual({ up: 3000, down: 6000, hours: 24 });
  });
});
