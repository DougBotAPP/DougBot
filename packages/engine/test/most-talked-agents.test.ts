import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { mostTalkedAgents, openDm } from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

test("the agents I write to most: my own messages in their DM or naming them, the last 30 days, mine alone", async () => {
  f = await setup();
  const { db, org, owner } = f;
  const bia = await addMember(db, org.id, "member", "bia");
  const [other, third] = await db
    .insert(schema.agents)
    .values(
      ["outra", "terceira"].map((handle) => ({
        orgId: org.id,
        name: handle,
        handle,
        role: "Teste",
        model: f.agent.model,
        credentialId: f.agent.credentialId,
        ownerUserId: owner.id,
      })),
    )
    .returning();
  if (!other || !third) throw new Error("no agents");
  expect(await mostTalkedAgents(db, owner.id, org.id)).toEqual({ talked: [], recent: [] });

  const write = async (userId: string, channelId: string, rows: Partial<typeof schema.messages.$inferInsert>[]) =>
    db.insert(schema.messages).values(
      rows.map((row) => ({
        orgId: org.id,
        channelId,
        authorType: "person" as const,
        authorUserId: userId,
        body: "oi",
        ...row,
      })),
    );
  const withFirst = await openDm(db, owner.id, org.id, { agentId: f.agent.id });
  const withOther = await openDm(db, owner.id, org.id, { agentId: other.id });
  const withThird = await openDm(db, owner.id, org.id, { agentId: third.id });
  await write(owner.id, withFirst.id, [{}]);
  // Named in its own DM counts once; named in a channel counts like a message to it.
  await write(owner.id, withOther.id, [{ mentionedAgentIds: [other.id] }]);
  await write(owner.id, f.general.id, [{ mentionedAgentIds: [other.id] }, {}]);
  // Old messages, deleted ones and a routine's brief in my name are not me talking to it now.
  const old = new Date(Date.now() - 40 * 86_400_000);
  await write(owner.id, withThird.id, [
    { createdAt: old },
    { createdAt: old },
    { deletedAt: new Date() },
    { meta: { routine: { id: "r" } } },
    { meta: { routine: { id: "r" } } },
  ]);
  expect(await mostTalkedAgents(db, owner.id, org.id)).toEqual({
    talked: [other.id, f.agent.id],
    recent: [other.id, f.agent.id],
  });
  await write(owner.id, withFirst.id, [{}, {}]);
  // One message now to the one I hadn't written to lately: the latest, not the most.
  await write(owner.id, withThird.id, [{ createdAt: new Date(Date.now() + 1000) }]);
  expect(await mostTalkedAgents(db, owner.id, org.id)).toEqual({
    talked: [f.agent.id, other.id, third.id],
    recent: [third.id, f.agent.id, other.id],
  });
  // Someone else's habits are theirs.
  expect(await mostTalkedAgents(db, bia.id, org.id)).toEqual({ talked: [], recent: [] });
});
