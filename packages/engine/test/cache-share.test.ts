import { afterEach, expect, test } from "bun:test";
import { createMemoryPubSub, listenResumedTopic } from "@dougbot/adapters";
import { CACHE_TOPIC, caches, enableCaches, hasOrgResource, markOrgResource, shareCacheInvalidations } from "../src";

afterEach(() => enableCaches(false));

test("an invalidation reaches every process: published where the write was, applied elsewhere without an echo", async () => {
  enableCaches();
  const pubsub = createMemoryPubSub();
  const seen: unknown[] = [];
  pubsub.subscribe(CACHE_TOPIC, (event) => void seen.push(event));
  const stop = shareCacheInvalidations(pubsub);
  try {
    caches.scopes.set("org1:agent1:visible", ["deploy"]);
    caches.scopes.deletePrefix("org1:agent1:");
    expect(caches.scopes.get("org1:agent1:visible")).toBeUndefined();
    expect(seen).toEqual([{ type: "cache.invalidate", cache: "scopes", op: "deletePrefix", key: "org1:agent1:" }]);

    // Another process removed a member: its invalidation clears the entry here, and this process tells nobody again.
    caches.channelMembers.set("org1:channel1", ["person1"]);
    await pubsub.publish(CACHE_TOPIC, {
      type: "cache.invalidate",
      cache: "channelMembers",
      op: "delete",
      key: "org1:channel1",
    });
    expect(caches.channelMembers.get("org1:channel1")).toBeUndefined();
    expect(seen).toHaveLength(2);

    // Local write-through update keeps the updated entry here while still telling other processes to drop theirs.
    caches.channelReads.updateAndNotify("org1:dm1", new Map([["u1", "2026-01-01T00:00:00.000Z"]]));
    expect(caches.channelReads.get("org1:dm1")?.get("u1")).toBe("2026-01-01T00:00:00.000Z");
    expect(seen).toHaveLength(3);
    // A subsequent remote invalidation still evicts the local entry.
    await pubsub.publish(CACHE_TOPIC, {
      type: "cache.invalidate",
      cache: "channelReads",
      op: "delete",
      key: "org1:dm1",
    });
    expect(caches.channelReads.get("org1:dm1")).toBeUndefined();
    expect(seen).toHaveLength(4);

    // Nothing to apply for a cache it doesn't have, or an operation it doesn't know.
    caches.credentials.set("org1:key1", { id: "key1" });
    await pubsub.publish(CACHE_TOPIC, { type: "cache.invalidate", cache: "nope", op: "clear", key: "" });
    await pubsub.publish(CACHE_TOPIC, { type: "cache.invalidate", cache: "credentials", op: "drop", key: "org1:" });
    expect(caches.credentials.get("org1:key1")).toEqual({ id: "key1" });
  } finally {
    stop();
  }
  // Stopped: invalidations stay here.
  caches.agents.delete("org1:agent1");
  expect(seen).toHaveLength(6);
});

test("a process whose LISTEN came back after a gap forgets what it cached: invalidations sent meanwhile never reached it", async () => {
  enableCaches();
  const pubsub = createMemoryPubSub();
  const stop = shareCacheInvalidations(pubsub);
  try {
    caches.scopes.set("org1:agent1:visible", ["deploy"]);
    await pubsub.publish(listenResumedTopic, { type: "pubsub.resumed" });
    expect(caches.scopes.get("org1:agent1:visible")).toBeUndefined();
  } finally {
    stop();
  }
});

test("markOrgResource is monotonic-true: notifies peers once on false/absent -> true, then no-ops without evictions or probes", async () => {
  enableCaches();
  const pubsub = createMemoryPubSub();
  const events: unknown[] = [];
  pubsub.subscribe(CACHE_TOPIC, (event) => void events.push(event));
  const stop = shareCacheInvalidations(pubsub);
  try {
    let probes = 0;
    const probe = async () => {
      probes++;
      return false;
    };
    expect(await hasOrgResource("org1", "toolResultSteps", probe)).toBe(false);
    expect(probes).toBe(1);
    // First resource creation: flips local cache to true and notifies peer instances once.
    markOrgResource("org1", "toolResultSteps");
    expect(caches.orgResources.get("org1:toolResultSteps")).toBe(true);
    expect(events).toEqual([
      { type: "cache.invalidate", cache: "orgResources", op: "delete", key: "org1:toolResultSteps" },
    ]);
    // Subsequent calls are pure no-ops: zero extra pubsub broadcasts and zero DB re-probes.
    for (let i = 0; i < 10; i++) markOrgResource("org1", "toolResultSteps");
    expect(events).toHaveLength(1);
    expect(await hasOrgResource("org1", "toolResultSteps", probe)).toBe(true);
    expect(probes).toBe(1);
  } finally {
    stop();
  }
});
