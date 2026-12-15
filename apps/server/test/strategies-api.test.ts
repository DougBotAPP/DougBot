import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;
afterEach(async () => {
  const current = t;
  t = undefined;
  await current?.close();
});

// The strategies people read (docs/adr/doug-0173-strategy-in-force.md): each where its conversation is theirs to read.
test("GET …/strategies: what holds with the ones before, and a private channel's only for who is in it", async () => {
  t = await createTestServer();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const member = await joinByInvitation(t, owner, orgId, "member@example.com");

  const made = await owner(`/api/app/organizations/${orgId}/channels`, {
    json: { name: "Diretoria", visibility: "private" },
  });
  const { id: privateId } = (await made.json()) as { id: string };

  const save = async (headline: string, over: Partial<typeof schema.contextItems.$inferInsert> = {}) => {
    const [row] = await (t as TestServer).db
      .insert(schema.contextItems)
      .values({
        orgId,
        kind: "decision",
        scopeType: "org",
        scopeId: orgId,
        content: headline,
        subjectKey: "padaria sol",
        strategy: { about: "Padaria Sol", headline, parts: [{ label: "Verba", value: "R$ 200" }], why: "Custo alto" },
        createdByKind: "person",
        ...over,
      })
      .returning();
    if (!row) throw new Error("not saved");
    return row;
  };
  const now = await save("Público novo");
  await save("Remarketing", { status: "archived", supersededBy: now.id, createdAt: new Date(Date.now() - 86_400_000) });
  await save("Abrir a filial", { subjectKey: "filial", channelIds: [privateId] });

  const read = async (who: typeof owner, org = orgId) => {
    const res = await who(`/api/app/organizations/${org}/strategies`);
    if (res.status !== 200) return res.status;
    const { strategies } = (await res.json()) as {
      strategies: { current: { headline: string } | null; history: { headline: string; endedBecause: string }[] }[];
    };
    return strategies.map((s) => [s.current?.headline, ...s.history.map((h) => `${h.headline}: ${h.endedBecause}`)]);
  };
  expect((await read(owner)) as unknown[]).toHaveLength(2);
  expect(await read(member)).toEqual([["Público novo", "Remarketing: Custo alto"]]);
  // A workspace they are not in.
  expect(await read(member, crypto.randomUUID())).toBe(403);
});
