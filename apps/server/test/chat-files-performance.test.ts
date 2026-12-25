import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { countQueries } from "@dougbot/db";
import { enableCaches, forgetPictures, setOrgLimits, verifyAuditChain } from "@dougbot/engine";
import { browser, createTestServer, joinByInvitation, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  enableCaches(true);
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  forgetPictures();
});
afterEach(async () => {
  enableCaches(false);
  forgetPictures();
  await t.close();
});

/** Deterministic synthetic 1600×1200 photo JPEG (~250 KB). */
async function samplePhotoJpeg() {
  const w = 1600;
  const h = 1200;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let seed = 424242;
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const p = row + 1 + x * 3;
      raw[p] = ((x * 255) / w) ^ ((seed >>> 26) & 31);
      raw[p + 1] = ((y * 255) / h) ^ ((seed >>> 20) & 31);
      raw[p + 2] = (((x + y) * 127) / (w + h)) ^ ((seed >>> 14) & 31);
    }
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i] ?? 0;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const tag = Buffer.from(type);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
    return Buffer.concat([len, tag, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return new Bun.Image(png, { maxPixels: 50_000_000 }).jpeg({ quality: 92 }).bytes();
}

describe("chat files performance & correctness", () => {
  test("photo preview: fast JPEG re-encode, persistent sidecar, ETag 304, and 0 SQL queries when warm", async () => {
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const base = `/api/app/organizations/${orgId}`;
    const photo = await samplePhotoJpeg();

    const form = new FormData();
    form.set("file", new File([photo], "camera.jpg", { type: "image/jpeg" }));
    form.set("channelId", channelId);
    const created = await t.app.request(`${base}/artifacts/files`, {
      method: "POST",
      headers: { cookie: owner.cookie(), origin: ORIGIN },
      body: form,
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    // First tile preview: resized JPEG, lighter than original, with ETag.
    const tile = await owner(`${base}/artifacts/${id}/picture?size=tile&version=1`);
    expect(tile.status).toBe(200);
    expect(tile.headers.get("content-type")).toBe("image/jpeg");
    const etag = tile.headers.get("etag");
    expect(etag).toBe(`"${id}-v1-tile"`);
    const tileBytes = new Uint8Array(await tile.arrayBuffer());
    expect(tileBytes.length).toBeLessThan(photo.length);
    expect(await new Bun.Image(tileBytes).metadata()).toMatchObject({ width: 640, height: 480, format: "jpeg" });

    // Conditional request with matching ETag returns 304 Not Modified without sending bytes.
    const notMod = await t.app.request(`${base}/artifacts/${id}/picture?size=tile&version=1`, {
      headers: { cookie: owner.cookie(), origin: ORIGIN, "if-none-match": etag ?? "" },
    });
    expect(notMod.status).toBe(304);

    // Warm RAM hit runs 0 SQL queries (membership, channel, artifact & version are all cached).
    const warm = await countQueries(async () => {
      const res = await owner(`${base}/artifacts/${id}/picture?size=tile&version=1`);
      expect(res.status).toBe(200);
      return new Uint8Array(await res.arrayBuffer());
    });
    expect(warm.queries).toBe(0);
    expect(warm.result).toEqual(tileBytes);

    // Wait briefly for fire-and-forget sidecar write, then clear RAM cache and verify sidecar serves identical bytes.
    await Bun.sleep(25);
    forgetPictures();
    const fromSidecar = await countQueries(async () => {
      const res = await owner(`${base}/artifacts/${id}/picture?size=tile&version=1`);
      expect(res.status).toBe(200);
      return new Uint8Array(await res.arrayBuffer());
    });
    expect(fromSidecar.queries).toBe(0);
    expect(fromSidecar.result).toEqual(tileBytes);
  });

  test("batch upload of 4 files + attach to message: bounded queries, valid audit chain, and limits enforced", async () => {
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const base = `/api/app/organizations/${orgId}`;

    // Prime membership & channel caches with a read.
    await owner(`${base}/channels`);

    const photo = await samplePhotoJpeg();
    const form = new FormData();
    form.append("file", new File([new Uint8Array(16 * 1024).fill(65)], "spec.pdf", { type: "application/pdf" }));
    form.append("file", new File(["hello chat notes"], "notes.txt", { type: "text/plain" }));
    form.append("file", new File([photo], "shot.jpg", { type: "image/jpeg" }));
    form.append("file", new File(['{"ok":true}'], "data.json", { type: "application/json" }));
    form.set("channelId", channelId);

    const uploaded = await countQueries(async () => {
      const res = await t.app.request(`${base}/artifacts/files/batch`, {
        method: "POST",
        headers: { cookie: owner.cookie(), origin: ORIGIN },
        body: form,
      });
      expect(res.status).toBe(201);
      return (await res.json()) as {
        artifacts: {
          id: string;
          title: string;
          canDelete: boolean;
          content: { kind: string; text?: string; width?: number; height?: number };
        }[];
      };
    });

    // All 4 files are stored in 1 CTE and 1 multi-row audit insert, beside the cold channel, storage and limit reads. The
    // audit chain's lock and its head are two reads on purpose: in one statement the head comes from a snapshot older
    // than the lock, and two uploads at once would chain to the same row (docs/adr/doug-0152-auditable-ai-governance.md).
    expect(uploaded.queries).toBeLessThanOrEqual(7);
    expect(uploaded.result.artifacts).toHaveLength(4);
    expect(uploaded.result.artifacts.map((a) => a.title)).toEqual(["spec.pdf", "notes.txt", "shot.jpg", "data.json"]);
    expect(uploaded.result.artifacts.every((a) => a.canDelete)).toBe(true);
    expect(uploaded.result.artifacts[1]?.content.text).toBe("hello chat notes");
    expect(uploaded.result.artifacts[2]?.content.width).toBe(1600);
    expect(uploaded.result.artifacts[2]?.content.height).toBe(1200);

    // Repeat batch upload with warm storageConfig & orgLimits caches: 4 SQL queries (1 CTE, then the audit chain's lock, its head and 1 audit batch).
    const form2 = new FormData();
    for (let i = 0; i < 4; i++) form2.append("file", new File([`file-${i}`], `f-${i}.txt`, { type: "text/plain" }));
    form2.set("channelId", channelId);
    const second = await countQueries(async () => {
      const res = await t.app.request(`${base}/artifacts/files/batch`, {
        method: "POST",
        headers: { cookie: owner.cookie(), origin: ORIGIN },
        body: form2,
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { artifacts: { id: string }[] };
    });
    expect(second.queries).toBe(4);

    // Attaching all 4 freshly uploaded files to a chat message hits artifact/version caches (0 attachment SQL queries).
    const posted = await countQueries(async () => {
      const res = await owner(`${base}/channels/${channelId}/messages`, {
        method: "POST",
        json: { body: "4 files attached", attachments: second.result.artifacts.map((a) => a.id) },
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { meta: { artifacts?: { id: string }[] } };
    });
    expect(posted.result.meta.artifacts).toHaveLength(4);
    expect(posted.queries).toBeLessThanOrEqual(2);

    // Audit hash chain remains unbroken across all batch inserts.
    const chain = await verifyAuditChain(t.db, orgId);
    expect(chain.ok).toBe(true);

    // Rejects > 10 files.
    const tooMany = new FormData();
    for (let i = 0; i < 11; i++) tooMany.append("file", new File(["x"], `x-${i}.txt`, { type: "text/plain" }));
    const resTooMany = await t.app.request(`${base}/artifacts/files/batch`, {
      method: "POST",
      headers: { cookie: owner.cookie(), origin: ORIGIN },
      body: tooMany,
    });
    expect(resTooMany.status).toBe(400);

    // Enforces org storage limits on batch total bytes.
    await setOrgLimits(t.db, orgId, {
      members: null,
      membersMax: null,
      payerUserId: null,
      storageBytes: 10,
      uploadBytesPerDay: null,
      platformUsdPerMonth: null,
    });
    const overLimit = new FormData();
    overLimit.append("file", new File([new Uint8Array(100)], "a.bin"));
    overLimit.append("file", new File([new Uint8Array(100)], "b.bin"));
    const resOver = await t.app.request(`${base}/artifacts/files/batch`, {
      method: "POST",
      headers: { cookie: owner.cookie(), origin: ORIGIN },
      body: overLimit,
    });
    expect(resOver.status).toBe(409);
  });

  test("list chat files: 1 SQL query cold, 0 SQL queries warm, immediate invalidation, and private-channel isolation", async () => {
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const base = `/api/app/organizations/${orgId}`;

    // Upload 4 files to the public channel.
    const batch = new FormData();
    for (let i = 0; i < 4; i++) batch.append("file", new File([`content-${i}`], `c-${i}.txt`, { type: "text/plain" }));
    batch.set("channelId", channelId);
    expect(
      (
        await t.app.request(`${base}/artifacts/files/batch`, {
          method: "POST",
          headers: { cookie: owner.cookie(), origin: ORIGIN },
          body: batch,
        })
      ).status,
    ).toBe(201);

    // First list (read-cache MISS): 1 SQL query total (skips org-wide channel scan, teamWorkScope, fileConversationSummaries, countArtifacts).
    const cold = await countQueries(async () => {
      const res = await owner(`${base}/artifacts?channelId=${channelId}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-cache")).toBe("MISS");
      return (await res.json()) as { artifacts: { id: string }[]; counts: Record<string, number> };
    });
    expect(cold.queries).toBe(1);
    expect(cold.result.artifacts).toHaveLength(4);
    expect(cold.result.counts).toEqual({ file: 4 });

    // Second list (read-cache HIT): 0 SQL queries.
    const warm = await countQueries(async () => {
      const res = await owner(`${base}/artifacts?channelId=${channelId}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-cache")).toBe("HIT");
      return (await res.json()) as { artifacts: { id: string }[]; counts: Record<string, number> };
    });
    expect(warm.queries).toBe(0);
    expect(warm.result.artifacts).toHaveLength(4);

    // Uploading another file invalidates the read cache immediately.
    const one = new FormData();
    one.set("file", new File(["fifth"], "c-5.txt", { type: "text/plain" }));
    one.set("channelId", channelId);
    expect(
      (
        await t.app.request(`${base}/artifacts/files`, {
          method: "POST",
          headers: { cookie: owner.cookie(), origin: ORIGIN },
          body: one,
        })
      ).status,
    ).toBe(201);
    const afterUpload = await owner(`${base}/artifacts?channelId=${channelId}`);
    expect(afterUpload.headers.get("x-cache")).toBe("MISS");
    const afterJson = (await afterUpload.json()) as { artifacts: { id: string }[]; counts: Record<string, number> };
    expect(afterJson.artifacts).toHaveLength(5);
    expect(afterJson.counts).toEqual({ file: 5 });

    // Private channel isolation: a non-member sees 0 files unless one is explicitly shared with them.
    const privRes = await owner(`${base}/channels`, {
      method: "POST",
      json: { name: "secret-room", visibility: "private" },
    });
    const privChannelId = ((await privRes.json()) as { id: string }).id;
    const secretForm = new FormData();
    secretForm.set("file", new File(["top secret"], "secret.txt", { type: "text/plain" }));
    secretForm.set("channelId", privChannelId);
    const secretArtifact = (await (
      await t.app.request(`${base}/artifacts/files`, {
        method: "POST",
        headers: { cookie: owner.cookie(), origin: ORIGIN },
        body: secretForm,
      })
    ).json()) as { id: string };

    const member = await joinByInvitation(t, owner, orgId, "member@example.com");

    const hidden = (await (await member(`${base}/artifacts?channelId=${privChannelId}`)).json()) as {
      artifacts: { id: string }[];
    };
    expect(hidden.artifacts).toHaveLength(0);

    // Share that one file with everyone -> member now sees it with `outside: true`.
    expect(
      (
        await owner(`${base}/artifacts/${secretArtifact.id}/sharing`, {
          method: "PUT",
          json: { mode: "everyone" },
        })
      ).status,
    ).toBe(200);
    const shared = (await (await member(`${base}/artifacts?channelId=${privChannelId}`)).json()) as {
      artifacts: { id: string; audience: { kind: string; outside?: boolean } }[];
    };
    expect(shared.artifacts).toHaveLength(1);
    expect(shared.artifacts[0]?.id).toBe(secretArtifact.id);
    expect(shared.artifacts[0]?.audience.outside).toBe(true);
  });
});
