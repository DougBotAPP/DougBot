import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { channelTopic, listenResumedTopic, orgTopic, userTopic } from "@dougbot/adapters";
import { createLogger } from "../src/logger";
import {
  authorizeSubscription,
  createRealtime,
  currentSubscriptions,
  MEMBERSHIP_RECHECK_TICKS,
  parseClientFrame,
  SESSION_RECHECK_MS,
  type SocketData,
  sessionRecheckPeriod,
} from "../src/realtime/ws";
import {
  browser,
  createTestServer,
  joinByInvitation,
  listen,
  ORIGIN,
  seedOrg,
  signUp,
  type TestServer,
  upgradeStatus,
} from "./harness";

describe("parseClientFrame", () => {
  test("accepts subscribe/unsubscribe with a uuid and ping; rejects the rest", () => {
    const id = "0193a2b4-0000-7000-8000-000000000000";
    expect(parseClientFrame(JSON.stringify({ type: "subscribe", channelId: id }))).toEqual({
      type: "subscribe",
      channelId: id,
    });
    expect(parseClientFrame('{"type":"ping"}')).toEqual({ type: "ping" });
    expect(parseClientFrame('{"type":"subscribe","channelId":"general"}')).toBeNull();
    expect(parseClientFrame("not json")).toBeNull();
    expect(parseClientFrame(JSON.stringify({ type: "subscribe", channelId: id, pad: "x".repeat(5000) }))).toBeNull();
  });
});

let t: TestServer;
let server: ReturnType<typeof listen>;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, reply: () => ({ chunks: ["Hel", "lo ", "there"] }) });
  server = listen(t);
});
afterEach(async () => {
  // Bun 1.3 never resolves stop(true) after the server itself closed a socket
  // whose client lives in the same process; don't wait on it forever.
  await Promise.race([server.stop(true), Bun.sleep(500)]);
  await t.close();
});

const wsUrl = (orgId: string) => `ws://127.0.0.1:${server.port}/api/ws?orgId=${orgId}`;

/** Opens a socket and collects frames. Resolves once `ready` arrives, rejects if refused. */
function connect(url: string, headers: Record<string, string>) {
  const frames: Record<string, unknown>[] = [];
  /** Each frame's text, as it came. */
  const raw: string[] = [];
  const ws = new WebSocket(url, { headers } as unknown as string[]);
  const waiters: { pred: (f: Record<string, unknown>) => boolean; resolve: (f: Record<string, unknown>) => void }[] =
    [];
  ws.onmessage = (e) => {
    raw.push(String(e.data));
    const frame = JSON.parse(String(e.data)) as Record<string, unknown>;
    frames.push(frame);
    for (const w of [...waiters])
      if (w.pred(frame)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(frame);
      }
  };
  const next = (pred: (f: Record<string, unknown>) => boolean, ms = 5000) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const found = frames.find(pred);
      if (found) return resolve(found);
      waiters.push({ pred, resolve });
      setTimeout(() => reject(new Error(`timeout; frames: ${JSON.stringify(frames)}`)), ms);
    });
  const opened = new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("refused"));
    ws.onclose = (e) => reject(new Error(`closed ${e.code}`));
  });
  return { ws, frames, raw, next, opened, send: (f: unknown) => ws.send(JSON.stringify(f)) };
}

test("upgrade requires a session, our Origin and org membership", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  expect(await upgradeStatus(wsUrl(orgId), { origin: ORIGIN })).toBe(401);
  expect(await upgradeStatus(wsUrl(orgId), { origin: "https://evil.example", cookie: owner.cookie() })).toBe(403);
  expect(await upgradeStatus(`ws://127.0.0.1:${server.port}/api/ws`, { origin: ORIGIN, cookie: owner.cookie() })).toBe(
    400,
  );
  const stranger = browser(t);
  await signUp(stranger, "stranger@example.com");
  expect(await upgradeStatus(wsUrl(orgId), { origin: ORIGIN, cookie: stranger.cookie() })).toBe(403);
});

test("the phone app's socket opens at any of the server's addresses, though React Native adds that address as Origin", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const origin = "http://100.64.0.7:3000";
  for (const name of ["X-DougBot-Client", "X-Agentes-Client"]) {
    const phone = connect(wsUrl(orgId), { origin, [name]: "mobile", cookie: owner.cookie() });
    await phone.next((f) => f.type === "ready");
    phone.ws.close();
  }
  // The header stands for the app alone: any other value, or none, is a page of that origin.
  expect(await upgradeStatus(wsUrl(orgId), { origin, "X-DougBot-Client": "desktop", cookie: owner.cookie() })).toBe(
    403,
  );
  // It opens nothing by itself: a session and membership still decide.
  expect(await upgradeStatus(wsUrl(orgId), { origin, "X-DougBot-Client": "mobile" })).toBe(401);
});

test("revoked signed cookies cannot open a new realtime socket", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const oldCookies = owner.cookie();

  expect((await owner("/api/auth/sign-out", { json: {} })).status).toBe(200);
  expect(await upgradeStatus(wsUrl(orgId), { origin: ORIGIN, cookie: oldCookies })).toBe(401);
});

test("a revoked session closes its existing realtime socket", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const oldCookies = owner.cookie();
  const c = connect(wsUrl(orgId), { origin: ORIGIN, cookie: oldCookies });
  await c.opened;
  c.send({ type: "subscribe", channelId });
  await c.next((f) => f.type === "subscribed" && f.channelId === channelId);
  const closed = new Promise<number>((resolve) => c.ws.addEventListener("close", (e) => resolve(e.code)));

  expect((await owner("/api/auth/sign-out", { json: {} })).status).toBe(200);
  // The ordinary client pings; a revoked socket must close instead of
  // accepting another frame. The periodic check also bounds idle sockets.
  await Bun.sleep(2_100);
  c.send({ type: "ping" });
  expect(await Promise.race([closed, Bun.sleep(5_000).then(() => -1)])).toBe(4401);
});

test("subscriptions are limited to channels the person belongs to, in the connection's org", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const priv = (await (
    await owner(`/api/app/organizations/${orgId}/channels`, { json: { name: "secret", visibility: "private" } })
  ).json()) as { id: string };

  // Another person in the same org who is not in #secret.
  const { url } = (await (
    await owner(`/api/app/organizations/${orgId}/invitations`, { json: { email: "ana@example.com", role: "member" } })
  ).json()) as { url: string };
  const ana = browser(t);
  await signUp(ana, "ana@example.com");
  await ana(`/api/app/invitations/${url.split("/invite/")[1]}/accept`, { json: {} });
  // And an outsider with an org of their own.
  const eve = browser(t);
  await signUp(eve, "eve@example.com");
  const eveOrg = (await (await eve("/api/app/organizations", { json: { name: "Eve Inc" } })).json()) as {
    organization: { id: string };
  };

  const a = connect(wsUrl(orgId), { origin: ORIGIN, cookie: ana.cookie() });
  await a.opened;
  await a.next((f) => f.type === "ready");
  a.send({ type: "subscribe", channelId });
  expect(await a.next((f) => f.channelId === channelId)).toEqual({ type: "subscribed", channelId });
  a.send({ type: "subscribe", channelId: priv.id });
  expect(await a.next((f) => f.channelId === priv.id)).toEqual({
    type: "error",
    code: "forbidden",
    channelId: priv.id,
  });
  a.ws.close();

  const e = connect(wsUrl(eveOrg.organization.id), { origin: ORIGIN, cookie: eve.cookie() });
  await e.opened;
  e.send({ type: "subscribe", channelId });
  expect(await e.next((f) => f.channelId === channelId)).toEqual({ type: "error", code: "not_found", channelId });
  e.ws.close();

  expect(await authorizeSubscription(t.db, (await meId(eve)) ?? "", orgId, channelId)).toBe("forbidden");
});

async function meId(b: ReturnType<typeof browser>) {
  return ((await (await b("/api/app/me")).json()) as { user: { id: string } }).user.id;
}

test("a subscribe whose check can't run (the database is away) answers an error and closes, so the tab reconnects", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const c = connect(wsUrl(orgId), { origin: ORIGIN, cookie: owner.cookie() });
  await c.opened;
  await c.next((f) => f.type === "ready");
  const closed = new Promise<number>((resolve) => c.ws.addEventListener("close", (e) => resolve(e.code)));
  const select = t.db.select;
  t.db.select = (() => {
    throw new Error("connection refused");
  }) as unknown as typeof t.db.select;
  try {
    c.send({ type: "subscribe", channelId });
    expect(await c.next((f) => f.channelId === channelId)).toEqual({ type: "error", code: "unavailable", channelId });
    expect(await closed).toBe(1011);
  } finally {
    t.db.select = select;
  }

  // The server lives on: the tab's next connection subscribes.
  const again = connect(wsUrl(orgId), { origin: ORIGIN, cookie: owner.cookie() });
  await again.opened;
  again.send({ type: "subscribe", channelId });
  expect(await again.next((f) => f.channelId === channelId)).toEqual({ type: "subscribed", channelId });
  again.ws.close();
});

/** The test server's realtime on its own port, rechecking every `ms` (membership every `MEMBERSHIP_RECHECK_TICKS`). */
function fastRecheckServer(db: TestServer["db"], ms: number) {
  const realtime = createRealtime({
    db,
    auth: t.auth,
    config: t.config,
    log: createLogger("error"),
    ...t.adapters,
    sessionRecheckMs: ms,
  });
  return Bun.serve<SocketData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => realtime.fetch(req, srv, (r) => t.app.fetch(r)),
    websocket: realtime.websocket,
  });
}

test("an open socket rechecks its session every minute plus its own jitter of up to 15 s, its channels every 5th time", () => {
  expect(SESSION_RECHECK_MS).toBe(60_000);
  expect(sessionRecheckPeriod(SESSION_RECHECK_MS, () => 0)).toBe(60_000);
  expect(sessionRecheckPeriod(SESSION_RECHECK_MS, () => 0.999_999)).toBe(74_999);
  const periods = new Set(Array.from({ length: 20 }, () => sessionRecheckPeriod(SESSION_RECHECK_MS)));
  expect(periods.size).toBeGreaterThan(1);
  for (const p of periods) expect(p >= 60_000 && p < 75_000).toBe(true);
  expect(MEMBERSHIP_RECHECK_TICKS).toBe(5);
});

/** `db` whose queries settle a couple of ms later, on a timer. */
function answersLater<T extends object>(target: T): T {
  return new Proxy(target, {
    get(obj, key) {
      const value = Reflect.get(obj, key) as unknown;
      if (typeof value !== "function") return value;
      if (key === "then") {
        return (ok: (v: unknown) => void, fail: (e: unknown) => void) =>
          value.call(
            obj,
            (v: unknown) => setTimeout(() => ok(v), 2),
            (e: unknown) => setTimeout(() => fail(e), 2),
          );
      }
      return (...args: unknown[]) => {
        const out = value.apply(obj, args) as unknown;
        return out !== null && typeof out === "object" ? answersLater(out) : out;
      };
    },
  });
}

test("a channel subscribed while the periodic membership check runs stays subscribed", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  // The same server with the periodic check every few ms, so subscribes keep landing inside its query, and each
  // query answering a moment later, as over a network (PGlite answers before any frame can come in between).
  const fast = fastRecheckServer(answersLater(t.db), 1);
  try {
    // Two connections keep the 40 cycles under the per-socket limit of 60 requests per ten seconds.
    for (const cancelEarly of [false, true]) {
      const c = connect(`ws://127.0.0.1:${fast.port}/api/ws?orgId=${orgId}`, {
        origin: ORIGIN,
        cookie: owner.cookie(),
      });
      await c.opened;
      await c.next((f) => f.type === "ready");
      const after = (start: number, type: string) =>
        c.next((f) => f.channelId === channelId && f.type === type && c.frames.indexOf(f) >= start);
      for (let i = 0; i < 20; i++) {
        const start = c.frames.length;
        c.send({ type: "subscribe", channelId });
        if (!cancelEarly) await after(start, "subscribed");
        c.send({ type: "unsubscribe", channelId });
        await after(start, "unsubscribed");
        const replies = c.frames
          .slice(start)
          .filter((f) => f.channelId === channelId)
          .map((f) => f.type);
        expect(replies).toEqual(
          cancelEarly && replies.length === 1 ? ["unsubscribed"] : ["subscribed", "unsubscribed"],
        );
      }
      const start = c.frames.length;
      c.send({ type: "subscribe", channelId });
      await after(start, "subscribed");
      await Bun.sleep(100);
      expect(c.frames.filter((f) => f.type === "error" || f.reason)).toEqual([]);
      expect(c.frames.slice(start).filter((f) => f.channelId === channelId)).toEqual([
        { type: "subscribed", channelId },
      ]);
      c.ws.close();
    }
  } finally {
    await Promise.race([fast.stop(true), Bun.sleep(500)]);
  }
}, 30_000);

test("end to end: a subscriber sees the message, the streamed deltas and the agent's reply", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const c = connect(wsUrl(orgId), { origin: ORIGIN, cookie: owner.cookie() });
  await c.opened;
  c.send({ type: "subscribe", channelId });
  await c.next((f) => f.type === "subscribed");

  await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, { json: { body: "@dev hi" } });
  await t.drain();

  const done = await c.next((f) => f.type === "event" && (f.event as { type: string }).type === "message.handled");
  expect(done).toMatchObject({ channelId, event: { type: "message.handled", agentId, status: "done" } });
  // The channel's own events (the workspace's, like `agent.status`, arrive on the same socket).
  const events = c.frames
    .filter((f) => f.type === "event" && f.channelId === channelId)
    .map((f) => f.event as Record<string, unknown>);
  expect(events.map((e) => e.type)).toEqual([
    "message.created",
    "message.routed",
    "agent.thinking",
    "agent.thinking",
    "message.claimed",
    "agent.run",
    "agent.typing",
    "message.created",
    "agent.run",
    "agent.idle",
    "run.finished",
    "message.handled",
  ]);
  // The agent's presence moved with its run, for the whole workspace (ADR 0084 §11).
  const org = c.frames.filter((f) => f.type === "event" && f.scope === "org").map((f) => f.event);
  expect(org).toContainEqual(expect.objectContaining({ type: "agent.status", agentId }));
  // Its words come whole, in its message.
  expect(JSON.stringify(events.slice(0, 7))).not.toContain("Hello there");
  const reply = events[7] as {
    message: { body: string; threadId: string | null; author: { type: string; id: string } };
  };
  // Asked in the channel, answered in the channel.
  expect(reply.message).toMatchObject({
    body: "Hello there",
    threadId: null,
    author: { type: "agent", id: agentId },
  });
  expect(await t.adapters.presence.online(orgId)).toHaveLength(1);
  c.ws.close();
});

test("someone taken off a task's list loses its conversation's socket at once", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const { url } = (await (
    await owner(`/api/app/organizations/${orgId}/invitations`, { json: { email: "ana@example.com", role: "member" } })
  ).json()) as { url: string };
  const ana = browser(t);
  await signUp(ana, "ana@example.com");
  await ana(`/api/app/invitations/${url.split("/invite/")[1]}/accept`, { json: {} });
  const anaId = (await meId(ana)) ?? "";
  const ownerId = (await meId(owner)) ?? "";
  const api = `/api/app/organizations/${orgId}/issues`;
  const issue = (await (
    await owner(api, { json: { title: "Plano", audience: { mode: "people", userIds: [ownerId, anaId] } } })
  ).json()) as { id: string };
  const { channelId } = (await (await ana(`${api}/${issue.id}/conversation`, { method: "POST", json: {} })).json()) as {
    channelId: string;
  };

  const a = connect(wsUrl(orgId), { origin: ORIGIN, cookie: ana.cookie() });
  await a.opened;
  a.send({ type: "subscribe", channelId });
  await a.next((f) => f.type === "subscribed" && f.channelId === channelId);
  const changed = await owner(`${api}/${issue.id}/audience`, {
    method: "PUT",
    json: { mode: "people", userIds: [ownerId] },
  });
  expect(changed.status).toBe(200);
  expect(await a.next((f) => f.type === "unsubscribed" && f.channelId === channelId)).toEqual({
    type: "unsubscribed",
    channelId,
    reason: "revoked",
  });
  a.ws.close();
});

test("membership changes drop live subscriptions at once (channel, then organization)", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const { url } = (await (
    await owner(`/api/app/organizations/${orgId}/invitations`, { json: { email: "ana@example.com", role: "member" } })
  ).json()) as { url: string };
  const ana = browser(t);
  await signUp(ana, "ana@example.com");
  await ana(`/api/app/invitations/${url.split("/invite/")[1]}/accept`, { json: {} });
  const anaId = (await meId(ana)) ?? "";
  const other = (await (
    await owner(`/api/app/organizations/${orgId}/channels`, { json: { name: "random" } })
  ).json()) as { id: string };
  await ana(`/api/app/organizations/${orgId}/channels/${other.id}/join`, { json: {} });

  const a = connect(wsUrl(orgId), { origin: ORIGIN, cookie: ana.cookie() });
  await a.opened;
  const closed = new Promise<number>((resolve) => a.ws.addEventListener("close", (e) => resolve(e.code)));
  a.send({ type: "subscribe", channelId });
  a.send({ type: "subscribe", channelId: other.id });
  await a.next((f) => f.type === "subscribed" && f.channelId === channelId);
  await a.next((f) => f.type === "subscribed" && f.channelId === other.id);

  // Removed from #general: that subscription ends now, and its events stop.
  const removed = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/members/people/${anaId}`, {
    method: "DELETE",
  });
  expect(removed.status).toBe(204);
  expect(await a.next((f) => f.type === "unsubscribed" && f.channelId === channelId)).toEqual({
    type: "unsubscribed",
    channelId,
    reason: "revoked",
  });
  await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, { json: { body: "after removal" } });
  await owner(`/api/app/organizations/${orgId}/channels/${other.id}/messages`, { json: { body: "still here" } });
  const stillHere = await a.next((f) => f.type === "event" && f.channelId === other.id);
  expect(stillHere).toMatchObject({ event: { type: "message.created" } });
  expect(a.frames.some((f) => f.type === "event" && f.channelId === channelId)).toBe(false);

  // Removed from the organization: the owner reads what it does first (their agents would pass to them), then every
  // subscription ends, the socket closes, and her app's requests are refused.
  const preview = await owner(`/api/app/organizations/${orgId}/members/${anaId}/removal`);
  expect(((await preview.json()) as { heir: { userId: string } }).heir.userId).toBe((await meId(owner)) ?? "");
  expect((await owner(`/api/app/organizations/${orgId}/members/${anaId}`, { method: "DELETE" })).status).toBe(204);
  expect(await closed).toBe(4403);
  expect(a.frames).toContainEqual({ type: "unsubscribed", channelId: other.id, reason: "revoked" });
  expect(a.frames).toContainEqual({ type: "error", code: "membership_revoked" });
  expect((await ana(`/api/app/organizations/${orgId}/channels`)).status).toBe(403);
  expect((await owner(`/api/app/organizations/${orgId}/members/${anaId}/removal`)).status).toBe(404);
  const me = (await (await ana("/api/app/me")).json()) as { organizations: { id: string }[] };
  expect(me.organizations.map((o) => o.id)).not.toContain(orgId);
});

test("leaving on one's own closes the socket without saying they were taken out", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const { url } = (await (
    await owner(`/api/app/organizations/${orgId}/invitations`, { json: { email: "ana@example.com", role: "member" } })
  ).json()) as { url: string };
  const ana = browser(t);
  await signUp(ana, "ana@example.com");
  await ana(`/api/app/invitations/${url.split("/invite/")[1]}/accept`, { json: {} });
  const anaId = (await meId(ana)) ?? "";
  const a = connect(wsUrl(orgId), { origin: ORIGIN, cookie: ana.cookie() });
  await a.opened;
  const closed = new Promise<number>((resolve) => a.ws.addEventListener("close", (e) => resolve(e.code)));
  expect((await ana(`/api/app/organizations/${orgId}/members/${anaId}`, { method: "DELETE" })).status).toBe(204);
  expect(await closed).toBe(4403);
  expect(a.frames).toContainEqual({ type: "error", code: "membership_ended" });
  expect(a.frames).not.toContainEqual({ type: "error", code: "membership_revoked" });
});

test("a missed revocation event is reconciled from durable membership", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const ana = await joinByInvitation(t, owner, orgId, "ana@example.com");
  const anaId = (await meId(ana)) ?? "";
  const publish = t.adapters.pubsub.publish.bind(t.adapters.pubsub);
  t.adapters.pubsub.publish = (topic, event) =>
    topic === orgTopic(orgId) && (event as { type?: string }).type === "membership.revoked"
      ? Promise.resolve()
      : publish(topic, event);

  const fast = fastRecheckServer(t.db, 20);
  try {
    const a = connect(`ws://127.0.0.1:${fast.port}/api/ws?orgId=${orgId}`, { origin: ORIGIN, cookie: ana.cookie() });
    await a.opened;
    a.send({ type: "subscribe", channelId });
    await a.next((f) => f.type === "subscribed" && f.channelId === channelId);
    expect((await currentSubscriptions(t.db, anaId, orgId, [channelId]))?.has(channelId)).toBe(true);

    expect(
      (
        await owner(`/api/app/organizations/${orgId}/channels/${channelId}/members/people/${anaId}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect((await currentSubscriptions(t.db, anaId, orgId, [channelId]))?.has(channelId)).toBe(false);
    expect(await a.next((f) => f.type === "unsubscribed" && f.channelId === channelId, 20_000)).toMatchObject({
      reason: "revoked",
    });
    const closed = new Promise<number>((resolve) => a.ws.addEventListener("close", (e) => resolve(e.code)));
    expect((await owner(`/api/app/organizations/${orgId}/members/${anaId}`, { method: "DELETE" })).status).toBe(204);
    expect(await Promise.race([closed, Bun.sleep(20_000).then(() => -1)])).toBe(4403);
  } finally {
    await Promise.race([fast.stop(true), Bun.sleep(500)]);
  }
}, 60_000);

test("a new message reaches the other members' sockets as `channel.activity` (no content), never the author's", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const ana = await joinByInvitation(t, owner, orgId, "ana@example.com");
  // Neither socket subscribes to the channel: the sidebar hears it anyway.
  const a = connect(wsUrl(orgId), { origin: ORIGIN, cookie: ana.cookie() });
  const o = connect(wsUrl(orgId), { origin: ORIGIN, cookie: owner.cookie() });
  await Promise.all([a.opened, o.opened]);
  await Promise.all([a.next((f) => f.type === "ready"), o.next((f) => f.type === "ready")]);

  await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, { json: { body: "hello all" } });
  const heard = await a.next((f) => (f.event as { type?: string } | undefined)?.type === "channel.activity");
  expect(heard).toEqual({
    type: "event",
    scope: "user",
    event: { type: "channel.activity", channelId, threadId: null, dm: false },
  });
  await Bun.sleep(200);
  expect(o.frames.some((f) => (f.event as { type?: string } | undefined)?.type === "channel.activity")).toBe(false);

  // A reply in a thread Ana doesn't follow never reaches her.
  const root = (await (
    await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, { json: { body: "a topic" } })
  ).json()) as { id: string };
  await a.next((f) => (f.event as { type?: string } | undefined)?.type === "channel.activity");
  await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
    json: { body: "a reply", threadId: root.id },
  });
  await Bun.sleep(500);
  expect(a.frames.some((f) => (f.event as { threadId?: string } | undefined)?.threadId === root.id)).toBe(false);
  a.ws.close();
  o.ws.close();
});

test("a socket subscribed to no channel hears of the agents and channels the workspace makes, ids left out", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const c = connect(wsUrl(orgId), { origin: ORIGIN, cookie: owner.cookie() });
  await c.opened;
  await c.next((f) => f.type === "ready");
  const heard = (type: string) => c.next((f) => (f.event as { type?: string } | undefined)?.type === type);

  const made = await owner(`/api/app/organizations/${orgId}/channels`, { json: { name: "vendas" } });
  expect(made.status).toBe(201);
  const channel = await heard("channels.changed");
  expect(channel).toEqual({ type: "event", scope: "org", event: { type: "channels.changed" } });

  const agent = await owner(`/api/app/organizations/${orgId}/agents/${agentId}`, {
    method: "PATCH",
    json: { appearance: { color: "violet", eyes: "round", accessory: "headset" } },
  });
  expect(agent.status).toBe(200);
  expect(await heard("agents.changed")).toEqual({ type: "event", scope: "org", event: { type: "agents.changed" } });

  c.frames.length = 0;
  // Real brain change (no-op saves suppress `agents.changed`, ADR doug-0093 §3).
  const brain = await owner(`/api/app/organizations/${orgId}/agents/${agentId}/brain`, {
    method: "PUT",
    json: { effort: "high" },
  });
  expect(brain.status).toBe(200);
  expect(await heard("agents.changed")).toEqual({ type: "event", scope: "org", event: { type: "agents.changed" } });

  c.frames.length = 0;
  const dm = await owner(`/api/app/organizations/${orgId}/dms`, { json: { agentId } });
  expect(dm.status).toBe(200);
  expect(await heard("channels.changed")).toEqual({
    type: "event",
    scope: "user",
    event: { type: "channels.changed" },
  });
  c.ws.close();
});

test("the server's LISTEN back after a gap: every app socket closes as a restart, so the app reconnects and reads again", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const c = connect(wsUrl(orgId), { origin: ORIGIN, cookie: owner.cookie() });
  await c.opened;
  c.send({ type: "subscribe", channelId });
  await c.next((f) => f.type === "subscribed" && f.channelId === channelId);
  const closed = new Promise<number>((resolve) => c.ws.addEventListener("close", (e) => resolve(e.code)));
  await t.adapters.pubsub.publish(listenResumedTopic, { type: "pubsub.resumed" });
  expect(await Promise.race([closed, Bun.sleep(5000).then(() => -1)])).toBe(1012);
});

test("an event Bun drops past its backpressure limit closes the socket, so the app reconnects and reads what it missed", async () => {
  const realtime = createRealtime({
    db: t.db,
    auth: t.auth,
    config: t.config,
    log: createLogger("error"),
    ...t.adapters,
  });
  const closed: number[] = [];
  // A frozen tab: Bun's buffer for it is full, so every send is dropped (0).
  const frozen = {
    readyState: 1,
    data: { kind: "browser", connectionId: "frozen-tab", sessionValidatedAt: Date.now(), sessionCheckInFlight: null },
    send: () => 0,
    close: (code: number) => closed.push(code),
  };
  await realtime.websocket.message(frozen as unknown as Bun.ServerWebSocket<SocketData>, '{"type":"ping"}');
  expect(closed).toEqual([1013]);
});

test("an event goes to every socket on its channel, or in its workspace, as the same text, written once for all", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const sockets = [0, 1, 2].map(() => connect(wsUrl(orgId), { origin: ORIGIN, cookie: owner.cookie() }));
  for (const c of sockets) {
    await c.opened;
    c.send({ type: "subscribe", channelId });
    await c.next((f) => f.type === "subscribed" && f.channelId === channelId);
  }
  const reaction = { type: "reaction.added", messageId: "m1", reaction: "+1" };
  const status = { type: "agent.status", agentId: "a1" };
  const stringify = JSON.stringify;
  let written = 0;
  JSON.stringify = ((value: unknown, ...rest: unknown[]) => {
    if ((value as { type?: unknown } | null)?.type === "event") written++;
    return (stringify as (...args: unknown[]) => string)(value, ...rest);
  }) as typeof JSON.stringify;
  try {
    await t.adapters.pubsub.publish(channelTopic(channelId), reaction);
    await t.adapters.pubsub.publish(orgTopic(orgId), { type: "org.broadcast", orgId, event: status });
  } finally {
    JSON.stringify = stringify;
  }
  for (const c of sockets) {
    await c.next((f) => f.type === "event" && (f.event as { type: string }).type === "reaction.added");
    await c.next(
      (f) => f.type === "event" && f.scope === "org" && (f.event as { type: string }).type === "agent.status",
    );
  }
  // One text per event, whatever the number of sockets it reaches.
  expect(written).toBe(2);
  const texts = sockets.map((c) => c.raw.filter((r) => r.includes('"reaction.added"') || r.includes('"agent.status"')));
  expect(texts[0]).toEqual([
    JSON.stringify({ type: "event", channelId, event: reaction }),
    JSON.stringify({ type: "event", scope: "org", event: status }),
  ]);
  expect(texts[1]).toEqual(texts[0] as string[]);
  expect(texts[2]).toEqual(texts[0] as string[]);
  for (const c of sockets) c.ws.close();
});

test("only opted-in sockets group adjacent inbox removals, preserving order, scope and lone events", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const topic = userTopic(orgId, await meId(owner));
  const open = (params: string) => connect(wsUrl(orgId) + params, { origin: ORIGIN, cookie: owner.cookie() });
  const old = open("");
  const current = open("&batchRemovals=1");
  const publish = (event: { type: string; [key: string]: unknown }) => t.adapters.pubsub.publish(topic, event);
  const remove = (id: string) => ({ type: "notification.removed", id });
  const single = (event: object) => ({ type: "event", scope: "user", event });
  try {
    for (const c of [old, current]) await c.next((f) => f.type === "ready");
    for (const n of [1, 2, 511, 512, 513, 1030]) {
      const ids = Array.from({ length: n }, (_, i) => String(i % 333));
      const mark = { type: "notification.counts", unread: n, waiting: 0 };
      await t.adapters.pubsub.publish(userTopic(orgId, "another"), remove("foreign"));
      await Promise.all(ids.map((id) => publish(remove(id))));
      await publish(mark);
      for (const c of [old, current]) {
        await c.next((f) => (f.event as { unread?: number })?.unread === n);
        const got = c.frames.splice(0).filter((f) => f.scope === "user" || f.type === "notifications.removed");
        const expected: Record<string, unknown>[] = [];
        const width = c === old ? 1 : 512;
        for (let i = 0; i < n; i += width) {
          const chunk = ids.slice(i, i + width);
          expected.push(
            chunk.length === 1 ? single(remove(chunk[0] as string)) : { type: "notifications.removed", ids: chunk },
          );
        }
        expect(got).toEqual([...expected, single(mark)]);
      }
    }
    await Promise.all([publish(remove("tail1")), publish(remove("tail2"))]);
    expect(await current.next((f) => f.type === "notifications.removed")).toEqual({
      type: "notifications.removed",
      ids: ["tail1", "tail2"],
    });
  } finally {
    old.ws.close();
    current.ws.close();
  }
});
