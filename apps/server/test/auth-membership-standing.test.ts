import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { caches, clearCaches, enableCaches, getMembership, orgStanding, scheduleDeletion } from "@dougbot/engine";
import { deviceAccountsOf, switchDeviceAccount } from "../src/auth";
import { browser, createTestServer, joinByInvitation, signUp, type TestServer } from "./harness";

const servers: TestServer[] = [];
afterEach(async () => {
  enableCaches(false);
  while (servers.length > 0) await servers.pop()?.close();
});

async function openServer(options?: Parameters<typeof createTestServer>[0]) {
  const s = await createTestServer(options);
  servers.push(s);
  return s;
}

const PASSWORD = "correct horse battery";

async function twoAccountBrowser() {
  const t = await openServer();
  const b = browser(t);
  await signUp(b, "ana@example.com");
  const created = await b("/api/app/organizations", { json: { name: "Padaria" } });
  const orgId = ((await created.json()) as { organization: { id: string } }).organization.id;
  await joinByInvitation(t, b, orgId, "bia@example.com");
  const signedIn = await b("/api/auth/sign-in/email", { json: { email: "bia@example.com", password: PASSWORD } });
  expect(signedIn.status).toBe(200);
  return { t, b, orgId };
}

function requireAccount<T extends { user: { email: string } }>(accounts: T[], email: string): T {
  const found = accounts.find((a) => a.user.email === email);
  if (!found) throw new Error(`missing account ${email}`);
  return found;
}

describe("unified device accounts pipeline", () => {
  test("deviceAccountsOf and switchDeviceAccount each execute 1 SQL query and return 0 queries with no cookies", async () => {
    const { t, b } = await twoAccountBrowser();

    const emptyStmts = await statementsDuring(async () => {
      const res = await deviceAccountsOf(t.auth, new Headers());
      expect(res).toEqual({ accounts: [], cookies: [] });
    });
    expect(emptyStmts).toHaveLength(0);

    const headers = new Headers({ cookie: b.cookie() });
    let resolved: Awaited<ReturnType<typeof deviceAccountsOf>> | undefined;
    const listStmts = await statementsDuring(async () => {
      resolved = await deviceAccountsOf(t.auth, headers);
    });
    expect(listStmts).toHaveLength(1);
    if (!resolved) throw new Error("expected device accounts result");
    expect(resolved.accounts.map((a) => [a.user.email, a.current])).toEqual([
      ["bia@example.com", true],
      ["ana@example.com", false],
    ]);
    expect(resolved.cookies).toHaveLength(2);

    const ana = requireAccount(resolved.accounts, "ana@example.com");
    const switchStmts = await statementsDuring(async () => {
      const cookies = await switchDeviceAccount(t.auth, new Headers({ cookie: b.cookie() }), ana.user.id);
      expect(cookies).not.toBeNull();
    });
    expect(switchStmts).toHaveLength(1);
  });

  test("extends sessions past updateAge in parallel while leaving fresh sessions untouched", async () => {
    const { t, b } = await twoAccountBrowser();
    const { accounts } = await deviceAccountsOf(t.auth, new Headers({ cookie: b.cookie() }));
    const ana = requireAccount(accounts, "ana@example.com");
    const bia = requireAccount(accounts, "bia@example.com");

    // Fresh sessions: no UPDATE statements on sessions.
    const freshStmts = await statementsDuring(() => deviceAccountsOf(t.auth, new Headers({ cookie: b.cookie() })));
    expect(freshStmts.filter((s) => s.toLowerCase().startsWith("update"))).toHaveLength(0);

    // Backdate both sessions past Better Auth's default 1-day updateAge (expires in 5 days of a 7-day window).
    const fiveDaysFromNow = new Date(Date.now() + 5 * 24 * 3600_000);
    await t.db.update(schema.sessions).set({ expiresAt: fiveDaysFromNow }).where(eq(schema.sessions.token, ana.token));
    await t.db.update(schema.sessions).set({ expiresAt: fiveDaysFromNow }).where(eq(schema.sessions.token, bia.token));

    const res = await b("/api/app/device-accounts");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { accounts: { user: { email: string }; current: boolean }[] };
    expect(body.accounts.map((a) => [a.user.email, a.current])).toEqual([
      ["bia@example.com", true],
      ["ana@example.com", false],
    ]);

    const [anaRow] = await t.db.select().from(schema.sessions).where(eq(schema.sessions.token, ana.token));
    const [biaRow] = await t.db.select().from(schema.sessions).where(eq(schema.sessions.token, bia.token));
    expect(anaRow?.expiresAt.getTime()).toBeGreaterThan(fiveDaysFromNow.getTime() + 24 * 3600_000);
    expect(biaRow?.expiresAt.getTime()).toBeGreaterThan(fiveDaysFromNow.getTime() + 24 * 3600_000);
  });

  test("lists and switches to background account even when the current session expired", async () => {
    const { t, b } = await twoAccountBrowser();
    const { accounts } = await deviceAccountsOf(t.auth, new Headers({ cookie: b.cookie() }));
    const bia = requireAccount(accounts, "bia@example.com");
    const ana = requireAccount(accounts, "ana@example.com");

    await t.db
      .update(schema.sessions)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.sessions.token, bia.token));

    const listed = await b("/api/app/device-accounts");
    expect(listed.status).toBe(200);
    const data = (await listed.json()) as { accounts: { user: { email: string }; current: boolean }[] };
    expect(data.accounts.map((a) => [a.user.email, a.current])).toEqual([["ana@example.com", false]]);

    const moved = await b("/api/app/device-accounts/switch", { json: { userId: ana.user.id } });
    expect(moved.status).toBe(204);
    const me = await b("/api/app/me");
    expect(((await me.json()) as { user: { email: string } }).user.email).toBe("ana@example.com");
  });
});

describe("readOnlyWhileDeleting standing cache reuse", () => {
  test("cold-window org write loads membership once, warms standing, and warm membership avoids extra standing queries", async () => {
    const t = await openServer();
    enableCaches(true);
    const b = browser(t);
    await signUp(b, "ana@example.com");
    const created = await b("/api/app/organizations", { json: { name: "Padaria" } });
    const orgId = ((await created.json()) as { organization: { id: string } }).organization.id;
    const meRes = await b("/api/app/me");
    const userId = ((await meRes.json()) as { user: { id: string } }).user.id;

    // Warm session cache before clearing engine caches (simulating a cold 5s TTL window).
    await b(`/api/app/organizations/${orgId}`);

    clearCaches();
    const coldWriteStmts = await statementsDuring(async () => {
      const res = await b(`/api/app/organizations/${orgId}`, { method: "PATCH", json: { name: "Padaria 2" } });
      expect(res.status).toBe(204);
    });
    const standingAndMembershipReads = coldWriteStmts.filter(
      (s) => s.includes('from "organizations"') || s.includes('from "organization_members"'),
    );
    expect(standingAndMembershipReads).toHaveLength(1);

    // Downstream orgStanding immediately hits caches.standing with 0 queries.
    const followUpStanding = await statementsDuring(() => orgStanding(t.db, orgId));
    expect(followUpStanding).toHaveLength(0);

    // When caches.membership is warm and caches.standing is evicted, readOnlyWhileDeleting reuses cached membership standing.
    await getMembership(t.db, userId, orgId);
    caches.standing.delete(`${orgId}:`);
    const warmMemberStmts = await statementsDuring(async () => {
      const res = await b(`/api/app/organizations/${orgId}`, { method: "PATCH", json: { name: "Padaria 3" } });
      expect(res.status).toBe(204);
    });
    const warmReads = warmMemberStmts.filter(
      (s) => s.includes('from "organizations"') || s.includes('from "organization_members"'),
    );
    expect(warmReads).toHaveLength(0);
  });

  test("refuses member writes with org.deleting while leaving non-members to the route", async () => {
    const t = await openServer({ env: { ALLOW_SIGNUP: "true" } });
    enableCaches(true);
    const owner = browser(t);
    await signUp(owner, "ana@example.com");
    const created = await owner("/api/app/organizations", { json: { name: "Padaria" } });
    const orgId = ((await created.json()) as { organization: { id: string } }).organization.id;
    const meRes = await owner("/api/app/me");
    const ownerId = ((await meRes.json()) as { user: { id: string } }).user.id;

    const outsider = browser(t);
    await signUp(outsider, "stranger@example.com");

    await scheduleDeletion({ db: t.db, pubsub: t.adapters.pubsub }, ownerId, orgId, "owner");
    clearCaches();

    const blocked = await owner(`/api/app/organizations/${orgId}`, { method: "PATCH", json: { name: "Nope" } });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("org.deleting");

    const strangerRes = await outsider(`/api/app/organizations/${orgId}`, { method: "PATCH", json: { name: "Nope" } });
    expect(strangerRes.status).toBe(403);
    expect(((await strangerRes.json()) as { error: { code: string } }).error.code).not.toBe("org.deleting");
  });
});
