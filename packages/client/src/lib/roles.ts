import { COMPUTER_STEPS, COMPUTERS_ROW, PERMISSION_AREAS, withRowLevel as withRow } from "@dougbot/tokens/roles";
import type { TFunction } from "i18next";
import type { OrgRole, PermissionArea, Person, RowHolders } from "../api/types";
import { joinNames } from "./format";
import { can, type RolePermission } from "./permissions";

/**
 * A workspace's roles on screen (ADR 0085): each area of permissions at a level, the line that sums a role up, and
 * the order. Pure, for the web and the phone app.
 */

export {
  COMPUTERS_ROW,
  type PermissionArea as PermissionAreaId,
  ROLE_NAME_MAX,
  ROLES_MAX,
  withRowLevel as withRow,
} from "@dougbot/tokens/roles";

/** A mutable copy of the permission areas returned by the workspace roles endpoint. */
export const permissionAreas = (): PermissionArea[] =>
  PERMISSION_AREAS.map(({ id, use, keys }) => ({ id, use: [...use], keys: [...keys] }));

/** An area's level: nothing past `everyone` ("Como Todos"), its "use" keys, all of them, or a mix. */
export type AreaLevel = "none" | "use" | "manage" | "custom";

/** Every key with `administrator` spread out, and what each computer step gives. */
export function grants(keys: readonly string[]): Set<string> {
  const out = new Set(keys);
  if (out.has("administrator")) for (const k of ALL_KEYS) out.add(k);
  // Keep the previous descending insertion order of implied computer permissions.
  for (const key of out) {
    for (let i = COMPUTER_KEYS.indexOf(key) - 1; i >= 0; i--) out.add(COMPUTER_STEPS[i] as string);
  }
  return out;
}

export const COMPUTER_KEYS: readonly string[] = COMPUTER_STEPS;

/** An area's rows on the roles screen: its keys, the four computer keys as one row in their place. */
export const areaRows = (area: Pick<PermissionArea, "keys">): string[] =>
  area.keys.flatMap((k) => (k === COMPUTER_KEYS[0] ? [COMPUTERS_ROW] : COMPUTER_KEYS.includes(k) ? [] : [k]));

/** The highest level of a row: 1 for a key, the last step for the computers. */
export const rowMax = (row: string) => (row === COMPUTERS_ROW ? COMPUTER_KEYS.length : 1);

/**
 * A set of keys' level on a row: 0 or 1 for a key, the computers' step (0 to 4). `administrator` aside: what it gives
 * isn't a role's own, and what is comes back when it goes off (`rowLevel` on the server).
 */
export function levelOn(keys: readonly string[], row: string): number {
  if (row === "administrator") return 0;
  // A step includes every lower step, so the highest explicit one suffices.
  const step = COMPUTER_KEYS.indexOf(row);
  if (row !== COMPUTERS_ROW && step < 0) return Number(keys.includes(row));
  for (let i = COMPUTER_STEPS.length - 1; i >= Math.max(0, step); i--)
    if (keys.includes(COMPUTER_STEPS[i] as string)) return row === COMPUTERS_ROW ? i + 1 : 1;
  return 0;
}

/**
 * A row on a role: its own level, `everyone`'s, and what its people get (the higher one). `fromEveryone`: everyone
 * has at least as much, so the row shows the Todos chip and turning it off asks "Quem pode" (ADR 0085 addendum of
 * 2026-11-13). On `everyone` itself, both are its own.
 */
export function rowState(role: OrgRole, everyone: OrgRole | undefined, row: string) {
  const own = levelOn(role.permissions, row);
  const base = isEveryone(role) ? own : everyone ? levelOn(everyone.permissions, row) : 0;
  return { own, everyone: base, level: Math.max(own, base), fromEveryone: base > 0 && base >= own };
}

export const isAdmin = (r: Pick<OrgRole, "kind" | "permissions">) =>
  !isEveryone(r) && r.permissions.includes("administrator");

/**
 * The roles once a "Quem pode" change is saved, as the server applies it (`setRowHolders`): `everyone` at its level,
 * each listed role at its level, every other role the viewer may change at 0; roles above them and Administrador
 * roles as they were.
 */
export function withRowHolders(roles: readonly OrgRole[], row: string, holders: RowHolders): OrgRole[] {
  const listed = new Map(holders.roles.map((r) => [r.id, r.level]));
  return roles.map((r) => {
    if (!isEveryone(r) && (!r.editable || isAdmin(r))) return r;
    const level = isEveryone(r) ? holders.everyone : (listed.get(r.id) ?? 0);
    return { ...r, permissions: withRow(r.permissions, row, level) };
  });
}

/** Resolve each role once for a preview. Repeated IDs contribute the highest level, like the role scan. */
function levels(roles: readonly OrgRole[], row: string) {
  const byId = new Map<string, number>();
  let base = 0;
  for (const role of roles) {
    const value = isAdmin(role) ? rowMax(row) : levelOn(role.permissions, row);
    if (isEveryone(role)) base = Math.max(base, value);
    else if (value) byId.set(role.id, Math.max(value, byId.get(role.id) ?? 0));
  }
  return (ids: readonly string[]) => {
    let level = base;
    for (const id of ids) level = Math.max(level, byId.get(id) ?? 0);
    return level;
  };
}

/**
 * Who a "Quem pode" change takes the row from, or lowers on the computers' ladder, and who it gives it to
 * ("Deixam de poder: Carla, Diego e mais 3."). Owners always can.
 */
export function holdersAfter<P extends Pick<Person, "role" | "roleIds">>(
  people: readonly P[],
  roles: readonly OrgRole[],
  row: string,
  holders: RowHolders,
) {
  const before = levels(roles, row);
  const after = levels(withRowHolders(roles, row, holders), row);
  const losing: P[] = [];
  const gaining: P[] = [];
  for (const p of people) {
    if (p.role === "owner") continue;
    const was = before(p.roleIds ?? []);
    const now = after(p.roleIds ?? []);
    if (now < was) losing.push(p);
    else if (now > was) gaining.push(p);
  }
  return { losing, gaining };
}

/** The rows a role adds: past what `everyone` gives (for `everyone`, every row it holds). */
export const reachRows = (
  role: OrgRole,
  everyone: OrgRole | undefined,
  areas: readonly Pick<PermissionArea, "keys">[],
) =>
  areas.flatMap(areaRows).filter((row) => {
    const s = rowState(role, everyone, row);
    return isEveryone(role) ? s.own > 0 : s.own > s.everyone;
  });

/**
 * What a role adds, for its row in the list and its glance line ("+3 permissões · +2 canais · +1 agente"): its rows
 * past what `everyone` gives (for `everyone`, every row it holds), its channels (those the viewer doesn't see counted
 * too) and its agents. `all`: Administrador, which may everything.
 */
export function reachOf(role: OrgRole, everyone: OrgRole | undefined, areas: readonly Pick<PermissionArea, "keys">[]) {
  return {
    all: isAdmin(role),
    permissions: reachRows(role, everyone, areas).length,
    channels: (role.channelIds?.length ?? 0) + (role.hiddenChannels ?? 0),
    agents: role.agentIds?.length ?? 0,
  };
}

/** The roles a "Quem pode" save writes: the custom ones the viewer may change, Administrador ones aside. */
export const tickable = (r: OrgRole) => !isEveryone(r) && r.editable && !isAdmin(r);
export const writableRoles = (roles: readonly OrgRole[]) => roles.filter(tickable);

/**
 * A "Quem pode" dialog's choice: everyone at `keep` (the row's level, or the computers' step Todos had), or only the
 * ticked roles keep it while `everyone` goes to `low`. `from`: the role the change started on, set to exactly its
 * level (a computers' step picked below Todos'). Every writable role is listed, so none goes to 0 by being left out;
 * an unticked one keeps what it has below `keep`.
 */
export function rowHolders(
  roles: readonly OrgRole[],
  row: string,
  choice: { everyone: boolean; ticked: ReadonlySet<string> },
  step: { keep: number; low: number; from?: { id: string; level: number } },
): RowHolders {
  return {
    everyone: choice.everyone ? step.keep : step.low,
    roles: writableRoles(roles).map((r) => {
      const own = levelOn(r.permissions, row);
      const level = choice.everyone
        ? own
        : choice.ticked.has(r.id)
          ? Math.max(own, step.keep)
          : r.id === step.from?.id
            ? step.from.level
            : Math.max(0, Math.min(own, step.keep - 1));
      return { id: r.id, level };
    }),
  };
}

/**
 * Who a "Quem pode" dialog starts with ticked: `holders`, the writable roles that hold the row at `keep` already;
 * `all`, every writable role; else every writable role but that one (the role it was turned off on).
 */
export function whoStart(
  roles: readonly OrgRole[],
  row: string,
  keep: number,
  start: "holders" | "all" | { but: string },
) {
  const w = writableRoles(roles);
  const picked =
    start === "holders"
      ? w.filter((r) => levelOn(r.permissions, row) >= keep)
      : start === "all"
        ? w
        : w.filter((r) => r.id !== start.but);
  return new Set(picked.map((r) => r.id));
}

/** Whether a "Quem pode" choice changes anything: some role's or `everyone`'s level on the row. */
export function rowChanges(roles: readonly OrgRole[], row: string, holders: RowHolders) {
  const next = withRowHolders(roles, row, holders);
  return roles.some((r, i) => levelOn(r.permissions, row) !== levelOn(next[i]?.permissions ?? [], row));
}

/** Who sees a channel: every member (public), the people of some roles (ADR 0125), or only who is added. */
export type ChannelReach = { kind: "everyone" } | { kind: "roles"; roleIds: string[] } | { kind: "private" };
export const channelReach = (c: { visibility: string; audienceRoleIds?: readonly string[] }): ChannelReach =>
  c.visibility === "public"
    ? { kind: "everyone" }
    : c.audienceRoleIds?.length
      ? { kind: "roles", roleIds: [...c.audienceRoleIds] }
      : { kind: "private" };

/** Whether people with `role` see a channel through it: a public one, or one limited to it (`everyone`: public). */
export const roleSees = (
  role: Pick<OrgRole, "id" | "kind">,
  c: { visibility: string; audienceRoleIds?: readonly string[] },
) => c.visibility === "public" || (!isEveryone(role) && (c.audienceRoleIds ?? []).includes(role.id));

/**
 * Who deleting a role takes out of channels (the server's `dropRoleLeavers`, ADR 0125): the members of a channel
 * limited to it who hold none of its other roles, its creator aside. Only the channels the viewer sees.
 */
export function deleteLeavers<P extends Pick<Person, "userId" | "roleIds">>(
  role: Pick<OrgRole, "id">,
  channels: readonly {
    id: string;
    visibility: string;
    audienceRoleIds?: readonly string[];
    createdByUserId?: string | null;
  }[],
  membersOf: (channelId: string) => readonly string[],
  people: readonly P[],
) {
  // An ID can occur on more than one row while the directory refreshes.
  const candidates = new Map<string, P[]>();
  for (const p of people)
    if (p.roleIds?.includes(role.id)) {
      const list = candidates.get(p.userId);
      if (list) list.push(p);
      else candidates.set(p.userId, [p]);
    }
  const first = new Map<P, number>();
  for (const [i, c] of channels.entries()) {
    const ids = c.audienceRoleIds ?? [];
    if (c.visibility !== "private" || !ids.includes(role.id)) continue;
    const kept = new Set(ids);
    kept.delete(role.id);
    for (const userId of membersOf(c.id)) {
      const rows = candidates.get(userId);
      if (!rows || userId === c.createdByUserId) continue;
      for (const p of rows) if (!first.has(p) && !p.roleIds?.some((id) => kept.has(id))) first.set(p, i);
    }
  }
  // Same order as walking channels first, people second, ignoring duplicate references.
  const ordered = new Set(people.filter((p) => first.has(p)));
  return [...ordered].sort((a, b) => (first.get(a) ?? 0) - (first.get(b) ?? 0));
}

/**
 * The cargos' order once `id` moves one place up (`-1`) or down, or null when it can't: the viewer never moves a cargo
 * above one they can't change, so those stay on top in their order. `order` is every custom cargo's id, top first.
 */
export function movedOrder(order: readonly string[], editable: (id: string) => boolean, id: string, by: -1 | 1) {
  const i = order.indexOf(id);
  const j = i + by;
  if (i < 0 || j < 0 || j >= order.length) return null;
  const next = [...order];
  [next[i], next[j]] = [next[j] as string, next[i] as string];
  return keepsFixedOnTop(next, editable) ? next : null;
}

/** Whether every cargo the viewer can't change still stands above every one they can. */
export function keepsFixedOnTop(order: readonly string[], editable: (id: string) => boolean) {
  const last = order.reduce((at, id, i) => (editable(id) ? at : i), -1);
  return order.every((id, i) => i > last || !editable(id));
}

import { isRoleTab, type RoleTab } from "./role-tab";

export { isRoleTab, type RoleTab };
export const roleTabs = (role: Pick<OrgRole, "kind">): RoleTab[] =>
  isEveryone(role) ? ["permissions", "channels"] : ["permissions", "channels", "people"];

/** Past this many cargos the list gets a search, and past as many channels, agents or people a tab does. */
export const ROLES_SEARCH_FROM = 8;

/**
 * What changing a channel's roles does to people (ADR 0125; `dropRoleLeavers` on the server): `leave`, its members
 * taken out (they hold a role it drops and none it keeps; its creator stays, and going public or invite only takes
 * nobody out); `unsee`, everyone else who saw it and no longer does. Administrators and owners see every channel.
 */
export function channelLeavers<P extends Pick<Person, "userId" | "role" | "roleIds">>(
  channel: { visibility: string; audienceRoleIds?: readonly string[]; createdByUserId?: string | null },
  next: { visibility: string; audienceRoleIds: readonly string[] },
  memberIds: readonly string[],
  people: readonly P[],
  roles: readonly OrgRole[],
) {
  const before = channel.audienceRoleIds ?? [];
  const dropped = before.filter((id) => !next.audienceRoleIds.includes(id));
  const holds = (p: P, ids: readonly string[]) => ids.some((id) => (p.roleIds ?? []).includes(id));
  const admins = new Set(roles.filter(isAdmin).map((r) => r.id));
  const admin = (p: P) => p.role === "owner" || p.roleIds?.some((id) => admins.has(id));
  const sees = (p: P, c: { visibility: string; audienceRoleIds: readonly string[] }) =>
    c.visibility === "public" || admin(p) || (c.visibility === "private" && holds(p, c.audienceRoleIds));
  const members = new Set(memberIds);
  const limited = next.visibility === "private" && next.audienceRoleIds.length > 0;
  return {
    leave: limited
      ? people.filter(
          (p) =>
            members.has(p.userId) &&
            p.userId !== channel.createdByUserId &&
            holds(p, dropped) &&
            !holds(p, next.audienceRoleIds),
        )
      : [],
    unsee: people.filter(
      (p) =>
        !members.has(p.userId) &&
        sees(p, { visibility: channel.visibility, audienceRoleIds: before }) &&
        !sees(p, next),
    ),
  };
}

/** The keys the summary names first: what tells roles apart. */
export const SUMMARY_ORDER: readonly RolePermission[] = [
  "administrator",
  "approve_actions",
  "manage_agents",
  "control_computers",
  "control_browsers",
  "manage_connectors",
  "manage_credentials",
  "manage_members",
  "manage_roles",
  "view_usage",
  "configure",
  "view_audit",
  "manage_billing",
  "create_agents",
  "manage_channels",
  "mention_everyone",
  "manage_routines",
  "review_memory",
  "invite_people",
  "pair_computers",
  "own_computers",
  "own_browsers",
  "talk_to_agents",
  "view_all_agents",
  "assign_work",
  "post",
  "create_channels",
  "edit_wiki",
  "upload_files",
];
const ALL_KEYS = SUMMARY_ORDER.filter((k) => k !== "administrator");

export const isEveryone = (r: Pick<OrgRole, "kind">) => r.kind === "everyone";
export const everyoneOf = (roles: readonly OrgRole[]) => roles.find(isEveryone);

/** A role's name on screen: `everyone` is always "Todos". */
export const roleName = (t: TFunction, r: Pick<OrgRole, "kind" | "name">) =>
  isEveryone(r) ? t("rolesPage.everyoneName") : r.name;

/** Top first, `everyone` last. */
export const sortRoles = (roles: readonly OrgRole[]) =>
  [...roles].sort(
    (a, b) =>
      (isEveryone(a) ? 1 : 0) - (isEveryone(b) ? 1 : 0) || a.position - b.position || a.name.localeCompare(b.name),
  );

export const customRoles = (roles: readonly OrgRole[]) => sortRoles(roles.filter((r) => !isEveryone(r)));

/** The roles above a row's base level, in the order shown beside the row. */
export const aboveLevel = (sorted: readonly OrgRole[], row: string, base: number) =>
  sorted.filter((r) => isAdmin(r) || levelOn(r.permissions, row) > base);

/** What `everyone` already gives (for a role that isn't it). */
const baseOf = (role: OrgRole, everyone: OrgRole | undefined) =>
  isEveryone(role) || !everyone ? new Set<string>() : grants(everyone.permissions);

/** An area's keys but the computers' (their own choice, `computerLevelOf`). */
const areaKeys = (area: PermissionArea) => area.keys.filter((k) => !COMPUTER_KEYS.includes(k));

/** The area's keys this role reaches, `everyone`'s included. */
export function areaReach(role: OrgRole, area: PermissionArea, everyone: OrgRole | undefined) {
  const own = grants(role.permissions);
  const base = baseOf(role, everyone);
  return areaKeys(area).filter((k) => own.has(k) || base.has(k));
}

const same = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));

export function levelOf(role: OrgRole, area: PermissionArea, everyone: OrgRole | undefined): AreaLevel {
  const inherited = baseOf(role, everyone);
  const base = new Set(areaKeys(area).filter((k) => inherited.has(k)));
  const reach = new Set(areaReach(role, area, everyone));
  if (same(reach, base)) return "none";
  if (same(reach, new Set([...base, ...area.use]))) return "use";
  if (same(reach, new Set(areaKeys(area)))) return "manage";
  return "custom";
}

/** The levels to offer: "use" only when it gives more than `everyone` already does. */
export function levelOptions(role: OrgRole, area: PermissionArea, everyone: OrgRole | undefined): AreaLevel[] {
  const base = baseOf(role, everyone);
  return area.use.some((k) => !base.has(k)) ? ["none", "use", "manage"] : ["none", "manage"];
}

/** One key of a role: on, and where it comes from when the role can't turn it off (Administrador or Todos). */
export function keyState(role: OrgRole, everyone: OrgRole | undefined, key: string) {
  const viaAdmin = role.permissions.includes("administrator");
  const viaAll = !isEveryone(role) && !role.permissions.includes(key) && grants(everyone?.permissions ?? []).has(key);
  const from = viaAdmin ? ("admin" as const) : viaAll ? ("everyone" as const) : null;
  return { on: role.permissions.includes(key) || from !== null, from };
}

/** The role's keys with one key on or off. */
export const withKey = (role: OrgRole, key: string, on: boolean) =>
  on ? [...new Set([...role.permissions, key])] : role.permissions.filter((k) => k !== key);

/**
 * What sums a role up, most telling first: its own keys past what `everyone` gives (every key of `everyone` for
 * itself). `administrator` stands alone.
 */
export function summaryKeys(role: OrgRole, everyone: OrgRole | undefined): RolePermission[] {
  if (role.permissions.includes("administrator")) return ["administrator"];
  const base = baseOf(role, everyone);
  const own = new Set(role.permissions);
  return SUMMARY_ORDER.filter((k) => own.has(k) && !base.has(k));
}

/** "a, b e c" in the person's language; the phone's JavaScript engine has no `Intl.ListFormat`. */
const wordList = (t: TFunction, locale: string, items: string[]) =>
  typeof Intl.ListFormat === "function"
    ? new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(items)
    : joinNames(items, t);

/** An area's level as said on screen: `everyone`'s lowest is "Nada", any other role's "Como Todos". */
export const levelLabel = (t: TFunction, role: Pick<OrgRole, "kind">, level: AreaLevel) =>
  level === "none" && isEveryone(role) ? t("rolesPage.levels.nothing") : t(`rolesPage.levels.${level}`);

/** The sentence that sums a role up: its own keys past what `everyone` gives, the first three, "and N more". */
export function roleSummary(t: TFunction, locale: string, role: OrgRole, everyone: OrgRole | undefined) {
  const keys = summaryKeys(role, everyone);
  if (keys[0] === "administrator") return t("rolesPage.summary.admin");
  const words = keys.slice(0, 3).map((k) => t(`permissions.${k}.say`));
  if (keys.length > 3) words.push(t("rolesPage.summary.more", { count: keys.length - 3 }));
  if (isEveryone(role))
    return keys.length
      ? t("rolesPage.summary.everyone", { list: wordList(t, locale, words) })
      : t("rolesPage.summary.everyoneNone");
  return keys.length ? t("rolesPage.summary.extra", { list: wordList(t, locale, words) }) : t("rolesPage.summary.none");
}

/** A person's rank: their highest role's position (an owner above all, `Infinity` with none). */
export function rankOf(person: Pick<Person, "role" | "roleIds">, roles: readonly OrgRole[]) {
  if (person.role === "owner") return -1;
  let rank = Number.POSITIVE_INFINITY;
  if (person.roleIds?.length)
    for (const r of roles) {
      if (!isEveryone(r) && person.roleIds.includes(r.id)) rank = Math.min(rank, r.position);
    }
  return rank;
}

/** Whether the viewer may touch this person's roles (the server checks it again): someone below them, or themselves. */
export const isBelow = (
  viewer: { role: string; rank?: number | null; userId: string },
  person: Pick<Person, "userId" | "role" | "roleIds">,
  roles: readonly OrgRole[],
) =>
  viewer.role === "owner" ||
  (person.role !== "owner" &&
    (person.userId === viewer.userId || rankOf(person, roles) > (viewer.rank ?? Number.POSITIVE_INFINITY)));

/**
 * Whether the viewer may remove this person from the workspace (the server checks it again, `removeMember`): who may
 * manage members, above them (an owner above all). Their own row leaves instead (`leaves`).
 */
export const removes = (
  viewer: { role: string; rank?: number | null; userId: string; permissions?: readonly string[] },
  person: Pick<Person, "userId" | "role" | "roleIds">,
  roles: readonly OrgRole[],
) => person.userId !== viewer.userId && can(viewer, "manage_members") && isBelow(viewer, person, roles);

/** Whether the viewer may leave the workspace: anyone but its last owner. */
export const leaves = (viewer: { role: string }, people: readonly Pick<Person, "role">[]) =>
  viewer.role !== "owner" || people.filter((p) => p.role === "owner").length > 1;

/** Whether the viewer holds every key of a role (an owner all): only then may they copy it or give it. */
export function holdsAll(viewer: { role: string; permissions?: readonly string[] }, keys: readonly string[]) {
  if (viewer.role === "owner") return true;
  const mine = grants(viewer.permissions ?? []);
  return keys.every((k) => mine.has(k));
}

/** A person's roles, top first. */
export const rolesOf = (person: Pick<Person, "roleIds">, roles: readonly OrgRole[]) =>
  person.roleIds?.length ? sortRoles(roles.filter((r) => !isEveryone(r) && person.roleIds?.includes(r.id))) : [];

/** Who holds a role (`everyone`: everybody). */
export const peopleWith = <P extends Pick<Person, "roleIds">>(role: OrgRole, people: readonly P[]) =>
  isEveryone(role) ? [...people] : people.filter((p) => (p.roleIds ?? []).includes(role.id));

/** Who holds a permission: the owners, and whoever has a role (or the `everyone` base) that grants it. */
export function holdersOf<P extends Pick<Person, "role" | "roleIds">>(
  people: readonly P[],
  roles: readonly OrgRole[],
  permission: RolePermission,
): P[] {
  const granting = new Set<string>();
  for (const role of roles) {
    if (!grants(role.permissions).has(permission)) continue;
    if (isEveryone(role)) return [...people];
    granting.add(role.id);
  }
  return people.filter((p) => p.role === "owner" || p.roleIds?.some((id) => granting.has(id)));
}

/** A suggestion is shown to owners and holders of a custom role that allows invitations. */
export function invitersOf(people: readonly Pick<Person, "name" | "role" | "roleIds">[], roles: readonly OrgRole[]) {
  return holdersOf(
    people,
    roles.filter((r) => !isEveryone(r)),
    "invite_people",
  ).map((p) => p.name);
}

/** Why the viewer can't change a role (`rolesPage.locked.*`), or null when they can. */
export function roleLock(
  viewer: { role: string; rank?: number | null; permissions?: readonly string[] },
  role: Pick<OrgRole, "editable" | "position">,
): "noPermission" | "own" | "above" | null {
  if (role.editable) return null;
  if (!can(viewer, "manage_roles")) return "noPermission";
  return viewer.role !== "owner" && viewer.rank === role.position ? "own" : "above";
}

/** "Começar de" when creating a role (`rolesPage.templates.*`): each with its keys, icon and color. */
export const ROLE_TEMPLATES: readonly {
  id: "blank" | "mod" | "agents" | "costs";
  keys: RolePermission[];
  icon: string;
  color: string;
}[] = [
  { id: "blank", keys: [], icon: "bolt", color: "graphite" },
  { id: "mod", keys: ["create_channels", "manage_channels"], icon: "flag", color: "teal" },
  {
    id: "agents",
    keys: ["create_agents", "manage_agents", "approve_actions", "manage_routines", "review_memory"],
    icon: "code",
    color: "indigo",
  },
  { id: "costs", keys: ["view_usage", "view_audit"], icon: "chart", color: "amber" },
];

/** What a new role starts from: a template's id, or `copy:<roleId>` for one of `copies`. */
export function newRoleInput(name: string, from: string, copies: readonly OrgRole[]) {
  const copy = from.startsWith("copy:") ? copies.find((r) => `copy:${r.id}` === from) : undefined;
  const tpl = ROLE_TEMPLATES.find((x) => x.id === from);
  return {
    name,
    icon: copy?.icon ?? tpl?.icon,
    color: copy?.color ?? tpl?.color,
    permissions: copy ? copy.permissions : [...(tpl?.keys ?? [])],
  };
}

/** Past this many people to pick from, Adicionar pessoas gets its search. */
export const PEOPLE_SEARCH_FROM = 8;

/** Gives a role to each of `userIds`, one by one, on past a refusal: how many got it, and the first refusal. */
export async function giveRole(
  people: readonly Pick<Person, "userId" | "roleIds">[],
  userIds: readonly string[],
  roleId: string,
  set: (v: { userId: string; roleIds: string[] }) => Promise<unknown>,
) {
  let added = 0;
  let failed: unknown = null;
  const first = new Map<string, (typeof people)[number]>();
  for (const p of people) if (!first.has(p.userId)) first.set(p.userId, p);
  for (const userId of userIds) {
    const p = first.get(userId);
    if (!p) continue;
    try {
      await set({ userId, roleIds: [...(p.roleIds ?? []), roleId] });
      added++;
    } catch (e) {
      failed ??= e;
    }
  }
  return { added, failed };
}
