/** Workspace sidebar tools and their default order in each mode (ADR 0159). */
export const SIDEBAR_ITEMS = [
  "waiting",
  "portal",
  "media",
  "approvals",
  "proposals",
  "threads",
  "issues",
  "kanban",
  "wiki",
  "drive",
  "routines",
  "calendar",
  "team",
  "taskManager",
] as const;
export type SidebarItem = (typeof SIDEBAR_ITEMS)[number];
/**
 * The tools' default order in a personal workspace (ADR 0159): what waits for the person first, then Routines and
 * Drive, then what starts in More.
 */
export const PERSONAL_SIDEBAR_ITEMS: readonly SidebarItem[] = [
  "waiting",
  "portal",
  "media",
  "approvals",
  "proposals",
  "routines",
  "drive",
  "calendar",
  "issues",
  "kanban",
  "threads",
  "team",
  "wiki",
  "taskManager",
];
export const SIDEBAR_PLACES = ["always", "more", "auto"] as const;
export type SidebarPlace = (typeof SIDEBAR_PLACES)[number];
export type SidebarItems = Partial<Record<SidebarItem, SidebarPlace>>;

/** The items that show a count in the sidebar: only these can be `auto`. */
export const SIDEBAR_COUNTED: readonly SidebarItem[] = ["waiting", "approvals", "proposals", "threads"];

export const isSidebarItem = (value: string): value is SidebarItem =>
  (SIDEBAR_ITEMS as readonly string[]).includes(value);
export const WORKSPACE_TOOLS = [...SIDEBAR_ITEMS, "whatsapp", "review", "marketplace", "localApps", "widgets"] as const;
export type WorkspaceTool = (typeof WORKSPACE_TOOLS)[number];

export const SIDEBAR_SECTIONS = ["tools", "channels", "agents", "people"] as const;
export type SidebarSection = (typeof SIDEBAR_SECTIONS)[number];
/**
 * The default order in a personal workspace (ADR 0159): the agents before the group conversations.
 */
export const PERSONAL_SIDEBAR_SECTIONS: readonly SidebarSection[] = ["tools", "agents", "channels", "people"];
/**
 * The tools in the person's order (`tools` in the same `sidebar_items` row): the known ones as stored, each once, then
 * any tool the app gained since in the default order (`base`, the workspace's mode's). Where each shows (list or More)
 * is its place, not this.
 */
export function sidebarToolOrderOf(raw: unknown, base: readonly SidebarItem[] = SIDEBAR_ITEMS): SidebarItem[] {
  const stored = Array.isArray(raw)
    ? raw.filter((x): x is SidebarItem => typeof x === "string" && isSidebarItem(x))
    : [];
  return [...new Set([...stored, ...base])];
}

export const AGENT_SORTS = ["recent", "arranged", "mine", "working"] as const;
export type AgentSort = (typeof AGENT_SORTS)[number];
/** At most this many pinned rows on top of each section ("Fixar no topo"). */
export const SIDEBAR_PIN_LIMIT = 5;
export const SIDEBAR_PIN_KINDS = ["agents", "channels", "people"] as const;
/** How the rail draws its pages: the icons alone (the default), or each with its name under it and its count. */
export const RAIL_LOOKS = ["icons", "names"] as const;
export type RailLook = (typeof RAIL_LOOKS)[number];
export const SIDEBAR_AVATAR_SIZES = ["small", "medium", "large"] as const;
/** The rail and the conversations can each stand on either side of the page. */
export const RAIL_SIDES = ["right", "left"] as const;
export type RailSide = (typeof RAIL_SIDES)[number];
export type SidebarPins = Record<(typeof SIDEBAR_PIN_KINDS)[number], string[]>;

/** At most this many categories, names this long, conversations in one. */
export const SIDEBAR_FOLDER_LIMIT = 20;
export const SIDEBAR_FOLDER_NAME_MAX = 40;
export const SIDEBAR_FOLDER_ITEMS_MAX = 200;

/** Keep the wire limit in UTF-16 units without cutting a supplementary character in half. */
export const sidebarFolderName = (name: string) =>
  name
    .trim()
    .slice(0, SIDEBAR_FOLDER_NAME_MAX)
    .replace(/[\uD800-\uDFFF]/gu, "")
    .trim();
