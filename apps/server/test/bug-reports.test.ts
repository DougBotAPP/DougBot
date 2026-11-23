import { afterEach, expect, test } from "bun:test";
import { createBugInvites } from "@dougbot/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(async () => {
  const current = t;
  t = undefined as unknown as TestServer;
  await current?.close();
});

test("bug reports: no desk, no route", async () => {
  t = await createTestServer();
  const ana = browser(t);
  expect((await ana("/api/app/bug-reports")).status).toBe(401);
  await signUp(ana, "ana@example.com");
  expect((await ana("/api/app/bug-reports")).status).toBe(404);
  expect((await ana("/api/app/bug-reports", { json: {} })).status).toBe(404);
});

test("bug reports: someone from outside comes in through an invitation, then opens one and gets their DM with the agent", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  // The operator points the desk at that workspace and its agent (`BUG_REPORTS_ORG_ID`, `BUG_REPORTS_AGENT_ID`).
  Object.assign(t.config, { BUG_REPORTS_ORG_ID: orgId, BUG_REPORTS_AGENT_ID: agentId });

  const zeca = browser(t);
  await signUp(zeca, "zeca@example.com");
  expect(await (await zeca("/api/app/bug-reports")).json()).toEqual({
    agent: { id: agentId, name: "Dev", handle: "dev" },
    workspace: { id: orgId, name: "Acme" },
    member: false,
    channelId: null,
    voice: false,
  });

  // By invitation only (addendum "by invitation"): without one the door is shut.
  const shut = await zeca("/api/app/bug-reports", { json: {} });
  expect(shut.status).toBe(403);
  expect(((await shut.json()) as { error: { code: string } }).error.code).toBe("bug_report.invite_only");
  const [invite] = await createBugInvites(t.db, { orgId, agentId }, ["Zeca"]);
  const bad = await zeca("/api/app/bug-reports/invites/claim", { json: { token: "not-the-invitation" } });
  expect(bad.status).toBe(404);
  const claimed = await zeca("/api/app/bug-reports/invites/claim", { json: { token: invite?.token } });
  expect(await claimed.json()).toEqual({ outcome: "joined" });
  // The same link opened by someone else: spent.
  const rita = browser(t);
  await signUp(rita, "rita@example.com");
  const spent = await rita("/api/app/bug-reports/invites/claim", { json: { token: invite?.token } });
  expect(spent.status).toBe(409);

  const opened = await zeca("/api/app/bug-reports", { json: {} });
  expect(opened.status).toBe(200);
  const { channelId, ...rest } = (await opened.json()) as { channelId: string; orgId: string; agentId: string };
  expect(rest).toEqual({ orgId, agentId });
  expect(await (await zeca("/api/app/bug-reports")).json()).toMatchObject({ member: true, channelId });
  // For Zeca the workspace is only the page: it isn't among his workspaces; its owner keeps it.
  const orgsOf = async (b: typeof zeca) =>
    ((await (await b("/api/app/me")).json()) as { organizations: { id: string }[] }).organizations.map((o) => o.id);
  expect(await orgsOf(zeca)).not.toContain(orgId);
  expect(await orgsOf(owner)).toContain(orgId);

  // The report goes to that DM, as any message does, and only Zeca and the agent are in it.
  const posted = await zeca(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
    json: { body: "The send button does nothing on Safari" },
  });
  expect(posted.status).toBe(201);
  expect((await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`)).status).toBe(403);
});
