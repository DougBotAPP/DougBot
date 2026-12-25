import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CookieEntry,
  type CookieJar,
  cookieFor,
  cookieHeader,
  cookiesHeaderFor,
  dropForOrigin,
  isLoopbackHost,
  sentTo,
  setCookieJar,
} from "../../electron/main/cookies";
import { configurePaths } from "../../electron/main/paths";
import * as servers from "../../electron/main/servers";
import * as w from "../../electron/main/workspaces";
import type { Org, ServerWorkspaces } from "../../electron/shared/types";

afterEach(() => setCookieJar(null));

describe("the window's cookies a server gets", () => {
  const url = (u: string) => new URL(u);
  test("a managed __Host- session belongs only to its exact HTTPS host", async () => {
    const cookie = {
      name: "__Host-better-auth.session_token",
      value: "abc.def",
      domain: "ana.doug.example",
      path: "/",
      secure: true,
    };
    const site = url("https://ana.doug.example/api/app/me");
    setCookieJar({
      get: async () => [cookie, { ...cookie, domain: ".doug.example", value: "parent" }],
      remove: async () => {},
    });
    expect(await cookiesHeaderFor(site)).toBe(`${cookie.name}=abc.def`);
    expect(await cookiesHeaderFor(url("https://other.doug.example"))).toBe("");
    expect(sentTo(cookie, url("https://sub.ana.doug.example"))).toBe(false);
    expect(sentTo(cookie, url("http://ana.doug.example"))).toBe(false);
    expect(sentTo({ ...cookie, secure: false }, site)).toBe(false);
    expect(sentTo({ ...cookie, path: "/api" }, site)).toBe(false);
  });

  test("the browser's rule, enough for our servers", () => {
    // The server on this computer, by its IP address.
    expect(cookieFor("127.0.0.1", false, "/", url("http://127.0.0.1:4310"))).toBe(true);
    expect(cookieFor("localhost", true, "/", url("http://localhost:3000"))).toBe(true);
    expect(cookieFor(".exemplo.com.br", true, "/", url("https://agentes.exemplo.com.br"))).toBe(true);
    expect(cookieFor("agentes.exemplo.com.br", true, undefined, url("https://agentes.exemplo.com.br/x"))).toBe(true);
    // Another host, a secure cookie over plain http elsewhere, another path: not sent.
    expect(cookieFor("agentes-1.tail1234.ts.net", true, "/", url("https://agentes.tail1234.ts.net"))).toBe(false);
    expect(cookieFor("chat.example.com", true, "/", url("http://chat.example.com"))).toBe(false);
    expect(cookieFor("127.0.0.1", false, "/api/auth", url("http://127.0.0.1:4310/"))).toBe(false);
    expect(cookieFor(undefined, false, "/", url("http://127.0.0.1:4310"))).toBe(false);
    // An IP address never takes a parent domain's cookie.
    expect(cookieFor("0.0.1", false, "/", url("http://127.0.0.1:4310"))).toBe(false);
    expect(cookieFor("::1", false, "/", url("http://[::1]:4310"))).toBe(true);
  });

  test("this computer's own addresses", () => {
    for (const host of ["localhost", "127.0.0.1", "127.9.9.9", "[::1]", "::1"]) expect(isLoopbackHost(host)).toBe(true);
    for (const host of ["127.evil.example", "127.0.0.1.evil.example", "128.0.0.1", "example.com", "[::2]"]) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });

  test("the Cookie header leaves out what could break a request", () => {
    const header = cookieHeader([
      ["__Secure-better-auth.session_token", "abc.def"],
      ["x", "a;b"],
      ["", "v"],
      ["theme", "dark"],
      ["ctl", "a\nb"],
    ]);
    expect(header).toBe("__Secure-better-auth.session_token=abc.def; theme=dark");
  });

  test("read from the session's jar for one server, and removed from it", async () => {
    const jar: CookieEntry[] = [
      { name: "s", value: "1", domain: "127.0.0.1", path: "/", secure: false },
      { name: "t", value: "2", domain: ".dougbot.app", path: "/", secure: true },
      { name: "u", value: "3", domain: "other.example", path: "/", secure: true },
    ];
    const removed: Array<[string, string]> = [];
    const fake: CookieJar = {
      get: async () => jar.filter((c) => !removed.some(([, name]) => name === c.name)),
      remove: async (u, name) => void removed.push([u, name]),
    };
    setCookieJar(fake);
    expect(await cookiesHeaderFor(url("http://127.0.0.1:4310"))).toBe("s=1");
    expect(await cookiesHeaderFor(url("https://dougbot.app"))).toBe("t=2");
    await dropForOrigin("https://dougbot.app");
    expect(removed).toEqual([["https://dougbot.app/", "t"]]);
    expect(await cookiesHeaderFor(url("https://dougbot.app"))).toBe("");
  });
});

const org = (id: string, unread: number): Org => ({
  id,
  name: id.toUpperCase(),
  logo: null,
  unread,
  waiting: 0,
  pair: false,
});
const server = (s: string, signedIn: boolean, orgs: Org[]): ServerWorkspaces => ({
  server: s,
  signedIn,
  orgs,
  here: false,
  agentsHere: false,
});

describe("workspaces across servers", () => {
  test("workspaces from /me", () => {
    const me = {
      organizations: [
        { id: "o-1", name: "  Acme ", logo: "/api/app/org-logos/o-1/a.png", permissions: ["post", "pair_computers"] },
        { id: "o-2", name: "Norte", logo: null, permissions: ["post"] },
        { id: "o-3", name: "Setting up", onboarding: { step: 1 } },
        { id: "../x", name: "Bad" },
        { id: "o-4", name: "" },
      ],
    };
    expect(w.parseMe(me)).toEqual([
      { id: "o-1", name: "Acme", logo: "/api/app/org-logos/o-1/a.png", pair: true },
      { id: "o-2", name: "Norte", logo: null, pair: false },
    ]);
    expect(w.parseMe({})).toEqual([]);
  });

  test("accounts from /device-accounts", () => {
    const body = {
      accounts: [
        {
          current: true,
          user: { id: "u1", name: " Ana ", email: "ana@example.com", image: null },
          organizations: [{ id: "o-1", name: "Acme", logo: null, permissions: ["pair_computers"] }],
          unread: [{ orgId: "o-1", unread: 2, waiting: 1 }],
        },
        { current: false, user: { id: "u2", name: "Bia", email: "bia@example.com" }, organizations: [], unread: [] },
        { current: false, user: { id: "../x", name: "Bad", email: "bad@example.com" } },
        { current: false, user: { id: "u3", name: "", email: "none@example.com" } },
      ],
    };
    const accounts = w.parseAccounts(body);
    expect(accounts).toHaveLength(2);
    expect([accounts[0]?.userId, accounts[0]?.name, accounts[0]?.current]).toEqual(["u1", "Ana", true]);
    expect(accounts[0]?.orgs).toEqual([{ id: "o-1", name: "Acme", logo: null, pair: true }]);
    expect(accounts[0]?.counts.get("o-1")).toEqual([2, 1]);
    expect([accounts[1]?.email, accounts[1]?.current]).toEqual(["bia@example.com", false]);
    expect(w.parseAccounts({})).toEqual([]);
  });

  test("counts from /me/unread", () => {
    const counts = w.parseUnread({
      organizations: [{ orgId: "o-1", unread: 3, waiting: 1 }, { orgId: "../x", unread: 9 }, { orgId: "o-2" }],
    });
    expect(counts.get("o-1")).toEqual([3, 1]);
    expect(counts.get("o-2")).toEqual([0, 0]);
    expect(counts.size).toBe(2);
  });

  test("only new unread elsewhere is told", () => {
    const open = "https://app.agentes.chat";
    const own = "https://agentes.exemplo.com.br";
    const before = [server(open, true, [org("a", 1)]), server(own, true, [org("b", 2), org("c", 5)])];
    const after = [server(open, true, [org("a", 9)]), server(own, true, [org("b", 4), org("c", 3), org("d", 7)])];
    const told = w.news(before, after, open);
    // The server open isn't told, nor fewer unread, nor a workspace seen first now.
    expect(told).toHaveLength(1);
    expect([told[0]?.[0], told[0]?.[1].id, told[0]?.[2]]).toEqual([own, "b", 2]);
    expect(w.news(before, after, null)).toEqual([]);
    expect(w.news([server(own, false, [])], after, open)).toEqual([]);
  });

  test("news of an account the window is not on", () => {
    const account = (id: string, current: boolean, unread: number) => ({
      userId: id,
      name: id,
      email: `${id}@example.com`,
      current,
      orgs: [org("o-1", unread)],
    });
    const at = (accounts: ReturnType<typeof account>[]): ServerWorkspaces => ({
      ...server("https://agentes.exemplo.com.br", true, []),
      accounts,
    });
    const before = [at([account("u1", true, 1), account("u2", false, 1)])];
    const after = [at([account("u1", true, 5), account("u2", false, 3), account("u3", false, 9)])];
    const told = w.accountNews(before, after);
    expect(told).toHaveLength(1);
    expect([told[0]?.[1], told[0]?.[2].id, told[0]?.[3]]).toEqual(["u2", "o-1", 2]);
    // The window moved to another account there: its workspaces are another person's, not news.
    const moved = [{ ...server("https://x.example.com", true, [org("a", 9)]), accounts: [account("u2", true, 0)] }];
    const was = [{ ...server("https://x.example.com", true, [org("a", 1)]), accounts: [account("u1", true, 0)] }];
    expect(w.news(was, moved, "https://elsewhere.example.com")).toEqual([]);
  });

  test("a server that stopped answering is offline since the first time", () => {
    const last = server("https://agentes.exemplo.com.br", true, []);
    const first = w.unreachable(last, 1_000);
    expect(first.offlineSince).toBe(1_000);
    expect(first.signedIn).toBe(true);
    expect(w.unreachable(first, 61_000).offlineSince).toBe(1_000);
  });

  test("the notification's words", () => {
    const labels = {
      serversCloud: "DougBot",
      serverTitle: "O DougBot neste Mac",
      workspaceNewsOne: "1 notificação nova",
      workspaceNewsMany: "{count} notificações novas",
    };
    expect(w.noticeText(labels, "https://agentes.exemplo.com.br", false, "Oficina", 3)).toEqual([
      "Oficina · agentes.exemplo.com.br",
      "3 notificações novas",
    ]);
    expect(w.noticeText(labels, "https://dougbot.app", false, "Acme", 1)).toEqual([
      "Acme · DougBot",
      "1 notificação nova",
    ]);
    expect(w.noticeText(labels, "https://macbook-air.tail1234.ts.net", true, "Oficina", 1)).toEqual([
      "Oficina · O DougBot neste Mac",
      "1 notificação nova",
    ]);
    expect(w.noticeText({}, "https://dougbot.app", false, "Acme", 1)).toBeNull();
    expect(w.serverName("http://127.0.0.1:4310", "DougBot", null)).toBe("127.0.0.1:4310");
  });

  test("only the devices' paths go with the session", () => {
    const org = "/api/app/organizations/o-1";
    for (const [method, path] of [
      ["GET", "/api/app/me"],
      ["GET", `${org}/devices`],
      ["GET", `${org}/members`],
      ["GET", `${org}/roles`],
      ["GET", `${org}/notifications`],
      ["GET", `${org}/agents`],
      ["POST", `${org}/channels/c-1/messages`],
      ["GET", `${org}/approvals/a-1`],
      ["POST", `${org}/approvals/decide`],
      ["PATCH", `${org}/devices/computers/m-1`],
      ["PATCH", `${org}/devices/phones/p-1`],
      ["POST", `${org}/devices/phones/p-1/stop`],
      ["POST", `${org}/machines/device/K7Q4ZP/confirm`],
    ] as const) {
      expect({ method, path, ok: w.sitePathAllowed(method, path) }).toEqual({ method, path, ok: true });
    }
    for (const [method, path] of [
      ["PATCH", "/api/app/me"],
      ["POST", `${org}/machines/device/K7Q-4ZP/confirm`],
      ["POST", `${org}/machines/device/K7Q4ZP/deny`],
      ["GET", `${org}/machines/device/K7Q4ZP/confirm`],
      ["DELETE", `${org}/devices/computers/m-1`],
      ["POST", `${org}/devices/connect-links`],
      ["GET", `${org}/devices?x=1`],
      ["GET", `${org}/devices/`],
      ["PATCH", `${org}/devices/phones/../stop`],
      ["GET", "/api/app/organizations/../x/devices"],
      ["GET", `${org}/channels`],
      ["POST", `${org}/devices/phones/p%2F1/stop`],
      ["GET", org],
    ] as const) {
      expect({ method, path, ok: w.sitePathAllowed(method, path) }).toEqual({ method, path, ok: false });
    }
  });

  test("the loop asks every minute, a list is stale after 30 seconds and the focus asks at most every 15", () => {
    w.resetWorkspaces();
    expect(w.neverRead()).toBe(true);
    expect(w.stale(1_000_000)).toBe(true);
    expect(w.EVERY_MS).toBe(60_000);
    expect(w.FOCUS_GAP_MS).toBe(15_000);
    expect(w.STALE_MS).toBe(30_000);
  });

  test("the welcome window's mode is taken once", () => {
    w.setWelcomeMode("add");
    expect(w.takeWelcomeMode()).toBe("add");
    expect(w.takeWelcomeMode()).toBeNull();
  });

  test("refresh fetches /me, /unread, and /device-accounts in parallel, bounds logo concurrency at 8, and isolates partial errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dougbot-ws-par-"));
    const origFetch = globalThis.fetch;
    try {
      configurePaths({
        home: dir,
        platform: "linux",
        env: { XDG_CONFIG_HOME: join(dir, ".config"), XDG_DATA_HOME: join(dir, ".local/share") },
        resources: null,
      });
      const origin = "https://parallel-ws.example.test";
      servers.load();
      servers.choose(origin);
      setCookieJar({
        get: async () => [{ name: "s", value: "tok", domain: "parallel-ws.example.test", path: "/", secure: true }],
        remove: async () => {},
      });

      const orgs = Array.from({ length: 18 }, (_, i) => ({
        id: `org-${i + 1}`,
        name: `Org ${i + 1}`,
        // Share one duplicate logo path and include one cross-origin logo (must be ignored).
        logo:
          i === 0 || i === 1
            ? "/api/app/org-logos/shared.png"
            : i === 2
              ? "https://evil.example/logo.png"
              : `/api/app/org-logos/org-${i + 1}.png`,
        permissions: ["post"],
      }));

      let apiInFlight = 0;
      let maxApiInFlight = 0;
      let logoInFlight = 0;
      let maxLogoInFlight = 0;
      const logoCalls: string[] = [];
      let meStatus = 200;
      let unreadStatus = 200;
      let accountsStatus = 200;
      const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/app/org-logos/")) {
          logoCalls.push(url);
          logoInFlight += 1;
          if (logoInFlight > maxLogoInFlight) maxLogoInFlight = logoInFlight;
          await new Promise((r) => setTimeout(r, 15));
          logoInFlight -= 1;
          return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
        }
        apiInFlight += 1;
        if (apiInFlight > maxApiInFlight) maxApiInFlight = apiInFlight;
        await new Promise((r) => setTimeout(r, 15));
        apiInFlight -= 1;
        if (url.endsWith("/api/app/me")) {
          if (meStatus !== 200) return new Response("{}", { status: meStatus });
          return new Response(JSON.stringify({ organizations: orgs }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/app/me/unread")) {
          if (unreadStatus !== 200) return new Response("{}", { status: unreadStatus });
          return new Response(JSON.stringify({ organizations: [{ orgId: "org-1", unread: 4, waiting: 1 }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/app/device-accounts")) {
          if (accountsStatus !== 200) return new Response("{}", { status: accountsStatus });
          return new Response(JSON.stringify({ accounts: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch;

      w.resetWorkspaces();
      await w.refreshNow();
      expect(maxApiInFlight).toBe(3);
      expect(maxLogoInFlight).toBeGreaterThan(1);
      expect(maxLogoInFlight).toBeLessThanOrEqual(8);
      // 18 orgs: 2 share shared.png (fetched once), 1 is cross-origin (skipped), 15 unique -> 16 fetches.
      expect(logoCalls).toHaveLength(16);
      const listed = w.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]?.signedIn).toBe(true);
      expect(listed[0]?.orgs.map((o) => o.id)).toEqual(orgs.map((o) => o.id));
      expect(listed[0]?.orgs[0]?.logo).toStartWith("data:image/png;base64,");
      expect(listed[0]?.orgs[1]?.logo).toBe(listed[0]?.orgs[0]?.logo);
      expect(listed[0]?.orgs[2]?.logo).toBeNull();
      expect(listed[0]?.orgs[0]?.unread).toBe(4);

      // Warm refresh reuses cached logos (0 new logo fetches) and tolerates /unread + /device-accounts failures.
      logoCalls.length = 0;
      unreadStatus = 404;
      accountsStatus = 500;
      await w.refreshNow();
      expect(logoCalls).toHaveLength(0);
      expect(w.list()[0]?.signedIn).toBe(true);
      expect(w.list()[0]?.orgs).toHaveLength(18);
      expect(w.list()[0]?.orgs[0]?.unread).toBe(0);

      // /me 401 still reports signedOut even when other endpoints succeed.
      meStatus = 401;
      unreadStatus = 200;
      accountsStatus = 200;
      await w.refreshNow();
      expect(w.list()[0]?.signedIn).toBe(false);
      expect(w.list()[0]?.orgs).toEqual([]);
    } finally {
      globalThis.fetch = origFetch;
      w.resetWorkspaces();
      configurePaths(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
