import { afterEach, expect, test } from "bun:test";
import { and, countQueries, eq, schema } from "@dougbot/db";
import {
  acceptInvitation,
  changeMemberRole,
  createInvitation,
  createOrganization,
  createRole,
  type EmailTemplate,
  emailCrew,
  joinChannels,
  previewInvitation,
  queueInvitationEmail,
  removeMember,
  stillInvitableAgentIds,
  stillInvitableChannelIds,
} from "../src";
import { addMember, addUser, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { agents, channels, channelMembers, organizationInvitations, outbox } = schema;
const id = () => crypto.randomUUID();

test("730fb667b2: invitation page and email picture the same four live agents, even with repeated selections and ties", async () => {
  const { db, org, owner } = await setup({ rightHand: true });
  const rows = await db
    .insert(agents)
    .values(
      Array.from({ length: 9 }, (_, i) => ({
        id: `00000000-0000-4000-8000-00000000000${9 - i}`,
        orgId: org.id,
        handle: `peer${i}`,
        name: `Peer ${i}`,
        model: "claude-sonnet-5-5",
        createdAt: new Date(1000),
        archivedAt: i === 2 ? new Date() : null,
      })),
    )
    .returning();
  const all = await db.select().from(agents).where(eq(agents.orgId, org.id));
  const live = all
    .filter((a) => !a.archivedAt && !a.builtin)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const { invitation, token } = await createInvitation(db, owner.id, org.id, { email: "team@example.org" });
  for (const n of [0, 1, 2, 3, 4, 5, 9]) {
    const choices =
      n < 2
        ? rows.slice(0, n).map((a) => a.id)
        : [
            ...rows
              .slice(0, n)
              .reverse()
              .flatMap((a) => [a.id, a.id]),
            id(),
            ...all.filter((a) => a.builtin).map((a) => a.id),
          ];
    await db
      .update(organizationInvitations)
      .set({ agentIds: choices })
      .where(eq(organizationInvitations.id, invitation.id));
    const selected = [...new Set(choices)].flatMap((k) => live.filter((a) => a.id === k));
    const shown = [...new Set([...selected, ...live])].slice(0, 4);
    const page = await previewInvitation(db, token);
    expect(page?.agents).toEqual(shown.map(({ id, name, appearance }) => ({ id, name, appearance })));
    expect(page && "moreAgents" in page ? page.moreAgents : 0).toBe(live.length - shown.length);
    expect(page && "yours" in page ? page.yours : 0).toBe(Math.min(selected.length, 4));
    const crew = await countQueries(() => emailCrew(db, org.id, choices));
    expect(crew.result.map((a) => a.handle)).toEqual(shown.map((a) => a.handle));
    expect(crew.queries).toBe(1);
    expect(await stillInvitableAgentIds(db, org.id, choices)).toEqual(selected.map((a) => a.id));
  }
});

test("730fb667b2: page, job and invitation keep the supplied order, omitting deleted, archived and missing choices", async () => {
  const { db, org, owner, agent } = await setup();
  const roles = [];
  for (const name of ["Alpha", "Beta", "Delta"]) roles.push(await createRole(db, owner.id, org.id, { name }));
  const rooms = await db
    .insert(channels)
    .values(
      Array.from({ length: 8 }, (_, i) => ({
        orgId: org.id,
        createdByUserId: owner.id,
        name: `room-${i}`,
        deletedAt: i === 3 ? new Date() : null,
        archivedAt: i === 4 ? new Date() : null,
      })),
    )
    .returning();
  const group = await db
    .insert(agents)
    .values(
      Array.from({ length: 7 }, (_, i) => ({
        orgId: org.id,
        name: `P${i}`,
        handle: `p${i}`,
        model: agent.model,
        archivedAt: i === 1 ? new Date() : null,
      })),
    )
    .returning();
  for (let offset = 0; offset < 3; offset++) {
    const email = `add${offset}@example.org`;
    const ordered = [...roles.slice(offset), ...roles.slice(0, offset)].reverse();
    const roleIds = ordered.map((r) => r.id);
    const { invitation, token } = await createInvitation(db, owner.id, org.id, { email, roleIds });
    const byChoice = [...group.slice(offset), ...group.slice(0, offset)];
    await db
      .update(organizationInvitations)
      .set({ channelIds: [id(), ...rooms.map((r) => r.id).reverse()], agentIds: [...byChoice.map((a) => a.id), id()] })
      .where(eq(organizationInvitations.id, invitation.id));
    const page = await previewInvitation(db, token);
    expect(page && "roles" in page ? page.roles : []).toEqual(
      ordered.map(({ name, color, icon }) => ({ name, color, icon })),
    );
    const { queries } = await countQueries(() =>
      queueInvitationEmail(db, {
        orgId: org.id,
        invitationId: invitation.id,
        email,
        role: "member",
        url: "https://example.org/invite",
        inviterId: owner.id,
      }),
    );
    const [job] = await db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.kind, "email.send"),
          eq(outbox.dedupeKey, `email:invite:${invitation.id}:${invitation.expiresAt.getTime()}`),
        ),
      );
    const mail = job?.payload.template as Extract<EmailTemplate, { kind: "invitation" }>;
    expect(mail.roles).toEqual(ordered.map((r) => r.name));
    expect(mail.channels).toEqual(
      rooms
        .filter((r) => !r.archivedAt && !r.deletedAt)
        .map((r) => r.name)
        .reverse(),
    );
    expect(mail.agents).toEqual(byChoice.filter((a) => !a.archivedAt).map((a) => a.name));
    expect(mail.crew?.map((a) => a.name)).toEqual(mail.agents?.slice(0, 4));
    expect(queries).toBeLessThanOrEqual(5);
  }
});

test("7f1e2ba716: the preview tracks what the sender can still give when the invitation is accepted", async () => {
  const { db, org, owner } = await setup();
  const role = await createRole(db, owner.id, org.id, { name: "Review" });
  for (const state of ["owner", "member", "removed"]) {
    const sender = await addMember(db, org.id, "owner", `sender-${state}`);
    const person = await addUser(db, `person-${state}`);
    const { token } = await createInvitation(db, sender.id, org.id, {
      email: person.email,
      role: "owner",
      roleIds: [role.id],
    });
    if (state === "member") await changeMemberRole(db, owner.id, org.id, sender.id, "member");
    if (state === "removed") await removeMember(db, owner.id, org.id, sender.id);
    const page = await previewInvitation(db, token);
    expect(page?.invitedBy).toBe(state === "removed" ? null : sender.name);
    expect(page?.role).toBe(state === "owner" ? "owner" : "member");
    await acceptInvitation(db, person, token);
    const [member] = await db
      .select()
      .from(schema.organizationMembers)
      .where(and(eq(schema.organizationMembers.userId, person.id), eq(schema.organizationMembers.orgId, org.id)));
    expect(member?.role).toBe(page?.role);
    const grants = await db
      .select()
      .from(schema.organizationMemberRoles)
      .where(eq(schema.organizationMemberRoles.userId, person.id));
    expect(page && "roles" in page ? page.roles : []).toEqual(
      grants.map(() => ({ name: role.name, color: role.color, icon: role.icon })),
    );
  }
});

test("8d2acb9224: recheck private channels at acceptance and insert each surviving membership once", async () => {
  const { db, org, owner } = await setup();
  const rooms = await db
    .insert(channels)
    .values(
      Array.from({ length: 20 }, (_, i) => ({
        orgId: org.id,
        createdByUserId: owner.id,
        name: `test-${i}`,
        visibility: i % 2 ? ("private" as const) : ("public" as const),
      })),
    )
    .returning();
  for (const n of [0, 1, 7, 20]) {
    const person = await addMember(db, org.id, "member", `guest-${n}`);
    const allowed = rooms.slice(0, n);
    if (n)
      await db
        .insert(channelMembers)
        .values(allowed.map((r) => ({ orgId: org.id, userId: owner.id, channelId: r.id })))
        .onConflictDoNothing();
    const requested = rooms.flatMap((r) => [r.id, r.id]).reverse();
    const ids = await stillInvitableChannelIds(db, owner.id, org.id, requested, []);
    expect(ids).toEqual(
      rooms
        .filter((r) => r.visibility === "public" || allowed.includes(r))
        .reverse()
        .map((r) => r.id),
    );
    for (const selected of [[], ids.slice(0, 1), ids, [...ids, ...ids]]) {
      const { queries } = await countQueries(() => joinChannels(db, org.id, person.id, selected));
      expect(queries).toBe(selected.length ? 1 : 0);
    }
    const joined = await db.select().from(channelMembers).where(eq(channelMembers.userId, person.id));
    expect(joined.map((m) => m.channelId).sort()).toEqual([...ids].sort());
  }
});

test("invitation names are local and unique by id even when two agents share a display name", async () => {
  const { db, org, owner, agent } = await setup();
  const { organization: other } = await createOrganization(db, owner.id, { name: "Other" });
  const recipient = await addUser(db, "recipient");
  await db.update(schema.users).set({ locale: "en" }).where(eq(schema.users.id, recipient.id));
  const [foreign] = await db
    .insert(channels)
    .values({ orgId: other.id, createdByUserId: owner.id, name: "elsewhere" })
    .returning();
  const [gone] = await db
    .insert(channels)
    .values({ orgId: org.id, createdByUserId: owner.id, name: "deleted", deletedAt: new Date() })
    .returning();
  const name = 'Name, "Twin"';
  const twins = await db
    .insert(agents)
    .values([org, org, other].map((o, i) => ({ orgId: o.id, handle: `twin${i}`, name, model: agent.model })))
    .returning();
  if (!foreign || !gone) throw Error("missing rooms");
  for (const mode of ["personal", "team"] as const) {
    await db
      .insert(schema.organizationSettings)
      .values({ orgId: org.id, mode })
      .onConflictDoUpdate({ target: schema.organizationSettings.orgId, set: { mode } });
    const email = mode === "personal" ? recipient.email : "fresh@example.org";
    const { invitation } = await createInvitation(db, owner.id, org.id, { email });
    await db
      .update(organizationInvitations)
      .set({ channelIds: [gone.id, foreign.id], agentIds: twins.flatMap((a) => [a.id, a.id]) })
      .where(eq(organizationInvitations.id, invitation.id));
    const { key } = await queueInvitationEmail(db, {
      orgId: org.id,
      invitationId: invitation.id,
      email,
      role: "member",
      url: "https://example.org/invite",
      inviterId: owner.id,
    });
    const [job] = await db
      .select()
      .from(outbox)
      .where(eq(outbox.dedupeKey, `email:${key}`));
    const mail = job?.payload.template as Extract<EmailTemplate, { kind: "invitation" }>;
    expect(mail.channels).toBeUndefined();
    expect(mail.agents).toEqual([name, name]);
    expect(mail.crew?.slice(0, 2).map((a) => a.handle)).toEqual(["twin0", "twin1"]);
    expect(mail.personal).toBe(mode === "personal" ? true : undefined);
    expect(mail.locale).toBe(mode === "personal" ? "en" : "pt-BR");
  }
});
