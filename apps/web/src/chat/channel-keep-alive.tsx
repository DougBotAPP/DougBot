import type { Channel, DirectMessage, Me, Message } from "@dougbot/client";
import { keys } from "@dougbot/client/boot";
import { type QueryClient, QueryClientContext } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import {
  Activity,
  Component,
  createContext,
  createRef,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { ChannelSkeleton } from "@/chat/ChannelSkeleton";
import { KEPT_AWAY } from "@/chat/on-screen";
import { readyLazy } from "@/lib/ready-lazy";

/**
 * The last conversations opened stay mounted, out of sight, so going back to one is a switch and not a new page: its
 * messages, its scroll, its draft and what was open in it are where they were. Each one waits in React's `Activity`
 * hidden: its effects are cleaned up (no shortcut, read mark, live subscription or window title of a conversation not
 * on screen) and its state and DOM stay. A channel's page (`/org/$orgId/c/$channelId`) and a direct message's, with an
 * agent or a person (`/org/$orgId/dm/…`), share one pool; it belongs to one workspace and starts empty in another.
 *
 * The page reads some things once, as it opens: where to open (the last read message, with its line, ADR 0108's
 * `openAt`), a search hit carried over, a thread or an agent the address names. So a conversation comes back warm
 * only on a plain return (an address with nothing after it) to one with nothing unread; any other arrival makes it
 * again, as opening it always did. One left with something open over it in the page's `<body>` (a side panel, a menu,
 * a dialog) isn't kept: a hidden conversation holds nothing outside its place, where a look-up of the open panel
 * would find it.
 */

/** The channel's page, as its route names it. */
export const CHANNEL_ROUTE_ID = "/org/$orgId/c/$channelId";
/** A direct message's pages, as their routes name them, and who each is with. */
export const DM_ROUTE_IDS = {
  "/org/$orgId/dm/agent/$agentId": { dm: "agent", param: "agentId" },
  "/org/$orgId/dm/person/$userId": { dm: "person", param: "userId" },
} as const;
/** How many conversations stay mounted, the one on screen included: the handful a person goes back and forth between. */
export const KEPT_CHANNELS = 6;

export const loadChannelPage = () => import("@/pages/ChannelPage");
export const LazyChannelPage = readyLazy(() => loadChannelPage().then((m) => ({ default: m.ChannelPage })));
export const loadDmPage = () => import("@/pages/DmPage");
export const LazyDmPage = readyLazy(() => loadDmPage().then((m) => ({ default: m.DmPage })));

/** The page's code of the conversation an address opens: on its way, or null when it is here or none opens. */
export function conversationReady(pathname: string): Promise<void> | null {
  const kind = /^\/org\/[^/]+\/(c|dm)\//.exec(pathname)?.[1];
  return kind === "c" ? LazyChannelPage.ready() : kind === "dm" ? LazyDmPage.ready() : null;
}

/** A conversation in the pool, with what its address asked of it when it was last on screen. */
export interface KeptChannel {
  /** The channel's id; in a direct message, the id of who it is with. */
  id: string;
  /** Who a direct message is with; absent for a channel. */
  dm?: "agent" | "person";
  /** `?m=`: open at this message. */
  focusMessageId?: string;
  /** `?adjust=`: "Ajustar trecho" for this thread. */
  adjustThreadId?: string;
  /** How many times it was made again on arriving: its key, so a new one replaces it. */
  gen?: number;
}

const sameChannel = (a: KeptChannel, b: KeptChannel) =>
  a.id === b.id && a.focusMessageId === b.focusMessageId && a.adjustThreadId === b.adjustThreadId;

/**
 * The pool with `open` on screen: the most recent first, at most `limit`, the oldest let go. `fresh`: it arrives in a
 * way the page must open anew for, so a kept one is made again (a new `gen`). The same pool (by identity) when nothing
 * changed.
 */
export function keepChannel(
  pool: readonly KeptChannel[],
  open: KeptChannel,
  limit: number = KEPT_CHANNELS,
  fresh = false,
): readonly KeptChannel[] {
  const first = pool[0];
  if (!fresh && first && sameChannel(first, open) && pool.length <= limit) return pool;
  const kept = pool.find((c) => c.id === open.id);
  const gen = (kept?.gen ?? 0) + (fresh && kept ? 1 : 0);
  const rest = pool.filter((c) => c.id !== open.id);
  return [{ ...open, gen }, ...rest].slice(0, Math.max(1, limit));
}

/** The conversation on screen, as one string (the router's state changes on every navigation; this only when it does). */
function openKey(matches: ReadonlyArray<{ routeId: string; params: unknown; search: unknown }>): string {
  for (const match of matches) {
    const place =
      match.routeId === CHANNEL_ROUTE_ID
        ? { dm: null, param: "channelId" }
        : DM_ROUTE_IDS[match.routeId as keyof typeof DM_ROUTE_IDS];
    if (!place) continue;
    const id = (match.params as Record<string, string | undefined>)[place.param];
    if (!id) return "";
    const search = (match.search ?? {}) as Record<string, unknown>;
    // Nothing after the address: a plain return. A message, a range, a thread, an agent, a session…: an arrival.
    const plain = Object.values(search).every((v) => v === undefined);
    return JSON.stringify([
      id,
      place.dm,
      typeof search.m === "string" ? search.m : null,
      typeof search.adjust === "string" ? search.adjust : null,
      plain,
    ]);
  }
  return "";
}

function channelOfKey(key: string): { open: KeptChannel; plain: boolean } | null {
  if (!key) return null;
  const [id, dm, m, adjust, plain] = JSON.parse(key) as [
    string,
    "agent" | "person" | null,
    string | null,
    string | null,
    boolean,
  ];
  return {
    open: {
      id,
      ...(dm ? { dm } : {}),
      ...(m ? { focusMessageId: m } : {}),
      ...(adjust ? { adjustThreadId: adjust } : {}),
    },
    plain,
  };
}

// Inline equivalents of `openAtOf` (`@dougbot/client/lib/chat-look`) and `firstUnreadId` / `landedAfter`
// (`@dougbot/client/lib/timeline`) so `channel-keep-alive` stays in the lean boot chunk without statically pulling
// `timeline` -> `notices` -> `errors` -> `@dougbot/providers/catalog` into `app-initial`.
const PLACE_KEPT_MS = 10 * 60_000;
const postedAtOf = (id: string) => Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);

function hasUnreadTimelineMessage(
  messages: readonly Pick<Message, "id" | "author" | "createdAt">[],
  lastReadAt: string | null | undefined,
  meId: string | null,
): boolean {
  const after = lastReadAt ? Date.parse(lastReadAt) : -Infinity;
  return messages.some((m) => {
    if (m.author.type === "person" && m.author.id === meId) return false;
    const placed = Date.parse(m.createdAt);
    return placed > after || (placed > after - PLACE_KEPT_MS && postedAtOf(m.id) > after);
  });
}

/**
 * Whether returning to a kept conversation requires a fresh mount to place the "Novas" divider (`openAt === "read"`).
 * Conversations with `openAt === "latest"`, mention-only badges (`unreadCount === 0`), inactive DM session tabs, or a
 * fresh message cache with no unread timeline message after `lastReadAt` stay warm in the pool without remounting.
 */
export function needsUnreadRemount(queryClient: QueryClient | undefined, orgId: string, open: KeptChannel): boolean {
  if (!queryClient) return false;
  const me = queryClient.getQueryData<Me | null>(keys.me);
  const prefs = me?.organizations.find((o) => o.id === orgId)?.chatPrefs;
  if ((prefs?.openAt ?? "read") !== "read") return false;

  let channelId: string;
  let lastReadAt: string | null | undefined;
  if (open.dm) {
    const dms = queryClient.getQueryData<DirectMessage[]>(keys.dms(orgId));
    const dm = dms?.find((x) => x.with.type === open.dm && x.with.id === open.id);
    if (!dm || dm.unread <= 0) return false;
    channelId = dm.channelId;
    lastReadAt = dm.lastReadAt;
  } else {
    const c = queryClient.getQueryData<Channel[]>(keys.channels(orgId))?.find((x) => x.id === open.id);
    if (!c || (c.unreadCount ?? 0) <= 0) return false;
    channelId = c.id;
    lastReadAt = c.lastReadAt;
  }

  const msgKey = keys.messages(orgId, channelId);
  const state = queryClient.getQueryState<Message[]>(msgKey);
  if (state && !state.isInvalidated && state.fetchStatus === "idle" && Array.isArray(state.data)) {
    // Messages are already fresh in cache: only remount if an unread message actually lands in this timeline.
    return hasUnreadTimelineMessage(state.data, lastReadAt, me?.user.id ?? null);
  }
  return true;
}

const KeptContext = createContext(false);

/** Whether the conversations' pool draws the conversation's page: its route then draws only what goes over it. */
export const useChannelsKept = () => useContext(KeptContext);

const defaultPage = (c: KeptChannel) => (
  <Suspense fallback={<ChannelSkeleton dm={c.dm} delayMs={0} />}>
    {c.dm ? (
      <LazyDmPage target={c.dm === "agent" ? { agentId: c.id } : { userId: c.id }} focusMessageId={c.focusMessageId} />
    ) : (
      <LazyChannelPage channelId={c.id} focusMessageId={c.focusMessageId} adjustThreadId={c.adjustThreadId} />
    )}
  </Suspense>
);

/**
 * One conversation's page, drawn again only when its own entry changes: a hidden one keeps its entry (the same object)
 * while others open, so it isn't redrawn in the background on every navigation.
 */
const KeptPage = memo(function KeptPage({
  channel,
  page,
}: {
  channel: KeptChannel;
  page: (c: KeptChannel) => ReactNode;
}) {
  return page(channel);
});

/**
 * First in the pool's layout effects: takes away and brings back before any page measures itself. `shown` is a prop so
 * it runs on every switch: with the set alone, the compiler keeps the same element and React skips it.
 */
function Settle({ all, shown }: { all: ReadonlySet<KeptConversation>; shown: string | null }) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: again on every switch
  useLayoutEffect(() => {
    for (const one of all) one.mark();
  }, [all, shown]);
  return null;
}

/**
 * Around the workspace's pages (its `Outlet`): the pages first, then the kept conversations in an order that never
 * changes while they are kept. The most recent first would move the others in the document on every switch, and a node
 * that moves loses its styles, its layout, its scroll and its frames. A look-up of the conversation on screen goes
 * through `onScreen`.
 */
export function KeptChannels({
  orgId,
  children,
  page = defaultPage,
  limit = KEPT_CHANNELS,
  unread,
}: {
  orgId: string;
  children?: ReactNode;
  /** Draws one conversation (its page; a test's stand-in). */
  page?: (c: KeptChannel) => ReactNode;
  limit?: number;
  /** Whether a conversation has something unread (by default the cached lists say). */
  unread?: (id: string) => boolean;
}) {
  const queryClient = useContext(QueryClientContext);
  const key = useRouterState({ select: (s) => openKey(s.matches) });
  const arrival = useMemo(() => channelOfKey(key), [key]);
  const open = arrival?.open ?? null;
  const [kept, setKept] = useState<{ orgId: string; pool: readonly KeptChannel[]; shown: string | null }>(() => ({
    orgId,
    pool: open ? keepChannel([], open, limit) : [],
    shown: open?.id ?? null,
  }));
  // Another workspace: none of this one's conversations.
  const same = kept.orgId === orgId;
  let pool = same ? kept.pool : [];
  const shown = open?.id ?? null;
  if (arrival && open) {
    // Arriving (it wasn't the one on screen): keep warm unless the URL targets a message/thread or "Novas" requires mount.
    const arriving = (same ? kept.shown : null) !== open.id;
    const hasUnread = unread ? unread(open.id) : needsUnreadRemount(queryClient, orgId, open);
    pool = keepChannel(pool, open, limit, arriving && (!arrival.plain || hasUnread));
  }
  // Settled in this render, before anything is drawn: the conversation opened shows in the same commit.
  if (!same || kept.pool !== pool || kept.shown !== shown) setKept({ orgId, pool, shown });
  const [all] = useState(() => new Set<KeptConversation>());
  const placed = useMemo(
    () =>
      pool
        .map((c) => ({ c, key: `${orgId}:${c.id}:${c.gen ?? 0}` }))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    [orgId, pool],
  );
  const letGo = useCallback(
    (id: string) => setKept((now) => ({ ...now, pool: now.pool.filter((c) => c.id !== id || c.id === now.shown) })),
    [],
  );
  return (
    <KeptContext.Provider value={true}>
      <Settle all={all} shown={shown} />
      {children}
      {placed.map(({ c, key }) => (
        <KeptConversation key={key} all={all} shown={open?.id === c.id} onLeftOpen={() => letGo(c.id)}>
          <KeptPage channel={c} page={page} />
        </KeptConversation>
      ))}
    </KeptContext.Provider>
  );
}

interface Scrolled {
  el: Element;
  top: number;
  /** It was at its end: it goes back to its end, under what arrived meanwhile. */
  end: boolean;
}

/**
 * Whether this browser can keep a hidden box's styles and layout (`content-visibility: hidden`). `display: none`, what
 * `Activity` hides with, throws both away: showing the conversation again then drew every message of it anew.
 */
const keepsLayout = () => typeof CSS !== "undefined" && CSS.supports?.("content-visibility", "hidden") === true;

/**
 * `Activity` hides a conversation once more whenever something in it is drawn in the background (a list that changed),
 * after the switch: taken off again at once, before the browser makes any style, or the layout it keeps would go.
 */
let hiddenAgain: MutationObserver | null = null;
const observedLayout = new WeakSet<HTMLElement>();
const stayLaidOut = (node: HTMLElement) => {
  if (node.style.display === "none") node.style.removeProperty("display");
  if (typeof MutationObserver === "undefined" || observedLayout.has(node)) return;
  hiddenAgain ??= new MutationObserver((changes) => {
    for (const { target } of changes)
      if (target instanceof HTMLElement && target.matches(KEPT_AWAY) && target.style.display === "none")
        target.style.removeProperty("display");
  });
  observedLayout.add(node);
  hiddenAgain.observe(node, { attributes: true, attributeFilter: ["style"] });
};

/** What scrolls in a conversation: its messages, and a page's own column. */
const SCROLLERS = ".channel__messages, [data-keep-scroll]";
/** Within this of its end, a list is at its end. */
const END_SLACK = 2;
const ownHidden = new WeakMap<Element, { ariaHidden: string | null; inert: boolean }>();

/** What `Activity` hid in the page's `<body>`: a hidden conversation's panels, menus and dialogs. */
function hiddenInBody(doc: Document | undefined): Element[] {
  if (!doc?.body) return [];
  return [...doc.body.children].filter(
    (el) =>
      el instanceof HTMLElement &&
      el.style.display === "none" &&
      el.style.getPropertyPriority("display") === "important",
  );
}

/**
 * One kept conversation: hidden, out of the accessibility tree and out of reach, its scroll put back when it shows
 * again. Where the browser can (`keepsLayout`) it waits laid out: `data-kept-away` (layout.css) takes its box out of
 * sight and its contents out of rendering, focus and the accessibility tree, in the place of `Activity`'s
 * `display: none`. No `inert` there: it is handed down to every element, whose styles would all be made again.
 * Elsewhere `display: none`, `inert` and `aria-hidden`. Two empty `<template>`s (no box, never a flex
 * item) mark where its nodes are, since the page's own nodes sit straight in the work area, whose styles count on it.
 */
class KeptConversation extends Component<{
  shown: boolean;
  /** The pool's conversations now, for `Settle`. */
  all: Set<KeptConversation>;
  onLeftOpen: () => void;
  children: ReactNode;
}> {
  private readonly start = createRef<HTMLTemplateElement>();
  private readonly end = createRef<HTMLTemplateElement>();
  private scrolled: Scrolled[] = [];
  private bodyBefore = new Set<Element>();

  /** Its own top-level nodes, between the two marks. */
  private nodes(): Element[] {
    const out: Element[] = [];
    const stop = this.end.current;
    for (let n = this.start.current?.nextElementSibling ?? null; n && n !== stop; n = n.nextElementSibling) out.push(n);
    return out;
  }

  /** Read before the commit hides it: a hidden element has no scroll to read. */
  override getSnapshotBeforeUpdate(prev: { shown: boolean }) {
    if (prev.shown && !this.props.shown) {
      this.bodyBefore = new Set(hiddenInBody(this.start.current?.ownerDocument));
      this.scrolled = [];
      for (const node of this.nodes()) {
        for (const el of [node, ...node.querySelectorAll(SCROLLERS)]) {
          if (el.scrollHeight <= el.clientHeight) continue;
          const end = el.scrollHeight - el.clientHeight - el.scrollTop <= END_SLACK;
          this.scrolled.push({ el, top: el.scrollTop, end });
        }
      }
    }
    return null;
  }

  override componentDidMount() {
    this.props.all.add(this);
    this.mark();
  }

  override componentWillUnmount() {
    this.props.all.delete(this);
  }

  override componentDidUpdate(prev: { shown: boolean }) {
    this.mark();
    if (prev.shown && !this.props.shown) {
      // Something of its own was open in `<body>` and is hidden there now: let it go instead.
      const left = hiddenInBody(this.start.current?.ownerDocument).some((el) => !this.bodyBefore.has(el));
      this.bodyBefore.clear();
      if (left) this.props.onLeftOpen();
    }
    if (!prev.shown && this.props.shown) {
      // After the page's own layout effects: what it was reading is where it was, the end still its end.
      for (const { el, top, end } of this.scrolled) {
        if (!el.isConnected) continue;
        el.scrollTop = end ? el.scrollHeight : top;
      }
      this.scrolled = [];
    }
  }

  mark() {
    const hidden = !this.props.shown;
    const laidOut = keepsLayout();
    for (const node of this.nodes()) {
      const before = ownHidden.get(node);
      if (hidden && !before) {
        ownHidden.set(node, { ariaHidden: node.getAttribute("aria-hidden"), inert: node.hasAttribute("inert") });
        node.setAttribute("data-kept-away", "");
        if (laidOut && node instanceof HTMLElement) stayLaidOut(node);
        else node.setAttribute("inert", "");
        node.setAttribute("aria-hidden", "true");
      } else if (!hidden && before) {
        ownHidden.delete(node);
        node.removeAttribute("data-kept-away");
        if (!before.inert) node.removeAttribute("inert");
        if (before.ariaHidden === null) node.removeAttribute("aria-hidden");
        else node.setAttribute("aria-hidden", before.ariaHidden);
      }
    }
  }

  override render() {
    return (
      <>
        <template ref={this.start} data-kept-conversation="" />
        <Activity mode={this.props.shown ? "visible" : "hidden"}>{this.props.children}</Activity>
        <template ref={this.end} />
      </>
    );
  }
}
