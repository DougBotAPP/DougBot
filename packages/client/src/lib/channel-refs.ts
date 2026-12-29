/**
 * `#channel` references in chat (web and phone): where they are in a text, which channel each one means, and the
 * "#" picker's rules. The server stores what each name meant when the message was written (`meta.channelRefs`,
 * lower-case name → channel id, `channelRefsSql` in the engine), so a renamed channel still links; a name it didn't
 * store resolves by the channel's current name. Only channels the viewer can see become links.
 */

import { CHANNEL_REF } from "@dougbot/tokens/channel-refs";
import type { TFunction } from "i18next";
import type { ChannelCard } from "../api/types";
import { rowLookup } from "./row-lookup";

export { CHANNEL_REF, channelQuery, insertChannelRef } from "@dougbot/tokens/channel-refs";

/** A piece of text: words, or a `#name` reference (`name` lower case, as channels are named). */
export type ChannelRefPart = { text: string; name?: undefined } | { text: string; name: string };

/** A text split around its `#name` references ("veja #Eng." → "veja ", "#Eng" (eng), "."). */
export function splitChannelRefs(text: string): ChannelRefPart[] {
  const out: ChannelRefPart[] = [];
  let last = 0;
  for (const m of text.matchAll(CHANNEL_REF)) {
    const start = (m.index ?? 0) + (m[1]?.length ?? 0);
    const name = m[2] ?? "";
    if (start > last) out.push({ text: text.slice(last, start) });
    out.push({ text: `#${name}`, name: name.toLowerCase() });
    last = start + 1 + name.length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

const NO_REFS: Record<string, string> = Object.freeze({}) as Record<string, string>;

/**
 * `meta.channelRefs` of a message: the channel each lower-case name meant when it was written. The same object for
 * the same meta (a memoized message text doesn't re-render).
 */
export function channelRefsOf(meta: Record<string, unknown> | null | undefined): Record<string, string> {
  const refs = meta?.channelRefs;
  if (!refs || typeof refs !== "object" || Array.isArray(refs)) return NO_REFS;
  return Object.values(refs).every((id) => typeof id === "string") ? (refs as Record<string, string>) : NO_REFS;
}

type NamedChannel = { id: string; name: string };
const byId = rowLookup<NamedChannel>((c) => c.id, "first", { onReuse: true });
const byName = rowLookup<NamedChannel>((c) => c.name.toLowerCase(), "first", { onReuse: true });

/** The index only returns rows from this exact immutable channel list. */
export function channelById<C extends NamedChannel>(channels: readonly C[] | undefined, id: string) {
  return byId(channels, id) as C | undefined;
}

/**
 * Which channel `#name` means: the one stored with the message, else the channel named so now (ignoring case).
 * `known`: the channel when the viewer's list has it; only `id` when the message names one the list doesn't
 * (archived, or private and not theirs: the card asks the server, which says nothing of the latter). Null:
 * plain text.
 */
export function resolveChannelRef<C extends NamedChannel>(
  name: string,
  refs: Record<string, string> | undefined,
  channels: readonly C[],
): { id: string; known: C | null } | null {
  const key = name.toLowerCase();
  const id = refs && Object.hasOwn(refs, key) ? refs[key] : undefined;
  if (typeof id === "string" && id) return { id, known: channelById(channels, id) ?? null };
  const known = byName(channels, key) as C | undefined;
  return known ? { id: known.id, known } : null;
}

/** How many channels the "#" picker shows. */
export const CHANNEL_PICK_LIMIT = 8;

type Choice = { name: string; isMember: boolean };
const channelLists = new WeakMap<readonly Choice[], { rows: readonly Choice[]; names: string }>();

/**
 * Which channels "#<query>" can mean: names containing it, those starting with it first, then the ones I'm in,
 * then by name.
 */
export function channelOptions<C extends Choice>(
  query: string,
  channels: readonly C[],
  limit = CHANNEL_PICK_LIMIT,
): C[] {
  const q = query.toLowerCase();
  // Typing "#" establishes stable membership/name order for subsequent prefixes.
  // A pasted query can start narrow, so only sort its matches on a cold list.
  const list = channelLists.get(channels);
  if (list) {
    const ordered = list.rows as readonly C[];
    if (!q) return ordered.slice(0, limit);
    // A hit might cross a separator, so only use the combined names to rule out misses.
    if (!list.names.includes(q)) return [];
    const first: C[] = [],
      rest: C[] = [];
    for (const c of ordered) {
      const at = c.name.indexOf(q);
      if (at === 0) {
        first.push(c);
        if (first.length === limit) return first;
      } else if (at > 0 && (limit < 0 || rest.length < limit)) rest.push(c);
    }
    return first.concat(rest).slice(0, limit);
  }
  const matches = channels.filter((c) => c.name.includes(q) && /[a-z]/.test(c.name));
  matches.sort(
    (a, b) =>
      Number(b.name.startsWith(q)) - Number(a.name.startsWith(q)) ||
      Number(b.isMember) - Number(a.isMember) ||
      a.name.localeCompare(b.name),
  );
  if (!q) channelLists.set(channels, { rows: matches, names: matches.map((c) => c.name).join("\0") });
  return matches.slice(0, limit);
}

/** A channel card's line of facts (web hover card and phone sheet): "2 pessoas · 1 agente · você participa". */
export function channelCardFacts(t: TFunction, card: Pick<ChannelCard, "people" | "agents" | "isMember">): string {
  return [
    t("channelRefs.people", { count: card.people }),
    t("channelRefs.agents", { count: card.agents }),
    card.isMember ? t("channelRefs.member") : t("channelRefs.notMember"),
  ].join(" · ");
}
