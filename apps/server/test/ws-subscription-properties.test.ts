import { afterEach, beforeEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { createLogger } from "../src/logger";
import { type BrowserSocketData, createRealtime, MAX_SUBSCRIPTIONS, type SocketData } from "../src/realtime/ws";
import { browser, createTestServer, joinByInvitation, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
});
afterEach(async () => {
  await t.close();
});

test("a removal that lands while two subscribes to the channel are being checked refuses it: nothing is streamed", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const ana = await joinByInvitation(t, owner, orgId, "ana@example.com");
  const { user } = (await (await ana("/api/app/me")).json()) as { user: { id: string } };
  // The channel's membership check answers only when the test lets it: both subscribes are in flight at the removal.
  const { realtime, held, frames, socket, data, until, closed } = await heldChannelChecks(orgId, ana.cookie());
  const pending: Promise<unknown>[] = [];
  try {
    await realtime.websocket.open(socket);
    const subscribe = JSON.stringify({ type: "subscribe", channelId });
    pending.push(Promise.resolve(realtime.websocket.message(socket, subscribe)));
    await until(() => held.length === 1);
    let answered = false;
    pending.push(Promise.resolve(realtime.websocket.message(socket, subscribe)).then(() => (answered = true)));
    await until(() => answered || held.length === 2);

    const removed = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/members/people/${user.id}`, {
      method: "DELETE",
    });
    expect(removed.status).toBe(204);
    for (const release of held.splice(0).reverse()) release();
    await Promise.all(pending);

    expect(frames.filter((f) => f.channelId === channelId)).toEqual([{ type: "error", code: "forbidden", channelId }]);
    const browser = data as BrowserSocketData | undefined;
    expect(browser?.subscriptions.has(channelId)).toBe(false);
    expect(browser?.pending.has(channelId)).toBe(false);
    const posted = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
      json: { body: "after the removal" },
    });
    expect(posted.status).toBe(201);
    expect(frames.filter((f) => f.type === "event" && f.channelId === channelId)).toEqual([]);
  } finally {
    for (const release of held.splice(0)) release();
    await Promise.allSettled(pending);
    await closed();
  }
}, 30_000);

// 1d7449ef57. Resolve checks on either side of cancellation, including a new request for the same channel.
for (const end of ["close", "unsubscribe", "reopen"])
  test(`a delayed subscription respects the last request after ${end}`, async () => {
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    for (const order of ["fifo", "lifo"])
      for (const copies of [1, 2, 5]) {
        const { realtime, held, frames, socket, data, until, closed } = await heldChannelChecks(orgId, owner.cookie());
        const send = (type: string) =>
          Promise.resolve(realtime.websocket.message(socket, JSON.stringify({ type, channelId })));
        const requests: Promise<unknown>[] = [];
        try {
          await realtime.websocket.open(socket);
          for (let i = 0; i < copies; i++) requests.push(send("subscribe"));
          await until(() => held.length === 1);
          if (end === "close") await closed();
          else await send("unsubscribe");
          if (end === "reopen") {
            requests.push(send("subscribe"));
            await until(() => held.length === 2);
          }
          const releases = held.splice(0);
          for (const release of order === "fifo" ? releases : releases.reverse()) release();
          await Promise.all(requests);
          const state = data as BrowserSocketData;
          expect(state.pending.size).toBe(0);
          expect(state.subscriptions.size).toBe(Number(end === "reopen"));
          expect(frames.filter((f) => f.channelId === channelId).map((f) => f.type)).toEqual(
            end === "close" ? [] : end === "reopen" ? ["unsubscribed", "subscribed"] : ["unsubscribed"],
          );
          const posted = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
            json: { body: "after the check" },
          });
          expect(posted.status).toBe(201);
          expect(frames.some((f) => f.type === "event" && f.channelId === channelId)).toBe(end === "reopen");
        } finally {
          for (const release of held.splice(0)) release();
          await Promise.allSettled(requests);
          await closed();
        }
      }
  }, 30000);

/**
 * A realtime server whose channel membership checks answer only when the test releases them (`held`), and one browser
 * socket on it, made by hand so the test decides when it closes (`closed`).
 */
async function heldChannelChecks(orgId: string, cookie: string) {
  const held: (() => void)[] = [];
  const holds = <T extends object>(query: T): T =>
    new Proxy(query, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        if (key === "then")
          return (ok: (v: unknown) => void, fail: (e: unknown) => void) =>
            value.call(target, (rows: unknown) => held.push(() => ok(rows)), fail);
        return (...args: unknown[]) => {
          const out = value.apply(target, args) as unknown;
          return out !== null && typeof out === "object" ? holds(out) : out;
        };
      },
    });
  const db = new Proxy(t.db, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key === "select")
        return (fields?: Record<string, unknown>) => {
          const query = (value as (f?: unknown) => object).call(target, fields);
          return fields?.channel === schema.channels ? holds(query) : query;
        };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  // The periodic recheck far away: only what the test does refuses or drops a channel.
  const realtime = createRealtime({
    db,
    auth: t.auth,
    config: t.config,
    log: createLogger("error"),
    ...t.adapters,
    sessionRecheckMs: 60_000,
  });
  let data: SocketData | undefined;
  const refused = await realtime.upgrade(
    new Request(`${ORIGIN}/api/ws?orgId=${orgId}`, { headers: { origin: ORIGIN, cookie } }),
    {
      upgrade(_request: Request, options: { data: SocketData }) {
        data = options.data;
        return true;
      },
    } as unknown as Parameters<typeof realtime.upgrade>[1],
  );
  expect(refused).toBeUndefined();
  const frames: Record<string, unknown>[] = [];
  let readyState = 1;
  const socket = {
    data,
    get readyState() {
      return readyState;
    },
    send(text: string) {
      frames.push(JSON.parse(text) as Record<string, unknown>);
      return 1;
    },
    close() {
      readyState = 3;
    },
  } as unknown as Parameters<typeof realtime.websocket.open>[0];
  const until = async (done: () => boolean) => {
    const deadline = Date.now() + 3000;
    while (!done() && Date.now() < deadline) await Bun.sleep(1);
    expect(done()).toBe(true);
  };
  const closed = async () => {
    if (readyState === 3) return;
    readyState = 3;
    await realtime.websocket.close(socket, 1000);
  };
  return { realtime, held, frames, socket, data, until, closed };
}

test("an authorization in flight reserves the last subscription slot until canceled", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  for (const active of [0, 1, MAX_SUBSCRIPTIONS - 1]) {
    const { realtime, held, frames, socket, data, until, closed } = await heldChannelChecks(orgId, owner.cookie());
    const state = data as BrowserSocketData;
    await realtime.websocket.open(socket);
    for (let i = 0; i < MAX_SUBSCRIPTIONS - 1; i++) {
      if (i < active) state.subscriptions.set(crypto.randomUUID(), () => {});
      else state.pending.set(crypto.randomUUID(), { revoked: false });
    }
    const send = (type: string, id: string) =>
      realtime.websocket.message(socket, JSON.stringify({ type, channelId: id }));
    const checking = send("subscribe", channelId);
    try {
      await until(() => held.length === 1);
      const extra = crypto.randomUUID();
      await send("subscribe", extra);
      expect(frames.at(-1)).toEqual({ type: "error", code: "too_many_subscriptions", channelId: extra });
      await send("unsubscribe", channelId);
      expect(state.pending.size + state.subscriptions.size).toBe(MAX_SUBSCRIPTIONS - 1);
    } finally {
      for (const release of held.splice(0)) release();
      await checking;
      await closed();
    }
    expect(state.pending.size + state.subscriptions.size).toBe(0);
  }
}, 30000);
