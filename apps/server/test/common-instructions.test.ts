import { afterEach, expect, test } from "bun:test";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;
afterEach(async () => {
  const current = t;
  t = undefined;
  await current?.close();
});

test("common instructions, group instructions, skipCommonInstructions and quick team rules API", async () => {
  t = await createTestServer();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, agentId } = await seedOrg(owner);

  const member = await joinByInvitation(t, owner, orgId, "member@example.com");

  const api = (client: typeof owner, path: string, init?: Parameters<typeof owner>[1]) =>
    client(`/api/app/organizations/${orgId}${path}`, init);

  // Reading returns empty initially with appropriate edit capability per role.
  const initialOwner = (await (await api(owner, "/common-instructions")).json()) as {
    instructions: string;
    canEdit: boolean;
  };
  expect(initialOwner).toEqual({ instructions: "", canEdit: true });

  const initialMember = (await (await api(member, "/common-instructions")).json()) as {
    instructions: string;
    canEdit: boolean;
  };
  expect(initialMember).toEqual({ instructions: "", canEdit: false });

  // Plain member cannot overwrite workspace common instructions; owner can.
  expect((await api(member, "/common-instructions", { method: "PUT", json: { instructions: "Bypass" } })).status).toBe(
    403,
  );

  const put = await api(owner, "/common-instructions", {
    method: "PUT",
    json: { instructions: "  Always respond clearly.  " },
  });
  expect(put.status).toBe(200);
  expect(await put.json()).toEqual({ instructions: "Always respond clearly.", canEdit: true });

  expect(
    (
      await api(owner, "/common-instructions", {
        method: "PUT",
        json: { instructions: "a".repeat(20_001) },
      })
    ).status,
  ).toBe(400);

  // Agent group instructions can be created and updated.
  const createdGroup = await api(owner, "/agent-groups", {
    method: "POST",
    json: { name: "Suporte", agentIds: [agentId], instructions: "Greet customers warmly." },
  });
  expect(createdGroup.status).toBe(201);
  const { groups: createdList } = (await createdGroup.json()) as {
    groups: { id: string; name: string; instructions: string }[];
  };
  expect(createdList[0]).toMatchObject({ name: "Suporte", instructions: "Greet customers warmly." });

  const groupId = createdList[0]?.id ?? "";
  const updatedGroup = await api(owner, `/agent-groups/${groupId}`, {
    method: "PATCH",
    json: { instructions: "Escalate billing issues promptly." },
  });
  expect(updatedGroup.status).toBe(200);
  const { groups: updatedList } = (await updatedGroup.json()) as {
    groups: { id: string; instructions: string }[];
  };
  expect(updatedList[0]?.instructions).toBe("Escalate billing issues promptly.");

  // Agent skipCommonInstructions updates and persists on agent listings.
  const patchedAgent = await api(owner, `/agents/${agentId}`, {
    method: "PATCH",
    json: { skipCommonInstructions: true },
  });
  expect(patchedAgent.status).toBe(200);
  expect(await patchedAgent.json()).toMatchObject({ id: agentId, skipCommonInstructions: true });

  const { agents } = (await (await api(owner, "/agents")).json()) as {
    agents: { id: string; skipCommonInstructions?: boolean }[];
  };
  expect(agents.find((a) => a.id === agentId)?.skipCommonInstructions).toBe(true);

  // Quick team rule creation (`+ Adicionar regra do time`) stores an org-wide preference shown in /team-memories.
  const addRule = await api(owner, "/context-items", {
    json: { kind: "preference", content: "Never share internal SLA numbers." },
  });
  expect(addRule.status).toBe(201);
  const { memories } = (await (await api(owner, "/team-memories")).json()) as {
    memories: { text: string; kind: string }[];
  };
  expect(memories).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "preference", text: "Never share internal SLA numbers." }),
    ]),
  );
});
