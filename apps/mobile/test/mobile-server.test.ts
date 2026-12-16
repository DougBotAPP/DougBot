import { expect, test } from "bun:test";
import { checkMobileServer, mobileAddress, tokenForServer } from "../src/lib/mobile-server";

const alias = "https://equipe.mydoug.app";
const server = "https://d-0123456789abcdef0123.mydoug.app";
const instance = (url = server) => Response.json({ name: "dougbot", api: 1, url });
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

test("only typed short names expand, preserving manual HTTPS and local development", () => {
  for (const address of [" Equipe ", "equipe.mydoug.app", alias, `${alias}/`])
    expect(mobileAddress(address, false)).toBe(alias);
  expect(mobileAddress(server, false)).toBe(server);
  expect(mobileAddress("equipe", false, false)).not.toBe(alias);
  expect(mobileAddress("chat.example.com/login", false)).toBe("https://chat.example.com");
  expect(mobileAddress("localhost:4310", true)).toBe("http://localhost:4310");
  for (const bad of [
    "api",
    "a--b",
    "ab",
    "d-test",
    "www.mydoug.app",
    "a.b.mydoug.app",
    `${alias}:443`,
    `${alias}/login`,
    `${alias}?next=evil`,
    `${alias}#x`,
    "http://equipe.mydoug.app",
    "https://user@equipe.mydoug.app",
    "https://d-01234.mydoug.app",
    "equipe.mydoug.app.",
  ])
    expect(mobileAddress(bad, false)).toBeNull();
});

test("one anonymous manual redirect, then the canonical server must identify itself", async () => {
  const calls: string[] = [];
  const checked = await checkMobileServer(alias, async (url, init) => {
    calls.push(url);
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("manual");
    expect(init.headers).toBeUndefined();
    return calls.length === 1 ? redirect(`${server}/#`) : instance();
  });
  expect(calls).toEqual([`${alias}/`, `${server}/api/instance`]);
  expect(checked).toMatchObject({ ok: true, server });
  expect(await checkMobileServer(server, async () => instance())).toMatchObject({ ok: true, server });
});

test("reject malformed, cross-domain or non-root locations before any further request", async () => {
  for (const location of [
    server.replace("https:", "http:"),
    `${server}.evil.test`,
    `${server}@evil.test`,
    `${server}:8443`,
    `${server}/login`,
    `${server}?next=x`,
    `${server}#x`,
    `${server}/#claim=secret`,
    `${server}//`,
    alias,
    "/",
    "https://d-0123456789abcdef012g.mydoug.app",
    server.replace("https://", "https://user@"),
  ]) {
    let calls = 0;
    const result = await checkMobileServer(alias, async () => {
      calls++;
      return redirect(location);
    });
    expect(result.ok).toBe(false);
    expect(calls).toBe(1);
  }
});

test("no second redirect or third-party PUBLIC_URL, even on a direct canonical link", async () => {
  for (const response of [redirect(server), instance(alias), instance("https://other.example"), Response.json({})])
    expect((await checkMobileServer(server, async () => response)).ok).toBe(false);
  expect((await checkMobileServer(alias, async () => instance())).ok).toBe(false);
  expect(
    await checkMobileServer(alias, async () => {
      throw new Error("offline");
    }),
  ).toMatchObject({ problem: "unreachable" });
});

test("a QR token is usable only at its original server, including legacy PUBLIC_URL changes", async () => {
  expect(tokenForServer(server, server, "one-time")).toBe("one-time");
  expect(tokenForServer(alias, server, "one-time")).toBeUndefined();
  const old = "https://old.example";
  const next = "https://new.example";
  const result = await checkMobileServer(old, async () => instance(next));
  expect(result).toMatchObject({ ok: true, server: next });
  expect(tokenForServer(old, result.server, "one-time")).toBeUndefined();
});
