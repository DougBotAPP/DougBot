import type { Actor, ThreadActor, ThreadInfo } from "@dougbot/client";
import { runsInChannel, useChannelThreads } from "@dougbot/client";
import { type ThreadWorkState, threadWorkState, threadWorkTone, threadWorkWord } from "@dougbot/client/lib/agent-work";
import { relativeTime } from "@dougbot/client/lib/format";
import { STATUS_ICON } from "@dougbot/client/lib/issues";
import { previewBody } from "@dougbot/client/lib/message-body";
import { threadMessageCount, threadStatus, threadTitle } from "@dougbot/client/lib/threads";
import {
  AvatarStack,
  Button,
  CountBadge,
  EmptyState,
  Icon,
  Menu,
  MenuItem,
  MenuSeparator,
  SearchField,
  Segmented,
} from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar, AgentSpinner } from "@/components/AgentAvatar";
import { actorKey, useActors } from "@/components/actors";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { WaitMark } from "@/components/RequestCard";
import { useEscClose } from "@/hooks/useEscClose";
import { useWindowRange } from "@/hooks/useWindowRange";
import { useStreamsStructural } from "@/realtime/context";
import { useThreadControls } from "./ThreadBits";
import "./threads.css";

export type ThreadsPanelTab = "all" | "working" | "archived";

export interface ThreadsPanelFilter {
  tab: ThreadsPanelTab;
  q: string;
}

/** Accent- and case-insensitive normalization for instant local filtering. */
const fold = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

const participantsOf = (thread: ThreadInfo): Actor[] =>
  thread.participants.flatMap((p) => (p.id && p.type !== "app" ? [{ type: p.type, id: p.id }] : []));

const actorOf = (a: ThreadActor): Actor => ({
  type: a.type === "agent" ? "agent" : "person",
  id: a.id ?? "",
});

const isThreadActive = (th: ThreadInfo, liveAgents: ReadonlyMap<string, string>) =>
  th.state === "open" && Boolean(threadWorkState(th, liveAgents.has(th.id)));

/**
 * A conversation's threads / parallel conversations in the side pane (`SidePanel`), replacing the cramped header
 * popover: search, status filter when relevant, full-width cards with participant faces, actionable state only
 * (quiet open threads never repeat "Aberta"), last-message preview, one-click and bulk settle ("Limpar"), and a
 * link to the full Threads page. Clicking a card opens that thread in the same panel with a back step to this list.
 */
export function ChannelThreadsPanel({
  channelId,
  channelName,
  hidden,
  filter,
  onFilterChange,
  onClose,
  onOpenThread,
}: {
  channelId: string;
  /** Groups have a public name. A DM never shows its internal channel name. */
  channelName?: string;
  /** A thread opened from this list is in front of it in the same panel. */
  hidden?: boolean;
  /** Controlled filter state so switching between docked list and floating thread keeps search & tab. */
  filter?: ThreadsPanelFilter;
  onFilterChange?: (next: ThreadsPanelFilter) => void;
  onClose: () => void;
  onOpenThread: (threadId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const actors = useActors();
  const dm = channelName === undefined;
  const title = dm ? t("threads.popover.direct") : t("threads.popover.in", { channel: channelName });
  const [ownFilter, setOwnFilter] = useState<ThreadsPanelFilter>({ tab: "all", q: "" });
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const tab = filter?.tab ?? ownFilter.tab;
  const q = filter?.q ?? ownFilter.q;
  const setTab = (next: ThreadsPanelTab) => {
    setPicked(new Set());
    if (onFilterChange) onFilterChange({ tab: next, q });
    else setOwnFilter((f) => ({ ...f, tab: next }));
  };
  const setQ = (next: string) =>
    onFilterChange ? onFilterChange({ tab, q: next }) : setOwnFilter((f) => ({ ...f, q: next }));
  const query = useDeferredValue(fold(q.trim()));
  const openerIdRef = useRef<string | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const controls = useThreadControls();

  // Esc exits selection mode first; a second Esc closes the panel.
  useEscClose(
    hidden
      ? undefined
      : selecting
        ? () => {
            setSelecting(false);
            setPicked(new Set());
          }
        : onClose,
  );

  // Returning from a thread opened from this list puts focus back on its card.
  useEffect(() => {
    if (!hidden && openerIdRef.current && document.activeElement === document.body) {
      const target = panelRef.current?.querySelector<HTMLButtonElement>(
        `button[data-thread-id="${CSS.escape(openerIdRef.current)}"]`,
      );
      target?.focus({ preventScroll: true });
    }
  }, [hidden]);

  const list = useChannelThreads(org.id, channelId, "all");
  const archived = useChannelThreads(org.id, channelId, "archived", !hidden);

  // Live agent runs in this channel's threads, so a thread that just started working reflects it before refetch.
  const liveByThread = useStreamsStructural((s) => {
    const entries: string[] = [];
    for (const r of runsInChannel(s, channelId)) {
      if (r.threadId && r.status !== "failed") entries.push(`${r.threadId}=${r.agentId}`);
    }
    entries.sort();
    return entries.join("\n");
  });
  const liveAgents = useMemo(() => {
    const map = new Map<string, string>();
    if (!liveByThread) return map;
    for (const line of liveByThread.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0 && !map.has(line.slice(0, eq))) map.set(line.slice(0, eq), line.slice(eq + 1));
    }
    return map;
  }, [liveByThread]);

  const threads = list.data?.threads ?? [];
  const archivedThreads = archived.data?.threads ?? [];
  const more = Boolean(list.data?.nextCursor);
  const archivedCount = archivedThreads.length;

  const withLiveWork = (th: ThreadInfo): ThreadInfo =>
    liveAgents.has(th.id) && !th.working ? { ...th, working: true } : th;

  const workingThreads = useMemo(() => threads.filter((th) => isThreadActive(th, liveAgents)), [threads, liveAgents]);
  const manageable = useMemo(() => threads.filter((th) => th.canManage), [threads]);
  const idleManageable = useMemo(
    () => manageable.filter((th) => !isThreadActive(th, liveAgents)),
    [manageable, liveAgents],
  );
  const activeManageable = useMemo(
    () => manageable.filter((th) => isThreadActive(th, liveAgents)),
    [manageable, liveAgents],
  );

  const tabOptions = useMemo(() => {
    const opts: { value: ThreadsPanelTab; label: string; hint?: number }[] = [
      { value: "all", label: t("threads.tabs.all"), hint: threads.length },
    ];
    if (workingThreads.length > 0 || tab === "working") {
      opts.push({ value: "working", label: t("threads.tabs.working"), hint: workingThreads.length });
    }
    if (archivedCount > 0 || tab === "archived") {
      opts.push({ value: "archived", label: t("threads.tabs.archived"), hint: archivedCount });
    }
    return opts;
  }, [t, threads.length, workingThreads.length, archivedCount, tab]);

  const activeList = tab === "archived" ? archived : list;
  const source = tab === "archived" ? archivedThreads : tab === "working" ? workingThreads : threads;

  const visible = useMemo(() => {
    if (!query) return source;
    return source.filter((th) => {
      if (fold(threadTitle(th)).includes(query)) return true;
      const last = th.lastMessage;
      if (last) {
        const preview = previewBody(t, last.excerpt, last.meta ?? null, last.mediaKind);
        if (fold(preview).includes(query)) return true;
        if (fold(actors.name(actorOf(last.author))).includes(query)) return true;
      }
      return participantsOf(th).some((p) => fold(actors.name(p)).includes(query));
    });
  }, [source, query, t, actors]);

  const selectableVisible = useMemo(() => visible.filter((th) => th.canManage), [visible]);
  const pickedThreads = useMemo(() => selectableVisible.filter((th) => picked.has(th.id)), [selectableVisible, picked]);
  const allPicked = selectableVisible.length > 0 && pickedThreads.length === selectableVisible.length;

  const togglePick = useCallback(
    (id: string) =>
      setPicked((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    [],
  );

  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  const liveAgentsRef = useRef(liveAgents);
  liveAgentsRef.current = liveAgents;
  const handleSettleThread = useCallback((thread: ThreadInfo) => {
    const withWork = liveAgentsRef.current.has(thread.id) && !thread.working ? { ...thread, working: true } : thread;
    controlsRef.current.request([withWork], thread.state === "archived" ? "unarchive" : "archive");
  }, []);
  const handleOpenCard = useCallback(
    (threadId: string) => {
      openerIdRef.current = threadId;
      onOpenThread(threadId);
    },
    [onOpenThread],
  );
  const win = useWindowRange<HTMLDivElement>({ count: visible.length, rowHeight: 112 });

  const exitSelecting = () => {
    setSelecting(false);
    setPicked(new Set());
  };

  const settlePicked = () => {
    if (pickedThreads.length === 0) return;
    const targets = pickedThreads.map(withLiveWork);
    exitSelecting();
    controls.request(targets, tab === "archived" ? "unarchive" : "archive");
  };

  const countLabel = more
    ? t("threads.popover.many", { count: threads.length })
    : archivedCount > 0
      ? t("threads.popover.countArchived", { count: threads.length, archived: archivedCount })
      : String(threads.length);

  const showSearch = threads.length >= 4 || archivedCount > 0 || Boolean(q);
  const showTabs = tabOptions.length > 1;
  const hasFilters = Boolean(q.trim()) || tab !== "all";
  const showSettleMenu = !selecting && tab !== "archived" && manageable.length > 0;

  if (hidden) return null;

  return (
    <section ref={panelRef} className="shell__main shell__main--chat thread-panel__chat threads-panel">
      <header className="channel__header thread-head thread-head--panel threads-panel__head">
        <span className="thread-head__who" aria-hidden="true">
          <Icon name="thread" size={18} />
        </span>
        <div className="thread-head__text">
          <h1 className="channel__title thread-title">
            <span className="thread-title__text">{title}</span>
          </h1>
          {(threads.length > 0 || archivedCount > 0) && (
            <span className="channel__topic thread-head__meta">
              <span className="threads-panel__head-count">{countLabel}</span>
            </span>
          )}
        </div>
        {showSettleMenu && (
          <Menu
            align="end"
            label={t("threads.settle.menuLabel")}
            trigger={
              <Button
                size="sm"
                variant="ghost"
                icon="check"
                className="threads-panel__settle-btn"
                disabled={controls.pending}
              >
                {t("threads.settle.button")}
              </Button>
            }
          >
            {idleManageable.length > 0 && (
              <MenuItem
                icon="check"
                description={t("threads.settle.idleHint")}
                onSelect={() => controls.request(idleManageable, "archive")}
              >
                {t("threads.settle.idle", { count: idleManageable.length })}
              </MenuItem>
            )}
            {activeManageable.length > 0 && (
              <MenuItem
                icon="stop"
                description={t("threads.settle.stuckHint")}
                onSelect={() => void controls.stopAndRun(activeManageable.map(withLiveWork), "archive")}
              >
                {t("threads.settle.stuck", { count: activeManageable.length })}
              </MenuItem>
            )}
            {manageable.length > 1 && idleManageable.length > 0 && activeManageable.length > 0 && (
              <MenuItem
                icon="archiveBox"
                description={t("threads.settle.allHint")}
                onSelect={() => controls.request(manageable.map(withLiveWork), "archive")}
              >
                {t("threads.settle.all", { count: manageable.length })}
              </MenuItem>
            )}
            <MenuSeparator />
            <MenuItem
              icon="check"
              onSelect={() => {
                setPicked(new Set());
                setSelecting(true);
              }}
            >
              {t("threads.settle.select")}
            </MenuItem>
          </Menu>
        )}
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="close"
          aria-label={t("common.close")}
          title={t("common.close")}
          onClick={onClose}
        />
      </header>

      {(showSearch || showTabs) && (
        <div className="threads-panel__controls">
          {showSearch && (
            <SearchField
              size="sm"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onClear={() => setQ("")}
              clearLabel={t("filters.clearSearch")}
              placeholder={tab === "archived" ? t("threads.searchArchived") : t("threads.search")}
              aria-label={t("threads.search")}
            />
          )}
          {showTabs && (
            <Segmented
              size="sm"
              block
              label={t("threads.tabsLabel")}
              value={tab}
              onValueChange={setTab}
              options={tabOptions}
            />
          )}
        </div>
      )}

      <div className="thread-panel__page threads-panel__body">
        {activeList.isPending ? (
          <LoadingList count={4} avatar={false} />
        ) : activeList.isError && !activeList.data ? (
          <ErrorState error={activeList.error} onRetry={() => void activeList.refetch()} />
        ) : visible.length === 0 ? (
          hasFilters ? (
            <EmptyState
              size="panel"
              icon={query ? "search" : tab === "archived" ? "archiveBox" : "thread"}
              actions={
                <Button
                  size="sm"
                  onClick={() => {
                    if (onFilterChange) onFilterChange({ tab: "all", q: "" });
                    else setOwnFilter({ tab: "all", q: "" });
                  }}
                >
                  {t(query ? "threads.empty.clear" : "threads.empty.seeAll")}
                </Button>
              }
            >
              {query
                ? t("threads.empty.noResults")
                : tab === "archived"
                  ? t("threads.empty.archivedTitle")
                  : t("threads.empty.workingTitle")}
            </EmptyState>
          ) : (
            <EmptyState size="panel" icon="thread">
              {t(dm ? "threads.popover.directEmpty" : "threads.popover.empty")}
            </EmptyState>
          )
        ) : (
          <div ref={win.ref} className="threads-panel__list">
            {win.topPad > 0 && <div aria-hidden="true" style={{ height: win.topPad }} />}
            {(win.windowed ? visible.slice(win.start, win.end) : visible).map((thread) => (
              <ThreadPanelCard
                key={thread.id}
                thread={thread}
                actorName={actors.name}
                liveAgent={liveAgents.get(thread.id) ?? null}
                locale={i18n.language}
                selecting={selecting}
                picked={picked.has(thread.id)}
                busy={controls.pending}
                onTogglePick={togglePick}
                onSettle={handleSettleThread}
                onOpen={handleOpenCard}
              />
            ))}
            {win.bottomPad > 0 && <div aria-hidden="true" style={{ height: win.bottomPad }} />}
          </div>
        )}
      </div>

      <footer className="threads-panel__foot">
        {selecting ? (
          <div className="threads-panel__settle-bar">
            <Button
              size="sm"
              variant="ghost"
              disabled={selectableVisible.length === 0}
              onClick={() => setPicked(allPicked ? new Set() : new Set(selectableVisible.map((th) => th.id)))}
            >
              {allPicked ? t("threads.clearSelection") : t("threads.settle.selectAll")}
            </Button>
            <span className="threads-panel__settle-acts">
              <Button size="sm" variant="ghost" onClick={exitSelecting}>
                {t("common.cancel")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                icon={tab === "archived" ? "unarchive" : "check"}
                disabled={pickedThreads.length === 0 || controls.pending}
                onClick={settlePicked}
              >
                {t(tab === "archived" ? "threads.settle.restoreConfirm" : "threads.settle.confirm", {
                  count: pickedThreads.length,
                })}
              </Button>
            </span>
          </div>
        ) : (
          <Button size="sm" variant="ghost" asChild>
            <Link to="/org/$orgId/threads" params={{ orgId: org.id }} search={{ channel: channelId }} onClick={onClose}>
              {t("threads.popover.seeAll")}
              <Icon name="chevronRight" size={16} />
            </Link>
          </Button>
        )}
      </footer>
      {controls.dialog}
    </section>
  );
}

const ThreadPanelCard = memo(function ThreadPanelCard({
  thread,
  actorName,
  liveAgent,
  locale,
  selecting,
  picked,
  busy,
  onTogglePick,
  onSettle,
  onOpen,
}: {
  thread: ThreadInfo;
  actorName: (a: Actor) => string;
  liveAgent: string | null;
  locale: string;
  selecting: boolean;
  picked: boolean;
  busy: boolean;
  onTogglePick: (threadId: string) => void;
  onSettle: (thread: ThreadInfo) => void;
  onOpen: (threadId: string) => void;
}) {
  const { t } = useTranslation();
  const title = threadTitle(thread);
  const people = participantsOf(thread);
  const status = threadStatus(thread);
  const work: ThreadWorkState | null = thread.state === "open" ? threadWorkState(thread, Boolean(liveAgent)) : null;
  const workTone = work ? threadWorkTone(work) : null;
  const workerId = thread.worker ?? liveAgent ?? null;
  const at = thread.lastMessage?.createdAt ?? thread.lastActivityAt;
  const count = threadMessageCount(thread);
  const archived = thread.state === "archived";

  // Only show last-message preview when it adds context beyond the root title itself.
  const last = thread.lastMessage;
  const rawPreview = last ? previewBody(t, last.excerpt, last.meta ?? null, last.mediaKind).trim() : "";
  const showPreview = Boolean(last && rawPreview && fold(rawPreview) !== fold(title));
  const lastAuthorName = last ? actorName(actorOf(last.author)) : "";
  const missionAgent = thread.mission ? actorName({ type: "agent", id: thread.mission.agentId }) : "";

  const badge = work ? (
    <span className={`threads-panel__state threads-panel__state--${workTone}`}>
      {work === "needsYou" ? (
        <WaitMark still />
      ) : work === "working" ? (
        <AgentSpinner agentId={workerId} size={14} />
      ) : (
        <Icon name="clock" size={14} />
      )}
      <span>{threadWorkWord(t, work, { at: thread.laterAt, locale })}</span>
    </span>
  ) : thread.task ? (
    <span className="threads-panel__state threads-panel__state--neutral">
      <Icon name={STATUS_ICON[thread.task.status]} size={14} />
      <span>{t("threads.task.button", { number: thread.task.number })}</span>
    </span>
  ) : status === "closed" || status === "archived" ? (
    <span className="threads-panel__state threads-panel__state--neutral">
      <Icon name={status === "archived" ? "archiveBox" : "check"} size={14} />
      <span>{t(`threads.status.${status}`)}</span>
    </span>
  ) : null;

  const quickText = archived ? t("threads.actions.unarchive") : t("threads.settle.action");
  const quickTitle = archived
    ? t("threads.actions.unarchive")
    : t(work ? "threads.settle.stopOne" : "threads.settle.one", { title });

  return (
    <article
      className="threads-panel__card"
      data-tone={workTone === "you" || workTone === "working" ? workTone : undefined}
      data-dim={thread.state !== "open" || undefined}
      data-picked={picked || undefined}
    >
      <button
        type="button"
        className="threads-panel__item"
        data-thread-id={thread.id}
        aria-pressed={selecting ? picked : undefined}
        onClick={selecting ? (thread.canManage ? () => onTogglePick(thread.id) : undefined) : () => onOpen(thread.id)}
      >
        <span className="threads-panel__top">
          <span className="threads-panel__who">
            {selecting && thread.canManage ? (
              <span className="threads-panel__check" data-checked={picked || undefined} aria-hidden="true">
                {picked && <Icon name="check" size={14} />}
              </span>
            ) : people.length > 0 ? (
              <span className="threads-panel__faces" aria-hidden="true">
                <AvatarStack>
                  {people.slice(0, 3).map((p) => (
                    <ActorAvatar key={actorKey(p)} actor={p} name={actorName(p)} size="xs" framed />
                  ))}
                </AvatarStack>
              </span>
            ) : (
              <span className="threads-panel__kind" aria-hidden="true">
                <Icon name="thread" size={14} />
              </span>
            )}
            {badge}
          </span>
          <span className="threads-panel__right">
            {Boolean(thread.unread && thread.unread > 0) && <CountBadge>{thread.unread}</CountBadge>}
            <time className="threads-panel__time" dateTime={at}>
              {relativeTime(t, locale, at)}
            </time>
          </span>
        </span>

        <span className="threads-panel__title">{title}</span>

        {thread.mission ? (
          <span className="threads-panel__preview">
            <b>{t("missions.pinned.lab")}</b> ·{" "}
            {t("missions.items", { done: thread.mission.planDone, count: thread.mission.planTotal })}
            {missionAgent ? ` · ${missionAgent}` : ""}
          </span>
        ) : (
          showPreview && (
            <span className="threads-panel__preview">
              <b>{lastAuthorName}:</b> {rawPreview}
            </span>
          )
        )}

        <span className="threads-panel__meta">
          <span className="threads-panel__count">
            <Icon name="thread" size={14} />
            <span>{t("threads.messages", { count })}</span>
          </span>
          {!selecting && <Icon name="chevronRight" size={14} className="threads-panel__chev" />}
        </span>
      </button>

      {!selecting && thread.canManage && (
        <Button
          size="sm"
          variant="ghost"
          icon={archived ? "unarchive" : "check"}
          className="threads-panel__quick"
          disabled={busy}
          title={quickTitle}
          onClick={() => onSettle(thread)}
        >
          {quickText}
        </Button>
      )}
    </article>
  );
});
