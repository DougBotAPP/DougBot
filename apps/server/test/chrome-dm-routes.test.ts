import { afterEach, beforeEach, expect, test } from "bun:test";
import { channelTopic } from "@dougbot/adapters";
import { DOUGBOT_STORE_EXTENSION_ID } from "@dougbot/config";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

/** The extension's own conversation with an agent through the routes (doug-0078 addendum 2026-12-18). */

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ reply: () => ({ chunks: ["Feito."] }) });
});
afterEach(() => t.close());

test("`surface: chrome` opens and lists the extension's conversation; without it the apps never see it", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  type Opened = { channelId: string };
  const app = (await (await api("/dms", { json: { agentId } })).json()) as Opened;
  const chrome = (await (await api("/dms", { json: { agentId, surface: "chrome" } })).json()) as Opened;
  expect(chrome.channelId).not.toBe(app.channelId);

  const listed = async (query: string) =>
    ((await (await api(`/dms${query}`)).json()) as { dms: { channelId: string }[] }).dms.map((d) => d.channelId);
  expect(await listed("")).toContain(app.channelId);
  expect(await listed("")).not.toContain(chrome.channelId);
  expect(await listed("?surface=chrome")).toContain(chrome.channelId);
  expect(await listed("?surface=chrome")).not.toContain(app.channelId);
  expect((await api("/dms?surface=edge")).status).toBe(400);
});

test("the desktop opens the web's DM, older panels their own, and tabs have stable addresses", async () => {
  const owner = browser(t);
  await signUp(owner, "tabs@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const path = `/api/app/organizations/${orgId}/dms`;
  const open = async (surface?: string, tabId?: string, origin?: string) => {
    const res = await owner(path, { json: { agentId, surface, tabId }, origin });
    expect(res.status).toBe(200);
    return ((await res.json()) as { channelId: string }).channelId;
  };
  const web = await open();
  // An app installed while the desktop had conversations of its own still says so.
  expect(await open("desktop")).toBe(web);
  const panel = await open(undefined, undefined, `chrome-extension://${DOUGBOT_STORE_EXTENSION_ID}`);
  expect(await open("chrome")).toBe(panel);
  const key = crypto.randomUUID();
  const tab = await open("desktop", key);
  expect(await open("desktop", key)).toBe(tab);
  expect(new Set([web, panel, tab]).size).toBe(3);
  const tabs = async (query: string) => {
    const res = await owner(`${path}/${agentId}/tabs${query}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { tabs: { id: string }[] }).tabs.map((x) => x.id);
  };
  expect((await tabs("")).sort()).toEqual([web, tab].sort());
  expect((await tabs("?surface=desktop")).sort()).toEqual([web, tab].sort());
  for (const [surface, id] of [
    ["desktop", web],
    ["chrome", panel],
  ] as const) {
    const res = await owner(`/api/app/organizations/${orgId}/boot?parts=dms&surface=${surface}`);
    const boot = (await res.json()) as { parts: { dms: { body: { dms: { channelId: string }[] } } } };
    expect(boot.parts.dms.body.dms.map((dm) => dm.channelId)).toEqual([id]);
  }
  const renamed = await owner(`/api/app/organizations/${orgId}/channels/${tab}/sessions/first/title`, {
    method: "PUT",
    json: { title: "Second task" },
  });
  expect(renamed.status).toBe(200);
  const directory = await owner(`${path}/${agentId}/tabs?surface=desktop`);
  expect(
    ((await directory.json()) as { tabs: { id: string; name: string | null }[] }).tabs.find((entry) => entry.id === tab)
      ?.name,
  ).toBe("Second task");
  // One row per agent, its tabs under it: how the phone knows of a conversation opened on a computer.
  const list = (await (await owner(path)).json()) as {
    dms: { channelId: string; tabs?: { channelId: string; unread: number; lastMessage: unknown }[] }[];
  };
  expect(list.dms.map((d) => d.channelId)).toEqual([web]);
  expect(list.dms[0]?.tabs).toMatchObject([{ channelId: tab, unread: 0, lastMessage: null }]);
  const panelList = (await (await owner(`${path}?surface=chrome`)).json()) as { dms: { tabs?: unknown }[] };
  expect(panelList.dms[0]?.tabs).toBeUndefined();
});

test("starting a panel thread leaves the conversations open in the apps intact, and vice versa", async () => {
  const owner = browser(t);
  await signUp(owner, "parallel@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const panelOrigin = `chrome-extension://${DOUGBOT_STORE_EXTENSION_ID}`;
  async function request(path: string, json?: unknown, origin?: string) {
    const res = await owner(`/api/app/organizations/${orgId}${path}`, { json, origin });
    expect(res.ok).toBe(true);
    return res.json();
  }
  async function open(surface?: "chrome", tabId?: string) {
    const result = await request("/dms", { agentId, surface, tabId }, surface === "chrome" ? panelOrigin : undefined);
    return (result as { channelId: string }).channelId;
  }
  const web = await open();
  const mac = await open(undefined, crypto.randomUUID());
  const panel = await open("chrome");
  const post = async (channel: string, body: string, extra: Record<string, unknown> = {}) => {
    const result = await request(
      `/channels/${channel}/messages`,
      { body, clientId: crypto.randomUUID(), ...extra },
      channel === panel ? panelOrigin : undefined,
    );
    return (result as { id: string }).id;
  };
  const state = async (channel: string) => {
    const { messages } = (await request(`/channels/${channel}/messages`)) as {
      messages: { id: string; body: string }[];
    };
    const { sessions } = (await request(`/channels/${channel}/sessions`)) as {
      sessions: { id: string; current: boolean }[];
    };
    return {
      messages: messages.map(({ id, body }) => ({ id, body })),
      sessions: sessions.map(({ id, current }) => ({ id, current })),
    };
  };
  const panelRoots = async () => {
    const { sessions } = (await request("/panel-sessions", undefined, panelOrigin)) as { sessions: { id: string }[] };
    return sessions.map((s) => s.id).sort();
  };
  const startPanel = (body: string) =>
    post(panel, body, { fromBrowser: true, tabLink: crypto.randomUUID(), panelSession: true });
  await request(`/channels/${web}/sessions`, {});
  await post(web, "Revise o rascunho do e-mail");
  await post(mac, "Organize a agenda");
  const previous = await startPanel("Leia esta página");
  await t.drain();
  const beforeWeb = await state(web);
  const beforeMac = await state(mac);
  expect(beforeWeb.sessions.some((s) => s.current)).toBe(true);
  expect(await panelRoots()).toEqual([previous]);
  const events = new Map<string, string[]>();
  for (const id of [web, mac, panel]) {
    const heard: string[] = [];
    events.set(id, heard);
    t.adapters.pubsub.subscribe(channelTopic(id), (event) => heard.push((event as { type: string }).type));
  }
  const next = await startPanel("pode");
  await t.drain();
  expect(await panelRoots()).toEqual([previous, next].sort());
  expect((await state(panel)).messages).toContainEqual({ id: next, body: "pode" });
  expect(events.get(panel)).toContain("message.created");
  for (const id of [web, mac]) {
    expect(events.get(id)).not.toContain("conversation.session");
    expect(events.get(id)).not.toContain("message.created");
  }
  expect(await state(web)).toEqual(beforeWeb);
  expect(await state(mac)).toEqual(beforeMac);
  const beforePanel = await state(panel);
  const newWeb = await open(undefined, crypto.randomUUID());
  await post(newWeb, "Outra tarefa na web");
  await t.drain();
  expect(await state(mac)).toEqual(beforeMac);
  const newMac = await open(undefined, crypto.randomUUID());
  await post(newMac, "Outra tarefa no Mac");
  await t.drain();
  expect(await state(web)).toEqual(beforeWeb);
  expect(await state(panel)).toEqual(beforePanel);
  expect(await panelRoots()).toEqual([previous, next].sort());
  expect(events.get(panel)).not.toContain("conversation.session");
});
