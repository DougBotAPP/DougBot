import { afterEach, expect, test } from "bun:test";
import { createFakeApprovalPortal } from "@dougbot/adapters";
import { browser, createTestServer, portalIn, seedOrg, signUp, type TestServer } from "./harness";

// Gestão de projetos turned off for a workspace (docs/adr/doug-0228-project-management-switch.md), as the apps, the
// client's link and an outside portal meet it: the server refuses each of them, whatever a screen hides.

let t: TestServer;
afterEach(async () => {
  const current = t;
  t = undefined as unknown as TestServer;
  await current?.close();
});

const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

async function start(env: Record<string, string> = {}) {
  t = await createTestServer({ approvalPortalEmbedded: true, env: { ALLOW_SIGNUP: "true", ...env } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const me = async () =>
    ((await (await owner("/api/app/me")).json()) as { organizations: Record<string, unknown>[] }).organizations[0];
  return { owner, orgId, api, me };
}

test("off, every route of the board and the client's own link are closed; on, they are as they were", async () => {
  const { api, me } = await start();
  expect(await me()).toMatchObject({ projectManagement: true, portal: true, portalEmbedded: true });
  const { client } = (await (
    await api("/portal-clients/padaria-aurora", { method: "PUT", json: { name: "Padaria Aurora" } })
  ).json()) as { client: { link: string } };
  const link = `/p/api/${client.link.split("/").at(-1)}`;
  const portal = await portalIn(t);
  const upload = await portal.upload("reel.mp4", new Uint8Array([1, 2, 3]));
  const job = await portal.send({ client: "padaria-aurora", type: "reel", files: [upload], title: "Reel" });
  const post = () =>
    t.app.request(link).then(async (r) => ((await r.json()) as { posts: Record<string, unknown>[] }).posts[0]);
  const before = await post();
  const fileId = (before as { versions: { media: { id: string }[] }[] }).versions[0]?.media[0]?.id;
  expect((await t.app.request(`${link}/files/${fileId}`)).status).toBe(200);

  const off = await api("/settings", { method: "PATCH", json: { projectManagement: false } });
  expect(off.status).toBe(200);
  expect(await off.json()).toMatchObject({ projectManagement: false });
  expect(await me()).toMatchObject({ projectManagement: false, portal: false, portalEmbedded: false });
  for (const path of ["/portal", "/portal/clients/padaria-aurora", "/portal-clients", "/portal-notices"]) {
    const res = await api(path);
    expect([path, res.status]).toEqual([path, 404]);
    expect(await code(res)).toBe("portal.off");
  }

  // The client reads that the page isn't available now, never that a workspace turned something off.
  const page = await t.app.request(link);
  expect(page.status).toBe(404);
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect((await page.json()) as unknown).toMatchObject({
    error: { code: "portal.paused", message: "This page isn't available right now" },
  });
  const json = (body: unknown) => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const words = new FormData();
  words.set("version", "1");
  words.set("text", "Trocar a capa");
  words.set("files", new File([new Uint8Array([1])], "print.png", { type: "image/png" }));
  const tries: [string, RequestInit | undefined][] = [
    ["/decide", json({ postId: job.item, decision: "approve" })],
    [`/posts/${job.item}/approve`, json({ version: 1 })],
    [`/posts/${job.item}/open`, json({})],
    [`/posts/${job.item}/send`, json({})],
    [`/posts/${job.item}/marks`, { method: "POST", body: words }],
    [`/posts/${job.item}/request`, { method: "POST", body: words }],
    ["/notices/read", json({ all: true })],
    [`/files/${fileId}`, undefined],
    [`/posts/${job.item}/download`, undefined],
  ];
  for (const [path, init] of tries) {
    const res = await t.app.request(`${link}${path}`, init);
    expect([path, res.status]).toEqual([path, 404]);
    expect([path, await code(res)]).toEqual([path, "portal.paused"]);
  }

  await api("/settings", { method: "PATCH", json: { projectManagement: true } });
  expect(await me()).toMatchObject({ projectManagement: true, portal: true, portalEmbedded: true });
  expect((await api("/portal/clients/padaria-aurora")).status).toBe(200);
  expect(await post()).toEqual(before as never);
  expect((await t.app.request(`${link}/decide`, json({ postId: job.item, decision: "approve" }))).status).toBe(200);
});

test("the server's default is for new workspaces alone, and an administrator turns it on there", async () => {
  const { api, me } = await start({ DOUG_PROJECT_MANAGEMENT: "off" });
  expect(await me()).toMatchObject({ projectManagement: false, portal: false });
  expect((await api("/settings", { method: "PATCH", json: { projectManagement: true } })).status).toBe(200);
  expect(await me()).toMatchObject({ projectManagement: true, portal: true });
});

test("the bridge's workspace turned it off: its portal says nothing on WhatsApp, and no other workspace gets it", async () => {
  t = await createTestServer({
    approvalPortalEmbedded: true,
    approvalPortalBridge: createFakeApprovalPortal(),
    env: {
      ALLOW_SIGNUP: "true",
      APPROVAL_PORTAL_URL: "https://portal.example",
      APPROVAL_PORTAL_TOKEN: "bridge-token-for-these-tests",
      PORTAL_WHATSAPP_TOKEN: "notice-token-for-these-tests-0123456789",
      PORTAL_WHATSAPP_FROM: "5511999990000",
      PORTAL_WHATSAPP_TO: "5511999990001",
    },
  });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const notice = () =>
    t.app.request("/api/webhooks/approval-portal/whatsapp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer notice-token-for-these-tests-0123456789",
      },
      body: JSON.stringify({ to: "5511999990001", text: "Chegou um post" }),
    });
  // On, it goes as far as finding the number, which isn't connected here.
  expect((await notice()).status).not.toBe(409);
  const settings = (on: boolean) =>
    owner(`/api/app/organizations/${orgId}/settings`, { method: "PATCH", json: { projectManagement: on } });
  await settings(false);
  const held = await notice();
  expect(held.status).toBe(409);
  expect(await held.json()).toMatchObject({ code: "portal.off" });
  expect((await owner(`/api/app/organizations/${orgId}/portal`)).status).toBe(404);
  await settings(true);
  expect((await owner(`/api/app/organizations/${orgId}/portal`)).status).toBe(200);
});
