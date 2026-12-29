import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  createChannel,
  createRole,
  listChannelSummaries,
  listChannels,
  RIGHT_HAND,
  rightHandPrompt,
  setMemberRoles,
} from "../src";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);

test("13fa6f5734: sidebar, lookup and capped directory share visibility and order before any limit", async () => {
  const { db, org, owner } = await setup();
  const orgId = org.id;
  const person = await addMember(db, orgId, "member", "bia");
  const role = await createRole(db, owner.id, orgId, { name: "Editorial" });
  const rooms = await db
    .insert(schema.channels)
    .values(
      Array.from({ length: 64 }, (_, i) => ({
        orgId,
        name: `room-${String(i).padStart(2, "0")}`,
        topic: `Description ${i}`,
        position: i % 5,
        visibility: i & 1 ? ("public" as const) : ("private" as const),
        audienceRoleIds: i & 2 ? [role.id] : [],
        kind: i & 4 ? ("dm" as const) : ("channel" as const),
        archivedAt: i & 8 ? new Date() : null,
        deletedAt: i & 16 ? new Date() : null,
      })),
    )
    .returning();
  await db
    .insert(schema.channelMembers)
    .values(rooms.slice(32).map((r) => ({ orgId, channelId: r.id, userId: person.id })));
  for (const [phase, roles] of [[], [role.id], []].entries()) {
    await setMemberRoles(db, owner.id, orgId, person.id, roles);
    for (const user of [owner, person]) {
      const sidebar = await listChannels(db, user.id, orgId);
      const expected = sidebar.map(({ id, name, topic, visibility, categoryId, isMember }) => ({
        id,
        name,
        topic,
        visibility,
        categoryId,
        isMember,
      }));
      const directory = await listChannelSummaries(db, user.id, orgId);
      expect(directory).toEqual(expected);
      const archived = await listChannelSummaries(db, user.id, orgId, { archived: true });
      for (const [i, room] of rooms.entries()) {
        // Removing the role also removes seats in private channels limited to that role (ADR 0125).
        const joined = i >= 32 && !(phase === 2 && !(i & 1) && i & 2);
        const visible = !(i & 20) && (user === owner || !!(i & 1) || joined || (!!(i & 2) && roles.length > 0));
        expect(directory.some((r) => r.id === room.id)).toBe(visible && !(i & 8));
        expect(archived.some((r) => r.id === room.id)).toBe(visible && !!(i & 8));
      }
      for (const limit of [0, 1, 3, 40])
        expect(await listChannelSummaries(db, user.id, orgId, { limit })).toEqual(expected.slice(0, limit));
      for (const name of ["room-00", "room-02", "room-32", "room-48", "missing"])
        expect(await listChannelSummaries(db, user.id, orgId, { name, limit: 1 })).toEqual(
          expected.filter((r) => r.name === name),
        );
    }
  }
  await expect(listChannelSummaries(db, "not-a-member", orgId)).rejects.toThrow();
});

test("025fa86081: only the requester's DM names private channels, apps and absolute budgets", async () => {
  const { db, org, owner, agent } = await setup({ rightHand: true });
  const orgId = org.id;
  const [doug] = await db
    .select()
    .from(schema.agents)
    .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.builtin, RIGHT_HAND)));
  if (!doug) throw Error("missing right hand");
  await db.insert(schema.connectorConnections).values({
    orgId,
    connector: "linear",
    toolPrefix: "linear",
    label: "SecretApp",
    serverUrl: "https://linear.example.com/mcp",
    authType: "none",
  });
  for (const visibility of ["private", "public"] as const) {
    const channel = await createChannel(db, owner.id, orgId, { name: `team-${visibility}`, visibility });
    await addChannelMember(db, owner.id, orgId, channel.id, { agentId: agent.id });
  }
  for (const inDm of [false, true, false]) {
    const prompt = await rightHandPrompt({ db }, { orgId, agent: doug, personId: owner.id, inDm });
    for (const marker of ["#team-private", "SecretApp", "US$"]) expect(prompt.includes(marker)).toBe(inDm);
    expect(prompt).toContain("#team-public (2 members)");
    expect(prompt.match(/@dev \(Dev\)[^\n]*/)?.[0]).toContain("#team-public");
    expect(prompt).not.toContain("An agent is in no channel");
  }
});
