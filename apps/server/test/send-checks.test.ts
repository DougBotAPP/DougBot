import { afterEach, beforeEach, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

/**
 * The checks a draft gets before it leaves: links as the recipients open them, and a deadline against the writer's own
 * commitments. No outside address is reached here: only this server's own files and plain http, which is never asked.
 */

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer();
});
afterEach(() => t.close());

test("a draft's links: checked for whoever reads the conversation, never by someone who doesn't", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;

  const res = await owner(`${base}/channels/${channelId}/links/check`, {
    json: { urls: ["http://plain.example/x"] },
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ links: [{ url: "http://plain.example/x", verdict: "unchecked" }] });

  const tooMany = await owner(`${base}/channels/${channelId}/links/check`, {
    json: { urls: Array.from({ length: 6 }, (_, i) => `https://s${i}.example/`) },
  });
  expect(tooMany.status).toBe(400);

  // Someone who doesn't read a private room can't ask about it at all.
  const room = (await (
    await owner(`${base}/channels`, { json: { name: "cliente", visibility: "private" } })
  ).json()) as {
    id: string;
  };
  const ana = await joinByInvitation(t, owner, orgId, "ana@example.com");
  const refused = await ana(`${base}/channels/${room.id}/links/check`, { json: { urls: ["http://a.example"] } });
  expect([403, 404]).toContain(refused.status);
});

test("a promise against my own day: a free day is no conflict, a bad day is refused", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  const res = await owner(`${base}/promise-check`, {
    json: { day: "2026-12-18", time: "15:00", timezone: "America/Sao_Paulo" },
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ conflict: null, alternative: null });
  expect((await owner(`${base}/promise-check`, { json: { day: "sexta", timezone: "UTC" } })).status).toBe(400);
  expect((await owner(`${base}/promise-check`, { json: { day: "2026-12-18", timezone: "Mars/Olympus" } })).status).toBe(
    400,
  );
});
