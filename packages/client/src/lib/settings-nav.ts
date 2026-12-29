/**
 * The settings list (web): a few entries, each a page whose tabs are the sections it holds, then Advanced with the
 * rest. Pure: which section is listed where, never who may open it. Ids are the settings sections'
 * (`/settings/{id}`), and every section keeps its own address, which opens its entry on that tab.
 */

/** The section whose page shows each of these as a tab (billing: as a part under AI and usage's own tabs). */
export const SETTINGS_PARTS: Readonly<Record<string, string>> = {
  invites: "members",
  notifications: "account",
  proactivity: "account",
  download: "account",
  approvals: "account",
  apps: "account",
  support: "account",
  media: "general",
  voice: "general",
  billing: "usage",
  skills: "connectors",
  vault: "connectors",
  access: "connectors",
  integrations: "connectors",
  mcps: "connectors",
};

/**
 * A team's entries, in order: Your account, Workspace, People, Roles, Governance (docs/adr/doug-0136, for who may open
 * it), AI and usage, Connectors.
 */
export const TEAM_SETTINGS = ["account", "general", "members", "roles", "governance", "usage", "connectors"] as const;

/**
 * A team's short list: its entries, and Devices where the workspace's computers are the product's (Cloud). Where
 * people bring their own machines (self-host) Devices stays under Advanced.
 */
export const teamSettings = (cloud: boolean): readonly string[] =>
  cloud ? [...TEAM_SETTINGS, "devices"] : TEAM_SETTINGS;

/** Which section's page holds which as a tab: `SETTINGS_PARTS`, or simple mode's (`SIMPLE_SETTINGS_PARTS`). */
export type SettingsParts = Readonly<Record<string, string>>;

/**
 * The entry whose page shows `id`: the section that holds it, when the person may open that one (`open`) and `id` has
 * no line of its own in the short list; else `id` itself.
 */
export function settingsEntry(
  id: string,
  open: ReadonlySet<string>,
  short: readonly string[],
  parts: SettingsParts = SETTINGS_PARTS,
): string {
  const host = parts[id];
  return host && open.has(host) && !short.includes(id) ? host : id;
}

/**
 * The list from the sections the person may open (`open`, in their usual order): the short list, then Advanced with
 * every other one that no entry holds.
 */
export function settingsNav<T extends { id: string }>(
  open: readonly T[],
  short: readonly string[],
  parts: SettingsParts = SETTINGS_PARTS,
): { main: T[]; advanced: T[] } {
  const byId = new Map<string, T>();
  for (let i = 0; i < open.length; i++) {
    const item = open[i] as T;
    byId.set(item.id, item);
  }
  const shortSet = new Set(short);
  const main: T[] = [];
  for (let i = 0; i < short.length; i++) {
    const item = byId.get(short[i] as string);
    if (item) main.push(item);
  }
  const advanced: T[] = [];
  for (let i = 0; i < open.length; i++) {
    const item = open[i] as T;
    if (shortSet.has(item.id)) continue;
    const host = parts[item.id];
    if (!host || host === item.id || !byId.has(host)) advanced.push(item);
  }
  return { main, advanced };
}

/**
 * The tabs of `entry`'s page: itself first, then the sections it holds that the person may open. Billing is no tab:
 * it stands under AI and usage's own. One tab alone is no tab strip (an empty list).
 */
export function settingsTabs(
  entry: string,
  open: readonly string[],
  short: readonly string[],
  parts: SettingsParts = SETTINGS_PARTS,
): string[] {
  const ids = new Set(open);
  const shortSet = new Set(short);
  const held: string[] = [];
  for (let i = 0; i < open.length; i++) {
    const id = open[i] as string;
    if (id === entry || id === "billing" || shortSet.has(id)) continue;
    const host = parts[id];
    if (host === entry && ids.has(host)) held.push(id);
  }
  return held.length > 0 ? [entry, ...held] : [];
}
