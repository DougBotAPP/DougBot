import { and, type Database, eq, gte, inArray, rowsOf, schema, sql } from "@dougbot/db";
import { listPriceModelOf, MODEL_CATALOG, nanoUsdToUsd, planModelPricesOf } from "@dougbot/providers";
import type * as AppApi from "@dougbot/ui/app-api";
import { requireChannelAccess } from "./channels";
import { runInSessionSql, sessionWindowAt } from "./conversation-sessions";
import { dayClock, zonedParts } from "./cron";
import { can, requirePermission } from "./organizations";
import { apiNano } from "./plan-usage";
import { getThread } from "./threads";
import { agentModelUsage, canViewCost } from "./usage";

const { usageRecords, agentRuns, organizationSettings, agents, channelMembers, channels } = schema;

/**
 * What one conversation, one task or one sidebar section spent: the tokens every model call of its agent runs read and
 * wrote, and what those tokens would cost.
 *
 * Money follows the same rule as the rest of the app (ADR 0063): an API call's real cost (what `usage_records` stored
 * when it ran) only for who may see money (`view_usage`); a plan call has no charge, so its tokens are priced at the
 * provider's list price and the amount is marked as an estimate. A model with no known price leaves the total without
 * money rather than showing a number that doesn't add up; its tokens still count, and the detail says which model it
 * was. No usage: null, and the apps draw nothing.
 */
export type UsageModelView = AppApi.UsageModelShare;

export interface UsageSummary {
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Null: no money for this viewer, no model had a price, or some model had none (the apps show tokens only). */
  costUsd: number | null;
  /** The amount is list price, not a charge (a plan paid for the tokens). */
  estimated: boolean;
  calls: number;
  models: UsageModelView[];
}

/** No calls: what the apps read as "nothing to show". */
export const EMPTY_USAGE: UsageSummary = {
  tokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: null,
  estimated: false,
  calls: 0,
  models: [],
};

const modelTotals = {
  model: usageRecords.model,
  provider: usageRecords.provider,
  billedTo: usageRecords.billedTo,
  calls: sql<number>`count(*)::int`,
  input: sql<string>`coalesce(sum(${usageRecords.inputTokens}), 0)`,
  output: sql<string>`coalesce(sum(${usageRecords.outputTokens}), 0)`,
  cacheRead: sql<string>`coalesce(sum(${usageRecords.cacheReadTokens}), 0)`,
  cacheWrite: sql<string>`coalesce(sum(${usageRecords.cacheWriteTokens}), 0)`,
  cost: sql<string>`coalesce(sum(${usageRecords.costNanoUsd}), 0)`,
};

interface ModelRow {
  model: string;
  provider: string;
  billedTo: string;
  calls: number;
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
  cost: string;
}

interface UsageRow {
  model: string;
  provider: string;
  plan: boolean;
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costNano: number;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

/** The list price of a model, US$ per million tokens, from the API catalog else the plan's table. */
function priceOf(model: string, plan: boolean): { input: number; output: number } | null {
  const id = listPriceModelOf(model);
  const listed = id ? MODEL_CATALOG[id]?.prices : undefined;
  if (listed) return { input: listed.input / 1000, output: listed.output / 1000 };
  if (!plan) return null;
  const planPrices = planModelPricesOf(model);
  return planPrices ? { input: planPrices.input / 1000, output: planPrices.output / 1000 } : null;
}

/** Merge the same model across channels. A plan estimate stays separate from a recorded charge. */
function summarize(rows: ModelRow[], money: boolean, keepEmptyCalls = false): UsageSummary {
  const summary: UsageSummary = { ...EMPTY_USAGE, models: [] };
  const byModel = new Map<string, UsageRow>();
  for (const row of rows) {
    const { provider, model } = row;
    const plan = row.billedTo === "plan";
    const key = `${provider}\0${model}\0${plan ? "1" : "0"}`;
    let total = byModel.get(key);
    if (!total) {
      total = { model, provider, plan, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costNano: 0 };
      byModel.set(key, total);
    }
    total.calls += num(row.calls);
    total.input += num(row.input);
    total.output += num(row.output);
    total.cacheRead += num(row.cacheRead);
    total.cacheWrite += num(row.cacheWrite);
    total.costNano += num(row.cost);
  }
  let unpriced = 0;
  let priced = 0;
  let costNano = 0;
  for (const row of byModel.values()) {
    const { input, output, cacheRead, cacheWrite } = row;
    const tokens = input + output + cacheRead + cacheWrite;
    const cost = row.plan ? apiNano(row.model, { input, output, cacheRead, cacheWrite }) : row.costNano;
    if (tokens > 0) {
      if (cost === null) unpriced += tokens;
      else {
        priced += tokens;
        costNano += cost;
      }
    }
    summary.tokens += tokens;
    summary.inputTokens += input;
    summary.outputTokens += output;
    summary.cacheReadTokens += cacheRead;
    summary.cacheWriteTokens += cacheWrite;
    summary.calls += row.calls;
    if (row.plan && cost !== null && tokens > 0) summary.estimated = true;
    summary.models.push({
      model: row.model,
      provider: row.provider,
      plan: row.plan,
      tokens,
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      costUsd: money && cost !== null && tokens > 0 ? nanoUsdToUsd(cost) : null,
      price: money ? priceOf(row.model, row.plan) : null,
    });
  }
  if (money && unpriced === 0 && priced > 0) summary.costUsd = nanoUsdToUsd(costNano);
  if (!keepEmptyCalls && summary.tokens === 0) return EMPTY_USAGE;
  summary.models.sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
  return summary;
}

function groupUsage<Row extends ModelRow, Key extends string | null>(
  rows: Row[],
  keyOf: (row: Row) => Key | undefined,
) {
  const groups = new Map<Key, ModelRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === undefined) continue;
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

/** The aggregate for these runs, as one map entry each; no money unless `money`. */
export async function usageForRuns(
  db: Database,
  orgId: string,
  runIds: readonly string[],
  money: boolean,
): Promise<Map<string, UsageSummary>> {
  const out = new Map<string, UsageSummary>();
  if (runIds.length === 0) return out;
  const rows = await db
    .select({
      runId: usageRecords.runId,
      ...modelTotals,
    })
    .from(usageRecords)
    .where(and(eq(usageRecords.orgId, orgId), agentModelUsage(), inArray(usageRecords.runId, [...runIds])))
    .groupBy(usageRecords.runId, usageRecords.model, usageRecords.provider, usageRecords.billedTo);
  for (const [runId, list] of groupUsage(rows, (row) => row.runId || undefined)) {
    out.set(runId, summarize(list, money, true));
  }
  return out;
}

/**
 * What the current session's model calls used: a thread's runs, or the channel's top-level ones, made since the last
 * "Nova sessão" boundary (all of them when the conversation never had one), with the stretches a reopened session
 * carries: going back to a tab shows what that tab used, not zero. A run belongs to the session it was created in, as
 * its context does, so a run held from the session before stays out of this one's total. The cost is
 * the recorded one, not a delta.
 */
export async function conversationUsage(
  db: Database,
  actorId: string,
  orgId: string,
  input: { channelId: string; threadId?: string | null },
): Promise<UsageSummary> {
  let channelId = input.channelId;
  let threadId = input.threadId ?? null;
  if (threadId) {
    const thread = await getThread(db, actorId, orgId, threadId);
    channelId = thread.channelId;
    threadId = thread.id;
  } else {
    await requireChannelAccess(db, actorId, orgId, channelId);
  }
  const money = await canViewCost(db, actorId, orgId);
  // The session open now (no window before the first boundary).
  const window = await sessionWindowAt(db, orgId, channelId, new Date()).catch(() => null);
  const rows = await db
    .select(modelTotals)
    .from(usageRecords)
    .innerJoin(agentRuns, eq(agentRuns.id, usageRecords.runId))
    .where(
      and(
        eq(usageRecords.orgId, orgId),
        agentModelUsage(),
        eq(agentRuns.channelId, channelId),
        threadId ? eq(agentRuns.threadRootId, threadId) : eq(agentRuns.threadRootId, agentRuns.triggerMessageId),
        window ? runInSessionSql(window) : undefined,
      ),
    )
    .groupBy(usageRecords.model, usageRecords.provider, usageRecords.billedTo);
  return summarize(rows, money);
}

/** The first instant of the local day, including skipped and repeated midnights. */
export function startOfToday(timeZone: string, now = new Date()): Date {
  const { year, month, day } = zonedParts(now, timeZone);
  const start = dayClock(year, month, day, timeZone)(0, 0);
  if (!start) throw new RangeError("No valid minute in the current local day");
  return start;
}

/** The workspace's day: its own time zone, else UTC. */
async function orgDayStart(db: Database, orgId: string, now: Date): Promise<Date> {
  const [row] = await db
    .select({ timezone: organizationSettings.timezone })
    .from(organizationSettings)
    .where(eq(organizationSettings.orgId, orgId));
  return startOfToday(row?.timezone || "UTC", now);
}

function channelUsageRows(db: Database, orgId: string, from: Date, channelIds: string[]) {
  return db
    .select({
      channelId: agentRuns.channelId,
      ...modelTotals,
    })
    .from(usageRecords)
    .innerJoin(agentRuns, eq(agentRuns.id, usageRecords.runId))
    .where(
      and(
        eq(usageRecords.orgId, orgId),
        agentModelUsage(),
        gte(usageRecords.createdAt, from),
        inArray(agentRuns.channelId, channelIds),
      ),
    )
    .groupBy(agentRuns.channelId, usageRecords.model, usageRecords.provider, usageRecords.billedTo);
}

/**
 * Lightweight visible-channel projection (`{ id, categoryId }`) matching `listChannels` visibility rules without
 * message lateral joins, unread counts or channel permission overrides. Also resolves `view_usage` from the already-
 * loaded membership so callers skip a second `getMembership` lookup.
 */
async function visibleUsageChannels(
  db: Database,
  actorId: string,
  orgId: string,
): Promise<{ channels: { id: string; categoryId: string | null }[]; money: boolean }> {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const isAdmin = can(membership, "administrator");
  const audienceMatchSql =
    membership.roleIds.length > 0
      ? sql`(c.visibility = 'private' and cardinality(c.audience_role_ids) > 0 and c.audience_role_ids && array[${sql.join(
          membership.roleIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}]::uuid[])`
      : sql`false`;
  const rows = rowsOf<{ id: string; category_id: string | null }>(
    await db.execute(sql`select c.id, c.category_id
      from ${channels} c
      left join ${channelMembers} cm on cm.org_id = c.org_id and cm.channel_id = c.id and cm.user_id = ${actorId}
      where c.org_id = ${orgId}::uuid and c.archived_at is null and c.kind = 'channel'
        and (c.visibility = 'public' or cm.id is not null or ${audienceMatchSql} or ${isAdmin})`),
  );
  return {
    channels: rows.map((r) => ({ id: r.id, categoryId: r.category_id })),
    money: can(membership, "view_usage"),
  };
}

/**
 * Each sidebar section's use today: the channels the reader sees, grouped by category (`null` for the channels with
 * none). A DM never sits in a section. The totals only include channels the reader may read, so a private channel's
 * use never leaks into a section's number.
 */
export async function sectionsUsage(
  db: Database,
  actorId: string,
  orgId: string,
  now = new Date(),
): Promise<{ from: string; sections: { categoryId: string | null; usage: UsageSummary }[] }> {
  const [{ channels: visible, money }, from] = await Promise.all([
    visibleUsageChannels(db, actorId, orgId),
    orgDayStart(db, orgId, now),
  ]);
  const byId = new Map(visible.map((c) => [c.id, c.categoryId ?? null]));
  if (byId.size === 0) return { from: from.toISOString(), sections: [] };
  const rows = await channelUsageRows(db, orgId, from, [...byId.keys()]);
  const grouped = groupUsage(rows, (row) => byId.get(row.channelId));
  const sections = [...grouped].map(([categoryId, list]) => ({ categoryId, usage: summarize(list, money) }));
  return { from: from.toISOString(), sections };
}

/**
 * The lab sidebar's sections, each a list of its conversations' channels: the use of today across the channels the
 * reader may read. The client says which conversations are in each section (a folder, a sector); the server filters
 * those to what the reader reads, so a private channel never counts for a section its reader can't see.
 */
export async function sidebarUsage(
  db: Database,
  actorId: string,
  orgId: string,
  sections: { key: string; channelIds: string[] }[],
  now = new Date(),
): Promise<{ from: string; sections: { key: string; usage: UsageSummary }[] }> {
  const [{ channels: visibleRows, money }, from] = await Promise.all([
    visibleUsageChannels(db, actorId, orgId),
    orgDayStart(db, orgId, now),
  ]);
  const visible = new Set(visibleRows.map((c) => c.id));
  const requested = new Map<string, string[]>();
  const all = new Set<string>();
  for (const section of sections) {
    const ids = [...new Set(section.channelIds)].filter((id) => visible.has(id));
    requested.set(section.key, ids);
    for (const id of ids) all.add(id);
  }
  if (all.size === 0) {
    return {
      from: from.toISOString(),
      sections: [...requested].map(([key]) => ({ key, usage: EMPTY_USAGE })),
    };
  }
  const rows = await channelUsageRows(db, orgId, from, [...all]);
  const byChannel = groupUsage(rows, (row) => row.channelId);
  return {
    from: from.toISOString(),
    sections: [...requested].map(([key, ids]) => {
      const list = ids.flatMap((id) => byChannel.get(id) ?? []);
      return { key, usage: summarize(list, money) };
    }),
  };
}

/** One bot in a conversation, with what it used over the last seven days (all its conversations). */
export interface BotUsageView {
  agentId: string;
  name: string;
  usage: UsageSummary;
}

/**
 * Each agent in this conversation and what it used over the last seven days, across all its conversations: the
 * accumulated amount that belongs to the bot, not to one channel. Money follows the same rule as everything else
 * (`view_usage`), and a plan's amount is a list-price estimate. No call: the app draws nothing for that bot.
 */
export async function botsUsage(
  db: Database,
  actorId: string,
  orgId: string,
  channelId: string,
  now = new Date(),
): Promise<{ from: string; bots: BotUsageView[] }> {
  await requireChannelAccess(db, actorId, orgId, channelId);
  const from = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const money = await canViewCost(db, actorId, orgId);
  const members = await db
    .select({ id: agents.id, name: agents.name })
    .from(channelMembers)
    .innerJoin(agents, eq(agents.id, channelMembers.agentId))
    .where(and(eq(channelMembers.orgId, orgId), eq(channelMembers.channelId, channelId)));
  if (members.length === 0) return { from: from.toISOString(), bots: [] };
  const names = new Map(members.map((member) => [member.id, member.name]));
  const rows = await db
    .select({
      agentId: usageRecords.agentId,
      ...modelTotals,
    })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.orgId, orgId),
        agentModelUsage(),
        inArray(usageRecords.agentId, [...names.keys()]),
        gte(usageRecords.createdAt, from),
      ),
    )
    .groupBy(usageRecords.agentId, usageRecords.model, usageRecords.provider, usageRecords.billedTo);
  const grouped = groupUsage(rows, (row) => row.agentId || undefined);
  const bots = [...grouped].map(([agentId, list]) => ({
    agentId,
    name: names.get(agentId) ?? "",
    usage: summarize(list, money),
  }));
  bots.sort((a, b) => b.usage.tokens - a.usage.tokens || a.name.localeCompare(b.name));
  return { from: from.toISOString(), bots };
}
