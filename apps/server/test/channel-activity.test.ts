import { afterAll, beforeAll, expect, test } from "bun:test";
import { withAgentRows } from "@dougbot/client/lib/agent-status-rows";
import { activityDeltaOf, channelsWithActivity } from "@dougbot/client/lib/channel-activity";
import {
  browser,
  createTestServer,
  joinByInvitation,
  listen,
  ORIGIN,
  seedOrg,
  signUp,
  type TestServer,
} from "./harness";

type Channel = Parameters<typeof channelsWithActivity>[0][number];
type AgentStatus = Parameters<typeof withAgentRows>[0][number];

// The channel list an app writes from `channel.activity` is the list the server reads
// (docs/adr/doug-0238-channel-activity-delta.md), and `agent.status` rows are the team list's rows.

let t: TestServer;
let server: ReturnType<typeof listen>;
beforeAll(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, reply: () => ({ chunks: ["On ", "it."] }) });
  server = listen(t);
});
afterAll(async () => {
  await Promise.race([server.stop(true), Bun.sleep(500)]);
  await t.close();
});

function socket(url: string, cookie: string) {
  const frames: Record<string, unknown>[] = [];
  const ws = new WebSocket(url, { headers: { origin: ORIGIN, cookie } } as unknown as string[]);
  ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)) as Record<string, unknown>);
  const ready = new Promise<void>((resolve) => {
    const tick = setInterval(() => {
      if (frames.some((f) => f.type === "ready")) {
        clearInterval(tick);
        resolve();
      }
    }, 20);
  });
  return { ws, frames, ready };
}

type Activity = { type: string; channelId: string; threadId: string | null; message?: unknown };
/** The channels' activity a socket heard (a DM's, its own list's, aside: the Doug greets every newcomer). */
const activities = (frames: Record<string, unknown>[]) =>
  frames
    .map((f) => f.event as (Activity & { dm?: boolean }) | undefined)
    .filter((e): e is Activity => e?.type === "channel.activity" && e.dm !== true);

/** What the list shows of a channel, the fields an event writes. */
const shown = (c: Channel | undefined) => ({
  unreadCount: c?.unreadCount,
  mentionCount: c?.mentionCount,
  lastMessage: c?.lastMessage,
});

async function until(check: () => boolean, ms = 5000) {
  for (const start = Date.now(); !check() && Date.now() - start < ms; ) await Bun.sleep(20);
}

test("the list written from each message's event is the list the server reads", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const ana = await joinByInvitation(t, owner, orgId, "ana@example.com");
  const api = (p: string) => `/api/app/organizations/${orgId}${p}`;
  const list = async () => ((await (await ana(api("/channels"))).json()) as { channels: Channel[] }).channels;
  const a = socket(`ws://127.0.0.1:${server.port}/api/ws?orgId=${orgId}`, ana.cookie());
  await a.ready;
  let held = await list();
  expect(held.find((c) => c.id === channelId)?.isMember).toBe(true);

  const said = [
    { body: "plain words" },
    { body: "@ana a question for you" },
    // An agent answers: its name is looked up on the server, its reply counts for Ana.
    { body: "@dev have a look" },
  ];
  let heard = 0;
  for (const message of said) {
    await owner(api(`/channels/${channelId}/messages`), { json: message });
    await t.drain();
    await until(() => activities(a.frames).length > heard);
    await Bun.sleep(100);
    for (const event of activities(a.frames).slice(heard)) {
      expect(event.threadId).toBeNull();
      const delta = activityDeltaOf(event.message);
      expect(delta).not.toBeNull();
      const next = delta && channelsWithActivity(held, event.channelId, delta);
      expect(next).not.toBeNull();
      if (Array.isArray(next)) held = next;
    }
    heard = activities(a.frames).length;
    expect(shown(held.find((c) => c.id === channelId))).toEqual(shown((await list()).find((c) => c.id === channelId)));
  }
  expect(held.find((c) => c.id === channelId)).toMatchObject({ mentionCount: 1 });
  expect(held.find((c) => c.id === channelId)?.lastMessage?.authorType).toBe("agent");
  expect(held.find((c) => c.id === channelId)?.lastMessage?.authorName).toBe("Dev");

  // Muted channel: delta still matches server unreadCount/mentionCount/lastMessage while muted=true stays intact.
  expect((await ana(api(`/channels/${channelId}/mute`), { method: "PUT", json: {} })).status).toBe(204);
  held = await list();
  expect(held.find((c) => c.id === channelId)?.muted).toBe(true);
  await owner(api(`/channels/${channelId}/messages`), { json: { body: "@ana muted ping" } });
  await until(() => activities(a.frames).length > heard);
  await Bun.sleep(100);
  for (const event of activities(a.frames).slice(heard)) {
    const delta = activityDeltaOf(event.message);
    expect(delta).not.toBeNull();
    const next = delta && channelsWithActivity(held, event.channelId, delta);
    expect(Array.isArray(next)).toBe(true);
    if (Array.isArray(next)) held = next;
  }
  heard = activities(a.frames).length;
  expect(shown(held.find((c) => c.id === channelId))).toEqual(shown((await list()).find((c) => c.id === channelId)));
  expect(held.find((c) => c.id === channelId)).toMatchObject({ muted: true, mentionCount: 2 });

  // Deleting a thread root emits channel.activity with no delta so apps clear the deleted preview immediately.
  const firstId = (activities(a.frames).at(0)?.message as { id: string } | undefined)?.id ?? "";
  expect(firstId).not.toBe("");
  const madeThread = (await (
    await owner(api("/threads"), {
      json: { channelId, firstMessageId: firstId, lastMessageId: firstId },
    })
  ).json()) as { id: string };
  await until(() => activities(a.frames).length > heard);
  heard = activities(a.frames).length;
  expect((await owner(api(`/threads/${madeThread.id}`), { method: "DELETE" })).status).toBe(204);
  await until(() => activities(a.frames).length > heard);
  expect(activities(a.frames).at(-1)?.message).toBeUndefined();

  // A thread's reply carries no change (only its followers count it): the apps read their lists.
  const root = activities(a.frames).at(0)?.message as { id: string };
  await owner(api(`/channels/${channelId}/messages`), { json: { body: "@ana in a thread", threadId: root.id } });
  await until(() => activities(a.frames).some((e) => e.threadId === root.id));
  expect(activities(a.frames).find((e) => e.threadId === root.id)?.message).toBeUndefined();

  // A private channel Ana isn't in: she hears nothing of it.
  const secret = (await (await owner(api("/channels"), { json: { name: "board", visibility: "private" } })).json()) as {
    id: string;
  };
  await owner(api(`/channels/${secret.id}/messages`), { json: { body: "not for ana" } });
  await Bun.sleep(300);
  expect(activities(a.frames).some((e) => e.channelId === secret.id)).toBe(false);
  a.ws.close();
});

test("an agent's row read by id is the team list's row", async () => {
  const owner = browser(t);
  await signUp(owner, "owner2@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const api = (p: string) => `/api/app/organizations/${orgId}${p}`;
  const read = async (q = "") =>
    ((await (await owner(api(`/agent-status${q}`))).json()) as { agents: AgentStatus[] }).agents;
  const whole = await read();
  const one = await read(`?agentIds=${agentId}`);
  expect(one).toEqual(whole.filter((s) => s.agentId === agentId));
  expect(withAgentRows(whole, new Set([agentId]), one)).toEqual(whole);
  // Nothing valid asked for: every agent, as before.
  expect(await read("?agentIds=nope")).toEqual(whole);
  // Archiving an agent: `?agentIds=<archived>` returns `[]`, dropping its row via `withAgentRows`.
  const archiveRes = await owner(api(`/agents/${agentId}`), { method: "DELETE" });
  expect(archiveRes.status).toBe(204);
  const afterArchive = await read(`?agentIds=${agentId}`);
  expect(afterArchive).toEqual([]);
  expect(withAgentRows(whole, new Set([agentId]), afterArchive)).toEqual(whole.filter((s) => s.agentId !== agentId));
});

test("DM channel.activity omits the channel delta (DMs refresh their own list)", async () => {
  const owner = browser(t);
  await signUp(owner, "owner3@example.com");
  const { orgId } = await seedOrg(owner);
  const bia = await joinByInvitation(t, owner, orgId, "bia@example.com");
  const api = (p: string) => `/api/app/organizations/${orgId}${p}`;
  const biaMe = (await (await bia("/api/app/me")).json()) as { user: { id: string } };
  const dm = (await (await owner(api("/dms"), { json: { userId: biaMe.user.id } })).json()) as {
    channelId: string;
  };
  expect(dm.channelId).toBeTruthy();
  const b = socket(`ws://127.0.0.1:${server.port}/api/ws?orgId=${orgId}`, bia.cookie());
  await b.ready;
  await owner(api(`/channels/${dm.channelId}/messages`), { json: { body: "private hello" } });
  await until(() =>
    b.frames.some((f) => {
      const e = f.event as { type?: string; channelId?: string } | undefined;
      return e?.type === "channel.activity" && e.channelId === dm.channelId;
    }),
  );
  const dmEv = b.frames
    .map(
      (f) =>
        f.event as
          | { type?: string; channelId?: string; threadId?: string | null; dm?: boolean; message?: unknown }
          | undefined,
    )
    .find((e) => e?.type === "channel.activity" && e.channelId === dm.channelId);
  expect(dmEv).toEqual({ type: "channel.activity", channelId: dm.channelId, threadId: null, dm: true });
  b.ws.close();
});
