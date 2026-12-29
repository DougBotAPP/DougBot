import type { Agent, Channel, DirectMessage, SearchHit, SearchKind } from "@dougbot/client";
import {
  DM_SEARCH_OPS,
  firstMatches,
  inDmOnly,
  narrowingPicker,
  replyThread,
  SEARCH_OPS,
  type SearchChip,
  type SearchPlace,
} from "@dougbot/client/lib/search-filters";
import { fold as foldText } from "@dougbot/ui/search";
import { type AppHref, chatHref } from "../links/logic";

/**
 * Busca (the search bar of Conversas): actions, agents and conversations match the words here; the team's
 * outside actions (ADR 0064), messages and files come from the search API (`GET …/search`, kinds
 * `action`, `message` and `file`). Results are grouped (Conversas, Ações do time, Mensagens, Arquivos)
 * with a chip per group.
 */

export type SearchAction = "newConversation" | "newTask" | "newAgent";
export const SEARCH_ACTIONS: SearchAction[] = ["newConversation", "newTask", "newAgent"];

/** What the search API is asked for. */
export const SEARCH_KINDS: SearchKind[] = ["action", "message", "file"];

/** The chips over the results. */
export type SearchFilter = "all" | "chats" | "team" | "messages" | "files";
export const SEARCH_FILTERS: SearchFilter[] = ["all", "chats", "team", "messages", "files"];

/** Lowercase, no accents: "Ação" matches "acao". */
export const fold = (s: string) => foldText(s).trim();

const contains = (n: string, ...fields: (string | null | undefined)[]) =>
  !n || fields.some((f) => f && fold(f).includes(n));
export const matches = (q: string, ...fields: (string | null | undefined)[]) => contains(fold(q), ...fields);

export interface SearchResults {
  actions: SearchAction[];
  agents: Agent[];
  channels: Channel[];
  dms: DirectMessage[];
  /** What agents already did outside (emails, PRs…), where it happened. */
  team: SearchHit[];
  messages: SearchHit[];
  files: SearchHit[];
}

export function createChatPickers() {
  return {
    agents: narrowingPicker<Agent>((a, q) => contains(q, a.name, a.role, a.handle)),
    channels: narrowingPicker<Channel>((c, q) => contains(q, c.name, c.topic)),
    dms: narrowingPicker<DirectMessage>((d, q) => contains(q, d.with.name, d.with.handle)),
  };
}

/** What to show for `q`, given the action labels in the person's language. */
export function searchResults(
  q: string,
  input: {
    actionLabels: Record<SearchAction, string>;
    agents: Agent[];
    channels: Channel[];
    dms: DirectMessage[];
    hits: SearchHit[];
  },
  pick = createChatPickers(),
): SearchResults {
  const words = fold(q);
  const hits = words ? input.hits : [];
  return {
    actions: SEARCH_ACTIONS.filter((a) => contains(words, input.actionLabels[a])),
    agents: pick.agents(input.agents, words),
    channels: pick.channels(input.channels, words),
    dms: pick.dms(input.dms, words),
    team: firstMatches(hits, 20, (h) => h.kind === "action" && h.channelIds.length > 0),
    messages: firstMatches(hits, 20, (h) => h.kind === "message" && h.channelIds.length > 0),
    files: firstMatches(hits, 20, (h) => h.kind === "file"),
  };
}

/** How many results each chip has ("Tudo" counts every group but the actions). */
export function searchCounts(r: SearchResults): Record<SearchFilter, number> {
  const chats = r.agents.length + r.channels.length + r.dms.length;
  return {
    all: chats + r.team.length + r.messages.length + r.files.length,
    chats,
    team: r.team.length,
    messages: r.messages.length,
    files: r.files.length,
  };
}

/** The results a chip keeps (actions only under "Tudo"). */
export function filterResults(r: SearchResults, filter: SearchFilter): SearchResults {
  const none: SearchResults = { actions: [], agents: [], channels: [], dms: [], team: [], messages: [], files: [] };
  switch (filter) {
    case "all":
      return r;
    case "chats":
      return { ...none, agents: r.agents, channels: r.channels, dms: r.dms };
    case "team":
      return { ...none, team: r.team };
    case "messages":
      return { ...none, messages: r.messages };
    case "files":
      return { ...none, files: r.files };
  }
}

export const isEmpty = (r: SearchResults) => !r.actions.length && !searchCounts(r).all;

export { typeSearch } from "@dougbot/client/lib/search-filters";

/**
 * The search inside one conversation, as the web's header search: a channel starts in itself (an `in:` chip the
 * person may remove) with every operator; a DM holds to itself (no chip to remove, no who or where).
 * `searched` is what the API is asked, `shown` the chips on the box (and in a recent search).
 */
export function conversationScope(place: SearchPlace, chips: readonly SearchChip[]) {
  const searched = place.dm ? inDmOnly(chips, place) : [...chips];
  return {
    searched,
    shown: place.dm ? searched.slice(1) : searched,
    ops: place.dm ? DM_SEARCH_OPS : SEARCH_OPS,
  };
}

/** Nothing asked beyond the conversation itself: the options and recent searches show, not results. */
export const idleIn = (place: SearchPlace, searched: readonly SearchChip[], text: string) =>
  !text.trim() && searched.every((c) => c.op === "in" && c.place.id === place.id);

type HitPlace = Pick<SearchHit, "channelIds" | "messageId" | "threadId">;
/** Where a message hit opens: its conversation at it, a reply in its thread. */
export const hitHref = (hit: HitPlace): AppHref => chatHref(hit.channelIds[0] ?? "", replyThread(hit), hit.messageId);

/**
 * Where a message hit goes from the conversation `channelId`: one on its own timeline is gone to in place (lit for a
 * moment); a thread's reply opens the thread at it, another conversation's opens there.
 */
export function hitTarget(
  hit: HitPlace,
  channelId: string,
): { kind: "here"; messageId: string } | { kind: "open"; href: AppHref } {
  if (hit.channelIds[0] === channelId && !replyThread(hit) && hit.messageId)
    return { kind: "here", messageId: hit.messageId };
  return { kind: "open", href: hitHref(hit) };
}
