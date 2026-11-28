import { afterEach, beforeEach, expect, test } from "bun:test";
import { browser, createTestServer, listen, ORIGIN, seedOrg, signUp, type TestServer, upgradeStatus } from "./harness";

/**
 * The realtime socket opened with a one-use ticket instead of a cookie: the app in the browser extension's side panel,
 * where Chrome sends no cookie with the handshake (docs/adr/doug-0078-browser-extension.md).
 */

let t: TestServer;
let server: ReturnType<typeof listen>;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  server = listen(t);
});
afterEach(async () => {
  await Promise.race([server.stop(true), Bun.sleep(500)]);
  await t.close();
});

const opens = (url: string) =>
  new Promise<string>((resolve) => {
    const ws = new WebSocket(url, { headers: { origin: ORIGIN } } as unknown as string[]);
    ws.onopen = () => {
      resolve("open");
      ws.close();
    };
    ws.onerror = () => resolve("refused");
  });

test("a ticket opens the socket once, for its workspace, without a cookie", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const ask = async (id: string) => owner("/api/app/realtime/ticket", { json: { orgId: id } });

  const res = await ask(orgId);
  expect(res.status).toBe(200);
  const { ticket } = (await res.json()) as { ticket: string };
  const url = `ws://127.0.0.1:${server.port}/api/ws?orgId=${orgId}`;

  expect(await upgradeStatus(url, { origin: ORIGIN })).toBe(401);
  expect(await opens(`${url}&ticket=${ticket}`)).toBe("open");
  // Used once: the same ticket again is no one.
  expect(await upgradeStatus(`${url}&ticket=${ticket}`, { origin: ORIGIN })).toBe(401);

  // Another workspace's socket with this workspace's ticket: refused, and the ticket is spent.
  const other = (await (await ask(orgId)).json()) as { ticket: string };
  const elsewhere = `ws://127.0.0.1:${server.port}/api/ws?orgId=00000000-0000-4000-8000-000000000000`;
  expect(await upgradeStatus(`${elsewhere}&ticket=${other.ticket}`, { origin: ORIGIN })).toBe(401);
  expect(await upgradeStatus(`${url}&ticket=${other.ticket}`, { origin: ORIGIN })).toBe(401);

  // Our origin still: a ticket doesn't open the socket for another site.
  const third = (await (await ask(orgId)).json()) as { ticket: string };
  expect(await upgradeStatus(`${url}&ticket=${third.ticket}`, { origin: "https://evil.example" })).toBe(403);
});

test("only a member gets one, and only signed in", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const stranger = browser(t);
  await signUp(stranger, "zed@example.com");
  expect((await stranger("/api/app/realtime/ticket", { json: { orgId } })).status).toBe(403);
  expect((await browser(t)("/api/app/realtime/ticket", { json: { orgId } })).status).toBe(401);
});
