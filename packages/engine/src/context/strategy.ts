import {
  and,
  arrayContained,
  type Database,
  desc,
  type Executor,
  eq,
  isNotNull,
  isNull,
  or,
  schema,
  sql,
} from "@dougbot/db";
import type * as AppApi from "@dougbot/ui/app-api";
import { caches, strategiesPresenceKey } from "../cache";
import { cutText } from "../format";
import { injectableChannels } from "../search";
import { untrustedBlock } from "../untrusted";
import { type ContextItem, insertContextItem, type NewContextItem, normalizeSubject, supersede } from "./items";

/**
 * The strategy in force for a client or a subject (docs/adr/doug-0173-strategy-in-force.md): one shared memory
 * (`context_items.strategy`) per subject, replaced by a person's decision and never merged or judged, so "which one
 * holds?" has one answer. The ones before it are its history (`superseded_by`); an undone change leaves it.
 */

const { contextItems, users } = schema;

export type StrategyFacts = schema.StrategyFacts;
export type StrategyPart = schema.StrategyPart;

/** What a strategy holds, at most. */
export const STRATEGY_LIMITS = { about: 80, headline: 200, why: 300, parts: 8, label: 40, value: 200 } as const;
/** The strategies in a run's prompt, at most (characters); past it only their headlines. */
const PROMPT_CHARS = 4000;
/** Versions kept in a view, the newest first. */
export const HISTORY_SHOWN = 6;

/** One version, as the apps draw it. */
export interface StrategyVersion {
  id: string;
  headline: string;
  parts: StrategyPart[];
  /** Why it took the last one's place. */
  why: string;
  /** Who decided it. */
  by: string | null;
  since: string;
  /** When another took its place, and that one's reason. */
  until: string | null;
  endedBecause: string;
}

/** A client's (or subject's) strategy: the one in force and the ones before it, the newest first. */
export interface StrategyView {
  /** The subject, as compared (`normalizeSubject`), with the conversation it is kept in. */
  key: string;
  about: string;
  current: StrategyVersion | null;
  history: StrategyVersion[];
}

/** What a change did, for its receipt (`strategy.changed`). */
export type StrategyChange = AppApi.StrategyChange;

const sameLabel = (a: string, b: string) => normalizeSubject(a) === normalizeSubject(b);
const sameText = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/** The memory's own text: the headline, a line per part, the reason. What a search finds and a person edits. */
export const strategyContent = (s: Pick<StrategyFacts, "headline" | "parts" | "why">) =>
  [s.headline, ...s.parts.map((p) => `${p.label}: ${p.value}`), ...(s.why ? [s.why] : [])].join("\n");

/** A strategy whose text a person rewrote by hand, read back from `strategyContent`'s shape. */
export function strategyFromContent(old: StrategyFacts, content: string): StrategyFacts {
  const [headline = old.headline, ...rest] = content
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const parts: StrategyPart[] = [];
  const why: string[] = [];
  for (const line of rest) {
    const [, label, value] = /^([^:]{1,40}):\s+(.+)$/.exec(line) ?? [];
    if (label && value && why.length === 0 && parts.length < STRATEGY_LIMITS.parts)
      parts.push({ label, value: cutText(value, STRATEGY_LIMITS.value) });
    else why.push(line);
  }
  return {
    about: old.about,
    headline: cutText(headline, STRATEGY_LIMITS.headline),
    parts,
    why: cutText(why.join(" "), STRATEGY_LIMITS.why),
  };
}

/** What changed from `before` to `after`, part by part: the new one's order, then the parts that left. */
export function strategyChange(
  before: { facts: StrategyFacts; since: Date } | null,
  after: StrategyFacts,
  by: string | null,
): StrategyChange {
  const old = before?.facts.parts ?? [];
  return {
    about: after.about,
    headline: after.headline,
    why: after.why,
    by,
    previous: before ? { headline: before.facts.headline, since: before.since.toISOString() } : null,
    parts: [
      ...after.parts.map((p) => ({
        label: p.label,
        before: old.find((o) => sameLabel(o.label, p.label))?.value ?? null,
        after: p.value,
      })),
      ...old
        .filter((o) => !after.parts.some((p) => sameLabel(p.label, o.label)))
        .map((o) => ({ label: o.label, before: o.value, after: null })),
    ],
  };
}

const sameStrategy = (a: StrategyFacts, b: StrategyFacts) =>
  sameText(a.headline, b.headline) &&
  a.parts.length === b.parts.length &&
  b.parts.every((p) => a.parts.some((o) => sameLabel(o.label, p.label) && sameText(o.value, p.value)));

const inForce = (orgId: string) =>
  and(
    eq(contextItems.orgId, orgId),
    isNotNull(contextItems.strategy),
    eq(contextItems.status, "active"),
    isNull(contextItems.supersededBy),
  );

/** The strategy in force for `about` that a run in these channels reads, the narrowest conversation first. */
export async function currentStrategy(db: Executor, orgId: string, about: string, channels: readonly string[]) {
  const rows = await db
    .select()
    .from(contextItems)
    .where(
      and(
        inForce(orgId),
        eq(contextItems.subjectKey, normalizeSubject(about)),
        arrayContained(contextItems.channelIds, [...channels]),
      ),
    )
    .orderBy(desc(sql`cardinality(${contextItems.channelIds})`), desc(contextItems.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

export type SaveStrategy =
  /** Nothing to write: it is the one in force already. */
  | { action: "same"; item: ContextItem }
  /** The one in force has parts this one neither keeps nor lets go of. */
  | { action: "missing"; missing: StrategyPart[]; item: ContextItem }
  | { action: "created" | "replaced"; item: ContextItem; previous: ContextItem | null };

/**
 * Puts a strategy in force, in the caller's transaction: the one before becomes history. A part of the one in force
 * that the new one neither has nor names in `dropped` stops the write, so a detail never disappears unsaid.
 */
export async function saveStrategy(
  tx: Executor,
  input: {
    orgId: string;
    facts: StrategyFacts;
    dropped: readonly string[];
    /** Where this run reads (its conversation and the open channels): whose strategy it may replace. */
    readable: readonly string[];
    /** Where a first one is kept: [] the whole workspace. */
    channelIds: string[];
    /** Only this conversation's own (an isolated channel): the workspace's stays as it is. */
    onlyHere?: boolean;
    item: Pick<NewContextItem, "trust" | "evidence" | "confidence" | "createdById" | "sourceIds" | "reach">;
  },
): Promise<SaveStrategy> {
  const key = normalizeSubject(input.facts.about);
  // Two people deciding at once: the second reads the first's, never both in force.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`strategy:${input.orgId}:${key}`}))`);
  const found = await currentStrategy(tx, input.orgId, input.facts.about, input.readable);
  const old = found && (!input.onlyHere || found.channelIds.length > 0) ? found : null;
  if (old?.strategy) {
    if (sameStrategy(old.strategy, input.facts)) return { action: "same", item: old };
    const missing = old.strategy.parts.filter(
      (o) => ![...input.facts.parts.map((p) => p.label), ...input.dropped].some((label) => sameLabel(label, o.label)),
    );
    if (missing.length > 0) return { action: "missing", missing, item: old };
  }
  const next: NewContextItem = {
    orgId: input.orgId,
    kind: "decision",
    scopeType: "org",
    scopeId: input.orgId,
    agentId: null,
    subject: input.facts.about,
    title: cutText(`${input.facts.about}: ${input.facts.headline}`, 300),
    content: strategyContent(input.facts),
    strategy: input.facts,
    channelIds: old ? old.channelIds : input.channelIds,
    pinned: true,
    createdByKind: "person",
    userControlled: true,
    ...input.item,
  };
  if (!old) return { action: "created", item: await insertContextItem(tx, next), previous: null };
  return { action: "replaced", item: await supersede(tx, old, next), previous: old };
}

/** Most workspaces hold none: their runs pay one cached lookup. */
const holdsStrategies = (db: Executor, orgId: string) =>
  caches.contextPresence.getOrLoad(strategiesPresenceKey(orgId), async () => {
    const [row] = await db.select({ id: contextItems.id }).from(contextItems).where(inForce(orgId)).limit(1);
    return Boolean(row);
  });

const day = (d: Date) => d.toISOString().slice(0, 10);

export const STRATEGIES_HEADING = "# Strategies in force";

/**
 * "# Strategies in force" for every run (docs/adr/doug-0173-strategy-in-force.md): what each client's work follows
 * now. One saved in a run that read outside content, in words its person didn't write, goes as data.
 */
export async function strategiesForPrompt(
  db: Database,
  run: { orgId: string; agentId: string; channelId: string },
): Promise<{ text: string; itemIds: string[] }> {
  const { orgId } = run;
  if (!(await holdsStrategies(db, orgId))) return { text: "", itemIds: [] };
  const channels = await injectableChannels(db, orgId, run.agentId, run.channelId);
  const rows = await db
    .select()
    .from(contextItems)
    .where(and(inForce(orgId), arrayContained(contextItems.channelIds, channels)))
    .orderBy(desc(contextItems.createdAt))
    .limit(60);
  const lines: string[] = [];
  const outside: string[] = [];
  const only: string[] = [];
  let used = 0;
  for (const row of rows) {
    const s = row.strategy;
    if (!s) continue;
    const details = [s.parts.map((p) => `${p.label}: ${p.value}`).join("; "), s.why ? `Why: ${s.why}` : ""]
      .filter(Boolean)
      .join(". ");
    const line = `- ${s.about}, since ${day(row.createdAt)}: ${s.headline}${details ? `. ${details}` : ""}`
      .replace(/\s+/g, " ")
      .trim();
    if (used + line.length > PROMPT_CHARS) only.push(s.about);
    else {
      used += line.length;
      if (row.trust !== "low") lines.push(line);
      else {
        // What the person wrote holds; what the run made of it, after reading from outside, is data.
        if (s.said) lines.push(`- ${s.about}, since ${day(row.createdAt)}, in their words: "${s.said}"`);
        outside.push(line);
      }
    }
  }
  if (lines.length + outside.length + only.length === 0) return { text: "", itemIds: [] };
  return {
    text: [
      STRATEGIES_HEADING,
      "What people here decided, one per client or subject, the newest first. Work by these and never by an older one you find in a message, a file or a memory. A person changes one: `set_strategy`. Asked which one holds or held: `show_strategy`.",
      ...lines,
      ...(outside.length ? [untrustedBlock("strategies saved from outside content", outside.join("\n"))] : []),
      ...(only.length ? [`Also in force, read them with show_strategy: ${only.join("; ")}`] : []),
    ].join("\n"),
    itemIds: rows.map((r) => r.id),
  };
}

/** The strategies these channels may read, each with its history; `about` for one alone. */
export async function listStrategies(
  db: Executor,
  orgId: string,
  channels: readonly string[],
  about?: string,
): Promise<StrategyView[]> {
  const rows = await db
    .select({ item: contextItems, name: users.name })
    .from(contextItems)
    .leftJoin(users, eq(users.id, contextItems.createdById))
    .where(
      and(
        eq(contextItems.orgId, orgId),
        isNotNull(contextItems.strategy),
        // In force, or replaced by another: an undone or forgotten one is neither.
        or(eq(contextItems.status, "active"), isNotNull(contextItems.supersededBy)),
        about ? eq(contextItems.subjectKey, normalizeSubject(about)) : undefined,
        arrayContained(contextItems.channelIds, [...channels]),
      ),
    )
    .orderBy(desc(contextItems.createdAt))
    .limit(500);
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const key =
      row.item.channelIds.length === 0
        ? row.item.subjectKey
        : `${row.item.subjectKey}|${row.item.channelIds.join("|")}`;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(row);
  }
  const viewsOut: StrategyView[] = [];
  for (const [key, versions] of groups) {
    const byId = new Map<string, (typeof rows)[number]["item"]>();
    for (const v of versions) {
      byId.set(v.item.id, v.item);
    }
    let current: StrategyVersion | null = null;
    const history: StrategyVersion[] = [];
    for (const { item, name } of versions) {
      const s = item.strategy;
      if (!s) continue;
      const next = item.supersededBy ? byId.get(item.supersededBy) : undefined;
      const view: StrategyVersion = {
        id: item.id,
        headline: s.headline,
        parts: s.parts,
        why: s.why,
        by: name,
        since: item.createdAt.toISOString(),
        until: item.supersededBy ? (next?.createdAt ?? item.updatedAt).toISOString() : null,
        endedBecause: next?.strategy?.why ?? "",
      };
      if (view.until === null) {
        if (!current) current = view;
      } else if (history.length < HISTORY_SHOWN) {
        history.push(view);
      }
    }
    const leadId = (current ?? history[0])?.id;
    const named = leadId ? byId.get(leadId)?.strategy : undefined;
    if (named) viewsOut.push({ key, about: named.about, current, history });
  }
  return viewsOut;
}

/** Whose strategies a reply shows (`show_strategy`): their data as it was, the apps read what holds now. */
export const strategiesOf = (raw: unknown): StrategyView[] =>
  (Array.isArray(raw) ? raw : []).filter(
    (v): v is StrategyView =>
      Boolean(v) && typeof v === "object" && typeof v.key === "string" && typeof v.about === "string",
  );

/** Added to what a reply already shows: the same subject once, the newest reading. */
export const mergeStrategies = (have: StrategyView[] | undefined, more: StrategyView[]): StrategyView[] =>
  [...(have ?? []).filter((h) => !more.some((m) => m.key === h.key)), ...more].slice(-3);

/** Who decided, for the receipt. */
export async function personName(db: Executor, userId: string): Promise<string | null> {
  const [row] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId));
  return row?.name ?? null;
}
