import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, pairComputer, seedOrg, signUp, type TestServer } from "./harness";

// A person's own computers across their workspaces (docs/adr/doug-0160-cross-machine-agent-channels.md): listed with
// where they are, brought into another workspace and taken out, and only by whoever paired them.

let t: TestServer;
afterEach(async () => {
  await t.close();
});

const RUNNER = { hostname: "note", os: "darwin", arch: "arm64", version: "0.1.0", protocol: 1, workspace: "/srv/x" };

async function start() {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, reply: () => ({ chunks: ["ok"] }) });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const home = await seedOrg(owner);
  // A second workspace someone else made, which the same person joins: the PC's and the notebook's account.
  const cat = browser(t);
  await signUp(cat, "cat@example.com");
  const other = (await (
    await cat("/api/app/organizations", { json: { name: "Side", context: "Side work." } })
  ).json()) as {
    organization: { id: string };
  };
  const otherId = other.organization.id;
  await joinByInvitation(t, cat, otherId, "owner@example.com", { as: owner });
  const homeApi = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${home.orgId}${path}`, init);
  const otherApi = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${otherId}${path}`, init);
  return { owner, cat, home, otherId, homeApi, otherApi };
}

test("my computers in other workspaces: listed, brought in, refused when already here, taken out", async () => {
  const { owner, home, otherId, homeApi, otherApi } = await start();
  const notebook = await pairComputer(t, homeApi, RUNNER, { name: "Notebook" });

  // A session is required; the list reads from the workspace asked about.
  expect((await t.app.request(`/api/app/account/machines?orgId=${otherId}`)).status).toBe(401);
  const listed = await owner(`/api/app/account/machines?orgId=${otherId}`);
  expect(listed.status).toBe(200);
  const { machines } = (await listed.json()) as { machines: { id: string; state: string; orgId: string }[] };
  expect(machines).toEqual([
    expect.objectContaining({ id: notebook.machineId, name: "Notebook", orgId: home.orgId, state: "available" }),
  ]);
  // From its own workspace it reads as native.
  const native = (await (await owner(`/api/app/account/machines?orgId=${home.orgId}`)).json()) as {
    machines: { id: string; state: string }[];
  };
  expect(native.machines.find((m) => m.id === notebook.machineId)?.state).toBe("native");

  // Its own workspace can't bring it again.
  const same = await homeApi("/machine-links", { json: { machineId: notebook.machineId } });
  expect(same.status).toBe(400);

  const made = await otherApi("/machine-links", { json: { machineId: notebook.machineId } });
  expect(made.status).toBe(200);
  expect(((await made.json()) as { link: unknown }).link).toMatchObject({
    machineId: notebook.machineId,
    name: "Notebook",
    sourceOrgId: home.orgId,
    canRemove: true,
  });
  const links = (await (await otherApi("/machine-links")).json()) as { links: { machineId: string }[] };
  expect(links.links.map((l) => l.machineId)).toEqual([notebook.machineId]);
  const after = (await (await owner(`/api/app/account/machines?orgId=${otherId}`)).json()) as {
    machines: { id: string; state: string }[];
  };
  expect(after.machines.find((m) => m.id === notebook.machineId)?.state).toBe("linked");

  expect((await otherApi(`/machine-links/${notebook.machineId}`, { method: "DELETE" })).status).toBe(204);
  expect(((await (await otherApi("/machine-links")).json()) as { links: unknown[] }).links).toEqual([]);
});

test("someone else's computer can't be brought, and a member can't take out what they didn't bring", async () => {
  const { owner, home, otherId, homeApi, otherApi, cat } = await start();
  const notebook = await pairComputer(t, homeApi, RUNNER, { name: "Notebook" });
  await otherApi("/machine-links", { json: { machineId: notebook.machineId } });

  const bia = await joinByInvitation(t, cat, otherId, "bia@example.com");
  await joinByInvitation(t, owner, home.orgId, "bia@example.com", { as: bia });
  const biaOther = (path: string, init?: Parameters<typeof bia>[1]) =>
    bia(`/api/app/organizations/${otherId}${path}`, init);
  // Not hers: as if it didn't exist.
  expect((await biaOther("/machine-links", { json: { machineId: notebook.machineId } })).status).toBe(404);
  expect((await biaOther(`/machine-links/${notebook.machineId}`, { method: "DELETE" })).status).toBe(403);
  // The link stays for its owner.
  const links = (await (await otherApi("/machine-links")).json()) as { links: { machineId: string }[] };
  expect(links.links.map((l) => l.machineId)).toEqual([notebook.machineId]);
});
