import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("PUT /me/chat persists personal devQueue isolated per member and validates payload", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);

  const member = browser(t);
  await signUp(member, "member@example.com");
  const invite = await owner(`/api/app/organizations/${orgId}/invitations`, {
    json: { email: "member@example.com", role: "member" },
  });
  expect(invite.status).toBe(201);
  const { url } = (await invite.json()) as { url: string };
  const token = url.split("/invite/")[1];
  expect(token).toBeTruthy();
  const accept = await member(`/api/app/invitations/${token}/accept`, { json: {} });
  expect(accept.status).toBe(200);

  const m1 = uuid(1);
  const m2 = uuid(2);

  // Invalid UUID rejected by Zod schema.
  const bad = await owner(`/api/app/organizations/${orgId}/me/chat`, {
    method: "PUT",
    json: { devQueue: { loja: ["not-a-uuid"] } },
  });
  expect(bad.status).toBe(400);

  // Valid queue saved for owner only.
  const put = await owner(`/api/app/organizations/${orgId}/me/chat`, {
    method: "PUT",
    json: { devQueue: { " Loja ": [m2, m1] } },
  });
  expect(put.status).toBe(200);
  expect(await put.json()).toMatchObject({ devQueue: { loja: [m2, m1] } });

  const ownerMe = (await (await owner("/api/app/me")).json()) as {
    organizations: Array<{ id: string; chatPrefs?: { devQueue?: Record<string, string[]> } }>;
  };
  expect(ownerMe.organizations.find((o) => o.id === orgId)?.chatPrefs?.devQueue).toEqual({
    loja: [m2, m1],
  });

  // Other member does NOT see owner's private queue.
  const memberMe = (await (await member("/api/app/me")).json()) as {
    organizations: Array<{ id: string; chatPrefs?: { devQueue?: Record<string, string[]> } }>;
  };
  const memberOrg = memberMe.organizations.find((o) => o.id === orgId);
  expect(memberOrg).toBeDefined();
  expect(memberOrg?.chatPrefs?.devQueue).toBeUndefined();

  // Clearing queue persists cleanly.
  const cleared = await owner(`/api/app/organizations/${orgId}/me/chat`, {
    method: "PUT",
    json: { devQueue: {} },
  });
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toMatchObject({ devQueue: {} });
});
