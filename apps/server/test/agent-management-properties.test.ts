import { afterEach, expect, test } from "bun:test";
import { type Browser, browser, joinByInvitation, seedOrg, serverEach, signUp } from "./harness";

const server = serverEach(afterEach);

async function makers() {
  const t = await server();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  const maker = await joinByInvitation(t, owner, orgId, "maker@example.com");
  const { user } = (await (await maker("/api/app/me")).json()) as { user: { id: string } };
  const role = await owner(`${base}/roles`, { json: { name: "Makers", permissions: ["create_agents"] } });
  const { id } = (await role.json()) as { id: string };
  const assigned = await owner(`${base}/members/${user.id}/roles`, { method: "PUT", json: { roleIds: [id] } });
  expect(assigned.ok).toBe(true);
  return { owner, maker, makerId: user.id, agentId, base };
}

test("41ea95229f 743f3d7a4a: create preserves chosen brakes and uses the caller's permissions even with a different owner", async () => {
  const { owner, maker, makerId, agentId, base } = await makers();
  const path = `${base}/agents`;
  let n = 0;
  const created = [];
  for (const costly of ["ask", "go"])
    for (const callAgents of ["none", "some", "all"]) {
      const handle = `check${++n}`;
      const brakes = {
        costly,
        callAgents,
        callAgentIds: [agentId, agentId],
        maxPrsPerHour: n % 2 ? 0 : 50,
        maxUnrequested: n % 2 ? 20 : 1,
      };
      const input = { name: handle, handle, brakes };
      const refused = await maker(path, { json: input });
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain("brakes");
      const saved = await owner(path, { json: { ...input, ownerUserId: n % 2 ? makerId : null } });
      expect(saved.status).toBe(201);
      const expected = { handle, brakes: { ...brakes, callAgentIds: [agentId] }, canTalk: true };
      expect(await saved.json()).toMatchObject(expected);
      created.push(expected);
    }
  const { agents } = (await (await owner(path)).json()) as { agents: { handle: string }[] };
  for (const expected of created) expect(agents.find((a) => a.handle === expected.handle)).toMatchObject(expected);
});

test("5910612124: owners with Create agents can replace visible channels without dropping hidden ones", async () => {
  const { owner, maker, base, agentId } = await makers();
  const made = await maker(`${base}/agents`, { json: { name: "Iris", handle: "iris" } });
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as { id: string };
  const room = async (name: string, visibility: string) => {
    const res = await owner(`${base}/channels`, { json: { name, visibility } });
    expect(res.ok).toBe(true);
    return ((await res.json()) as { id: string }).id;
  };
  const hidden = await room("private-room", "private");
  const open = await room("open-room", "public");
  const put = (who: Browser, agent: string, ids: string[]) =>
    who(`${base}/agents/${agent}/channels`, {
      method: "PUT",
      json: { channels: ids.map((channelId) => ({ channelId })) },
    });
  const list = async (who: Browser) => {
    const data = (await (await who(`${base}/agents/${id}/channels`)).json()) as { channels: { id: string }[] };
    return data.channels.map((c) => c.id).sort();
  };
  expect((await put(owner, id, [hidden])).status).toBe(200);
  expect((await put(maker, id, [open])).status).toBe(403);
  expect((await maker(`${base}/channels/${open}/join`, { json: {} })).status).toBe(204);
  for (const visible of [[open], [], [open]]) {
    expect((await put(maker, agentId, visible)).status).toBe(403);
    expect((await put(maker, id, visible)).status).toBe(200);
    expect(await list(maker)).toEqual(visible);
    expect((await put(maker, id, await list(maker))).status).toBe(200);
    expect(await list(owner)).toEqual([...visible, hidden].sort());
  }
});
