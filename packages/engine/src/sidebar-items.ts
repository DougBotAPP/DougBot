import { and, type Database, type Executor, eq, schema, sql } from "@dougbot/db";
import {
  AGENT_SORTS,
  type AgentSort,
  isSidebarItem,
  PERSONAL_SIDEBAR_ITEMS,
  PERSONAL_SIDEBAR_SECTIONS,
  RAIL_LOOKS,
  RAIL_SIDES,
  SIDEBAR_AVATAR_SIZES,
  SIDEBAR_COUNTED,
  SIDEBAR_FOLDER_ITEMS_MAX,
  SIDEBAR_FOLDER_LIMIT,
  SIDEBAR_ITEMS,
  SIDEBAR_PIN_KINDS,
  SIDEBAR_PIN_LIMIT,
  SIDEBAR_PLACES,
  SIDEBAR_SECTIONS,
  type SidebarItem,
  type SidebarItems,
  type SidebarPins,
  type SidebarPlace,
  type SidebarSection,
  sidebarFolderName,
  sidebarToolOrderOf,
  WORKSPACE_TOOLS,
  type WorkspaceTool,
} from "@dougbot/tokens/sidebar";
import type * as AppApi from "@dougbot/ui/app-api";
import { ValidationError } from "./errors";
import { requirePermission } from "./organizations";
import { isPersonalWorkspace } from "./workspace-mode";

const { organizationMembers } = schema;

export * from "@dougbot/tokens/sidebar";

const isPlace = (value: unknown): value is SidebarPlace =>
  typeof value === "string" && (SIDEBAR_PLACES as readonly string[]).includes(value);

/**
 * The tools an admin took out of a workspace for everyone (`organization_settings.hidden_tools`): known ids only, each
 * once, in the app's order. What a row holds is never trusted as is.
 */
export const hiddenToolsOf = (raw: unknown): WorkspaceTool[] => {
  const list = Array.isArray(raw) ? raw : [];
  return WORKSPACE_TOOLS.filter((id) => list.includes(id));
};

/** Whether `item` may sit at `place` (`auto` only for an item with a count). */
export const sidebarPlaceAllowed = (item: SidebarItem, place: SidebarPlace) =>
  place !== "auto" || SIDEBAR_COUNTED.includes(item);

/** Only known items at a place they can take: what a row holds is never trusted as is. */
export function sidebarItemsOf(raw: unknown): SidebarItems {
  if (!raw || typeof raw !== "object") return {};
  const out: SidebarItems = {};
  for (const [key, value] of Object.entries(raw))
    if (isSidebarItem(key) && isPlace(value) && sidebarPlaceAllowed(key, value)) out[key] = value;
  return out;
}

const mine = (orgId: string, userId: string) =>
  and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId));

const sidebarRow = (db: Executor, orgId: string, userId: string) =>
  db.select({ items: organizationMembers.sidebarItems }).from(organizationMembers).where(mine(orgId, userId));

/** Change only this part of the shared JSON row. A null value restores the mode's default. */
function writePart(db: Executor, orgId: string, userId: string, key: string, value: unknown) {
  const items = organizationMembers.sidebarItems;
  return db
    .update(organizationMembers)
    .set({
      sidebarItems:
        value === null
          ? sql`${items} - ${key}::text`
          : sql`${items} || jsonb_build_object(${key}::text, ${JSON.stringify(value)}::jsonb)`,
    })
    .where(mine(orgId, userId));
}

/** Where the person put each item they moved, in this workspace. */
export async function mySidebarItems(db: Database, orgId: string, userId: string): Promise<SidebarItems> {
  await requirePermission(db, userId, orgId, "read");
  return sidebarItemsOf((await sidebarRow(db, orgId, userId))[0]?.items);
}

/**
 * Puts one item where the person wants it in this workspace (`null`: back on its default) and leaves their other
 * choices as the row has them, so one made on another device in the meantime stays.
 */
export async function setMySidebarItem(
  db: Database,
  orgId: string,
  userId: string,
  item: SidebarItem,
  place: SidebarPlace | null,
): Promise<SidebarItems> {
  await requirePermission(db, userId, orgId, "read");
  if (!isSidebarItem(item) || (place !== null && !(isPlace(place) && sidebarPlaceAllowed(item, place))))
    throw new ValidationError(`${item} can't go to ${place}`);
  const [row] = await writePart(db, orgId, userId, item, place).returning({ items: organizationMembers.sidebarItems });
  return sidebarItemsOf(row?.items);
}

/** Replaces the person's choices in this workspace (`{}` puts every item back on its default). */
export async function setMySidebarItems(
  db: Database,
  orgId: string,
  userId: string,
  items: SidebarItems,
): Promise<SidebarItems> {
  await requirePermission(db, userId, orgId, "read");
  const clean = sidebarItemsOf(items);
  const column = organizationMembers.sidebarItems;
  // The section order, the tools' order and the view share the row (`setMySidebarOrder`, `setMySidebarToolOrder`,
  // `setMySidebarView`) and stay.
  await db
    .update(organizationMembers)
    .set({
      sidebarItems: sql`${JSON.stringify(clean)}::jsonb || jsonb_strip_nulls(jsonb_build_object('order', ${column} -> 'order', 'tools', ${column} -> 'tools', 'view', ${column} -> 'view'))`,
    })
    .where(mine(orgId, userId));
  return clean;
}

const ORDER_KEY = "order";

/** Only a permutation of all the sections can displace the workspace default. */
const validOrder = (raw: unknown): raw is SidebarSection[] =>
  Array.isArray(raw) && raw.length === SIDEBAR_SECTIONS.length && SIDEBAR_SECTIONS.every((s) => raw.includes(s));
export const sidebarOrderOf = (
  raw: unknown,
  fallback: readonly SidebarSection[] = SIDEBAR_SECTIONS,
): SidebarSection[] => (validOrder(raw) ? raw : [...fallback]);

/**
 * The defaults of the workspace's mode: what a person who never saved an order sees. Read here and not by the apps
 * alone: an order the person saved that matches another mode's default (the agents under the channels, in a personal
 * workspace) is theirs, and must not read as "never saved".
 */
async function defaultsOf(db: Database, orgId: string) {
  const personal = await isPersonalWorkspace(db, orgId);
  return {
    sections: personal ? PERSONAL_SIDEBAR_SECTIONS : SIDEBAR_SECTIONS,
    tools: personal ? PERSONAL_SIDEBAR_ITEMS : SIDEBAR_ITEMS,
  };
}

/**
 * The person's section order and whether they saved one (`saved: false`: the mode's default, which an app may place
 * otherwise for a workspace's state, as a team with no clients' rooms showing its Time first; a saved order is theirs).
 */
export async function mySidebarOrderState(
  db: Database,
  orgId: string,
  userId: string,
): Promise<{ order: SidebarSection[]; saved: boolean }> {
  await requirePermission(db, userId, orgId, "read");
  const [row] = await sidebarRow(db, orgId, userId);
  const raw = row?.items?.[ORDER_KEY];
  return validOrder(raw)
    ? { order: raw, saved: true }
    : { order: [...(await defaultsOf(db, orgId)).sections], saved: false };
}

/** Saves the person's section order in this workspace (`null`: back to the default); the tools' places stay. */
export async function setMySidebarOrder(
  db: Database,
  orgId: string,
  userId: string,
  order: readonly string[] | null,
): Promise<SidebarSection[]> {
  await requirePermission(db, userId, orgId, "read");
  if (order !== null && !validOrder(order)) throw new ValidationError("the order must list every section once");
  await writePart(db, orgId, userId, ORDER_KEY, order);
  return order ? [...order] : [...(await defaultsOf(db, orgId)).sections];
}

const TOOLS_KEY = "tools";

/** The person's order of the tools in this workspace. */
export async function mySidebarToolOrder(db: Database, orgId: string, userId: string): Promise<SidebarItem[]> {
  await requirePermission(db, userId, orgId, "read");
  const [row] = await sidebarRow(db, orgId, userId);
  return sidebarToolOrderOf(row?.items?.[TOOLS_KEY], (await defaultsOf(db, orgId)).tools);
}

/**
 * Saves the person's order of the tools in this workspace (`null`: back to the default); places and sections stay. A
 * tab left open across a deploy sends the tools it knew, so `order` goes through `sidebarToolOrderOf` and isn't refused.
 */
export async function setMySidebarToolOrder(
  db: Database,
  orgId: string,
  userId: string,
  order: readonly string[] | null,
): Promise<SidebarItem[]> {
  await requirePermission(db, userId, orgId, "read");
  const clean = sidebarToolOrderOf(order, (await defaultsOf(db, orgId)).tools);
  await writePart(db, orgId, userId, TOOLS_KEY, order === null ? null : clean);
  return clean;
}

const VIEW_KEY = "view";

/**
 * The default before "recent" existed, saved by every view whatever the person chose: read as "recent", so the new
 * default reaches everyone. "arranged" is that same order, now picked on purpose.
 */
export const LEGACY_AGENT_SORT = "workspace";
export type SidebarView = AppApi.SidebarView;

/** At most this many pages on the rail, each id this long. */
export const SIDEBAR_RAIL_LIMIT = 30;
const RAIL_ID = /^[a-zA-Z][\w-]{0,39}$/;

/** The rail's pages once each, ids the apps could know; anything else is never saved. */
function railOf(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  return [...new Set(raw.filter((x): x is string => typeof x === "string" && RAIL_ID.test(x)))].slice(
    0,
    SIDEBAR_RAIL_LIMIT,
  );
}

export type SidebarFolder = AppApi.SidebarFolder;

const FOLDER_ITEM = /^[apc]:[\w-]{1,64}$/;

/** Each category once by id, a name trimmed and kept short, each conversation in the first category that has it. */
function foldersOf(raw: unknown): SidebarFolder[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const seenItems = new Set<string>();
  const out: SidebarFolder[] = [];
  for (const f of raw) {
    if (!f || typeof f !== "object" || out.length >= SIDEBAR_FOLDER_LIMIT) continue;
    const { id, name, items } = f as Record<string, unknown>;
    if (typeof id !== "string" || !/^[\w-]{1,40}$/.test(id) || seenIds.has(id)) continue;
    const shown = typeof name === "string" ? sidebarFolderName(name) : "";
    if (!shown) continue;
    seenIds.add(id);
    const kept: string[] = [];
    for (const x of Array.isArray(items) ? items : []) {
      if (kept.length >= SIDEBAR_FOLDER_ITEMS_MAX) break;
      if (typeof x !== "string" || !FOLDER_ITEM.test(x) || seenItems.has(x)) continue;
      seenItems.add(x);
      kept.push(x);
    }
    out.push({ id, name: shown, items: kept });
  }
  return out;
}

/** At most this many hidden agents (the import's own agent cap). */
export const SIDEBAR_HIDDEN_LIMIT = 200;

const ids = (raw: unknown, limit: number) =>
  Array.isArray(raw)
    ? [...new Set(raw.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 64))].slice(
        0,
        limit,
      )
    : [];

/** Which pins list a conversation's key belongs to, by its first letter. */
const PIN_KIND_OF_KEY: Record<string, (typeof SIDEBAR_PIN_KINDS)[number]> = {
  a: "agents",
  p: "people",
  c: "channels",
};

/**
 * The pinned conversations' own order: each key once, and only of what is pinned. One taken off loses its place, so
 * pinned again it stands where a new pin does, and the list never outgrows the pins (three kinds of
 * `SIDEBAR_PIN_LIMIT`).
 */
function pinOrderOf(raw: unknown, pins: SidebarPins | null): string[] {
  if (!Array.isArray(raw) || !pins) return [];
  const pinned = (key: string) => {
    const kind = PIN_KIND_OF_KEY[key.charAt(0)];
    return kind !== undefined && pins[kind].includes(key.slice(2));
  };
  return [...new Set(raw.filter((x): x is string => typeof x === "string" && FOLDER_ITEM.test(x) && pinned(x)))];
}

/** At most this many categories and sectors in the person's order. */
export const SIDEBAR_PART_LIMIT = 200;
const PART_ID = /^(?:lab:folder|group):[\w-]{1,64}$/;

/** The parts' own order: each id once, only of a category or a sector. */
const partOrderOf = (raw: unknown): string[] =>
  Array.isArray(raw)
    ? [...new Set(raw.filter((x): x is string => typeof x === "string" && PART_ID.test(x)))].slice(
        0,
        SIDEBAR_PART_LIMIT,
      )
    : [];

/** Only what the apps know, each pin list once per id and at most `SIDEBAR_PIN_LIMIT`: a row is never trusted as is. */
export function sidebarViewOf(raw: unknown): SidebarView {
  const v = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const sort = (AGENT_SORTS as readonly unknown[]).includes(v.agentSort) ? (v.agentSort as AgentSort) : "recent";
  const pins =
    v.pins && typeof v.pins === "object"
      ? (Object.fromEntries(
          SIDEBAR_PIN_KINDS.map((k) => [k, ids((v.pins as Record<string, unknown>)[k], SIDEBAR_PIN_LIMIT)]),
        ) as SidebarPins)
      : null;
  const hiddenAgents = ids(v.hiddenAgents, SIDEBAR_HIDDEN_LIMIT);
  return {
    agentSort: sort,
    showAllAgents: v.showAllAgents === true,
    pins,
    hiddenAgents,
    folders: foldersOf(v.folders),
    rail: railOf(v.rail),
    pinOrder: pinOrderOf(v.pinOrder, pins),
    partOrder: partOrderOf(v.partOrder),
    railLook: RAIL_LOOKS.find((look) => look === v.railLook) ?? "icons",
    railSide: RAIL_SIDES.find((side) => side === v.railSide) ?? "right",
    chatSide: v.chatSide === "right" ? "right" : "left",
    avatarSize: SIDEBAR_AVATAR_SIZES.find((size) => size === v.avatarSize) ?? "medium",
    chatWidth:
      typeof v.chatWidth === "number" && Number.isInteger(v.chatWidth) && v.chatWidth >= 240 && v.chatWidth <= 480
        ? v.chatWidth
        : null,
    whatsapp: v.whatsapp === true,
  };
}

/** The person's sidebar view in this workspace. */
export async function mySidebarView(db: Database, orgId: string, userId: string): Promise<SidebarView> {
  await requirePermission(db, userId, orgId, "read");
  const [row] = await sidebarRow(db, orgId, userId);
  return sidebarViewOf(row?.items?.[VIEW_KEY]);
}

/**
 * Replaces the person's sidebar view in this workspace; the tools' places and both orders stay. A field an older app
 * doesn't send (every optional one of `view`: it doesn't know them) keeps what was saved: pinning a
 * conversation on an older phone never empties the person's categories, the agents they hid, their rail or the order
 * they gave their pins (the owner's pass of 4 December 2026). `rail: null` sent on purpose goes back to the default.
 * The kept order is read against the pins sent now, so what that phone took off loses its place.
 */
export async function setMySidebarView(
  db: Database,
  orgId: string,
  userId: string,
  view: Pick<SidebarView, "showAllAgents" | "pins"> &
    Partial<Omit<SidebarView, "agentSort">> & { agentSort: AgentSort | typeof LEGACY_AGENT_SORT },
): Promise<SidebarView> {
  await requirePermission(db, userId, orgId, "read");
  const save = async (tx: Executor, clean: SidebarView) => {
    await writePart(tx, orgId, userId, VIEW_KEY, clean);
    return clean;
  };
  if (viewFields.every((k) => view[k] !== undefined)) return save(db, sidebarViewOf(view));
  // An older device omits fields. Lock through the merge, so another device's changes
  // to those fields cannot be lost between the read and the write.
  return db.transaction(async (tx) => {
    const [row] = await sidebarRow(tx, orgId, userId).for("update");
    const supplied = Object.fromEntries(Object.entries(view).filter(([, v]) => v !== undefined));
    return save(tx, sidebarViewOf({ ...sidebarViewOf(row?.items?.[VIEW_KEY]), ...supplied }));
  });
}

const viewFields = Object.keys(sidebarViewOf(null)) as (keyof SidebarView)[];

/** Merge just the layout into the current row. Pins and folders may have changed on another device during editing. */
export async function patchSidebarLayout(
  db: Database,
  orgId: string,
  userId: string,
  layout: Partial<Pick<SidebarView, "rail" | "railSide" | "railLook" | "chatSide" | "chatWidth" | "avatarSize">>,
): Promise<SidebarView> {
  await requirePermission(db, userId, orgId, "read");
  const items = organizationMembers.sidebarItems;
  const patch = { ...layout, ...(layout.rail !== undefined && { rail: railOf(layout.rail) }) };
  const [row] = await db
    .update(organizationMembers)
    .set({
      sidebarItems: sql`jsonb_set(${items}, '{view}', coalesce(${items}->'view', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`,
    })
    .where(mine(orgId, userId))
    .returning({ items });
  return sidebarViewOf(row?.items?.[VIEW_KEY]);
}
