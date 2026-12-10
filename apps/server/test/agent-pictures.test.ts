import { afterEach, beforeEach, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

// An agent's face animated by state (docs/adr/doug-0167-animated-agent-pictures.md): the studio and a person's own
// file for a state, over HTTP.

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ reply: () => ({ chunks: ["ok"] }) });
});
afterEach(() => t.close());

/** A 1×1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const form = (bytes: Uint8Array, name = "p.png", type = "image/png") => {
  const f = new FormData();
  f.set("file", new File([bytes], name, { type }));
  return f;
};

test("a state's own picture: after a photo, made small, shown on the agent, refused to who can't edit it", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}/agents/${agentId}`;

  const studio = await owner(`${base}/pictures`);
  expect(studio.status).toBe(200);
  expect(await studio.json()).toMatchObject({ portraits: [], moods: {}, upload: { maxBytes: 20 * 1024 * 1024 } });

  // No photo yet: nothing to animate.
  expect((await owner(`${base}/pictures/moods/working`, { method: "PUT", body: form(PNG) })).status).toBe(400);
  expect((await owner(`${base}/photo`, { method: "PUT", body: form(PNG) })).status).toBe(200);

  const put = await owner(`${base}/pictures/moods/working`, { method: "PUT", body: form(PNG) });
  expect(put.status).toBe(200);
  const picture = (await put.json()) as { url: string; mood: string };
  expect(picture.mood).toBe("working");
  expect(picture.url).toMatch(/\/photo\/[0-9a-f]{16}\.webp$/);
  const served = await owner(picture.url);
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("image/webp");

  const listed = (await (await owner(`/api/app/organizations/${orgId}/agents`)).json()) as {
    agents: { id: string; photoMoods?: Record<string, string> | null }[];
  };
  expect(listed.agents.find((a) => a.id === agentId)?.photoMoods).toEqual({ working: picture.url });

  // Not a state, not a picture, or someone who can't edit its look.
  expect((await owner(`${base}/pictures/moods/dancing`, { method: "PUT", body: form(PNG) })).status).toBe(400);
  const svg = form(new TextEncoder().encode("<svg/>"), "x.png");
  expect((await owner(`${base}/pictures/moods/idle`, { method: "PUT", body: svg })).status).toBe(400);
  const ana = await joinByInvitation(t, owner, orgId, "ana@example.com");
  expect((await ana(`${base}/pictures/moods/idle`, { method: "PUT", body: form(PNG) })).status).toBe(403);

  // Back to the still photo.
  expect((await owner(`${base}/pictures/moods`, { method: "DELETE" })).status).toBe(204);
  expect((await owner(picture.url)).status).toBe(404);
});
