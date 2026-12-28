import { afterEach, expect, test } from "bun:test";
import { createMemoryPubSub, listenResumedTopic } from "@dougbot/adapters";
import { CACHE_TOPIC, caches, enableCaches, invalidateOrg, shareCacheInvalidations } from "../src";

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

test("invalidateOrg coalesces into one org broadcast and peer replicas apply op=org across all org-prefixed caches", async () => {
  enableCaches();
  const pubsub = createMemoryPubSub();
  const seen: unknown[] = [];
  pubsub.subscribe(CACHE_TOPIC, (event) => void seen.push(event));
  const stop = shareCacheInvalidations(pubsub);
  try {
    caches.agents.set("org1:a1", { id: "a1" });
    caches.membership.set("org1:u1", { role: "owner" });
    caches.orgs.set("org1:row", { id: "org1" });
    caches.agents.set("org2:a2", { id: "a2" });
    caches.membership.set("org2:u2", { role: "member" });

    invalidateOrg("org1");
    expect(caches.agents.get("org1:a1")).toBeUndefined();
    expect(caches.membership.get("org1:u1")).toBeUndefined();
    expect(caches.orgs.get("org1:row")).toBeUndefined();
    expect(caches.agents.get("org2:a2")).toEqual({ id: "a2" });
    expect(caches.membership.get("org2:u2")).toEqual({ role: "member" });
    expect(seen).toEqual([{ type: "cache.invalidate", op: "org", key: "org1:" }]);

    // Peer replica receives a remote op=org invalidation for org2 without echoing or affecting org3.
    caches.agents.set("org3:a3", { id: "a3" });
    await pubsub.publish(CACHE_TOPIC, { type: "cache.invalidate", op: "org", key: "org2:" });
    expect(caches.agents.get("org2:a2")).toBeUndefined();
    expect(caches.membership.get("org2:u2")).toBeUndefined();
    expect(caches.agents.get("org3:a3")).toEqual({ id: "a3" });
    expect(seen).toHaveLength(2);
  } finally {
    stop();
  }
  invalidateOrg("org3");
  expect(caches.agents.get("org3:a3")).toBeUndefined();
  expect(seen).toHaveLength(2);
});
