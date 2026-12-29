import { expect, test } from "bun:test";
import { limitIp } from "@dougbot/adapters";
import { SKILL_ZIP_BASE64_CHARS } from "@dougbot/tokens/skills";
import { Hono } from "hono";
import { API_BODY_BYTES, apiBodyLimit, apiBodyMax } from "../src/http/body-limit";
import { requestIp, requestLimitIp, settleForwardedHeaders } from "../src/http/client-ip";

test("0ee1168196 6059d5fb18: direct peers keep their address and a trusted proxy preserves the client through internal hops", () => {
  const proxies = ["192.0.2.0/24", "2001:db8:1::/48"];
  for (const id of [1, 2, 63, 64, 127, 254]) {
    const client = `198.51.100.${id}`;
    const tailnet = `100.100.100.${id}`;
    for (const peer of [client, tailnet, `2001:db8:2::${id}`, `::ffff:${client}`]) {
      for (const forwarded of ["", "203.0.113.1", "10.0.0.1, 2001:db8:1::1", tailnet]) {
        const headers = new Headers({ "x-forwarded-for": forwarded, "x-real-ip": "203.0.113.2" });
        settleForwardedHeaders(headers, peer, proxies, true);
        const address = peer.startsWith("::ffff:") ? client : peer;
        expect(requestIp(headers, proxies)).toBe(address);
        expect(headers.has("x-real-ip")).toBe(false);
        expect(requestLimitIp(headers, proxies)).toBe(limitIp(address));
      }
    }
    for (const proxy of ["192.0.2.1", "2001:db8:1::1"]) {
      for (const chain of [[client], ["10.1.1.1", client, "127.0.0.1"], ["10.0.0.1", tailnet], [tailnet]]) {
        const headers = new Headers({ "x-forwarded-for": [...chain, proxy].join(", "), "x-real-ip": "203.0.113.1" });
        settleForwardedHeaders(headers, proxy, proxies, true);
        expect(requestIp(headers, proxies)).toBe(chain.includes(client) ? client : tailnet);
      }
    }
  }
});

test("e5ae9dfdd0 4eef066c72: authentication caps take precedence over upload suffixes, with streaming and fixed lengths", async () => {
  const app = new Hono();
  app.use("*", apiBodyLimit);
  app.all("*", async (c) => c.text(String((await c.req.arrayBuffer()).byteLength)));
  const authBytes = 256 * 1024;
  for (const org of ["org_1", crypto.randomUUID(), "test"]) {
    for (const suffix of ["imports", "skills/import", "wiki/import", "artifacts/files", "vault/import", "channels"]) {
      const path = `/organizations/${org}/${suffix}`;
      const auth = `/api/auth${path}`;
      expect(apiBodyMax(auth)).toBe(authBytes);
      if (suffix === "skills/import") expect(apiBodyMax(`/api/app${path}`)).toBe(SKILL_ZIP_BASE64_CHARS + 1024 * 1024);
      if (suffix === "channels") expect(apiBodyMax(`/api/app${path}`)).toBe(API_BODY_BYTES);
      for (const method of ["GET", "HEAD"]) {
        const res = await app.request(auth, { method });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(method === "HEAD" ? "" : "0");
      }
      for (const length of [authBytes - 1, authBytes, authBytes + 1]) {
        for (const fixed of [true, false]) {
          const res = await app.request(auth, {
            method: "POST",
            body: new Uint8Array(length),
            headers: fixed ? { "content-length": String(length) } : {},
          });
          expect(res.status).toBe(length > authBytes ? 413 : 200);
          if (res.ok) expect(await res.text()).toBe(String(length));
        }
      }
    }
  }
});
