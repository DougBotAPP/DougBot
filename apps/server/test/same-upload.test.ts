import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  type Browser,
  browser,
  createTestServer,
  joinByInvitation,
  ORIGIN,
  seedOrg,
  signUp,
  type TestServer,
} from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer();
});
afterEach(() => t.close());

const PHOTO = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 0xff, 0xd9]);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function upload(b: Browser, path: string, fields: Record<string, string | File>) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return t.app.request(path, { method: "POST", headers: { cookie: b.cookie(), origin: ORIGIN }, body: form });
}

test("an upload this conversation already has is found by its bytes, renamed or not, and only there", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  const api = (path: string, init?: Parameters<typeof owner>[1]) => owner(`${base}${path}`, init);
  const same = (b: Browser, channel: string, body: unknown) =>
    b(`${base}/channels/${channel}/files/same`, { json: body });

  const saved = await upload(owner, `${base}/artifacts/files`, {
    file: new File([PHOTO], "praia.jpg", { type: "image/jpeg" }),
    channelId,
  });
  expect(saved.status).toBe(201);
  const file = (await saved.json()) as { id: string; version: number; title: string };

  // The same bytes under another name: the file that is there.
  const found = await same(owner, channelId, { sha256: sha(PHOTO), size: PHOTO.byteLength });
  expect(found.status).toBe(200);
  expect(await found.json()).toEqual({ file: { id: file.id, version: file.version, title: file.title } });
  // Upper-case hex reads the same.
  const upper = await same(owner, channelId, { sha256: sha(PHOTO).toUpperCase(), size: PHOTO.byteLength });
  expect(((await upper.json()) as { file: { id: string } | null }).file?.id).toBe(file.id);

  // Other bytes, or the same hash with another size: nothing.
  const other = new Uint8Array([...PHOTO, 9]);
  expect(await (await same(owner, channelId, { sha256: sha(other), size: other.byteLength })).json()).toEqual({
    file: null,
  });
  expect(await (await same(owner, channelId, { sha256: sha(PHOTO), size: PHOTO.byteLength + 1 })).json()).toEqual({
    file: null,
  });

  // Another conversation never reuses this one's file: who sees it there is not who sees it here.
  const room = (await (await api("/channels", { json: { name: "squad", visibility: "private" } })).json()) as {
    id: string;
  };
  expect(await (await same(owner, room.id, { sha256: sha(PHOTO), size: PHOTO.byteLength })).json()).toEqual({
    file: null,
  });

  // Someone who doesn't read that private room can't ask about it at all.
  const ana = await joinByInvitation(t, owner, orgId, "ana@example.com");
  const refused = await same(ana, room.id, { sha256: sha(PHOTO), size: PHOTO.byteLength });
  expect([403, 404]).toContain(refused.status);

  // A file in the trash is no match.
  expect((await api(`/artifacts/${file.id}`, { method: "DELETE" })).status).toBeLessThan(300);
  expect(await (await same(owner, channelId, { sha256: sha(PHOTO), size: PHOTO.byteLength })).json()).toEqual({
    file: null,
  });

  // A hash that isn't one is refused.
  expect((await same(owner, channelId, { sha256: "abc", size: 3 })).status).toBe(400);
});
