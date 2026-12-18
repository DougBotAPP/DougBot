import { afterEach, beforeEach, expect, test } from "bun:test";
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
