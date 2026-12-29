/**
 * What a role may grant in a workspace (ADR 0085), in five areas. Every member may also `read` (see the workspace,
 * its people, agents and the channels open to them); only an owner may `manage_owners` (give and take ownership,
 * delete the workspace). Agents never hold these: what an agent may do comes from its own scopes (Tool Gateway).
 * The apps draw the roles screen from `PERMISSION_AREAS` (sent by `GET …/roles`) and name each key with i18n.
 * `mention_everyone` (Discord's "Mention @everyone"): `@todos` in any conversation but a DM mentions all its members,
 * people and agents; administrators and owners hold it, `everyone` doesn't, so no migration backfills it. Keys no
 * longer listed here (`use_others_plans`, retired when plans began serving the whole workspace, ADR 0059 §3) may still
 * sit in stored roles: every reader skips them (`isRolePermission`).
 */
export const PERMISSION_AREAS = [
  {
    id: "chat",
    use: ["post", "create_channels"],
    keys: ["post", "create_channels", "mention_everyone", "manage_channels"],
  },
  {
    id: "agents",
    use: ["talk_to_agents", "view_all_agents", "assign_work", "manage_routines"],
    keys: [
      "talk_to_agents",
      "view_all_agents",
      "assign_work",
      "manage_routines",
      "approve_actions",
      "create_agents",
      "manage_agents",
    ],
  },
  {
    id: "tools",
    use: ["pair_computers"],
    keys: [
      "pair_computers",
      "own_browsers",
      "own_computers",
      "control_browsers",
      "control_computers",
      "manage_connectors",
      "manage_credentials",
    ],
  },
  {
    id: "knowledge",
    use: ["edit_wiki", "upload_files"],
    keys: ["edit_wiki", "upload_files", "review_memory"],
  },
  {
    id: "org",
    use: ["invite_people"],
    keys: [
      "invite_people",
      "view_usage",
      "view_audit",
      "configure",
      "manage_members",
      "manage_roles",
      "manage_billing",
    ],
  },
] as const;

export type PermissionArea = (typeof PERMISSION_AREAS)[number]["id"];
/** A key a role can hold. `administrator` grants every other one. */
export type RolePermission = "administrator" | (typeof PERMISSION_AREAS)[number]["keys"][number];
/** What the server checks: a role's keys, plus `read` (every member) and `manage_owners` (owners only). */
export type Permission = RolePermission | "read" | "manage_owners";

/**
 * The agents' computers, one ladder of five steps per role (ADR 0085 §12 and its 2026-11-13 addendum): nothing, then
 * `own_browsers`, `own_computers`, `control_browsers`, `control_computers`. `control_*`: every agent's. `own_*`: an
 * agent the person is responsible for, a computer they connected, a run they asked for and a request addressed to
 * them. The browser is the agent's browser view and its sign-in requests; the whole computer adds its full screen,
 * taking control of it and its terminal. Each key gives the ones below it, so a check names only the least it needs.
 */
export const COMPUTER_STEPS = ["own_browsers", "own_computers", "control_browsers", "control_computers"] as const;

/** The one row the four computer keys make on the roles screen and in `setRowHolders`. */
export const COMPUTERS_ROW = "computers";

export const ROLE_NAME_MAX = 40;
/** A workspace's roles at most, `everyone` aside. */
export const ROLES_MAX = 100;

/** `keys` with `row` at `level` (on the ladder, its step's key alone), the rest untouched. */
export function withRowLevel(keys: readonly string[], row: string, level: number): string[] {
  const rowKeys: readonly string[] = row === COMPUTERS_ROW ? COMPUTER_STEPS : [row];
  const key = row === COMPUTERS_ROW ? COMPUTER_STEPS[level - 1] : level > 0 ? row : undefined;
  return [...keys.filter((k) => !rowKeys.includes(k)), ...(key ? [key] : [])];
}
