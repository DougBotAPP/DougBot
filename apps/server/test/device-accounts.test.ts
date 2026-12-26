import { afterEach, describe, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { sha256 } from "@dougbot/engine";
import { browser, createTestServer, joinByInvitation, signUp, type TestServer } from "./harness";

/**
 * Several accounts signed in on one browser (ADR 0183): a second sign-in keeps the first, the browser lists them by
 * person, moves between them and signs one out without the others.
 */

let t: TestServer;
afterEach(async () => {
  const current = t;
  t = undefined as unknown as TestServer;
  await current?.close();
});

const PASSWORD = "correct horse battery";
const CLAIM = "test-private-owner-token-0123456789";

interface Listed {
  accounts: {
    current: boolean;
    user: { id: string; email: string };
    organizations: { id: string }[];
    unread: { orgId: string }[];
  }[];
}

const list = async (b: ReturnType<typeof browser>) => {
  const res = await b("/api/app/device-accounts");
  expect(res.status).toBe(200);
  return (await res.json()) as Listed;
};

const emailOf = async (b: ReturnType<typeof browser>) => {
  const res = await b("/api/app/me");
  return res.status === 200 ? ((await res.json()) as { user: { email: string } }).user.email : null;
};

/** One browser signed in as the owner and then as someone invited: two accounts, the second its own. */
async function twoAccounts() {
  t = await createTestServer();
  const b = browser(t);
  await signUp(b, "ana@example.com");
  const created = await b("/api/app/organizations", { json: { name: "Padaria" } });
  const orgId = ((await created.json()) as { organization: { id: string } }).organization.id;
  await joinByInvitation(t, b, orgId, "bia@example.com");
  const signedIn = await b("/api/auth/sign-in/email", { json: { email: "bia@example.com", password: PASSWORD } });
  expect(signedIn.status).toBe(200);
  return { b, orgId };
}

describe("accounts signed in on one browser", () => {
  test("a managed server issues, renews and expires only host-bound sessions, including device accounts", async () => {
    const origin = "https://ana.example";
    const name = "__Host-better-auth.session_token";
    t = await createTestServer({
      env: { PUBLIC_URL: origin, PUBLIC_TUNNEL: "on", OWNER_CLAIM_SHA256: sha256(CLAIM), ALLOW_SIGNUP: "true" },
    });
    const web = browser(t);
    const register = (email: string) =>
      web("/api/auth/sign-up/email", { origin, json: { name: "Ana", email, password: PASSWORD } });
    const hostCookies = (response: Response) => {
      const cookies = response.headers.getSetCookie();
      expect(cookies.length).toBeGreaterThan(0);
      for (const cookie of cookies) {
        expect(cookie).toStartWith("__Host-better-auth.");
        expect(cookie).toContain("Path=/;");
        expect(cookie).toContain("Secure");
        expect(cookie).toContain("HttpOnly");
        expect(cookie).not.toContain("Domain=");
      }
      return cookies;
    };
    const issued = hostCookies(
      await web("/api/auth/owner-claim", {
        origin,
        json: { token: CLAIM, name: "Ana", email: "ana@example.com", password: PASSWORD },
      }),
    );
    expect(issued.some((cookie) => cookie.startsWith(`${name}=`))).toBe(true);
    expect(issued.some((cookie) => cookie.startsWith(`${name}_multi-`))).toBe(true);
    const legacy = web.cookie().replaceAll("__Host-", "__Secure-");
    const sibling = await t.app.request("/api/app/device-accounts", { headers: { cookie: legacy } });
    expect(await sibling.json()).toMatchObject({ accounts: [] });
    expect(sibling.headers.getSetCookie()).toEqual([]);
    hostCookies(await register("bia@example.com"));
    const renewed = await web("/api/app/device-accounts");
    expect(hostCookies(renewed)).toHaveLength(2);
    const { accounts } = (await renewed.json()) as Listed;
    const ana = accounts.find((account) => account.user.email === "ana@example.com");
    const moved = await web("/api/app/device-accounts/switch", { origin, json: { userId: ana?.user.id } });
    expect(moved.status).toBe(204);
    hostCookies(moved);
    expect(await emailOf(web)).toBe("ana@example.com");
    const left = hostCookies(await web("/api/app/device-accounts/sign-out", { origin, json: {} }));
    expect(left.some((cookie) => cookie.startsWith(`${name}_multi-`) && cookie.includes("Max-Age=0"))).toBe(true);
    expect(await emailOf(web)).toBe("bia@example.com");
    const expired = hostCookies(await web("/api/auth/sign-out", { origin, json: {} }));
    expect(expired.some((cookie) => cookie.startsWith(`${name}=;`))).toBe(true);
    expect(expired.some((cookie) => cookie.startsWith(`${name}_multi-`))).toBe(true);
    expect(expired.every((cookie) => cookie.includes("Max-Age=0"))).toBe(true);
    expect(await emailOf(web)).toBeNull();
  });

  test("a managed account deletion clears the host cookie, and an ordinary HTTPS server keeps its secure prefix", async () => {
    const origin = "https://ana.example";
    for (const tunnel of ["on", "off"]) {
      t = await createTestServer({
        env: { PUBLIC_URL: origin, PUBLIC_TUNNEL: tunnel, OWNER_CLAIM_SHA256: sha256(CLAIM) },
        emailDelivers: false,
      });
      const web = browser(t);
      const account = await web("/api/auth/owner-claim", {
        origin,
        json: { token: CLAIM, name: "Ana", email: "ana@example.com", password: PASSWORD },
      });
      const name = `${tunnel === "on" ? "__Host-" : "__Secure-"}better-auth.session_token`;
      expect(account.headers.getSetCookie().some((cookie) => cookie.startsWith(`${name}=`))).toBe(true);
      const removed = await web("/api/app/account", { origin, method: "DELETE", json: { password: PASSWORD } });
      expect(removed.status).toBe(204);
      expect(removed.headers.getSetCookie()).toContain(`${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`);
      if (tunnel === "on") await t.close();
    }
  });

  test("a second sign-in keeps the first; the list names both, its own first", async () => {
    const { b, orgId } = await twoAccounts();
    expect(await emailOf(b)).toBe("bia@example.com");
    const { accounts } = await list(b);
    expect(accounts.map((a) => [a.user.email, a.current])).toEqual([
      ["bia@example.com", true],
      ["ana@example.com", false],
    ]);
    expect(accounts.every((a) => a.organizations.some((o) => o.id === orgId))).toBe(true);
    expect(accounts.map((a) => Object.keys(a).sort())).toEqual([
      ["current", "organizations", "unread", "user"],
      ["current", "organizations", "unread", "user"],
    ]);
  });

  test("moving to another account and back; nobody signs out", async () => {
    const { b } = await twoAccounts();
    const ana = (await list(b)).accounts.find((a) => a.user.email === "ana@example.com");
    const moved = await b("/api/app/device-accounts/switch", { json: { userId: ana?.user.id } });
    expect(moved.status).toBe(204);
    expect(await emailOf(b)).toBe("ana@example.com");
    expect((await list(b)).accounts.map((a) => a.user.email)).toEqual(["ana@example.com", "bia@example.com"]);
    const stranger = await b("/api/app/device-accounts/switch", { json: { userId: "nobody" } });
    expect(stranger.status).toBe(404);
    expect(await emailOf(b)).toBe("ana@example.com");
  });

  test("signing out leaves the other account in, and the browser on it", async () => {
    const { b } = await twoAccounts();
    const out = await b("/api/app/device-accounts/sign-out", { json: {} });
    expect(out.status).toBe(200);
    expect(await out.json()).toEqual({ signedIn: true });
    expect(await emailOf(b)).toBe("ana@example.com");
    expect((await list(b)).accounts.map((a) => a.user.email)).toEqual(["ana@example.com"]);

    const last = await b("/api/app/device-accounts/sign-out", { json: {} });
    expect(await last.json()).toEqual({ signedIn: false });
    expect(await emailOf(b)).toBeNull();
    expect((await list(b)).accounts).toEqual([]);
  });

  test("signing another account out from the list keeps the browser where it is", async () => {
    const { b } = await twoAccounts();
    const ana = (await list(b)).accounts.find((a) => a.user.email === "ana@example.com");
    const out = await b("/api/app/device-accounts/sign-out", { json: { userId: ana?.user.id } });
    expect(await out.json()).toEqual({ signedIn: true });
    expect(await emailOf(b)).toBe("bia@example.com");
    expect((await list(b)).accounts.map((a) => a.user.email)).toEqual(["bia@example.com"]);
  });

  test("the session tokens never leave the server", async () => {
    const { b } = await twoAccounts();
    for (const path of ["/api/auth/multi-session/list-device-sessions"]) {
      expect((await b(path)).status).toBe(404);
    }
    const active = await b("/api/auth/multi-session/set-active", { json: { sessionToken: "x" } });
    expect(active.status).toBe(404);
  });

  test("GET /me and /device-accounts keep portal parity from Membership and bounded query count across workspaces", async () => {
    t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, approvalPortalEmbedded: true });
    const b = browser(t);
    await signUp(b, "ana@example.com");
    const orgIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const created = await b("/api/app/organizations", { json: { name: `WS ${i}` } });
      const orgId = ((await created.json()) as { organization: { id: string } }).organization.id;
      orgIds.push(orgId);
      await t.db
        .update(schema.organizations)
        .set({ onboardedAt: new Date() })
        .where(eq(schema.organizations.id, orgId));
    }
    // Turn Gestão off in workspace 1 so `portal` and `portalEmbedded` read false for it alone.
    await t.db
      .insert(schema.organizationSettings)
      .values({ orgId: orgIds[1] as string, projectManagement: false })
      .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { projectManagement: false } });
    // First verify `/me` for ana (6 workspaces, one with Gestão off): O(1) SQL, zero per-org portal queries.
    const { result: meRes, queries: meQueries } = await countQueries(async () => {
      const res = await b("/api/app/me");
      expect(res.status).toBe(200);
      return (await res.json()) as {
        user: { email: string; hasPassword: boolean; emailVerified: boolean };
        organizations: { id: string; projectManagement: boolean; portal: boolean; portalEmbedded: boolean }[];
      };
    });
    expect(meRes.user.email).toBe("ana@example.com");
    expect(meRes.user.hasPassword).toBe(true);
    expect(meRes.organizations).toHaveLength(6);
    expect(meRes.organizations.find((o) => o.id === orgIds[1])).toMatchObject({
      projectManagement: false,
      portal: false,
      portalEmbedded: false,
    });
    expect(meRes.organizations.find((o) => o.id === orgIds[0])).toMatchObject({
      projectManagement: true,
      portal: true,
      portalEmbedded: true,
    });
    expect(meQueries).toBeLessThanOrEqual(6);

    // Sign in a second account on the same browser sharing workspace 0.
    await joinByInvitation(t, b, orgIds[0] as string, "bia@example.com");
    await b("/api/auth/sign-in/email", { json: { email: "bia@example.com", password: PASSWORD } });

    const { result: devRes, queries: devQueries } = await countQueries(async () => {
      const res = await b("/api/app/device-accounts");
      expect(res.status).toBe(200);
      return (await res.json()) as {
        accounts: {
          current: boolean;
          user: { email: string };
          organizations: { id: string; projectManagement: boolean; portal: boolean; portalEmbedded: boolean }[];
          unread: { orgId: string; unread: number; waiting: number }[];
        }[];
      };
    });
    const ana = devRes.accounts.find((a) => a.user.email === "ana@example.com");
    expect(ana?.organizations).toHaveLength(6);
    const offOrg = ana?.organizations.find((o) => o.id === orgIds[1]);
    const onOrg = ana?.organizations.find((o) => o.id === orgIds[0]);
    expect(offOrg).toMatchObject({ projectManagement: false, portal: false, portalEmbedded: false });
    expect(onOrg).toMatchObject({ projectManagement: true, portal: true, portalEmbedded: true });
    expect(ana?.unread).toHaveLength(6);
    // Bounded by account count (auth multi-session + batched route queries), never O(accounts * orgs).
    expect(devQueries).toBeLessThanOrEqual(18);
  });
});
