import { afterEach, expect, test } from "bun:test";
import { addChannelMember, askAdmins, ConflictError, createChannel, listNotifications } from "../src";
import { addMember, type Fixture, setupEach } from "./fixtures";

const setup = setupEach(afterEach);

const deps = (f: Fixture) => ({ db: f.db, pubsub: f.pubsub });
const asks = async (f: Fixture, userId: string) =>
  (await listNotifications(deps(f), userId, f.org.id)).items.filter((n) => n.kind === "admin_ask");

test("an ask to add an agent to a channel reaches who manages channels, merges, and is done once it's added", async () => {
  const f = await setup();
  const bia = await addMember(f.db, f.org.id, "member", "bia");
  const room = await createChannel(f.db, f.owner.id, f.org.id, { name: "squad" });
  const ask = { what: "channel_agent" as const, channelId: room.id, agentId: f.agent.id };

  expect(await askAdmins(deps(f), bia.id, f.org.id, ask)).toEqual({ sent: 1 });
  await askAdmins(deps(f), bia.id, f.org.id, ask);
  const [row, ...more] = await asks(f, f.owner.id);
  expect(more).toEqual([]);
  expect(row).toMatchObject({
    waiting: true,
    source: { channelId: room.id, agentId: f.agent.id, label: "squad" },
    latest: { reason: "channel_agent" },
    actors: [{ type: "user", id: bia.id }],
  });

  await addChannelMember(f.db, f.owner.id, f.org.id, room.id, { agentId: f.agent.id }, { pubsub: f.pubsub });
  expect(await asks(f, f.owner.id)).toEqual([]);
});

test("someone who may do it is told to, and a webhook ask names its service", async () => {
  const f = await setup();
  await expect(askAdmins(deps(f), f.owner.id, f.org.id, { what: "create_agents" })).rejects.toBeInstanceOf(
    ConflictError,
  );
  const bia = await addMember(f.db, f.org.id, "member", "bia");
  await askAdmins(deps(f), bia.id, f.org.id, { what: "webhook", provider: "github" });
  expect((await asks(f, f.owner.id))[0]).toMatchObject({
    waiting: false,
    latest: { reason: "webhook", title: "GitHub" },
  });
});
