import { dateFormat } from "@dougbot/i18n/format";
import { groupBy } from "@dougbot/ui/groups";
import type { TFunction } from "i18next";
import type { Agent, Channel, DirectMessage, Member, SearchFilterInput, SearchHas, SearchSort } from "../api/types";
import { rowLookup } from "./row-lookup";
import { SEARCH_SORTS } from "./search-sorts";

export type { SearchHas, SearchSort };
export { SEARCH_SORTS };

import { norm } from "./search-fold";

/**
 * Search filters (ADR 0123): what the search box understands besides words (`from:@ana in:#geral has:file
 * before:2026-10-01`), the chips they become, and what the search API is asked. English operator words work in
 * every language; the person's language adds its own (`de:`, `em:`…).
 */

export type SearchOp = "from" | "mentions" | "in" | "has" | "before" | "after" | "during" | "pinned" | "author";
export const SEARCH_OPS: readonly SearchOp[] = [
  "from",
  "in",
  "has",
  "mentions",
  "before",
  "after",
  "during",
  "author",
  "pinned",
];
export const SEARCH_HAS: readonly SearchHas[] = ["link", "file", "image", "card"];
export type AuthorType = "person" | "agent";

/** Someone a filter can name: a person (user id) or an agent. */
export interface SearchActor {
  type: AuthorType;
  id: string;
  name: string;
  handle?: string | null;
}
/** A channel or a DM (`name` = the other person's name). */
export interface SearchPlace {
  id: string;
  name: string;
  dm?: boolean;
  /** How people read it: a group's shown name ("Café Aurora") where it has one; `name` stays what a query types. */
  label?: string;
}
export interface SearchDirectory {
  actors: readonly SearchActor[];
  places: readonly SearchPlace[];
}

export type SearchChip =
  | { op: "from" | "mentions"; actor: SearchActor }
  | { op: "in"; place: SearchPlace }
  | { op: "has"; value: SearchHas }
  /** `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. */
  | { op: "before" | "after" | "during"; value: string }
  | { op: "pinned" }
  | { op: "author"; value: AuthorType };

/** The words of one language: each operator, each `has:` and `author:` value. */
export interface SearchWords {
  ops: Record<SearchOp, string>;
  has: Record<SearchHas, string>;
  author: Record<AuthorType, string>;
}

export const ENGLISH_SEARCH_WORDS: SearchWords = {
  ops: {
    from: "from",
    mentions: "mentions",
    in: "in",
    has: "has",
    before: "before",
    after: "after",
    during: "during",
    pinned: "pinned",
    author: "author",
  },
  has: { link: "link", file: "file", image: "image", card: "card" },
  author: { person: "person", agent: "agent" },
};

const PERIOD = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;

/** The local-time span of `2026`, `2026-10` or `2026-10-05`: [start, end). Null for anything else. */
export function periodOf(value: string): { start: Date; end: Date } | null {
  const m = PERIOD.exec(value.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = m[2] ? Number(m[2]) - 1 : null;
  const d = m[3] ? Number(m[3]) : null;
  if (mo !== null && (mo < 0 || mo > 11)) return null;
  // The multi-argument Date constructor maps 0000..0099 into the 1900s.
  const midnight = (year: number, month: number, day: number) => {
    const date = new Date(0);
    date.setFullYear(year, month, day);
    date.setHours(0, 0, 0, 0);
    return date;
  };
  const start = midnight(y, mo ?? 0, d ?? 1);
  if (d !== null && start.getDate() !== d) return null;
  const end = d !== null ? midnight(y, mo ?? 0, d + 1) : mo !== null ? midnight(y, mo + 1, 1) : midnight(y + 1, 0, 1);
  return { start, end };
}

/** The word typed for `value` in `table` (English or the person's language), or null. */
function lookup<K extends string>(value: string, tables: Record<K, string>[]): K | null {
  const v = norm(value);
  for (const table of tables) {
    for (const [key, word] of Object.entries(table) as [K, string][]) if (norm(word) === v) return key;
  }
  return null;
}

// Directory arrays are immutable snapshots. A single lookup still scans only as far as the first match.
const handleOf = rowLookup<SearchActor>((a) => (a.handle ? norm(a.handle) : undefined), "first", { onReuse: true });
const actorNamed = rowLookup<SearchActor>((a) => norm(a.name), "first", { onReuse: true });
const placeNamed = rowLookup<SearchPlace>((p) => norm(p.name), "first", { onReuse: true });

export function searchActors(members: readonly Member[] = [], agents: readonly Agent[] = []): SearchActor[] {
  return [
    ...members.map((m) => ({ type: "person" as const, id: m.userId, name: m.name, handle: m.handle })),
    ...agents.map((a) => ({ type: "agent" as const, id: a.id, name: a.name, handle: a.handle })),
  ];
}
export function searchPlaces(
  channels: readonly Channel[] = [],
  dms: readonly DirectMessage[] = [],
  labels = false,
): SearchPlace[] {
  return [
    ...channels
      .filter((c) => c.isMember)
      .map((c) => ({
        id: c.id,
        name: c.name,
        ...(labels && c.displayName?.trim() ? { label: c.displayName.trim() } : {}),
      })),
    ...dms.map((d) => ({ id: d.channelId, name: d.with.name, dm: true })),
  ];
}

/** Splits on spaces, keeping `"two words"` (also after `op:`) together. */
function tokens(input: string): string[] {
  return input.match(/(?:[^\s"]+[:\uFF1A])?"[^"]*"?|\S+/g) ?? [];
}
const unquote = (s: string) => s.replace(/^"|"$/g, "");

/** The chip `op:value` makes, or null when the value names nothing known. */
function chipFor(op: SearchOp, raw: string, dir: SearchDirectory, words: SearchWords[]): SearchChip | null {
  const value = unquote(raw).trim();
  switch (op) {
    case "from":
    case "mentions": {
      const v = norm(value.replace(/^@/, ""));
      const actor = handleOf(dir.actors, v) ?? actorNamed(dir.actors, v);
      return actor ? { op, actor } : null;
    }
    case "in": {
      const place = placeNamed(dir.places, norm(value.replace(/^[#@]/, "")));
      return place ? { op, place } : null;
    }
    case "has": {
      const has = lookup(
        value,
        words.map((w) => w.has),
      );
      return has ? { op, value: has } : null;
    }
    case "author": {
      const author = lookup(
        value,
        words.map((w) => w.author),
      );
      return author ? { op, value: author } : null;
    }
    case "before":
    case "after":
    case "during":
      return periodOf(value) ? { op, value } : null;
    case "pinned":
      return { op };
  }
}

/** The operator `word` names, in English or the person's language. */
const opOf = (word: string, words: SearchWords[]) =>
  lookup(
    word,
    words.map((w) => w.ops),
  );

/**
 * What a typed search holds: the chips its operators make and the words left. An operator whose value names
 * nothing known (`from:nobody`) stays in the words, as typed. `pinned:` takes any value (`pinned:true`).
 */
export function parseSearch(
  input: string,
  dir: SearchDirectory,
  local?: SearchWords,
): { chips: SearchChip[]; text: string } {
  const words = local ? [ENGLISH_SEARCH_WORDS, local] : [ENGLISH_SEARCH_WORDS];
  const chips: SearchChip[] = [];
  const text: string[] = [];
  for (const token of tokens(input)) {
    // A full-width colon separates the operator too. Keep punctuation in names verbatim.
    const at = token.search(/[:\uFF1A]/);
    const op = at > 0 ? opOf(token.slice(0, at), words) : null;
    const chip = op ? chipFor(op, token.slice(at + 1), dir, words) : null;
    if (chip) chips.push(chip);
    else text.push(token);
  }
  return { chips: dedupe(chips), text: text.join(" ") };
}

/**
 * What the box holds after `value` is typed: a space after a complete operator makes it a chip, unless one of them
 * isn't offered here (`ops`), then it all stays as typed.
 */
export function typeSearch(
  value: string,
  chips: readonly SearchChip[],
  dir: SearchDirectory,
  words: SearchWords,
  ops: readonly SearchOp[] = SEARCH_OPS,
): { chips: SearchChip[]; q: string } {
  if (!/\s$/.test(value)) return { chips: [...chips], q: value };
  const parsed = parseSearch(value, dir, words);
  if (parsed.chips.length === 0 || parsed.chips.some((c) => !ops.includes(c.op)))
    return { chips: [...chips], q: value };
  return { chips: dedupe([...chips, ...parsed.chips]), q: parsed.text ? `${parsed.text} ` : "" };
}

/** What makes two chips the same filter. */
export const searchChipKey = (c: SearchChip) => {
  switch (c.op) {
    case "from":
    case "mentions":
      return `${c.op}:${c.actor.type}:${c.actor.id}`;
    case "in":
      return `in:${c.place.id}`;
    case "pinned":
      return "pinned";
    default:
      // One date per operator, one author type: the last typed wins.
      return c.op === "has" ? `has:${c.value}` : c.op;
  }
};

/** Who and where: a DM's search offers neither, the DM is both. */
const WHO_OR_WHERE = new Set<SearchOp>(["from", "mentions", "in", "author"]);
export const DM_SEARCH_OPS: readonly SearchOp[] = SEARCH_OPS.filter((op) => !WHO_OR_WHERE.has(op));

/** Whether a chip may stand in a search held to one DM: its own `in:` chip, and no other who or where. */
export const chipFitsDm = (c: SearchChip, placeId: string) =>
  c.op === "in" ? c.place.id === placeId : !WHO_OR_WHERE.has(c.op);

/** A search held to one DM: its `in:` chip first, then the chips that fit it. */
export const inDmOnly = (chips: readonly SearchChip[], place: SearchPlace): SearchChip[] => [
  { op: "in", place },
  ...chips.filter((c) => c.op !== "in" && chipFitsDm(c, place.id)),
];

/** Each chip once; for a date operator and `author:` the last one wins. */
export function dedupe(chips: SearchChip[]): SearchChip[] {
  const byKey = new Map<string, SearchChip>();
  for (const c of chips) {
    const key = searchChipKey(c);
    byKey.delete(key);
    byKey.set(key, c);
  }
  return [...byKey.values()];
}

const quoted = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, "")}"` : s);

/** A search written back as text with English operators (a recent search, re-read by `parseSearch`). */
export function formatSearch(chips: readonly SearchChip[], text: string): string {
  const parts = chips.map((c) => {
    switch (c.op) {
      case "from":
      case "mentions":
        return `${c.op}:${c.actor.handle ? `@${c.actor.handle}` : quoted(c.actor.name)}`;
      case "in":
        return `in:${quoted(c.place.name)}`;
      case "pinned":
        return "pinned:true";
      default:
        return `${c.op}:${c.value}`;
    }
  });
  return [...parts, text.trim()].filter(Boolean).join(" ");
}

/** The sort shown when the person picked none: by relevance with words, newest first without. */
export const searchSortFor = (sort: SearchSort | null, text: string): SearchSort =>
  sort ?? (text.trim() ? "relevance" : "newest");

/** What the search API is asked for these chips (ADR 0123). */
export function searchFilterInput(chips: readonly SearchChip[], sort?: SearchSort): SearchFilterInput {
  const out: SearchFilterInput = {};
  const push = (key: "in" | "fromUsers" | "fromAgents" | "mentionsUsers" | "mentionsAgents", id: string) => {
    out[key] ??= [];
    out[key].push(id);
  };
  for (const c of chips) {
    switch (c.op) {
      case "from":
        push(c.actor.type === "agent" ? "fromAgents" : "fromUsers", c.actor.id);
        break;
      case "mentions":
        push(c.actor.type === "agent" ? "mentionsAgents" : "mentionsUsers", c.actor.id);
        break;
      case "in":
        push("in", c.place.id);
        break;
      case "has":
        out.has ??= [];
        out.has.push(c.value);
        break;
      case "author":
        out.author = c.value;
        break;
      case "pinned":
        out.pinned = true;
        break;
      case "before": {
        const p = periodOf(c.value);
        if (p) out.before = p.start.toISOString();
        break;
      }
      case "after": {
        const p = periodOf(c.value);
        if (p) out.after = p.end.toISOString();
        break;
      }
      case "during": {
        const p = periodOf(c.value);
        if (p) {
          out.after = p.start.toISOString();
          out.before = p.end.toISOString();
        }
        break;
      }
    }
  }
  if (sort) out.sort = sort;
  return out;
}

/**
 * The operator being typed at the end of the box (`from:an`, `in:`), for its picker; null when the last word isn't
 * one. `value` is what follows the colon so far.
 */
export function typingOperator(
  input: string,
  local?: SearchWords,
): { op: SearchOp; value: string; start: number } | null {
  const m = /(?:^|\s)([^\s:\uFF1A"]+)[:\uFF1A]("?[^\s"]*)$/.exec(input);
  if (!m?.[1]) return null;
  const op = opOf(m[1], local ? [ENGLISH_SEARCH_WORDS, local] : [ENGLISH_SEARCH_WORDS]);
  if (!op) return null;
  return { op, value: unquote(m[2] ?? ""), start: input.length - m[1].length - 1 - (m[2] ?? "").length };
}

/** Bound work by the prefix needed to fill a picker. Preserve slice semantics for unusual limits. */
export function firstMatches<T>(list: readonly T[], max: number, matches: (item: T) => boolean) {
  if (!Number.isInteger(max) || max < 0) return list.filter(matches).slice(0, max);
  const out: T[] = [];
  if (max)
    for (const item of list) {
      if (matches(item)) out.push(item);
      if (out.length === max) break;
    }
  return out;
}

/**
 * For one mounted picker over immutable snapshots. A longer folded prefix can only
 * remove matches. Only reuse a complete result, never a page that hit the limit.
 */
export function narrowingPicker<T>(matches: (row: T, folded: string) => boolean) {
  let last: { list: readonly T[]; prefix: string; rows: T[] } | undefined;
  return (list: readonly T[], q: string, max = 8) => {
    if (!q) {
      last = undefined;
      return list.slice(0, max);
    }
    const test = (row: T) => matches(row, q);
    if (last?.list === list && q.startsWith(last.prefix)) return firstMatches(last.rows, max, test);
    const rows = firstMatches(list, max, test);
    // Keep at most one short query and a private copy (callers may sort the results).
    last =
      Number.isInteger(max) && rows.length < max && rows.length <= 32 && q.length <= 128
        ? { list, prefix: q, rows: rows.slice() }
        : undefined;
    return rows;
  };
}

/** People and agents (handle or name) or places whose name starts a word with the query. */
export function createSuggestions() {
  const people = narrowingPicker<SearchActor>(
    (a, q) => (!!a.handle && norm(a.handle).startsWith(q)) || a.name.split(/\s+/).some((w) => norm(w).startsWith(q)),
  );
  const rooms = narrowingPicker<SearchPlace>((p, q) => p.name.split(/[\s-]+/).some((w) => norm(w).startsWith(q)));
  return {
    suggestActors: (value: string, actors: readonly SearchActor[], max = 8) =>
      people(actors, norm(value.replace(/^@/, "")), max),
    suggestPlaces: (value: string, places: readonly SearchPlace[], max = 8) =>
      rooms(places, norm(value.replace(/^[#@]/, "")), max),
  };
}

export function suggestActors(value: string, actors: readonly SearchActor[], max = 8) {
  return createSuggestions().suggestActors(value, actors, max);
}
export function suggestPlaces(value: string, places: readonly SearchPlace[], max = 8) {
  return createSuggestions().suggestPlaces(value, places, max);
}

/** Recent searches: the newest first, each once, at most `max`. */
export function rememberSearch(recent: readonly string[], search: string, max = 8): string[] {
  const s = search.trim();
  if (!s) return [...recent];
  return [s, ...recent.filter((r) => r !== s)].slice(0, max);
}

/** Whether there is anything to search: words or a chip. */
export const hasSearch = (chips: readonly SearchChip[], text: string) => chips.length > 0 || text.trim().length > 0;

/** Message hits grouped by their channel, groups in the order their first hit came. */
export function groupByChannel<H extends { channelIds: string[] }>(hits: readonly H[]): [string, H[]][] {
  return [...groupBy(hits, (h) => h.channelIds[0] ?? "")];
}

/** A thread root belongs to the timeline. Only a reply opens in a thread. */
export const replyThread = (hit: { messageId?: string | null; threadId?: string | null }) =>
  hit.threadId && hit.threadId !== hit.messageId ? hit.threadId : null;

/** Message hits by where they were said: a thread's replies under the thread, the rest under their channel. */
export function groupHitsByPlace<
  H extends { channelIds: string[]; messageId?: string | null; threadId?: string | null; threadTitle?: string | null },
>(hits: readonly H[]): { key: string; channelId: string; thread: { id: string; title: string } | null; hits: H[] }[] {
  const groups = new Map<
    string,
    { key: string; channelId: string; thread: { id: string; title: string } | null; hits: H[] }
  >();
  for (const h of hits) {
    const channelId = h.channelIds[0] ?? "";
    const threadId = replyThread(h);
    const key = threadId ? `thread:${threadId}` : channelId;
    const group = groups.get(key) ?? {
      key,
      channelId,
      thread: threadId ? { id: threadId, title: h.threadTitle ?? "" } : null,
      hits: [],
    };
    group.hits.push(h);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** The words of a search, unquoted, for `markTerms`. */
export const searchTerms = (text: string) =>
  text
    .split(/\s+/)
    .map((w) => w.replace(/"/g, ""))
    .filter(Boolean);

// A fixed alphabet bounds retained strings even on long texts with no repeated characters.
const foldedLatin: string[] = [];

/**
 * `text` cut where it holds one of `terms` (any case, any accents), the found parts `mark`ed: "o Convite" with
 * ["convite"] → [{ text: "o " }, { text: "Convite", mark: true }].
 */
export function markTerms(text: string, terms: readonly string[]): { text: string; mark?: boolean }[] {
  const words = terms.map(norm).filter(Boolean);
  if (!words.length) return [{ text }];
  // Latin-1 and these Han characters fold to one unit each. Other scripts may change width.
  let folded: string;
  const from: number[] = [];
  if (/^[\t\n\r -~]*$/.test(text)) folded = text.toLowerCase();
  else if (/^[\t\n\r -\u00ff\u3400-\u9fff]*$/.test(text)) folded = norm(text);
  else {
    folded = "";
    for (let i = 0; i < text.length; ) {
      const code = text.codePointAt(i) ?? 0;
      const ch = String.fromCodePoint(code);
      if (code < 256) foldedLatin[code] ??= norm(ch);
      const f = foldedLatin[code] ?? norm(ch);
      for (let k = 0; k < f.length; k++) from.push(i);
      folded += f;
      i += ch.length;
    }
    from.push(text.length);
  }
  const ranges: [number, number][] = [];
  for (const term of words) {
    for (let at = folded.indexOf(term); at >= 0; at = folded.indexOf(term, at + term.length)) {
      let end = at + term.length;
      // A match may end inside a decomposed character, e.g. one Hangul syllable.
      while (end < from.length && from[end] === from[end - 1]) end++;
      ranges.push([from[at] ?? at, from[end] ?? end]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push(r);
  }
  const out: { text: string; mark?: boolean }[] = [];
  let pos = 0;
  for (const [start, end] of merged) {
    if (start > pos) out.push({ text: text.slice(pos, start) });
    out.push({ text: text.slice(start, end), mark: true });
    pos = end;
  }
  if (pos < text.length || out.length === 0) out.push({ text: text.slice(pos) });
  return out;
}

/** This language's search words (the box reads them besides English's). */
export function searchWords(t: TFunction): SearchWords {
  return {
    ops: Object.fromEntries(SEARCH_OPS.map((op) => [op, t(`searchPage.words.ops.${op}`)])) as Record<SearchOp, string>,
    has: Object.fromEntries(SEARCH_HAS.map((h) => [h, t(`searchPage.words.has.${h}`)])) as Record<SearchHas, string>,
    author: { person: t("searchPage.words.author.person"), agent: t("searchPage.words.author.agent") },
  };
}

/** A date chip's value as people read it: a day, a month or a year in the person's locale. */
export function periodLabel(value: string, locale: string) {
  const p = periodOf(value);
  if (!p) return value;
  const parts = value.split("-").length;
  const options: Intl.DateTimeFormatOptions =
    parts === 3 ? { dateStyle: "medium" } : parts === 2 ? { month: "long", year: "numeric" } : { year: "numeric" };
  return dateFormat(locale, options).format(p.start);
}

/** A chip as people read it: "from: Lia", "in: #geral", "has: File", "Pinned". */
export function searchChipLabel(t: TFunction, locale: string, c: SearchChip): string {
  const op = (word: string) => `${t(`searchPage.words.ops.${c.op}`)}: ${word}`;
  switch (c.op) {
    case "from":
    case "mentions":
      return op(c.actor.name);
    case "in":
      return op(c.place.label ?? (c.place.dm ? c.place.name : `#${c.place.name}`));
    case "has":
      return op(t(`searchPage.hasLabel.${c.value}`));
    case "author":
      return op(t(`searchPage.authorLabel.${c.value}`));
    case "pinned":
      return t("searchPage.pinnedChip");
    default:
      return op(periodLabel(c.value, locale));
  }
}
