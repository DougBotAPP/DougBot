import type { Actor, Message, ThreadInfo, ThreadStartMeta } from "@dougbot/client";
import { repliesUnder, runsInChannel, useChannelThreads } from "@dougbot/client";
import {
  returnClock,
  type ThreadWorkState,
  threadWorkState,
  threadWorkTone,
  threadWorkWord,
  WORK_TICK_MS,
  workTime,
} from "@dougbot/client/lib/agent-work";
import { formatTime, joinNames, relativeTime } from "@dougbot/client/lib/format";
import { threadMessageCount, threadTitle } from "@dougbot/client/lib/threads";
import { AvatarStack, Button, CountBadge, Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar, AgentSpinner } from "@/components/AgentAvatar";
import { actorKey, useActors } from "@/components/actors";
import { useChannelActions } from "@/components/channel-actions";
import { useNow } from "@/components/missions/mission-panel";
import { useOrg } from "@/components/org-context";
import { WaitMark } from "@/components/RequestCard";
import { SidePanel } from "@/components/SidePanel";
import { useDirectory } from "@/hooks/useDirectory";
import { useStreamsStructural } from "@/realtime/context";
import { ChannelThreadsPanel } from "./ChannelThreadsPanel";
import "./threads.css";

/**
 * What a channel shows of its threads:
 * the quiet marker where a range became a thread's context, the stub once it
 * left the channel, one line per closed thread, and "Threads (N)" in the header.
 */

export interface ChannelThreadLine {
  thread: ThreadInfo;
  count: number;
}

export interface ChannelThreadsView {
  /** This channel's threads by root id (open and closed; archived ones aren't shown). */
  byId: Map<string, ThreadInfo>;
  /** The thread open in the panel beside the channel (its line shows pressed). */
  open: string | null;
  /** "Responder" threads by the message their line sits under, with how many replies went to the panel. */
  lines: Map<string, ChannelThreadLine>;
}

/** Narrow per-message slice read by `TimelineRow` so unaffected rows skip re-renders on thread updates. */
export interface MessageThreadView {
  inChannel: boolean;
  threadLine: ChannelThreadLine | undefined;
  threadKnown: boolean;
  isOpen: boolean;
}

interface ChannelThreadsStore {
  get: () => ChannelThreadsView | null;
  getMessageView: (messageId: string) => MessageThreadView;
  set: (next: ChannelThreadsView | null) => void;
  subscribe: (listener: () => void) => () => void;
}

const NOOP_SUBSCRIBE = () => () => {};

const EMPTY_IN_CHANNEL: MessageThreadView = {
  inChannel: true,
  threadLine: undefined,
  threadKnown: false,
  isOpen: false,
};

const EMPTY_OUTSIDE_CHANNEL: MessageThreadView = {
  inChannel: false,
  threadLine: undefined,
  threadKnown: false,
  isOpen: false,
};

function sameThreadInfo(a: ThreadInfo, b: ThreadInfo): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.state === b.state &&
    a.replyCount === b.replyCount &&
    a.title === b.title &&
    a.rootText === b.rootText &&
    a.working === b.working &&
    a.needsYou === b.needsYou &&
    a.wait === b.wait &&
    a.since === b.since &&
    a.worker === b.worker &&
    a.laterAt === b.laterAt &&
    a.lastActivityAt === b.lastActivityAt &&
    a.lastMessage?.createdAt === b.lastMessage?.createdAt &&
    a.task?.id === b.task?.id &&
    a.task?.number === b.task?.number &&
    a.closedBy === b.closedBy &&
    Boolean(a.context) === Boolean(b.context) &&
    a.context?.moved === b.context?.moved &&
    a.context?.count === b.context?.count &&
    a.participants.length === b.participants.length &&
    a.participants.every((p, i) => p.type === b.participants[i]?.type && p.id === b.participants[i]?.id)
  );
}

function sameThreadLine(a: ChannelThreadLine | undefined, b: ChannelThreadLine | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.count === b.count && sameThreadInfo(a.thread, b.thread);
}

function createChannelThreadsStore(initial: ChannelThreadsView | null): ChannelThreadsStore {
  let current = initial;
  const listeners = new Set<() => void>();
  const messageCache = new Map<string, MessageThreadView>();
  return {
    get: () => current,
    getMessageView: (messageId: string) => {
      const view = current;
      if (!view) return EMPTY_OUTSIDE_CHANNEL;
      const threadLine = view.lines.get(messageId);
      const threadKnown = view.byId.has(messageId);
      const isOpen = view.open === messageId;
      if (!threadLine && !threadKnown && !isOpen) {
        messageCache.delete(messageId);
        return EMPTY_IN_CHANNEL;
      }
      const prev = messageCache.get(messageId);
      if (
        prev?.inChannel &&
        prev.threadKnown === threadKnown &&
        prev.isOpen === isOpen &&
        sameThreadLine(prev.threadLine, threadLine)
      ) {
        return prev;
      }
      const next: MessageThreadView = { inChannel: true, threadLine, threadKnown, isOpen };
      messageCache.set(messageId, next);
      return next;
    },
    set: (next: ChannelThreadsView | null) => {
      if (current === next) return;
      current = next;
      if (!next) messageCache.clear();
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const ChannelThreadsContext = createContext<ChannelThreadsView | null>(null);
const ChannelThreadsStoreContext = createContext<ChannelThreadsStore | null>(null);

/**
 * Provides a referentially stable external store for the channel's threads view so opening/closing the thread panel or
 * receiving a thread reply only re-renders the affected message row(s), never the entire timeline.
 */
export function ChannelThreadsProvider({ value, children }: { value: ChannelThreadsView | null; children: ReactNode }) {
  const [store] = useState(() => createChannelThreadsStore(value));
  useLayoutEffect(() => {
    store.set(value);
  }, [store, value]);
  return <ChannelThreadsStoreContext.Provider value={store}>{children}</ChannelThreadsStoreContext.Provider>;
}

export function useChannelThreadsView(): ChannelThreadsView | null {
  const store = useContext(ChannelThreadsStoreContext);
  const fallback = useContext(ChannelThreadsContext);
  const fromStore = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    () => (store ? store.get() : null),
    () => (store ? store.get() : null),
  );
  return store ? fromStore : fallback;
}

/** Narrow map selector for `Timeline`: unaffected when only `open` changes. */
export function useChannelThreadsById(): Map<string, ThreadInfo> | null {
  const store = useContext(ChannelThreadsStoreContext);
  const fallback = useContext(ChannelThreadsContext);
  const fromStore = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    () => (store ? (store.get()?.byId ?? null) : null),
    () => (store ? (store.get()?.byId ?? null) : null),
  );
  return store ? fromStore : (fallback?.byId ?? null);
}

/** Narrow boolean selector for whether a given thread root is currently open in the side panel. */
export function useIsThreadOpen(threadId: string): boolean {
  const store = useContext(ChannelThreadsStoreContext);
  const fallback = useContext(ChannelThreadsContext);
  const fromStore = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    () => (store ? store.get()?.open === threadId : false),
    () => (store ? store.get()?.open === threadId : false),
  );
  return store ? fromStore : fallback?.open === threadId;
}

/** Narrow per-message selector with shallow equality on thread summary and open state. */
export function useMessageThreadView(messageId: string): MessageThreadView {
  const store = useContext(ChannelThreadsStoreContext);
  const fallback = useContext(ChannelThreadsContext);
  const fromStore = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    () => (store ? store.getMessageView(messageId) : EMPTY_OUTSIDE_CHANNEL),
    () => (store ? store.getMessageView(messageId) : EMPTY_OUTSIDE_CHANNEL),
  );
  if (store) return fromStore;
  if (!fallback) return EMPTY_OUTSIDE_CHANNEL;
  const threadLine = fallback.lines.get(messageId);
  const threadKnown = fallback.byId.has(messageId);
  const isOpen = fallback.open === messageId;
  if (!threadLine && !threadKnown && !isOpen) return EMPTY_IN_CHANNEL;
  return { inChannel: true, threadLine, threadKnown, isOpen };
}

/**
 * The conversation's threads / parallel conversations side panel, held by ChannelPage and read by header buttons
 * (`ChannelThreadsButton`, `ChannelHeader`'s menu, `MembersColumn`) without re-rendering every message row.
 */
export interface ChannelThreadsPanelControl {
  open: boolean;
  toggle: () => void;
  setOpen: (open: boolean) => void;
}

export const ChannelThreadsPanelContext = createContext<ChannelThreadsPanelControl | null>(null);
export const useChannelThreadsPanel = () => useContext(ChannelThreadsPanelContext);

/**
 * "Abrir" for a thread: in a channel, the panel beside it; elsewhere, the
 * thread's own page. `reply` goes straight to its composer.
 */
function OpenThread({
  threadId,
  reply,
  pressed,
  className,
  children,
}: {
  threadId: string;
  reply?: boolean;
  /** Open in the panel right now. */
  pressed?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const { org } = useOrg();
  const actions = useChannelActions();
  if (actions?.openThread) {
    return (
      <button type="button" className={className} aria-pressed={pressed} onClick={() => actions.openThread?.(threadId)}>
        {children}
      </button>
    );
  }
  return (
    <Link
      className={className}
      to="/org/$orgId/threads/$threadId"
      params={{ orgId: org.id, threadId }}
      search={reply ? { reply: true } : undefined}
    >
      {children}
    </Link>
  );
}

/**
 * Under a message someone answered with "Responder":
 * who is in it, "N respostas", how its work stands (ADR 0084 addendum: Esperando você, Trabalhando, what it waits on,
 * work handed off from it included) and for how long, else the last reply's time. Opens the thread in the panel beside
 * the channel; pressed while open there.
 */
export function ThreadReplyLine({
  thread,
  count,
  workShown,
}: {
  thread: ThreadInfo;
  count: number;
  /**
   * Its root is background work still going, whose own line says it works (docs/adr/doug-0066-background-line.md):
   * this line doesn't say it again.
   */
  workShown?: boolean;
}) {
  const { t } = useTranslation();
  const open = useIsThreadOpen(thread.id);
  // A run in the thread right now (the list's `working` lags until it refetches): its agent's orbit.
  const liveAgent = useStreamsStructural(
    (s) => runsInChannel(s, thread.channelId).find((r) => r.threadId === thread.id && r.status !== "failed")?.agentId,
  );
  const found = thread.state === "open" ? threadWorkState(thread, Boolean(liveAgent)) : null;
  const state = workShown && found === "working" ? null : found;
  const people = thread.participants.flatMap((p) => (p.id && p.type !== "app" ? [{ type: p.type, id: p.id }] : []));
  const at = thread.lastMessage?.createdAt ?? thread.lastActivityAt;
  // A thread a task holds says so where people see it, in the channel (ADR doug-0018).
  const replies = thread.task
    ? t("threads.line.taskReplies", { number: thread.task.number, count })
    : t("threads.line.replies", { count });
  return (
    <OpenThread threadId={thread.id} className="thread-line" pressed={open}>
      <ThreadLineBody
        people={people}
        label={replies}
        work={
          state
            ? {
                state,
                // A return says when it comes ("Retorno às 00:32"), never for how long.
                since:
                  state === "later" || (state === "working" && liveAgent && !thread.working)
                    ? null
                    : (thread.since ?? null),
                agentId: thread.worker ?? liveAgent ?? null,
                laterAt: thread.laterAt ?? null,
              }
            : null
        }
        at={at}
      />
    </OpenThread>
  );
}

/** What a thread's work shows in its line: its state, since when, whose orbit while it works, a return's time. */
export interface ThreadLineWork {
  state: ThreadWorkState;
  since?: string | null;
  agentId?: string | null;
  laterAt?: string | null;
}

/**
 * The words of a thread line (inside `.thread-line`), for a "Responder" thread and a task's conversation alike: who
 * is in it (three framed faces, agents and people one size), the count, what it needs, when it last moved.
 */
export function ThreadLineBody({
  people,
  label,
  work,
  at,
}: {
  people: Actor[];
  label: string;
  work?: ThreadLineWork | null;
  at?: string | null;
}) {
  const { t, i18n } = useTranslation();
  const actors = useActors();
  // While a state shows, how long it has held takes the place of the last reply's time: never two clocks.
  const now = useNow(Boolean(work?.since || work?.laterAt), WORK_TICK_MS);
  const held = work ? workTime(i18n.language, work.since, now) : null;
  return (
    <>
      <span className="thread-line__who" aria-hidden="true">
        <AvatarStack>
          {people.slice(0, 3).map((p) => (
            <ActorAvatar key={actorKey(p)} actor={p} name={actors.name(p)} size="xs" framed />
          ))}
        </AvatarStack>
      </span>
      <b>{label}</b>
      {work && (
        <span className={`thread-line__state thread-line__state--${threadWorkTone(work.state)}`}>
          {work.state === "needsYou" ? (
            <WaitMark still />
          ) : work.state === "working" ? (
            <AgentSpinner agentId={work.agentId} size={14} />
          ) : (
            <Icon name="clock" size={14} className="thread-line__clock" />
          )}
          <span className="thread-line__state-words">
            {threadWorkWord(t, work.state, { at: work.laterAt, locale: i18n.language, now })}
          </span>
        </span>
      )}
      {/* Where the words go to screen readers (a phone-wide window), a return keeps its time in sight. */}
      {work?.state === "later" && work.laterAt && (
        <span className="thread-line__when thread-line__later-at" aria-hidden="true">
          <span className="thread-line__dot">·</span>
          <span className="thread-line__held">{returnClock(t, i18n.language, work.laterAt, now)}</span>
        </span>
      )}
      {(work ? held : at) && (
        <span className="thread-line__when">
          <span className="thread-line__dot" aria-hidden="true">
            ·
          </span>
          {work ? (
            <span className="thread-line__held">{held}</span>
          ) : (
            at && <time dateTime={at}>{relativeTime(t, i18n.language, at)}</time>
          )}
        </span>
      )}
    </>
  );
}

type ThreadReplyingStore = {
  get: (messageId: string) => string;
  subscribe: (listener: () => void) => () => void;
};

const ThreadReplyingContext = createContext<ThreadReplyingStore | null>(null);

/**
 * Single channel-wide `useStreams` subscription indexing replying agents per root `messageId` so timeline rows do
 * not each hold an independent stream listener.
 */
export function ThreadReplyingProvider({ channelId, children }: { channelId: string; children: ReactNode }) {
  const replyingSignature = useStreamsStructural((s) => {
    const runs = runsInChannel(s, channelId);
    if (runs.length === 0) return "";
    const byMsg = new Map<string, Set<string>>();
    for (const r of runs) {
      if (!r.threadId || !repliesUnder(r, r.threadId)) continue;
      let set = byMsg.get(r.threadId);
      if (!set) {
        set = new Set();
        byMsg.set(r.threadId, set);
      }
      set.add(r.agentId);
    }
    if (byMsg.size === 0) return "";
    const entries: string[] = [];
    for (const [msgId, set] of byMsg) entries.push(`${msgId}=${[...set].join(",")}`);
    entries.sort();
    return entries.join("\n");
  });
  const nextMap = useMemo(() => {
    const map = new Map<string, string>();
    if (!replyingSignature) return map;
    for (const line of replyingSignature.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) map.set(line.slice(0, eq), line.slice(eq + 1));
    }
    return map;
  }, [replyingSignature]);
  const storeRef = useRef<{
    current: Map<string, string>;
    store: ThreadReplyingStore;
    listeners: Set<() => void>;
  } | null>(null);
  if (!storeRef.current) {
    const listeners = new Set<() => void>();
    const container: { current: Map<string, string>; store: ThreadReplyingStore; listeners: Set<() => void> } = {
      current: nextMap,
      listeners,
      store: {
        get: (messageId) => container.current.get(messageId) ?? "",
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    };
    storeRef.current = container;
  } else {
    storeRef.current.current = nextMap;
  }
  useLayoutEffect(() => {
    const entry = storeRef.current;
    if (!entry) return;
    entry.current = nextMap;
    for (const listener of entry.listeners) listener();
  }, [nextMap]);
  return <ThreadReplyingContext.Provider value={storeRef.current.store}>{children}</ThreadReplyingContext.Provider>;
}

function ThreadReplyingRow({ messageId, agentIds }: { messageId: string; agentIds: string }) {
  const { t } = useTranslation();
  const actors = useActors();
  const isOpen = useIsThreadOpen(messageId);
  if (!agentIds) return null;
  const people = agentIds.split(",").map((id) => ({ type: "agent" as const, id }));
  return (
    <OpenThread threadId={messageId} className="thread-line" pressed={isOpen}>
      <ThreadLineBody
        people={people}
        label={t("threads.line.replying", {
          count: people.length,
          names: joinNames(
            people.map((p) => actors.name(p)),
            t,
          ),
        })}
      />
    </OpenThread>
  );
}

function ThreadReplyingFromStore({ store, messageId }: { store: ThreadReplyingStore; messageId: string }) {
  const agentIds = useSyncExternalStore(
    store.subscribe,
    () => store.get(messageId),
    () => store.get(messageId),
  );
  return <ThreadReplyingRow messageId={messageId} agentIds={agentIds} />;
}

function ThreadReplyingFallback({ messageId, channelId }: { messageId: string; channelId: string }) {
  const agentIds = useStreamsStructural((s) =>
    [
      ...new Set(
        runsInChannel(s, channelId)
          .filter((r) => repliesUnder(r, messageId))
          .map((r) => r.agentId),
      ),
    ].join(","),
  );
  return <ThreadReplyingRow messageId={messageId} agentIds={agentIds} />;
}

/**
 * Under a message in a channel (ADR 0214 / 0261), while its agents answer in a thread and no reply exists yet:
 * "Ada está respondendo na thread", opening the thread. Once a reply lands, the thread's own line takes its place.
 */
export function ThreadReplyingLine({ messageId, channelId }: { messageId: string; channelId: string }) {
  const store = useContext(ThreadReplyingContext);
  if (store) return <ThreadReplyingFromStore store={store} messageId={messageId} />;
  return <ThreadReplyingFallback messageId={messageId} channelId={channelId} />;
}

/**
 * The root of a thread made from a range. In context: "Este trecho virou
 * contexto da thread …" under the range. Moved: the stub "N mensagens
 * movidas para a thread …". Never a normal message.
 */
export function ThreadStartLine({
  message,
  start,
  thread,
}: {
  message: Message;
  start: ThreadStartMeta;
  thread?: ThreadInfo;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const title = thread ? threadTitle(thread) : start.title;
  const moved = thread?.context?.moved ?? start.moved;
  const open = (
    <Button size="sm" variant={moved ? "default" : "ghost"} asChild>
      <OpenThread threadId={message.id}>
        <Icon name="thread" size={16} />
        {t("threads.line.open")}
      </OpenThread>
    </Button>
  );
  if (moved) {
    const count = start.movedCount || thread?.replyCount || start.count;
    return (
      <div className="thread-stub" data-message-id={message.id}>
        <span className="thread-stub__icon" aria-hidden="true">
          <Icon name="thread" size={16} />
        </span>
        <span className="thread-stub__text">
          {t("threads.line.moved", { count, title })}
          <small>
            {t("threads.line.by", {
              name: dir.authorName(message.author, message.meta),
              time: formatTime(i18n.language, message.createdAt),
            })}
          </small>
        </span>
        {open}
      </div>
    );
  }
  // In context: one quiet line, its link as text (the range above stays the conversation).
  return (
    <div className="thread-marker ac-iconline" data-message-id={message.id}>
      <Icon name="link" size={14} />
      <span>{t("threads.line.context", { title })}</span>
      <span aria-hidden="true">·</span>
      <OpenThread className="thread-marker__open" threadId={message.id}>
        {t("threads.line.open")}
      </OpenThread>
    </div>
  );
}

/**
 * A closed thread is one compact line in its channel: "Thread fechada · título · N mensagens". `under`: under its
 * root, which stays (a thread that closed by itself), in place of its replies' line.
 */
export function ClosedThreadLine({ thread, under }: { thread: ThreadInfo; under?: boolean }) {
  const { t } = useTranslation();
  return (
    <div
      className={under ? "thread-closed thread-closed--under" : "thread-closed"}
      {...(under ? {} : { "data-message-id": thread.id })}
    >
      <span className="thread-closed__text ac-iconline">
        <Icon name="check" size={16} />
        <span>{t("threads.line.closed", { title: threadTitle(thread), count: threadMessageCount(thread) })}</span>
      </span>
      <span className="thread-closed__actions">
        <Button variant="link" asChild>
          <OpenThread threadId={thread.id}>{t("threads.line.openShort")}</OpenThread>
        </Button>
        <Button variant="link" asChild>
          <OpenThread threadId={thread.id} reply>
            {t("threads.line.reply")}
          </OpenThread>
        </Button>
      </span>
    </div>
  );
}

/** Under the timeline: archived threads aren't shown here, and where to find them. */
export function ArchivedThreadsNote({ channelId, count }: { channelId: string; count: number }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  if (count === 0) return null;
  return (
    <div className="thread-closed thread-closed--quiet">
      <span className="thread-closed__text ac-iconline">
        <Icon name="archiveBox" size={16} />
        <span>{t("threads.line.archived", { count })}</span>
      </span>
      <span className="thread-closed__actions">
        <Button variant="link" asChild>
          <Link to="/org/$orgId/threads" params={{ orgId: org.id }} search={{ tab: "archived", channel: channelId }}>
            {t("threads.line.see")}
          </Link>
        </Button>
      </span>
    </div>
  );
}

/**
 * The conversation header's "Threads" / "Conversas paralelas" trigger: shows the thread count badge and opens
 * `ChannelThreadsPanel` in the conversation's side pane (or a standalone `SidePanel` outside `ChannelPage`).
 */
export function ChannelThreadsButton({
  channelId,
  channelName,
  onOpen,
}: {
  channelId: string;
  /** Groups have a public name. A DM never shows its internal channel name. */
  channelName?: string;
  /** Called right before opening (e.g. closing the mobile members sheet). */
  onOpen?: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const actions = useChannelActions();
  const panelControl = useChannelThreadsPanel();
  const [ownOpen, setOwnOpen] = useState(false);
  const dm = channelName === undefined;
  const title = t(dm ? "threads.popover.direct" : "threads.popover.title");
  const list = useChannelThreads(org.id, channelId, "all");
  const threads = list.data?.threads ?? [];
  const more = Boolean(list.data?.nextCursor);
  const count = more ? t("threads.popover.many", { count: threads.length }) : String(threads.length);
  const open = panelControl ? panelControl.open : ownOpen;
  const handlePress = () => {
    if (!open) onOpen?.();
    if (panelControl) panelControl.toggle();
    else setOwnOpen((o) => !o);
  };
  return (
    <>
      <button
        type="button"
        className={`ac-btn ac-btn--ghost ac-btn--icon channel__icon ${dm ? "dm-threads" : "channel__threads"}`}
        aria-label={dm ? title : t("threads.popover.button", { count: threads.length })}
        aria-pressed={open}
        aria-expanded={open}
        title={title}
        onClick={handlePress}
      >
        <Icon name="thread" />
        {threads.length > 0 && <CountBadge className="channel__icon-count">{count}</CountBadge>}
      </button>
      {!panelControl && ownOpen && (
        <SidePanel
          label={dm ? title : t("threads.popover.label", { channel: channelName })}
          onClose={() => setOwnOpen(false)}
        >
          <ChannelThreadsPanel
            channelId={channelId}
            channelName={channelName}
            onClose={() => setOwnOpen(false)}
            onOpenThread={(threadId) => {
              setOwnOpen(false);
              actions?.openThread?.(threadId);
            }}
          />
        </SidePanel>
      )}
    </>
  );
}
