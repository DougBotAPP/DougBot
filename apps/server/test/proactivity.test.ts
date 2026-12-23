import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHttpApi } from "@dougbot/client/api/http-client";
import { sql } from "@dougbot/db";
import { DEFAULT_PROACTIVITY, type ProactivityPatch } from "@dougbot/ui/proactivity";
import { type Browser, browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
});
afterEach(() => t.close());

function client(b: Browser) {
  const { proactivity } = createHttpApi({
    headers: () => ({ cookie: b.cookie(), "x-dougbot-client": "mobile" }),
    fetch: async (url, init) => t.app.request(url, init),
  });
  if (!proactivity) throw new Error("Missing proactivity client");
  return proactivity;
}

async function workspace() {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const seeded = await seedOrg(owner);
  return { owner, ...seeded, path: `/api/app/organizations/${seeded.orgId}/me/proactivity` };
}

test("the shared client reads and patches only this member's proactivity in this workspace", async () => {
  const { owner, orgId } = await workspace();
  const member = await joinByInvitation(t, owner, orgId, "member@example.com");
  const api = client(member);
  const initial = {
    prefs: DEFAULT_PROACTIVITY,
    items: [],
    stats: { sent: 0, accepted: 0, dismissed: 0, ignored: 0, snoozed: 0, costUsd: 0 },
  };
  expect(await api.get(orgId)).toEqual(initial);
  const patch: ProactivityPatch = {
    enabled: false,
    topics: { ...DEFAULT_PROACTIVITY.topics, replies: "off", deadlines: "digest" },
    sources: ["tasks", "calendar"],
    dailyLimit: 20,
    startHour: 9,
    endHour: 18,
    allowUrgent: true,
    quietMeetings: false,
    learning: false,
  };
  const prefs = { ...DEFAULT_PROACTIVITY, ...patch };
  expect((await api.update(orgId, patch)).prefs).toEqual(prefs);
  const changed = await api.update(orgId, { enabled: true, resetLearning: true });
  expect(changed.prefs).toEqual({ ...prefs, enabled: true });
  expect(await api.get(orgId)).toEqual(changed);
  expect(await client(owner).get(orgId)).toEqual(initial);
  expect(await api.get((await seedOrg(member)).orgId)).toEqual(initial);

  const doc = (await (await t.app.request("/api/openapi.json")).json()) as { paths: Record<string, object> };
  const path = "/app/organizations/{orgId}/me/proactivity";
  expect(doc.paths[path]).toHaveProperty("get");
  expect(doc.paths[path]).toHaveProperty("patch");
  expect(doc.paths[`${path}/actions`]).toHaveProperty("post");
});

test("session, workspace membership and origin are required for personal changes", async () => {
  const { owner, path } = await workspace();
  const outsider = browser(t);
  await signUp(outsider, "other@example.com");
  const update = { method: "PATCH", json: { enabled: false } };
  expect((await browser(t)(path)).status).toBe(401);
  expect((await owner(path, { ...update, origin: "https://other.example.com" })).status).toBe(403);
  expect((await outsider(path)).status).toBe(403);
  expect((await outsider(path, update)).status).toBe(403);
  const action = { id: crypto.randomUUID(), action: "dismiss" };
  expect((await outsider(`${path}/actions`, { json: action })).status).toBe(403);
});

test("the route rejects invalid preferences and requires a future ISO timestamp only for snooze", async () => {
  const { owner, orgId, path } = await workspace();
  for (const json of [
    { userId: "someone", enabled: false },
    { enabled: "false" },
    { startHour: -1 },
    { endHour: 24 },
    { startHour: 8.5 },
    { dailyLimit: 0 },
    { dailyLimit: 21 },
    { dailyLimit: 1.5 },
    { sources: ["unknown"] },
    { sources: ["mail", "mail"] },
    { topics: { ideas: "off" } },
    { topics: { ...DEFAULT_PROACTIVITY.topics, unknown: "off" } },
    { topics: { ...DEFAULT_PROACTIVITY.topics, ideas: "invalid" } },
    { resetLearning: 1 },
  ]) {
    expect((await owner(path, { method: "PATCH", json })).status).toBe(400);
  }
  expect((await client(owner).get(orgId)).prefs).toEqual(DEFAULT_PROACTIVITY);

  const id = crypto.randomUUID();
  const until = new Date(Date.now() + 3_600_000).toISOString();
  for (const json of [
    { id, action: "snooze" },
    { id, action: "snooze", until: "tomorrow" },
    { id, action: "snooze", until: new Date(0).toISOString() },
    { id, action: "resolve", until },
    { id, action: "dismiss", userId: "someone" },
    { id, action: "remove" },
    { id: "", action: "pause" },
  ]) {
    expect((await owner(`${path}/actions`, { json })).status).toBe(400);
  }
});

test("only the recipient can read, pause, snooze or settle an initiative, even in a shared channel", async () => {
  const { owner, orgId, agentId, channelId, path } = await workspace();
  const member = await joinByInvitation(t, owner, orgId, "member@example.com");
  const { user } = (await (await owner("/api/app/me")).json()) as { user: { id: string } };
  const created = await owner(`/api/app/organizations/${orgId}/routines`, {
    json: {
      agentId,
      prompt: "Check deadlines",
      target: { type: "dm" },
      trigger: { type: "schedule", phrase: "dias úteis às 9h" },
    },
  });
  expect(created.status).toBe(201);
  const routine = (await created.json()) as { id: string };
  async function send() {
    const id = crypto.randomUUID();
    await t.db.execute(sql`
      insert into proactive_initiatives
        (id, org_id, user_id, agent_id, routine_id, run_id, event_key, topic, channel_id, body, sent_at)
      values
        (${id}, ${orgId}, ${user.id}, ${agentId}, ${routine.id}, gen_random_uuid(), ${id}, 'deadlines',
         ${channelId}, 'Deadline today', now())`);
    return id;
  }

  const id = await send();
  const api = client(owner);
  const first = await api.get(orgId);
  expect(first.items).toMatchObject([{ id, agentId, channelId, status: "open", text: "Deadline today" }]);
  expect(first.stats.sent).toBe(1);
  expect(await client(member).get(orgId)).toMatchObject({ items: [], stats: { sent: 0 } });
  expect((await member(`${path}/actions`, { json: { id, action: "dismiss" } })).status).toBe(404);

  expect((await api.act(orgId, { id, action: "pause" })).items[0]?.status).toBe("paused");
  expect((await api.act(orgId, { id, action: "resume" })).items[0]?.status).toBe("open");
  const until = new Date(Date.now() + 3_600_000).toISOString();
  const snoozed = await api.act(orgId, { id, action: "snooze", until });
  expect(snoozed.items[0]).toMatchObject({ status: "snoozed", until });
  expect(snoozed.stats.snoozed).toBe(1);
  const accepted = await api.act(orgId, { id, action: "accept" });
  expect(accepted.items).toEqual([]);
  expect(accepted.stats.accepted).toBe(1);
  expect((await owner(`${path}/actions`, { json: { id, action: "dismiss" } })).status).toBe(404);
  expect(await api.get(orgId)).toEqual(accepted);

  const dismissed = await api.act(orgId, { id: await send(), action: "dismiss" });
  expect(dismissed.items).toEqual([]);
  expect(dismissed.stats.dismissed).toBe(1);
  const resolved = await api.act(orgId, { id: await send(), action: "resolve" });
  expect(resolved.items).toEqual([]);
  expect(resolved.stats).toMatchObject({ sent: 3, accepted: 1, dismissed: 1, snoozed: 1 });
});
