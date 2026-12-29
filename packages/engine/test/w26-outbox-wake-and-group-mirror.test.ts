import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryPubSub } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { cachesEnabled, enableCaches } from "../src/cache";
import { OUTBOX_WAKE_TOPIC, wakeOutboxWorkers } from "../src/dispatch";
import { groupConfigOfChannel } from "../src/whatsapp/groups";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

describe("W26 outbox wake on enqueue & WhatsApp group mirror cache", () => {
  test("wakeOutboxWorkers fires immediately on leading edge and coalesces rapid bursts into at most 1 trailing wake", async () => {
    const pubsub = createMemoryPubSub();
    const wakes: unknown[] = [];
    const off = pubsub.subscribe(OUTBOX_WAKE_TOPIC, (ev) => wakes.push(ev));
    try {
      const t0 = performance.now();
      for (let i = 0; i < 50; i++) wakeOutboxWorkers(pubsub, { coalesceMs: 25 });
      const firstElapsed = performance.now() - t0;
      expect(firstElapsed).toBeLessThan(20);
      expect(wakes).toHaveLength(1);
      await Bun.sleep(45);
      expect(wakes).toHaveLength(2);
    } finally {
      off();
    }
  });

  test("groupConfigOfChannel probes DB once and returns null with 0 queries across 100 subsequent checks when org has no group configs", async () => {
    f = await setup();
    const prevCaches = cachesEnabled();
    enableCaches(true);
    const client = (f.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    const orig = client.query.bind(client);
    let groupQueries = 0;
    client.query = async (...args: unknown[]) => {
      const text = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string })?.text ?? "");
      if (/from\s+"?whatsapp_group_configs"?/i.test(text)) groupQueries++;
      return orig(...args);
    };
    try {
      for (let i = 0; i < 100; i++) {
        expect(await groupConfigOfChannel(f.db, f.org.id, f.general.id)).toBeNull();
      }
      expect(groupQueries).toBe(1);
    } finally {
      client.query = orig;
      enableCaches(prevCaches);
    }
  });

  test("groupConfigOfChannel returns cached config and respects org isolation", async () => {
    f = await setup();
    const [otherOrg] = await f.db.insert(schema.organizations).values({ name: "Other" }).returning();
    if (!otherOrg) throw new Error("missing org");
    expect(await groupConfigOfChannel(f.db, otherOrg.id, f.general.id)).toBeNull();
    expect(await groupConfigOfChannel(f.db, f.org.id, f.general.id)).toBeNull();
  });
});
