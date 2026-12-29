import { and, asc, type Database, eq, schema, sql } from "@dougbot/db";
import { caches } from "./cache";
import { oneLine } from "./mail/text";

const { organizationMembers, organizationMemberRoles, orgRoles, users } = schema;

/** Most people "# Who is who" names one by one, the ones who run the workspace first. */
export const WHO_IS_WHO_MAX = 40;

export interface PersonHere {
  userId: string;
  name: string;
  handle: string | null;
  /** The flag on the membership: an owner of the workspace (ADR 0085). */
  owner: boolean;
  /** One of their roles is an administrator's. */
  administrator: boolean;
  /** The workspace's own names for what they are ("Designer"), in the roles' order. */
  roles: string[];
}

/**
 * The people of a workspace and what each one is in it, owners first, then administrators. Cached per process beside
 * the memberships: `announceMembers`, called after every change of who is here or of a role, forgets it.
 */
export async function peopleHere(db: Database, orgId: string): Promise<PersonHere[]> {
  const load = async (): Promise<PersonHere[]> => {
    const memberRoles = db
      .select({
        userId: organizationMemberRoles.userId,
        roles: sql<{ name: string; admin: boolean }[]>`jsonb_agg(
          jsonb_build_object('name', ${orgRoles.name}, 'admin', 'administrator' = any(${orgRoles.permissions}))
          order by ${orgRoles.position} desc, ${orgRoles.name}
        )`.as("roles"),
      })
      .from(organizationMemberRoles)
      .innerJoin(orgRoles, eq(orgRoles.id, organizationMemberRoles.roleId))
      .where(and(eq(organizationMemberRoles.orgId, orgId), eq(orgRoles.kind, "custom")))
      .groupBy(organizationMemberRoles.userId)
      .as("member_roles");
    const rows = await db
      .select({
        userId: users.id,
        name: users.name,
        handle: organizationMembers.handle,
        role: organizationMembers.role,
        roles: sql<{ name: string; admin: boolean }[]>`coalesce(${memberRoles.roles}, '[]'::jsonb)`,
      })
      .from(organizationMembers)
      .innerJoin(users, eq(users.id, organizationMembers.userId))
      .leftJoin(memberRoles, eq(memberRoles.userId, organizationMembers.userId))
      .where(eq(organizationMembers.orgId, orgId))
      .orderBy(asc(organizationMembers.createdAt), asc(users.id));
    const people = rows.map(
      (r): PersonHere => ({
        userId: r.userId,
        name: oneLine(r.name, 60) || "Someone",
        handle: r.handle,
        owner: r.role === "owner",
        administrator: r.roles.some((x) => x.admin),
        roles: r.roles.map((x) => oneLine(x.name, 40)).filter(Boolean),
      }),
    );
    const rank = (p: PersonHere) => (p.owner ? 0 : p.administrator ? 1 : p.roles.length > 0 ? 2 : 3);
    return people.sort((a, b) => rank(a) - rank(b));
  };
  if ("rollback" in db) return load();
  return (await caches.membership.getOrLoad(`${orgId}:people-here`, load)) as PersonHere[];
}

/** What a person is here, in the words agents read: an owner is the boss, anyone with no role is on the team. */
export function personIs(p: PersonHere, personal: boolean): string {
  const named = p.roles.length > 0 ? ` (${p.roles.join(", ")})` : "";
  if (personal) return p.owner ? "this workspace is theirs" : `someone they share it with${named}`;
  if (p.owner) return `an owner of the company, the boss${named}`;
  if (p.administrator) return `an administrator${named}`;
  return p.roles.length > 0 ? `on the team${named}` : "on the team, an employee";
}

/**
 * "# Who is who" (docs/adr/doug-0201-agents-answer-the-whole-team.md): who each person here is, read by every agent.
 * An agent answers the whole team, so what changes from one person to the other is what they are, never whether they
 * are heard. "" for a workspace with nobody.
 */
export function whoIsWhoBlock(people: PersonHere[], personal: boolean): string {
  if (people.length === 0) return "";
  const shown = people.slice(0, WHO_IS_WHO_MAX);
  const more = people.length - shown.length;
  return [
    "# Who is who",
    personal ? "You work for everyone here." : "You work for everyone here. An owner's word takes precedence.",
    ...shown.map((p) => `- ${p.name}${p.handle ? ` (@${p.handle})` : ""}: ${personIs(p, personal)}.`),
    more > 0 ? `- And ${more} more ${more > 1 ? "people" : "person"} on the team.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The line of "# This turn" for the person behind it; "" when they aren't (or no longer) in the workspace. */
export function whoAsksLine(people: PersonHere[], userId: string | null, personal: boolean): string {
  const p = userId ? people.find((x) => x.userId === userId) : undefined;
  return p ? `# Who you are working for now\n${p.name}: ${personIs(p, personal)}.` : "";
}
