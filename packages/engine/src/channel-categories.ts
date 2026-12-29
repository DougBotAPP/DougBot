import type { PubSub } from "@dougbot/adapters";
import { and, asc, type Database, type Executor, eq, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { managesChannel } from "./channels";
import { ConflictError, ForbiddenError, isUniqueViolation, NotFoundError, ValidationError } from "./errors";
import { publishOrgEvent } from "./events";
import { requireActiveMembership, requirePermission } from "./organizations";
import { arrange, orderedIds, writePositions } from "./positions";

const { channelCategories, channels } = schema;

export type ChannelCategory = typeof channelCategories.$inferSelect;

/** A category's name as people see it in the sidebar. */
export const CATEGORY_NAME_MAX = 40;

interface Options {
  pubsub?: PubSub;
}

/** Everyone in the org refetches the sidebar's layout (no names in the event: private channels stay private). */
async function layoutChanged(orgId: string, options: Options) {
  await publishOrgEvent(options.pubsub, { type: "org.broadcast", orgId, event: { type: "channels.layout" } });
}

function cleanName(name: string) {
  const clean = name.trim().replace(/\s+/g, " ");
  if (!clean) throw new ValidationError("category name is empty");
  if (clean.length > CATEGORY_NAME_MAX)
    throw new ValidationError(`category name: at most ${CATEGORY_NAME_MAX} characters`);
  return clean;
}

/** Names are unique per organization ignoring case ("Marketing" and "marketing" are the same category). */
async function requireFreeName(db: Executor, orgId: string, name: string, except?: string) {
  const [row] = await db
    .select({ id: channelCategories.id })
    .from(channelCategories)
    .where(and(eq(channelCategories.orgId, orgId), sql`lower(${channelCategories.name}) = lower(${name})`));
  if (row && row.id !== except) throw new ConflictError(`The category ${name} already exists`);
}

export async function requireCategoryInOrg(db: Executor, orgId: string, categoryId: string) {
  const [row] = await db
    .select()
    .from(channelCategories)
    .where(and(eq(channelCategories.orgId, orgId), eq(channelCategories.id, categoryId)));
  if (!row) throw new NotFoundError("Category not found");
  return row;
}

/** The org's categories, in sidebar order. */
export async function listChannelCategories(db: Database, actorId: string, orgId: string): Promise<ChannelCategory[]> {
  await requirePermission(db, actorId, orgId, "read");
  return db
    .select()
    .from(channelCategories)
    .where(eq(channelCategories.orgId, orgId))
    .orderBy(asc(channelCategories.position), asc(channelCategories.name));
}

/** Only active, named channels have a position in the sidebar. */
const inSection = (orgId: string, categoryId: string | null) =>
  and(
    eq(channels.orgId, orgId),
    eq(channels.kind, "channel"),
    isNull(channels.archivedAt),
    categoryId ? eq(channels.categoryId, categoryId) : isNull(channels.categoryId),
  );

async function channelsIn(db: Executor, orgId: string, categoryId: string | null) {
  const rows = await db
    .select({ id: channels.id })
    .from(channels)
    .where(inSection(orgId, categoryId))
    .orderBy(asc(channels.position), asc(channels.name));
  return rows.map((r) => r.id);
}

/** Writes `ids` into `categoryId` at positions 0..n (moving any of them there from elsewhere). */
async function writeOrder(db: Executor, orgId: string, categoryId: string | null, ids: string[]) {
  if (!ids.length) return 0;
  const result =
    await db.execute(sql`with moved as (update ${channels} c set category_id = ${categoryId}::uuid, position = q.place - 1
    from ${orderedIds(ids)} where c.org_id = ${orgId}::uuid and c.id = q.id and c.kind = 'channel' and c.archived_at is null
      and (c.category_id is distinct from ${categoryId}::uuid or c.position <> q.place - 1) returning 1)
    select count(*)::int as n from moved`);
  return rowsOf<{ n: number }>(result)[0]?.n ?? 0;
}

function moved(ids: string[], id: string, before: string | null | undefined) {
  const others = ids.filter((x) => x !== id);
  const at = before ? others.indexOf(before) : -1;
  others.splice(at < 0 ? others.length : at, 0, id);
  return others;
}

/**
 * Where a new channel goes in a category (null: the channels with none). A group nobody arranged by hand has
 * every position at 0 and reads by name, so the new one joins at 0 and keeps that order; once someone
 * arranged it (positions 0..n), the new one goes to its end.
 */
export async function endOfCategory(db: Executor, orgId: string, categoryId: string | null) {
  const [row] = await db
    .select({ n: sql<number | null>`max(${channels.position})::int` })
    .from(channels)
    .where(inSection(orgId, categoryId));
  const max = Number(row?.n ?? 0);
  return max > 0 ? max + 1 : 0;
}

/**
 * A new category at the end of the sidebar (admins: it's the org's layout), optionally taking `channelIds`
 * along, in the order given.
 */
export async function createChannelCategory(
  db: Database,
  actorId: string,
  orgId: string,
  input: { name: string; channelIds?: string[] },
  options: Options = {},
): Promise<ChannelCategory> {
  await requirePermission(db, actorId, orgId, "manage_channels");
  const name = cleanName(input.name);
  try {
    const category = await arrange(db, orgId, "channel-categories", async (tx) => {
      await requireFreeName(tx, orgId, name);
      const [last] = await tx
        .select({ n: sql<number>`coalesce(max(${channelCategories.position}) + 1, 0)::int` })
        .from(channelCategories)
        .where(eq(channelCategories.orgId, orgId));
      const [row] = await tx
        .insert(channelCategories)
        .values({ orgId, name, position: Number(last?.n ?? 0), createdByUserId: actorId })
        .returning();
      if (!row) throw new Error("category insert returned nothing");
      const wanted = [...new Set(input.channelIds?.map((id) => id.toLowerCase()))];
      // Every valid channel changes category on creation. A partial batch rolls back the insert and all moves.
      if ((await writeOrder(tx, orgId, row.id, wanted)) !== wanted.length) throw new NotFoundError("Channel not found");
      return row;
    });
    await layoutChanged(orgId, options);
    return category;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError(`The category ${name} already exists`);
    throw error;
  }
}

/** Renames a category (admins). */
export async function renameChannelCategory(
  db: Database,
  actorId: string,
  orgId: string,
  categoryId: string,
  input: { name: string },
  options: Options = {},
): Promise<ChannelCategory> {
  await requirePermission(db, actorId, orgId, "manage_channels");
  await requireCategoryInOrg(db, orgId, categoryId);
  const name = cleanName(input.name);
  await requireFreeName(db, orgId, name, categoryId.toLowerCase());
  try {
    const [row] = await db
      .update(channelCategories)
      .set({ name })
      .where(and(eq(channelCategories.orgId, orgId), eq(channelCategories.id, categoryId)))
      .returning();
    if (!row) throw new NotFoundError("Category not found");
    await layoutChanged(orgId, options);
    return row;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError(`The category ${name} already exists`);
    throw error;
  }
}

/** Deletes a category (admins); its channels go to the end of the ones with no category, in their order. */
export async function deleteChannelCategory(
  db: Database,
  actorId: string,
  orgId: string,
  categoryId: string,
  options: Options = {},
) {
  await requirePermission(db, actorId, orgId, "manage_channels");
  await arrange(db, orgId, "channel-categories", async (tx) => {
    await requireCategoryInOrg(tx, orgId, categoryId);
    const moving = await channelsIn(tx, orgId, categoryId);
    const loose = await channelsIn(tx, orgId, null);
    await writeOrder(tx, orgId, null, [...loose, ...moving]);
    await tx
      .delete(channelCategories)
      .where(and(eq(channelCategories.orgId, orgId), eq(channelCategories.id, categoryId)));
  });
  await layoutChanged(orgId, options);
}

/** Moves a category before another one (null: to the end), renumbering them all (admins). */
export async function placeChannelCategory(
  db: Database,
  actorId: string,
  orgId: string,
  categoryId: string,
  input: { beforeCategoryId: string | null },
  options: Options = {},
) {
  await requirePermission(db, actorId, orgId, "manage_channels");
  const before = input.beforeCategoryId?.toLowerCase();
  const changed = await arrange(db, orgId, "channel-categories", async (tx) => {
    const ordered = await tx
      .select({ id: channelCategories.id })
      .from(channelCategories)
      .where(eq(channelCategories.orgId, orgId))
      .orderBy(asc(channelCategories.position), asc(channelCategories.name));
    const ids = ordered.map((r) => r.id);
    const id = categoryId.toLowerCase();
    if (!ids.includes(id) || (before && !ids.includes(before))) throw new NotFoundError("Category not found");
    if (id === before) return false;
    await writePositions(tx, channelCategories, orgId, moved(ids, id, before));
    return true;
  });
  if (!changed) return;
  await layoutChanged(orgId, options);
}

/**
 * Puts a channel in a category (null: on top, with none), before `beforeChannelId` of that category or at its
 * end. The channel's creator or an admin, as for renaming it.
 */
export async function placeChannel(
  db: Database,
  actorId: string,
  orgId: string,
  channelId: string,
  input: { categoryId: string | null; beforeChannelId?: string | null },
  options: Options = {},
) {
  const membership = await requireActiveMembership(db, actorId, orgId);
  const [channel] = await db
    .select()
    .from(channels)
    .where(
      and(
        eq(channels.orgId, orgId),
        eq(channels.id, channelId),
        eq(channels.kind, "channel"),
        isNull(channels.archivedAt),
      ),
    );
  if (!channel) throw new NotFoundError("Channel not found");
  if (!(await managesChannel(db, membership, actorId, channel))) {
    throw new ForbiddenError("Only the channel's creator or an admin can move it");
  }
  const before = input.beforeChannelId?.toLowerCase();
  const changed = await arrange(db, orgId, "channel-categories", async (tx) => {
    if (input.categoryId) await requireCategoryInOrg(tx, orgId, input.categoryId);
    if (before === channel.id) return false;
    const ids = await channelsIn(tx, orgId, input.categoryId);
    await writeOrder(tx, orgId, input.categoryId, moved(ids, channel.id, before));
    return true;
  });
  if (!changed) return;
  await layoutChanged(orgId, options);
}
