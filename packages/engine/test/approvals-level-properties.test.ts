import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  APPROVALS_LEVELS,
  type ApprovalsLevel,
  CLI_ACCESS_LEVELS,
  createChannel,
  createOrganization,
  createRole,
  effectiveApprovalsLevel,
  enableCaches,
  openPersonAgentDm,
  type RunAuthority,
  removeMember,
  rightHandId,
  setMemberRoles,
  setUserBlocked,
  setWorkspaceApprovalsLevel,
  updateAgent,
} from "../src";
import { addMember, type Fixture, makeAdmin, setup } from "./fixtures";

let fixture: Fixture | undefined;
afterEach(async () => {
  const open = fixture;
  fixture = undefined;
  enableCaches(false);
  await open?.close();
});

async function rightHandChannel(db: Fixture["db"], orgId: string, channelId: string) {
  const agentId = await rightHandId(db, orgId);
  if (!agentId) throw new Error("Missing right hand");
  return { orgId, agentId, channelId };
}

const person = (personId: string): RunAuthority => ({ kind: "person", personId });

// Each setting can demand more approvals. No setting can waive a stricter one.
const minimum = { ask: "always", workspace: "risky", full: "never" } as const;
const strictest = (...levels: ApprovalsLevel[]) =>
  levels.includes("always") ? "always" : levels.includes("risky") ? "risky" : "never";

test("bb024413fb 9551a99560: every CLI access and agent level respects the shared-channel minimum only where it applies", async () => {
  fixture = await setup({ rightHand: true });
  const { db, org, general, owner, agent } = fixture;
  const hand = await rightHandChannel(db, org.id, general.id);
  const member = await addMember(db, org.id, "member");
  const admin = await addMember(db, org.id, "admin");
  const privateRoom = await createChannel(db, member.id, org.id, { name: "plans", visibility: "private" });
  const dm = await openPersonAgentDm(db, org.id, member.id, hand.agentId);
  const rooms = await db
    .insert(schema.channels)
    .values([
      { orgId: org.id, name: "task-1", kind: "task", visibility: "private" },
      { orgId: org.id, name: "file-1", kind: "file", visibility: "private" },
    ])
    .returning();
  const requester = person(member.id);
  const inRoom = (channelId: string) => effectiveApprovalsLevel(db, { ...hand, channelId }, requester);

  for (const approvalsLevel of APPROVALS_LEVELS) {
    for (const cliAccess of CLI_ACCESS_LEVELS) {
      // Without a CLI session the access isn't read at all, so one access stands for them there.
      for (const cliSession of cliAccess === "ask" ? [true, false] : [true]) {
        await db
          .update(schema.agents)
          .set({ approvalsLevel, cliSession, cliAccess })
          .where(eq(schema.agents.orgId, org.id));
        const base = strictest(approvalsLevel, cliSession ? minimum[cliAccess] : "never");
        const guarded = strictest(base, "risky");
        const setting = JSON.stringify({ approvalsLevel, cliAccess, cliSession });
        for (const authority of [person(owner.id), person(admin.id)]) {
          expect(await effectiveApprovalsLevel(db, hand, authority), setting).toBe(base);
        }
        for (const authority of [requester, null, { kind: "unattended", reason: "agent", personId: null }] as const) {
          expect(await effectiveApprovalsLevel(db, hand, authority), setting).toBe(guarded);
        }
        expect(await inRoom(privateRoom.id), setting).toBe(guarded);
        for (const room of [dm, ...rooms]) expect(await inRoom(room.id), setting).toBe(base);
        expect(await effectiveApprovalsLevel(db, { ...hand, agentId: agent.id }, requester), setting).toBe(base);
      }
    }
  }
});

test("ee1ee875ba 9551a99560: cached approvals follow role removal in one workspace and an account block in all of them", async () => {
  fixture = await setup({ rightHand: true });
  const { db, org, general, owner, pubsub } = fixture;
  const other = await createOrganization(db, owner.id, { name: "Other" });
  const here = await rightHandChannel(db, org.id, general.id);
  const there = await rightHandChannel(db, other.organization.id, other.general.id);
  const member = await addMember(db, org.id, "member");
  await db.insert(schema.organizationMembers).values({ orgId: there.orgId, userId: member.id, role: "member" });
  await makeAdmin(db, there.orgId, member.id);
  const role = await createRole(db, owner.id, org.id, { name: "Approvers", permissions: ["approve_actions"] });
  for (const { orgId } of [here, there]) {
    await setWorkspaceApprovalsLevel(db, owner.id, orgId, "never", { neverAskReason: "Sandbox workspace" });
  }
  enableCaches();
  const requester = person(member.id);
  const levels = () => Promise.all([here, there].map((at) => effectiveApprovalsLevel(db, at, requester)));
  expect(await levels()).toEqual(["risky", "never"]);
  for (const roles of [[role.id], [], [role.id]]) {
    await setMemberRoles(db, owner.id, org.id, member.id, roles);
    expect(await levels()).toEqual([roles.length ? "never" : "risky", "never"]);
  }

  // Before ee1ee875ba the second workspace still trusted its cached grant during the first notification.
  const onRevocation: ApprovalsLevel[][] = [];
  await setUserBlocked(
    {
      db,
      pubsub: {
        ...pubsub,
        async publish(topic, event) {
          if (event.type === "membership.revoked") onRevocation.push(await levels());
          await pubsub.publish(topic, event);
        },
      },
    },
    member.id,
    { blocked: true, reason: null },
  );
  expect(onRevocation).toEqual([
    ["risky", "risky"],
    ["risky", "risky"],
  ]);
  await setUserBlocked({ db }, member.id, { blocked: false, reason: null });
  expect(await levels()).toEqual(["never", "never"]);
  await removeMember(db, owner.id, org.id, member.id);
  expect(await levels()).toEqual(["risky", "never"]);
});

test("7f15f2c24a: applying never to every agent requires a reason only for new exceptions and preserves the channel guard", async () => {
  fixture = await setup({ rightHand: true });
  const { db, org, general, owner, agent } = fixture;
  const hand = await rightHandChannel(db, org.id, general.id);
  const member = await addMember(db, org.id, "member");
  const levels = async () => [
    await effectiveApprovalsLevel(db, hand, person(owner.id)),
    await effectiveApprovalsLevel(db, hand, person(member.id)),
    await effectiveApprovalsLevel(db, { ...hand, agentId: agent.id }, person(member.id)),
  ];
  // Doug was already on never before reasons were recorded. The specialist has no exemption.
  await db
    .update(schema.agents)
    .set({ approvalsLevel: "never", approvalsLevelOwn: true, neverAskReason: null })
    .where(eq(schema.agents.id, hand.agentId));
  const apply = () => setWorkspaceApprovalsLevel(db, owner.id, org.id, "never", { everyAgent: true });
  await expect(apply()).rejects.toMatchObject({ code: "aiGov.neverAskReasonRequired" });
  expect(await levels()).toEqual(["never", "risky", "risky"]);

  await updateAgent(db, owner.id, org.id, agent.id, { approvalsLevel: "never", neverAskReason: "Sandbox only" });
  for (const level of ["always", "risky"] as const) {
    await updateAgent(db, owner.id, org.id, agent.id, { approvalsLevel: level });
    expect(await levels()).toEqual(["never", "risky", level]);
    await apply();
    expect(await levels()).toEqual(["never", "risky", "never"]);
  }
  await setWorkspaceApprovalsLevel(db, owner.id, org.id, "always");
  expect(await levels()).toEqual(["always", "always", "always"]);
});
