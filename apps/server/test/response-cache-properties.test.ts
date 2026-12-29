import { expect, test } from "bun:test";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { enableCaches } from "@dougbot/engine";
import { Hono } from "hono";
import { requestId } from "hono/request-id";
import { type Auth, invalidateAuthSessionCache, sessionUser } from "../src/auth";
import { compressJson } from "../src/http/compress";
import { createReadCache, pickEncoding } from "../src/http/read-cache";
import { pickEncoding as negotiate } from "../src/http/static-assets";
import { browser, createTestServer, seedOrg, signUp } from "./harness";

test("7c4e4ea33c: cache negotiation matches fresh JSON for every pair of weights, alias and wildcard", () => {
  const tokens = [
    "",
    "br",
    "zstd2",
    ...["*", "GZIP", "x-gzip", "zstd"].flatMap((name) =>
      ["", ";q=0", ";Q=0", ";q=0.25", ";q=1", ";q=2", ";q=bad"].map((weight) => name + weight),
    ),
  ];
  for (const a of tokens)
    for (const b of tokens) {
      const header = [a, b].join(", ");
      expect(pickEncoding(header), header).toBe(negotiate(header, ["zstd", "gzip"]) ?? "identity");
    }
});

function fixture(enabled = true) {
  const app = new Hono();
  const cache = createReadCache({ auth: {} as Auth, enabled: () => enabled });
  app.use("*", requestId(), compressJson, cache.middleware);
  return { app, cache };
}

test("fresh, joined and cached reads preserve each request ID, validator and decoded bytes across compression thresholds", async () => {
  for (const size of [1023, 1024, 262144, 262145]) {
    const body = JSON.stringify("a".repeat(size - 2));
    for (const enabled of [false, true]) {
      const { app, cache } = fixture(enabled);
      app.get("*", (c) =>
        c.body(body, 200, { "content-type": "application/json", etag: '"v"', vary: "Accept-Language" }),
      );
      const read = async (encoding: string, id: string) => {
        const res = await app.request("/api/app/legal", {
          headers: { "accept-encoding": encoding, "x-request-id": id },
        });
        expect(res.headers.get("x-request-id")).toBe(id);
        const coding = size < 1024 ? null : negotiate(encoding, ["zstd", "gzip"]);
        expect(res.headers.get("content-encoding")).toBe(coding);
        expect(res.headers.get("etag")).toBe(coding ? 'W/"v"' : '"v"');
        expect(res.headers.get("vary")).toBe("Accept-Language, Accept-Encoding");
        const bytes = Buffer.from(await res.arrayBuffer());
        if (res.headers.has("content-length")) expect(Number(res.headers.get("content-length"))).toBe(bytes.length);
        const decoded = coding === "gzip" ? gunzipSync(bytes) : coding === "zstd" ? zstdDecompressSync(bytes) : bytes;
        expect(decoded.toString() === body).toBe(true);
      };
      for (let round = 0; round < 2; round++)
        await Promise.all(
          ["gzip", "zstd", "identity", "gzip, zstd;q=0.2", "zstd"].map((e, i) => read(e, `id-${round}-${i}`)),
        );
      if (enabled) expect(cache.stats()).toMatchObject({ misses: 1, coalesced: 4, hits: 5 });
    }
  }
});

test("unkeyed variation, no-transform and oversized bodies never populate the cache", async () => {
  const cases: Record<string, string>[] = [
    { vary: "*" },
    { vary: "Accept-Language, X-Mode" },
    { "cache-control": "private, NO-TRANSFORM" },
    {},
  ];
  for (const headers of cases) {
    const { app, cache } = fixture();
    const length = Object.keys(headers).length ? 1024 : 2097152;
    app.get("*", (c) => c.json({ mode: c.req.header("x-mode"), data: "x".repeat(length) }, 200, headers));
    for (const mode of ["first", "second"]) {
      const res = await app.request("/api/app/legal", { headers: { "accept-encoding": "gzip", "x-mode": mode } });
      if ("cache-control" in headers) expect(res.headers.has("content-encoding")).toBe(false);
      const bytes = Buffer.from(await res.arrayBuffer());
      expect(JSON.parse((res.headers.has("content-encoding") ? gunzipSync(bytes) : bytes).toString()).mode).toBe(mode);
      expect(cache.stats().entries).toBe(0);
    }
  }
});

test("a request after invalidation never joins a session read started before it, in either completion order", async () => {
  enableCaches();
  try {
    for (const user of ["a", undefined])
      for (const first of [true, false])
        for (const oldOK of [true, false])
          for (const newOK of [true, false]) {
            const old = Promise.withResolvers<unknown>();
            const current = Promise.withResolvers<unknown>();
            const result = (name: string) => ({
              session: { expiresAt: new Date(Date.now() + 60000) },
              user: { id: "a", name },
            });
            let calls = 0;
            const auth = {
              api: { getSession: async () => [old.promise, current.promise, result("retry")][calls++] },
            } as unknown as Auth;
            const read = () =>
              sessionUser(auth, new Headers({ cookie: "app.session_token=value" })).then(
                (u) => u?.name,
                () => "error",
              );
            const before = read();
            invalidateAuthSessionCache(auth, user);
            const after = [read(), read()];
            expect(calls).toBe(2);
            async function finishOld() {
              if (oldOK) old.resolve(result("old"));
              else old.reject(Error("old lookup failed"));
              expect(await before).toBe(oldOK ? "old" : "error");
            }
            if (first) {
              await finishOld();
              after.push(read());
              expect(calls).toBe(2);
            }
            if (newOK) current.resolve(result("new"));
            else current.reject(Error("replacement lookup failed"));
            for (const pending of after) expect(await pending).toBe(newOK ? "new" : "error");
            if (!first) await finishOld();
            for (let i = 0; i < 2; i++) expect(await read()).toBe(newOK ? "new" : "retry");
            expect(calls).toBe(newOK ? 2 : 3);
          }
  } finally {
    enableCaches(false);
  }
});

test("352b838996: a second signed-in device sees every name and avatar change through a warm /me cache", async () => {
  const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  enableCaches();
  try {
    const owner = browser(t),
      phone = browser(t);
    const email = "profile@example.com";
    await signUp(owner, email);
    const workspaces = [await seedOrg(owner), await seedOrg(owner)];
    expect(
      (await phone("/api/auth/sign-in/email", { json: { email, password: "correct horse battery" } })).status,
    ).toBe(200);
    let name = "profile",
      image: string | null = null;
    async function check() {
      for (const state of ["MISS", "HIT"]) {
        const res = await phone("/api/app/me");
        expect(res.headers.get("x-cache")).toBe(state);
        expect(await res.json()).toMatchObject({ user: { name, image } });
      }
    }
    await check();
    for (const { orgId } of workspaces) {
      const path = `/api/app/organizations/${orgId}/me/avatar`;
      const put = await owner(path, {
        method: "PUT",
        json: {
          contentType: "image/jpeg",
          imageBase64: Buffer.from([255, 216, 255, 218, 0, 2, 1, 255, 217]).toString("base64"),
        },
      });
      expect(put.status).toBe(200);
      image = ((await put.json()) as { avatarUrl: string }).avatarUrl;
      await check();
      name = name === "profile" ? "Zoë 李" : "profile";
      expect((await owner("/api/auth/update-user", { json: { name } })).status).toBe(200);
      await check();
      expect((await owner(path, { method: "DELETE" })).status).toBe(204);
      image = null;
      await check();
    }
  } finally {
    enableCaches(false);
    await t.close();
  }
}, 30000);
