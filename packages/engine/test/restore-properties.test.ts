import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  archiveAgent,
  archiveChannel,
  archivedAgentsPrompt,
  channelMembersDetail,
  createAgent,
  createChannel,
  createOrganization,
  createRole,
  currentHandles,
  deleteAgent,
  deleteChannel,
  enableCaches,
  ForbiddenError,
  listAgents,
  listArchivedChannels,
  listChannelMembers,
  listChannels,
  listFormerAgents,
  listMessages,
  loadTeam,
  NEW_AGENT_DEFAULTS,
  NotFoundError,
  openAgentDm,
  openDm,
  openPersonAgentDm,
  postPersonMessage,
  removeChannelMember,
  requireChannelAccess,
  routineRoomKey,
  setChannelOverride,
  setMemberRoles,
  unarchiveAgent,
  unarchiveChannel,
  updateAgent,
} from "../src";
import { getChannelMembersCached } from "../src/channel-cache";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const open = f;
  f = undefined;
  enableCaches(false);
  await open?.close();
});

test("ae91194337 123d8373b4: identical handles and channel names in two workspaces restore independently", async () => {
  f = await setup();
  const { db, org, owner, agent } = f;
  const { organization: other } = await createOrganization(db, owner.id, { name: "Other" });
  const copy = await createAgent(
    db,
    owner.id,
    other.id,
    { name: agent.name, handle: agent.handle },
    NEW_AGENT_DEFAULTS,
  );
  const here = await createChannel(db, owner.id, org.id, { name: "release" });
  const there = await createChannel(db, owner.id, other.id, { name: here.name });
  const pairs = [
    { orgId: org.id, bot: agent, room: here, wrongOrg: other.id },
    { orgId: other.id, bot: copy, room: there, wrongOrg: org.id },
  ];
  for (const { orgId, bot, room } of pairs) {
    await archiveAgent(db, owner.id, orgId, bot.id);
    await archiveChannel(db, owner.id, orgId, room.id);
  }
  // The same person manages both workspaces, so a permission check alone cannot catch a swapped id.
  for (const { orgId, bot, room, wrongOrg } of pairs) {
    await expect(unarchiveAgent(db, owner.id, wrongOrg, bot.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(unarchiveChannel(db, owner.id, wrongOrg, room.id)).rejects.toBeInstanceOf(NotFoundError);
    const former = async () => (await listFormerAgents(db, owner.id, orgId)).map((a) => a.id);
    const archived = async () => (await listArchivedChannels(db, owner.id, orgId)).map((c) => c.id);
    expect(await former()).toEqual([bot.id]);
    expect(await archived()).toEqual([room.id]);
    await unarchiveAgent(db, owner.id, orgId, bot.id);
    await unarchiveChannel(db, owner.id, orgId, room.id);
    expect(await former()).toEqual([]);
    expect(await archived()).toEqual([]);
  }
});

test("123d8373b4: the archive list and restoration follow current membership, role grants and personal exceptions", async () => {
  f = await setup();
  const { db, pubsub, org, owner } = f;
  const creator = await addMember(db, org.id, "member", "creator");
  const lead = await addMember(db, org.id, "member", "lead");
  const reader = await addMember(db, org.id, "member", "reader");
  const role = await createRole(db, owner.id, org.id, { name: "Leads", permissions: [] });
  for (const user of [lead, reader]) await setMemberRoles(db, owner.id, org.id, user.id, [role.id]);
  for (const visibility of ["public", "private"] as const) {
    const room = await createChannel(db, creator.id, org.id, { name: visibility, visibility, topic: "Release" });
    for (const user of [lead, reader]) await addChannelMember(db, creator.id, org.id, room.id, { userId: user.id });
    await setChannelOverride(db, owner.id, org.id, room.id, {
      target: { type: "role", id: role.id },
      allow: ["manage_channels"],
      deny: [],
    });
    await setChannelOverride(db, owner.id, org.id, room.id, {
      target: { type: "person", id: reader.id },
      allow: [],
      deny: ["manage_channels", "post"],
    });
    const archived = (userId: string) => listArchivedChannels(db, userId, org.id);
    const restore = (userId: string) => unarchiveChannel(db, userId, org.id, room.id);
    const refused = async (userId: string) => {
      expect(await archived(userId)).toEqual([]);
      await expect(restore(userId)).rejects.toBeInstanceOf(ForbiddenError);
    };
    await archiveChannel(db, creator.id, org.id, room.id);
    const offered = await archived(owner.id);
    expect(offered).toMatchObject([{ id: room.id, name: room.name, topic: room.topic, visibility }]);
    for (const user of [creator, lead]) expect(await archived(user.id)).toEqual(offered);
    await refused(reader.id);
    await setMemberRoles(db, owner.id, org.id, lead.id, []);
    await refused(lead.id);
    await setMemberRoles(db, owner.id, org.id, lead.id, [role.id]);
    expect(await archived(lead.id)).toEqual(offered);
    await restore(lead.id);
    expect((await requireChannelAccess(db, reader.id, org.id, room.id)).channel.id).toBe(room.id);
    await expect(postPersonMessage({ db, pubsub }, reader.id, org.id, room.id, { body: "Hi" })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await removeChannelMember(db, owner.id, org.id, room.id, { userId: creator.id });
    await archiveChannel(db, lead.id, org.id, room.id);
    await refused(creator.id);
    await restore(owner.id);
    await expect(requireChannelAccess(db, creator.id, org.id, room.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await archived(owner.id)).toEqual([]);
  }
});

test("ae91194337 1cd3cad8b3 206c888d3e: both restore orders preserve membership and wake the renamed agent only when both are back", async () => {
  f = await setup();
  const { db, pubsub, org, owner, agent } = f;
  const editor = await addMember(db, org.id, "member", "editor");
  const role = await createRole(db, owner.id, org.id, { name: "Managers", permissions: ["manage_agents"] });
  await updateAgent(db, owner.id, org.id, agent.id, { name: "Ada", handle: "ada" });
  enableCaches();
  for (const first of ["agent", "channel"]) {
    const room = await createChannel(db, owner.id, org.id, { name: first });
    await addChannelMember(db, owner.id, org.id, room.id, { agentId: agent.id, autoReply: false });
    const post = (body: string) => postPersonMessage({ db, pubsub }, owner.id, org.id, room.id, { body });
    const root = await post("Original");
    const roster = async (active: boolean) => {
      const expected = active ? [agent.id] : [];
      const listed = await listChannelMembers(db, owner.id, org.id, room.id);
      expect(listed.filter((m) => m.type === "agent").map((m) => m.id)).toEqual(expected);
      const details = await channelMembersDetail(db, org.id, room.id);
      expect(details.filter((m) => m.agentId).map((m) => [m.agentId, m.autoReply])).toEqual(
        expected.map((id) => [id, false]),
      );
      const members = await getChannelMembersCached(db, org.id, room.id);
      expect(members.flatMap((m) => m.agentId ?? [])).toEqual(expected);
      expect((await loadTeam(db, org.id)).map((a) => a.id)).toEqual(expected);
      expect(await currentHandles(db, org.id, ["dev"])).toEqual([active ? "ada" : "dev"]);
      expect((await archivedAgentsPrompt(db, org.id, ["@ada"])).includes("@ada")).toBe(!active);
    };
    await roster(true);
    await archiveAgent(db, owner.id, org.id, agent.id);
    await roster(false);
    expect((await post("@ada @dev")).mentionedAgentIds).toEqual([]);
    await archiveChannel(db, owner.id, org.id, room.id);
    const restore = () => unarchiveAgent(db, editor.id, org.id, agent.id);
    expect(await listFormerAgents(db, editor.id, org.id)).toMatchObject([{ id: agent.id, canManage: false }]);
    await expect(restore()).rejects.toBeInstanceOf(ForbiddenError);
    await setMemberRoles(db, owner.id, org.id, editor.id, [role.id]);
    expect(await listFormerAgents(db, editor.id, org.id)).toMatchObject([{ id: agent.id, canManage: true }]);
    if (first === "agent") {
      await restore();
      await expect(post("@ada")).rejects.toBeInstanceOf(NotFoundError);
      await unarchiveChannel(db, owner.id, org.id, room.id);
    } else {
      await unarchiveChannel(db, owner.id, org.id, room.id);
      expect((await post("@dev @ada")).mentionedAgentIds).toEqual([]);
      await restore();
    }
    await roster(true);
    expect((await listMessages(db, owner.id, org.id, room.id)).map((m) => m.id)).toContain(root.id);
    const message = await post(first === "agent" ? "@dev" : "@ada");
    expect(message.mentionedAgentIds).toEqual([agent.id]);
    const runs = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.channelId, room.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ agentId: agent.id, triggerMessageId: message.id, trigger: "mention" });
    await setMemberRoles(db, owner.id, org.id, editor.id, []);
  }
});

test("ae91194337 123d8373b4: channel restoration cannot reopen a deleted agent's DM or internal conversations", async () => {
  f = await setup();
  const { db, pubsub, org, owner, agent } = f;
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const fields = { orgId: org.id, archivedAt: new Date(), visibility: "private" as const };
  const internal = await db
    .insert(schema.channels)
    .values([
      { ...fields, kind: "task", name: "task" },
      { ...fields, kind: "file", name: "file" },
      { ...fields, kind: "channel", name: "routine", dmKey: routineRoomKey(agent.id, crypto.randomUUID()) },
    ])
    .returning({ id: schema.channels.id });
  await archiveAgent(db, owner.id, org.id, agent.id);
  await deleteAgent({ db, pubsub }, owner.id, org.id, agent.id);
  await expect(unarchiveAgent(db, owner.id, org.id, agent.id)).rejects.toBeInstanceOf(NotFoundError);
  expect(await listArchivedChannels(db, owner.id, org.id)).toEqual([]);
  for (const { id } of [dm, ...internal]) {
    await expect(unarchiveChannel(db, owner.id, org.id, id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(requireChannelAccess(db, owner.id, org.id, id)).rejects.toBeInstanceOf(NotFoundError);
  }
});

test("ae91194337: a successful deletion keeps an agent off the team even if Undo races it", async () => {
  f = await setup();
  const { db, pubsub, org, owner, agent } = f;
  await archiveAgent(db, owner.id, org.id, agent.id);
  const restoreFromList = async () => {
    const former = await listFormerAgents(db, owner.id, org.id);
    if (former.some((a) => a.id === agent.id && a.canManage)) await unarchiveAgent(db, owner.id, org.id, agent.id);
  };
  const [deleted, undo] = await Promise.allSettled([
    deleteAgent({ db, pubsub }, owner.id, org.id, agent.id),
    restoreFromList(),
  ]);
  expect(deleted.status).toBe("fulfilled");
  if (undo.status === "rejected") expect(undo.reason).toBeInstanceOf(NotFoundError);
  expect((await listAgents(db, owner.id, org.id)).map((a) => a.id)).not.toContain(agent.id);
  expect(await listFormerAgents(db, owner.id, org.id)).toMatchObject([{ id: agent.id, deleted: true }]);
});

test("123d8373b4: a successful deletion keeps a channel closed even if Undo races it", async () => {
  f = await setup();
  const { db, pubsub, org, owner } = f;
  const room = await createChannel(db, owner.id, org.id, { name: "plans" });
  await archiveChannel(db, owner.id, org.id, room.id);
  const [deleted, undo] = await Promise.allSettled([
    deleteChannel({ db, pubsub }, owner.id, org.id, room.id, room.name),
    unarchiveChannel(db, owner.id, org.id, room.id),
  ]);
  expect(deleted.status).toBe("fulfilled");
  if (undo.status === "rejected") expect(undo.reason).toBeInstanceOf(NotFoundError);
  expect((await listChannels(db, owner.id, org.id)).map((c) => c.id)).not.toContain(room.id);
  expect(await listArchivedChannels(db, owner.id, org.id)).toEqual([]);
  await expect(requireChannelAccess(db, owner.id, org.id, room.id)).rejects.toBeInstanceOf(NotFoundError);
});

// 89d5351474 moved the permission check before the limit and removed per-row round trips.
test("123d8373b4: newer archives I cannot restore never crowd my own channel out of the list", async () => {
  f = await setup();
  const { db, org, owner } = f;
  const creator = await addMember(db, org.id, "member");
  const mine = await createChannel(db, creator.id, org.id, { name: "mine" });
  await archiveChannel(db, creator.id, org.id, mine.id);
  const archived = () => listArchivedChannels(db, creator.id, org.id);
  const { result: before, queries } = await countQueries(archived);
  expect(before.map((c) => c.id)).toEqual([mine.id]);

  // Fill the first 200 positions with channels this person joined but cannot manage.
  const since = Date.now();
  const newer = await db
    .insert(schema.channels)
    .values(
      Array.from({ length: 200 }, (_, i) => ({
        orgId: org.id,
        name: `other-${i}`,
        createdByUserId: owner.id,
        archivedAt: new Date(since + i + 1),
      })),
    )
    .returning({ id: schema.channels.id });
  await db
    .insert(schema.channelMembers)
    .values(
      newer.flatMap(({ id }) => [owner, creator].map(({ id: userId }) => ({ orgId: org.id, channelId: id, userId }))),
    );
  const full = await countQueries(archived);
  expect(full.result).toEqual(before);
  expect(full.queries).toBeLessThanOrEqual(queries);
  // The workspace owner may restore all 201 and sees the most recent 200 in reverse order.
  const page = await listArchivedChannels(db, owner.id, org.id);
  expect(page.map((c) => c.name)).toEqual(Array.from({ length: 200 }, (_, i) => `other-${199 - i}`));
  await unarchiveChannel(db, creator.id, org.id, mine.id);
  expect(await archived()).toEqual([]);
});

test("ae91194337: a delayed task cannot recreate a deleted participant's DMs, in either direction", async () => {
  f = await setup();
  const { db, org, owner, agent, pubsub } = f;
  const person = await addMember(db, org.id, "member");
  const other = async (handle: string) =>
    createAgent(db, owner.id, org.id, { name: handle, handle }, NEW_AGENT_DEFAULTS);
  const known = await other("known");
  const fresh = await other("fresh");
  const human = (userId: string) => openPersonAgentDm(db, org.id, userId, agent.id);
  const pair = (a: string, b: string) => openAgentDm(db, org.id, a, b);
  const shared = await human(owner.id);
  const privateDm = await pair(agent.id, known.id);
  await deleteAgent({ db, pubsub }, owner.id, org.id, agent.id);
  const snapshot = () =>
    db.select().from(schema.channels).where(eq(schema.channels.orgId, org.id)).orderBy(schema.channels.id);
  const before = await snapshot();
  const calls = [
    () => human(owner.id),
    () => human(person.id),
    ...[known, fresh].flatMap((b) => [() => pair(agent.id, b.id), () => pair(b.id, agent.id)]),
  ];
  for (const open of calls) await expect(open()).rejects.toBeInstanceOf(NotFoundError);
  expect(await snapshot()).toEqual(before);
  for (const dm of [shared, privateDm]) expect(before.find((c) => c.id === dm.id)?.archivedAt).toBeInstanceOf(Date);
});
