import { afterEach, beforeEach, expect, test } from "bun:test";
import { BOOT_PARTS } from "../src/routes/app/boot";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
});
afterEach(() => t.close());

test("GET …/boot requires auth, rejects non-members, and returns all 13 parts matching individual routes", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);

  expect((await t.app.request(`/api/app/organizations/${orgId}/boot`)).status).toBe(401);

  const stranger = browser(t);
  await signUp(stranger, "stranger@example.com");
  expect((await stranger(`/api/app/organizations/${orgId}/boot`)).status).toBe(404);

  const bootRes = await owner(`/api/app/organizations/${orgId}/boot`);
  expect(bootRes.status).toBe(200);
  const boot = (await bootRes.json()) as { parts: Record<string, { status: number; body: unknown }> };

  const names = Object.keys(BOOT_PARTS) as (keyof typeof BOOT_PARTS)[];
  expect(Object.keys(boot.parts).sort()).toEqual([...names].sort());

  for (const name of names) {
    const direct = await owner(`/api/app/organizations/${orgId}${BOOT_PARTS[name]}`);
    expect(boot.parts[name]?.status).toBe(direct.status);
    expect(boot.parts[name]?.body).toEqual(await direct.json());
  }

  const subsetRes = await owner(`/api/app/organizations/${orgId}/boot?parts=channels,roles,unknownPart`);
  expect(subsetRes.status).toBe(200);
  const subset = (await subsetRes.json()) as { parts: Record<string, unknown> };
  expect(Object.keys(subset.parts).sort()).toEqual(["channels", "roles"]);
});
