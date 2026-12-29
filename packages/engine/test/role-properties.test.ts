import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { enableCaches } from "../src/cache";
import { setChannelOverride } from "../src/channel-permissions";
import { createChannel, isChannelMember, joinChannel, listChannels } from "../src/channels";
import { ConflictError, ForbiddenError, NotFoundError } from "../src/errors";
import { createInviteLink } from "../src/invite-requests";
import { changeMemberRole, createInvitation, getMembership, removeMember } from "../src/organizations";
import {
  COMPUTER_STEPS,
  maySql,
  memberKeysSql,
  memberRankSql,
  ROLE_PERMISSIONS,
  resolvePermissions,
  roleGrants,
} from "../src/permissions";
import {
  createRole,
  deleteRole,
  listRoles,
  memberRoleIds,
  ROLES_MAX,
  reorderRoles,
  setMemberRoles,
  setRowHolders,
  updateRole,
} from "../src/roles";
import { addMember, SECRET, setupEach } from "./fixtures";

import { beforeTransaction } from "./transaction-race";

const setup = setupEach(afterEach);
afterEach(() => enableCaches(false));

test.each(["create", "copy", "update", "delete", "reorder", "row", "assign", "promote", "remove"])(
  "061003e2f3 %s uses the actor and target ranks after the preceding role change",
  async (action) => {
    const { db, org, owner } = await setup();
    const lead = await addMember(db, org.id, "member", "lead");
    const member = await addMember(db, org.id, "member", "member");
    const office = await createRole(db, owner.id, org.id, {
      name: "Lead",
      permissions: ["manage_members", "manage_roles"],
    });
    const first = await createRole(db, owner.id, org.id, { name: "First" });
    const second = await createRole(db, owner.id, org.id, { name: "Second" });
    await setMemberRoles(db, owner.id, org.id, lead.id, [office.id]);
    const roles = async () =>
      (await listRoles(db, owner.id, org.id)).roles
        .filter((r) => r.kind === "custom")
        .map(({ id, permissions, name }) => ({ id, permissions, name }));
    const before = await roles();
    enableCaches();
    expect((await getMembership(db, lead.id, org.id))?.permissions.has("manage_roles")).toBe(true);
    const promote = action === "promote";
    const { db: delayed } = beforeTransaction(db, () =>
      promote
        ? setMemberRoles(db, owner.id, org.id, member.id, [office.id])
        : setMemberRoles(db, owner.id, org.id, lead.id, []),
    );
    const args = [delayed, lead.id, org.id] as const;
    const operations = {
      create: () => createRole(...args, { name: "New" }),
      copy: () => createRole(...args, { name: "Copy", copyFrom: first.id }),
      update: () => updateRole(...args, first.id, { name: "Renamed" }),
      delete: () => deleteRole(...args, first.id),
      reorder: () =>
        reorderRoles(
          ...args,
          before.map((r) => (r.id === first.id ? second.id : r.id === second.id ? first.id : r.id)),
        ),
      row: () => setRowHolders(...args, "post", { everyone: 1, roles: [{ id: first.id, level: 1 }] }),
      remove: () => removeMember(...args, member.id),
      assign: () => setMemberRoles(...args, member.id, [first.id]),
      promote: () => setMemberRoles(...args, member.id, [office.id, first.id]),
    };
    await expect(operations[action as keyof typeof operations]()).rejects.toBeInstanceOf(ForbiddenError);
    expect(await roles()).toEqual(before);
    expect(await memberRoleIds(db, org.id, member.id)).toEqual(promote ? [office.id] : []);
    expect(await memberRoleIds(db, org.id, lead.id)).toEqual(promote ? [office.id] : []);
  },
);

test("assignments are sets of UUIDs across case, duplicates, replacement and replay", async () => {
  const { db, org, owner } = await setup();
  const member = await addMember(db, org.id, "member", "member");
  const ids = [];
  for (const name of ["Red", "Blue", "Green"]) ids.push((await createRole(db, owner.id, org.id, { name })).id);
  for (const mask of [1, 3, 7, 5, 4, 6, 2, 0]) {
    const want = ids.filter((_, i) => mask & (1 << i));
    const upper = want.map((id) => id.toUpperCase());
    for (const keys of [want, upper, [...upper, ...want]]) {
      const saved = await setMemberRoles(db, owner.id, org.id.toUpperCase(), member.id, keys);
      expect(saved).toEqual(want);
      expect((await memberRoleIds(db, org.id, member.id)).sort()).toEqual([...want].sort());
    }
  }
});

test("a425e0b141 a single-table projection binds each role, rank and permission to the outer member", async () => {
  const { db, org, owner } = await setup();
  await addMember(db, org.id, "admin", "admin");
  const person = await addMember(db, org.id, "member", "restricted");
  await addMember(db, org.id, "member", "plain");
  const roles = [];
  for (const key of COMPUTER_STEPS)
    roles.push(await createRole(db, owner.id, org.id, { name: key, permissions: [key] }));
  const m = schema.organizationMembers;
  for (const role of [...roles, null]) {
    const ids = role ? [role.id] : [];
    await setMemberRoles(db, owner.id, org.id, person.id, ids);
    const fields = Object.fromEntries(ROLE_PERMISSIONS.map((key) => [key, maySql(m.orgId, m.userId, key)]));
    const rows = await db
      .select({ user: m.userId, rank: memberRankSql(m), keys: memberKeysSql(m), allowed: fields })
      .from(m)
      .where(eq(m.orgId, org.id));
    expect(rows.length).toBeGreaterThanOrEqual(4);
    for (const row of rows) {
      const membership = await getMembership(db, row.user, org.id);
      if (!membership) throw Error(row.user);
      expect(row.rank).toBe(membership.rank);
      const actual = resolvePermissions(row.user === owner.id, row.keys);
      expect(actual).toEqual(membership.permissions);
      for (const key of ROLE_PERMISSIONS) expect(row.allowed[key]).toBe(actual.has(key));
    }
  }
});

test("061003e2f3 no combination of computer grants permits giving a higher step to oneself or another member", async () => {
  const { db, org, owner } = await setup();
  const lead = await addMember(db, org.id, "member", "lead");
  const target = await addMember(db, org.id, "member", "target");
  const office = await createRole(db, owner.id, org.id, { name: "Lead", permissions: ["manage_members"] });
  const roles = [];
  for (const key of COMPUTER_STEPS)
    roles.push(await createRole(db, owner.id, org.id, { name: key, permissions: [key] }));
  for (let mask = 0; mask < 16; mask++) {
    const keys = COMPUTER_STEPS.filter((_, n) => mask & (1 << n));
    const expected = COMPUTER_STEPS.slice(0, mask ? Math.floor(Math.log2(mask)) + 1 : 0);
    expect(roleGrants([...keys, "retired"])).toEqual(new Set(expected));
    await updateRole(db, owner.id, org.id, office.id, { permissions: ["manage_members", ...keys] });
    await setMemberRoles(db, owner.id, org.id, lead.id, [office.id]);
    const permissions = (await getMembership(db, lead.id, org.id))?.permissions;
    const { roles: views } = await listRoles(db, lead.id, org.id);
    for (const [index, key] of COMPUTER_STEPS.entries()) {
      const id = roles[index]?.id;
      if (!id) throw Error(key);
      const allowed = permissions?.has(key);
      expect(views.find((r) => r.id === id)?.givable).toBe(allowed);
      const who = (mask + index) % 2 ? lead : target;
      const before = who === lead ? [office.id] : [];
      const give = setMemberRoles(db, lead.id, org.id, who.id, [...before, id]);
      if (allowed) {
        expect(await give).toEqual([...before, id]);
        await setMemberRoles(db, owner.id, org.id, who.id, before);
      } else await expect(give).rejects.toMatchObject({ code: "role.grant_forbidden" });
      expect(await memberRoleIds(db, org.id, who.id)).toEqual(before);
    }
  }
}, 30000);

test.each(["promote", "demote", "remove", "leave"])(
  "the last owner survives a concurrent ownership transfer followed by %s",
  async (action) => {
    const { db, org, owner } = await setup();
    const next = await addMember(db, org.id, "member", "next");
    const third = await addMember(db, org.id, "member", "third");
    const { db: delayed } = beforeTransaction(db, async () => {
      await changeMemberRole(db, owner.id, org.id, next.id, "owner");
      await changeMemberRole(db, owner.id, org.id, owner.id, "member");
    });
    const result =
      action === "remove"
        ? removeMember(delayed, owner.id, org.id, next.id)
        : action === "leave"
          ? removeMember(delayed, next.id, org.id, next.id)
          : action === "promote"
            ? changeMemberRole(delayed, owner.id, org.id, third.id, "owner")
            : changeMemberRole(delayed, owner.id, org.id, next.id, "member");
    await expect(result).rejects.toBeInstanceOf(action === "leave" ? ConflictError : ForbiddenError);
    for (const person of [owner, next, third])
      expect((await getMembership(db, person.id, org.id))?.role).toBe(person === next ? "owner" : "member");
  },
);

test("one write per row edit or reorder, including mixed-case UUIDs and the full role limit", async () => {
  const { db, org, owner } = await setup();
  const orgId = org.id;
  const r = schema.orgRoles;
  const read = () => db.select().from(r).where(eq(r.orgId, orgId)).orderBy(r.position);
  const custom = async () => (await read()).filter((row) => row.kind === "custom");
  const initial = await custom();
  const count = ROLES_MAX - initial.length;
  await db.insert(r).values(
    Array.from({ length: count }, (_, i) => ({
      orgId,
      position: i + initial.length,
      name: `group ${i}`,
      permissions: ["post"],
    })),
  );
  let current = await custom();
  const base = (await read()).find((row) => row.kind === "everyone");
  for (const offset of [1, 37, 99]) {
    const next = [...current.slice(offset), ...current.slice(0, offset)];
    const order = next.map(({ id }, i) => (i % 2 ? id : id.toUpperCase()));
    const statements = await statementsDuring(async () => {
      await reorderRoles(db, owner.id, orgId, order);
      await setRowHolders(db, owner.id, orgId, "computers", {
        everyone: 2,
        roles: next.flatMap((row, i) =>
          row.permissions.includes("administrator") ? [] : [{ id: row.id.toUpperCase(), level: i % 5 }],
        ),
      });
    });
    expect(statements.filter((q) => q.includes('update "org_roles"'))).toHaveLength(2);
    current = await custom();
    expect(current.map(({ id }) => id)).toEqual(next.map(({ id }) => id));
    for (const [i, row] of current.entries()) {
      expect(row.position).toBe(i);
      if (row.permissions.includes("administrator")) expect(row.permissions).toEqual(next[i]?.permissions ?? []);
      else
        expect(new Set(row.permissions)).toEqual(
          new Set(["post", ...COMPUTER_STEPS.slice(Math.max(0, (i % 5) - 1), i % 5)]),
        );
    }
    expect((await read()).find((row) => row.kind === "everyone")).toEqual(base);
  }
});

test.each(["admin", "blocked", "leaving", "deleting"])(
  "a warm %s membership cannot join after revocation",
  async (change) => {
    const f = await setup();
    const { db, org, owner, pubsub } = f;
    const person = await addMember(db, org.id, change === "admin" ? "admin" : "member", "viewer");
    const channel = await createChannel(db, owner.id, org.id, {
      name: "room",
      visibility: change === "admin" ? "private" : "public",
    });
    const events = f.listen(channel.id);
    enableCaches();
    expect(await getMembership(db, person.id, org.id)).not.toBeNull();
    if (change === "admin")
      await db.delete(schema.organizationMemberRoles).where(eq(schema.organizationMemberRoles.userId, person.id));
    else if (change === "leaving")
      await db.delete(schema.organizationMembers).where(eq(schema.organizationMembers.userId, person.id));
    else
      await db
        .update(schema.users)
        .set(change === "blocked" ? { blockedAt: new Date() } : { deletionDueAt: new Date() })
        .where(eq(schema.users.id, person.id));
    await expect(joinChannel(db, person.id, org.id, channel.id, { pubsub })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await isChannelMember(db, org.id, channel.id, person.id)).toBe(false);
    expect(events).toHaveLength(0);
  },
);

test("de8700bd50 c51c717482 94eca6c7a3 copies keep channel exceptions and removing roles revokes exactly their remaining grants", async () => {
  const { db, org, owner } = await setup();
  const member = await addMember(db, org.id, "member", "candidate");
  const source = await createRole(db, owner.id, org.id, { name: "Sales" });
  const channels = [];
  for (const [i, deny] of [[], ["post"], ["talk_to_agents"], ["post", "talk_to_agents"]].entries()) {
    const room = await createChannel(db, owner.id, org.id, {
      name: `sales-${i}`,
      visibility: "private",
      audienceRoleIds: [source.id],
    });
    if (deny.length)
      await setChannelOverride(db, owner.id, org.id, room.id, {
        target: { type: "role", id: source.id },
        deny,
        allow: [],
      });
    channels.push({ id: room.id, deny });
  }
  const ids = [source.id];
  for (const name of ["Sales 2", "Sales 3"])
    ids.push((await createRole(db, owner.id, org.id, { name, copyFrom: source.id })).id);
  const { link } = await createInviteLink(db, SECRET, owner.id, org.id, { roleIds: ids });
  const { invitation } = await createInvitation(db, owner.id, org.id, { email: "sales@example.com", roleIds: ids });
  for (const [index, id] of ids.entries()) {
    await setMemberRoles(db, owner.id, org.id, member.id, [id]);
    const visible = await listChannels(db, member.id, org.id);
    for (const { id: room, deny } of channels) {
      const seen = visible.find((row) => row.id === room);
      expect(seen?.can.post).toBe(!deny.includes("post"));
      expect(seen?.can.callAgents).toBe(!deny.includes("talk_to_agents"));
      await joinChannel(db, member.id, org.id, room);
    }
    await deleteRole(db, owner.id, org.id, id);
    for (const { id: room } of channels) {
      expect(await isChannelMember(db, org.id, room, member.id)).toBe(false);
      await expect(joinChannel(db, member.id, org.id, room)).rejects.toBeInstanceOf(ForbiddenError);
    }
    for (const [table, key] of [
      [schema.organizationInvitations, invitation.id],
      [schema.organizationInviteLinks, link.id],
    ] as const) {
      const [row] = await db.select({ ids: table.roleIds }).from(table).where(eq(table.id, key));
      expect(row?.ids.sort()).toEqual(ids.slice(index + 1).sort());
    }
  }
});

test("a public flag never admits people to DMs, task or file conversations or deleted channels", async () => {
  const { db, org, owner } = await setup();
  const admin = await addMember(db, org.id, "admin", "viewer");
  const channel = await createChannel(db, owner.id, org.id, { name: "room", visibility: "public" });
  for (const kind of ["dm", "file", "task", "channel"] as const) {
    await db
      .update(schema.channels)
      .set({ kind, deletedAt: kind === "channel" ? new Date() : null })
      .where(eq(schema.channels.id, channel.id));
    await expect(joinChannel(db, admin.id, org.id, channel.id)).rejects.toBeInstanceOf(
      kind === "channel" ? NotFoundError : ForbiddenError,
    );
    expect(await isChannelMember(db, org.id, channel.id, admin.id)).toBe(false);
  }
});
