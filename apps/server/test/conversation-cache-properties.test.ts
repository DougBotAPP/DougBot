import { expect, test } from "bun:test";
import { chatActivityTopic, createMemoryPubSub, listenResumedTopic, orgTopic, userTopic } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { announceAgentStatus, CACHE_TOPIC, enableCaches, shareCacheInvalidations } from "@dougbot/engine";
import { Hono } from "hono";
import type { Auth, SessionUser } from "../src/auth";
import { createReadCache } from "../src/http/read-cache";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp } from "./harness";

function fixture(pubsub?: ReturnType<typeof createMemoryPubSub>) {
  const app = new Hono<{ Variables: { user: SessionUser } }>();
  const cache = createReadCache({ auth: {} as Auth, pubsub, enabled: () => true, now: () => 0 });
  let revision = 0;
  let hold: Promise<void> | undefined;
  app.use("*", async (c, next) => {
    c.set("user", { id: c.req.header("person") ?? "a", name: "test", email: "test@example.com" });
    await next();
  });
  app.use("*", cache.middleware);
  app.get("*", async (c) => {
    const body = { revision: ++revision, user: c.var.user.id };
    await hold;
    return c.json(body);
  });
  const read = async (path: string, person: string, language = "", client = "") => {
    const r = await app.request(path, { headers: { person, "accept-language": language, "x-dougbot-client": client } });
    const body = (await r.json()) as { revision: number; user: string };
    expect(body.user).toBe(person);
    return body.revision;
  };
  return {
    cache,
    read,
    get: (org: string, channel: string, part: string, person = "a") =>
      read(`/api/app/organizations/${org}/channels/${channel}/${part}`, person),
    hold: (gate?: Promise<void>) => {
      hold = gate;
    },
    started: () => revision,
  };
}

test("agent presence refreshes status and boot without evicting messages or receipts", async () => {
  const bus = createMemoryPubSub();
  const { read, cache } = fixture(bus);
  const paths = ["agent-status", "boot?parts=agentStatus", "active-runs", "channels/c/messages", "channels/c/reads"];
  const snapshot = () =>
    Promise.all(
      ["a", "a:b"].flatMap((person) =>
        ["ORG", "other"].flatMap((org) => paths.map((path) => read(`/api/app/organizations/${org}/${path}`, person))),
      ),
    );
  try {
    for (const kind of ["presence", "legacy", "membership.revoked", "unknown", "channels.changed"]) {
      const before = await snapshot();
      if (kind === "presence") await announceAgentStatus(bus, "org", "agent");
      else if (kind === "legacy") await bus.publish(orgTopic("org"), { type: "agent.status" });
      else if (kind === "membership.revoked") await bus.publish(orgTopic("org"), { type: kind, userId: "gone" });
      else await bus.publish(orgTopic("org"), { type: "org.broadcast", orgId: "org", event: { type: kind } });
      const after = await snapshot();
      const status = kind === "presence" || kind === "legacy";
      expect(
        after.map((v, i) => v !== before[i]),
        kind,
      ).toEqual(before.map((_, i) => i % (2 * paths.length) < (status ? 3 : paths.length)));
    }
  } finally {
    cache.close();
  }
});

test("a status announcement cannot hide a concurrent channel update or access revocation", async () => {
  for (const first of [true, false]) {
    for (const change of ["channel", "revoked", "status only"]) {
      const { get, cache, started, hold } = fixture();
      const gate = Promise.withResolvers<void>();
      const pages = () => Promise.all(["a", "b"].flatMap((id) => ["messages", "reads"].map((p) => get("org", id, p))));
      hold(gate.promise);
      const pending = pages();
      for (let i = 0; i < 20 && started() < 4; i++) await Promise.resolve();
      expect(started()).toBe(4);
      const status = () => cache.onEvent(orgTopic("org"), { type: "org.broadcast", event: { type: "agent.status" } });
      if (first) status();
      if (change === "channel") cache.onEvent("channel:a", { type: "run.finished", channelId: "a" });
      if (change === "revoked") cache.onEvent(orgTopic("org"), { type: "membership.revoked", userId: "a" });
      if (!first) status();
      hold();
      const current = pages();
      gate.resolve();
      const [old, fresh] = await Promise.all([pending, current]);
      expect(fresh.map((v, i) => v !== old[i])).toEqual(
        old.map((_, i) => change === "revoked" || (change === "channel" && i === 0)),
      );
      expect(await pages()).toEqual(fresh);
    }
  }
});

// f9b9ef2d24. A read receipt changes neither the messages nor the readers of other conversations.
test("unseen channel activity keeps unrelated conversation pages and receipts warm", async () => {
  const { cache, get } = fixture();
  const events = [
    ["channel:unlisted", { type: "channel.read", channelId: "unlisted", userId: "a" }],
    ["channel:unlisted", { type: "message.created", channelId: "unlisted" }],
    [chatActivityTopic, { type: "channel.activity", channelId: "unlisted" }],
  ] as const;
  for (const [topic, event] of events) {
    for (const part of ["messages?include=cards", "reads"]) {
      const before = await get("org", "current", part);
      cache.onEvent(topic, event);
      expect(await get("org", "current", part)).toBe(before);
    }
  }
});

// aba0091e63, 15b8f418bf. A cache hit skips the route's own access and data checks.
test("worker invalidations reach every viewer and every variant of the affected page", async () => {
  for (const name of ["channelLatest", "channelReads", "channelMembers", "channels", "resume"]) {
    const { cache, get } = fixture();
    const snapshot = () =>
      Promise.all(
        ["a", "b"].flatMap((person) =>
          ["one", "two"].flatMap((channel) =>
            ["messages", "messages?limit=50", "reads"].map(async (part) => ({
              channel,
              part,
              person,
              revision: await get("org", channel, part, person),
            })),
          ),
        ),
      );
    const before = await snapshot();
    expect(await snapshot()).toEqual(before);
    if (name === "resume") cache.onEvent(listenResumedTopic, { type: "pubsub.resumed" });
    else cache.onEvent(CACHE_TOPIC, { type: "cache.invalidate", cache: name, op: "delete", key: "org:one" });
    const after = await snapshot();
    for (const [i, row] of after.entries()) {
      const affected =
        name === "resume" ||
        (row.channel === "one" &&
          (name === "channelLatest" ? row.part !== "reads" : name === "channelReads" ? row.part === "reads" : true));
      expect(row.revision !== before[i]?.revision, `${name} ${row.channel} ${row.part}`).toBe(affected);
    }
  }
});

test("invalidation during the first read separates new readers before the old response arrives", async () => {
  for (const part of ["messages", "reads"]) {
    for (const worker of [false, true]) {
      const { cache, get, hold, started } = fixture();
      const gate = Promise.withResolvers<void>();
      hold(gate.promise);
      const first = get("org", "new", part);
      for (let i = 0; i < 20 && !started(); i++) await Promise.resolve();
      expect(started()).toBe(1);
      if (worker)
        cache.onEvent(CACHE_TOPIC, {
          type: "cache.invalidate",
          cache: part === "reads" ? "channelReads" : "channelLatest",
          op: "delete",
          key: "org:new",
        });
      else
        cache.onEvent("channel:new", {
          type: part === "reads" ? "channel.read" : "message.created",
          channelId: "new",
          userId: "a",
        });
      hold();
      const second = get("org", "new", part);
      gate.resolve();
      expect(await Promise.all([first, second])).toEqual([1, 2]);
      expect(await get("org", "new", part)).toBe(2);
    }
  }
});

for (const source of ["worker", "workspace", "rejected mark"] as const) {
  test(`f3cf653e8d after removal a ${source} invalidates both cached reads for every spelling of the channel`, async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    enableCaches();
    const stop = shareCacheInvalidations(t.adapters.pubsub);
    try {
      const owner = browser(t);
      await signUp(owner, "owner@example.com");
      const { orgId, channelId } = await seedOrg(owner);
      const member = await joinByInvitation(t, owner, orgId, "member@example.com");
      const { user } = (await (await member("/api/app/me")).json()) as { user: { id: string } };
      const base = `/api/app/organizations/${orgId}/channels`;
      const paths = [base, base.replace(orgId, orgId.toUpperCase())].flatMap((prefix) =>
        [channelId, channelId.toUpperCase()].flatMap((id) =>
          ["messages?limit=100&include=cards", "reads"].map((p) => `${prefix}/${id}/${p}`),
        ),
      );
      for (const path of paths) {
        expect((await member(path)).status).toBe(200);
        expect((await member(path)).headers.get("x-cache")).toBe("HIT");
      }
      const m = schema.channelMembers;
      await t.db.delete(m).where(and(eq(m.orgId, orgId), eq(m.channelId, channelId), eq(m.userId, user.id)));
      if (source === "rejected mark") {
        const result = await member(`${base}/${channelId}/read`, { json: {} });
        expect(result.status).toBe(404);
      } else
        await t.adapters.pubsub.publish(CACHE_TOPIC, {
          type: "cache.invalidate",
          cache: "channelMembers",
          op: source === "workspace" ? "deletePrefix" : "delete",
          key: source === "workspace" ? `${orgId}:` : `${orgId}:${channelId}`,
        });
      for (const path of paths) {
        const response = await member(path);
        expect([403, 404], path).toContain(response.status);
        expect(response.headers.get("x-cache")).toBeNull();
        expect((await owner(path)).status).toBe(200);
      }
    } finally {
      stop();
      enableCaches(false);
      await t.close();
    }
  });
}

test("channel-only, workspace and global invalidations cover their exact scope", async () => {
  for (const [op, key] of [
    ["delete", ":one"],
    ["deletePrefix", "org:"],
    ["clear", ""],
  ] as const) {
    const { get, cache } = fixture();
    for (const part of ["messages", "reads"]) {
      const read = () => Promise.all([get("org", "ONE", part), get("org", "two", part), get("other", "three", part)]);
      const before = await read();
      cache.onEvent(CACHE_TOPIC, { type: "cache.invalidate", cache: "channelMembers", op, key });
      const after = await read();
      expect(after.map((v, i) => v !== before[i])).toEqual([true, op !== "delete", op === "clear"]);
    }
  }
});

test.each(["membership", "approval.created", "channel.read"])(
  "%s invalidates the entire opaque user ID",
  async (type) => {
    for (const id of ["Ada:team", "Ada::team:42", ":Ada", "Ada:"]) {
      const { cache, read } = fixture();
      const snapshot = () =>
        Promise.all([id, "Ada", id.toLowerCase()].map((person) => read("/api/app/me/unread", person)));
      const before = await snapshot();
      if (type === "membership")
        cache.onEvent(CACHE_TOPIC, { type: "cache.invalidate", cache: "membership", op: "delete", key: `org:${id}` });
      else cache.onEvent(userTopic("org", id), { type });
      const after = await snapshot();
      expect(after[0], id).not.toBe(before[0]);
      expect(after.slice(1), id).toEqual(before.slice(1));
    }
  },
);

test("separators in a cache key cannot move content between URLs, languages or apps", async () => {
  const { read } = fixture();
  for (const path of ["/api/instance", "/api/app/me", "/api/app/organizations/org/channels/c/messages"]) {
    const query = `${path}?q=one`;
    const requests = [
      () => read(`${query}|two`, "Ada", "en", "mobile"),
      () => read(query, "Ada", "two|en", "mobile"),
      () => read(query, "Ada", "two", "en|mobile"),
    ];
    const snapshot = () => Promise.all(requests.map((request) => request()));
    const rows = await snapshot();
    expect(new Set(rows).size, path).toBe(requests.length);
    expect(await snapshot()).toEqual(rows);
  }
});

test("viewers with separators in their IDs never share a response or an outstanding request", async () => {
  for (const concurrent of [false, true]) {
    const { read, hold } = fixture();
    const gate = Promise.withResolvers<void>();
    if (concurrent) hold(gate.promise);
    const first = read("/api/app/me?x=1|/api/app/me", "Ada");
    if (!concurrent) await first;
    const second = read("/api/app/me", "Ada|/api/app/me?x=1");
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
  }
});

test.each(["notification.counts", "notification.upserted", "notification.removed"])(
  "%s refreshes badges without retiring unrelated conversations",
  async (type) => {
    const { read, cache } = fixture();
    const root = "/api/app/organizations/org";
    const badges = ["/api/app/me/unread", `${root}/boot?parts=notificationCount`, `${root}/notifications/count`];
    const pages = [`${root}/channels/c/messages`, `${root}/channels/c/reads`];
    const snapshot = () =>
      Promise.all(["Ada", "Ada:2"].flatMap((id) => [...badges, ...pages].map((path) => read(path, id))));
    const before = await snapshot();
    cache.onEvent(userTopic("org", "Ada"), { type });
    const after = await snapshot();
    expect(after.map((v, i) => v !== before[i])).toEqual(before.map((_, i) => i < badges.length));
    cache.onEvent(userTopic("org", "Ada"), { type: "channel.member_removed" });
    const removed = await snapshot();
    expect(removed.map((v, i) => v !== after[i])).toEqual(after.map((_, i) => i < badges.length + pages.length));
  },
);
