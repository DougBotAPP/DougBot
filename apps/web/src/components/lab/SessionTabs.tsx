/*
 * The lab's session tabs in a conversation's header (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26), on
 * production's conversation sessions (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-10): the
 * conversation's sessions as a browser's tabs. New tabs select a private channel locally. Historical tabs still
 * reopen their latest stretch (`sessionRootKey`); "+" opens a new one at the end; "×" closes a tab (the one in
 * front gives way to its right neighbour, else its left), nothing is deleted and a closed tab with anything in it is
 * listed under "⌄", which opens it again as a tab. Which tabs are open is kept on this device. A tab's menu (a right
 * click, the menu key) renames it for everyone in the conversation (addendum 2026-12-11), as F2 and a double click do,
 * and closes it. A server without sessions shows none of it.
 */

import {
  type ConversationSession,
  messagesQuery,
  SESSION_TITLE_MAX,
  sessionOfRun,
  sessionTitle,
  useBotsUsage,
  useRenameSession,
  useReopenSession,
  useSessions,
  useStartSession,
} from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { formatShortDate } from "@dougbot/client/lib/format";
import { sessionFresh } from "@dougbot/client/lib/session-fresh";
import {
  closeSessionTab,
  FIRST_SESSION_KEY,
  openSessionTab,
  resolveSessionTabs,
  type SessionTab,
  sessionRootKey,
} from "@dougbot/client/lib/session-tabs";
import { usageLine } from "@dougbot/client/lib/usage";
import { Icon, Menu, MenuHeading, MenuItem, MenuSeparator } from "@dougbot/ui";
import { useQuery } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { onScreen } from "@/chat/on-screen";
import { RenameField } from "@/components/RenameField";
import { type DmTabs, tabSessions } from "@/hooks/useDmTabs";
import { type MenuEntry, openContextMenu } from "@/lib/context-menu";
import { storedSessionTabs, storeSessionTabs } from "@/lib/session-tabs-store";
import { useToast } from "@/lib/toast";
import { useChannelRealtime, useStreamsStructural } from "@/realtime/context";
import { useOrg } from "../org-context";

/** A run at work: an inactive tab it belongs to shows a dot. */
const AT_WORK = new Set(["running", "queued", "thinking", "waiting_approval"]);

/** Horizontal pointer travel before a press becomes a strip pan (CSS px). */
const PAN_SLOP = 5;
/** Share of the strip's visible width scrolled by a single arrow click. */
const SCROLL_STEP_RATIO = 0.7;
const MIN_SCROLL_STEP = 120;

const sameKeys = (a: readonly string[] | null, b: readonly string[]) =>
  a !== null && a.length === b.length && a.every((k, i) => k === b[i]);

const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  (document.documentElement.hasAttribute("data-simple-mode") ||
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true);

/** Updates `scrollLeft` immediately without fighting CSS `scroll-behavior: smooth`. */
function setInstantScrollLeft(el: HTMLElement, next: number) {
  const prev = el.style.scrollBehavior;
  el.style.scrollBehavior = "auto";
  el.scrollLeft = next;
  el.style.scrollBehavior = prev;
}

/** Whether `tabEl`'s full pill sits inside the strip's visible area (clear of edge fades when wide enough). */
function isTabVisibleInStrip(strip: HTMLElement, tabEl: HTMLElement) {
  const pill = tabEl.closest<HTMLElement>(".lab-sessions__tab") ?? tabEl;
  const stripRect = strip.getBoundingClientRect();
  const pillRect = pill.getBoundingClientRect();
  if (stripRect.width <= 0 || pillRect.width <= 0) return true;
  const pad = stripRect.width > pillRect.width + 64 ? 28 : 4;
  return pillRect.left >= stripRect.left + pad && pillRect.right <= stripRect.right - pad;
}

/** Centers `tabEl`'s pill inside `strip` without scrolling outer containers; falls back to `scrollIntoView`. */
function scrollTabIntoView(strip: HTMLElement, tabEl: HTMLElement, behavior: ScrollBehavior) {
  const pill = tabEl.closest<HTMLElement>(".lab-sessions__tab") ?? tabEl;
  const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
  if (maxScroll > 1) {
    const stripRect = strip.getBoundingClientRect();
    const pillRect = pill.getBoundingClientRect();
    if (stripRect.width > 0 && pillRect.width > 0) {
      const pillLeft = pillRect.left - stripRect.left + strip.scrollLeft;
      const target = Math.max(0, Math.min(maxScroll, pillLeft - (strip.clientWidth - pillRect.width) / 2));
      if (behavior === "auto" || typeof strip.scrollTo !== "function") {
        setInstantScrollLeft(strip, target);
      } else {
        strip.scrollTo({ left: target, behavior });
      }
      return;
    }
  }
  tabEl.scrollIntoView?.({ block: "nearest", inline: "center", behavior });
}

function BackgroundTab({ orgId, channelId }: { orgId: string; channelId: string }) {
  useChannelRealtime(orgId, channelId, true);
  return null;
}

type TabProps = { channelId: string; name: string; parallel?: DmTabs };
export function SessionTabs({ channelId, name, parallel }: TabProps) {
  // Its place in the header, until the directory says what each tab is.
  if (parallel?.partial) return <div className="lab-sessions" aria-busy="true" />;
  // A conversation's tabs are its own: another conversation starts from what it kept.
  return <SessionTabStrip key={channelId} channelId={channelId} name={name} parallel={parallel} />;
}

function SessionTabStrip({ channelId, name, parallel }: TabProps) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const api = useApi();
  const toast = useToast();
  const userId = me.user.id;
  const sessions = useSessions(org.id, channelId);
  const start = useStartSession(org.id, channelId);
  const reopen = useReopenSession(org.id, channelId);
  const rename = useRenameSession(org.id, channelId);
  // The tab whose name is being typed, by its key.
  const [renaming, setRenaming] = useState<string | null>(null);
  const [kept, setKept] = useState<string[] | null>(() => storedSessionTabs(userId, org.id, channelId));
  // The tab in front being closed: left out while the switch away from it is on its way.
  const [closing, setClosing] = useState<string | null>(null);
  const list = useMemo(
    () => (parallel ? tabSessions(sessions.data ?? [], channelId, parallel) : (sessions.data ?? [])),
    [sessions.data, parallel, channelId],
  );
  const current = list.find((s) => s.current) ?? null;
  const activeUnused = parallel?.entries.find((t) => t.id === parallel.active)?.used === false;
  const needsFresh = Boolean(current && current.messages === 0 && current.spans.length === 0);
  // Narrow primitive selector: avoids subscribing the header tab strip to every streaming message delta.
  const messageFlags = useQuery({
    ...messagesQuery(api, org.id, parallel?.active ?? channelId),
    enabled: activeUnused || needsFresh,
    select: (loaded) => {
      const hasFirstPost = activeUnused
        ? loaded.some((m) => !m.local && !m.threadId && m.author.type === "person")
        : false;
      const isFresh = needsFresh ? sessionFresh(current, loaded) : false;
      return `${hasFirstPost ? 1 : 0}:${isFresh ? 1 : 0}`;
    },
  }).data;
  const child = (s: ConversationSession) => (s.id && parallel?.entries.some((t) => t.id === s.id) ? s.id : null);
  const needsTitle = activeUnused && (messageFlags?.startsWith("1:") ?? false);
  const activeId = parallel?.active;
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh once on the first persisted message.
  useEffect(() => {
    if (needsTitle) parallel?.refresh();
  }, [needsTitle, activeId]);
  const { tabs, closed, openKeys, currentRoot } = useMemo(
    () => resolveSessionTabs({ sessions: list, storedKeys: kept, closing }),
    [list, kept, closing],
  );
  const [closedMenuOpen, setClosedMenuOpen] = useState(false);
  const bots = useBotsUsage(org.id, channelId, { enabled: closedMenuOpen && closed.length > 0 });

  const keep = (keys: string[]) => {
    setKept(keys);
    storeSessionTabs(userId, org.id, channelId, keys);
  };
  // What the server says now (a "+", another device, a tab gone) is kept once the list was read.
  useEffect(() => {
    if (!sessions.data || sameKeys(kept, openKeys)) return;
    setKept(openKeys);
    storeSessionTabs(userId, org.id, channelId, openKeys);
  }, [sessions.data, kept, openKeys, userId, org.id, channelId]);

  // The runs at work here, as one string so the selector is stable.
  const runIds = useStreamsStructural((s) =>
    Object.values(s.runs)
      .filter((r) => r.channelId === channelId && !r.threadId && AT_WORK.has(r.status))
      .map((r) => r.runId)
      .sort()
      .join(","),
  );
  const workingChannels = useStreamsStructural((s) =>
    Object.values(s.runs)
      .filter((r) => !r.threadId && AT_WORK.has(r.status))
      .map((r) => r.channelId)
      .sort()
      .join(","),
  );
  const busyRoots = useMemo(() => {
    const roots = new Set<string>();
    const legacy = sessions.data ?? [];
    if (parallel) for (const id of workingChannels.split(",")) if (id) roots.add(id);
    for (const runId of runIds ? runIds.split(",") : []) {
      const home = sessionOfRun(legacy, runId) ?? legacy.find((s) => s.current);
      if (!home && parallel) roots.add(FIRST_SESSION_KEY);
      const full = home && list.find((s) => s.id === home.id && s.startedAt === home.startedAt);
      if (full) roots.add(sessionRootKey(full, list));
    }
    return roots;
  }, [runIds, list, sessions.data, parallel, workingChannels]);

  // Past the width the tabs scroll sideways: edge fades, scroll arrows, pointer panning, wheel scroll, and menu access.
  const stripRef = useRef<HTMLDivElement>(null);
  const lastWidthRef = useRef<number | null>(null);
  const didMountRef = useRef(false);
  const panRef = useRef<{ pointerId: number; startX: number; startScrollLeft: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);
  const [more, setMore] = useState({ start: false, end: false });
  const [panning, setPanning] = useState(false);
  const tabKeys = openKeys.join(",");
  const tabSignature = tabs.map((tab) => `${tab.rootKey}:${tab.session?.name ?? tab.session?.title ?? ""}`).join("|");

  const syncMore = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const startMore = maxScroll > 1 && el.scrollLeft > 1;
    const endMore = maxScroll > 1 && el.scrollLeft < maxScroll - 1;
    setMore((now) => (now.start === startMore && now.end === endMore ? now : { start: startMore, end: endMore }));
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again when the tabs or their titles change.
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const onResize = () => {
      syncMore();
      const width = el.clientWidth;
      const prev = lastWidthRef.current;
      lastWidthRef.current = width;
      if (width !== prev && el.scrollWidth > width + 1) {
        const active = el.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
        if (active && !isTabVisibleInStrip(el, active)) {
          scrollTabIntoView(el, active, "auto");
          syncMore();
        }
      }
    };
    const onWheel = (e: WheelEvent) => {
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      if (maxScroll <= 1) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
      if (delta === 0) return;
      const next = Math.max(0, Math.min(maxScroll, el.scrollLeft + delta));
      if (Math.abs(next - el.scrollLeft) < 0.5) return;
      e.preventDefault();
      setInstantScrollLeft(el, next);
      syncMore();
    };
    let scrollFrame: number | null = null;
    const onScroll = () => {
      if (typeof requestAnimationFrame === "undefined") {
        syncMore();
        return;
      }
      if (scrollFrame !== null) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = null;
        syncMore();
      });
    };
    lastWidthRef.current = null;
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("resize", onResize);
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onResize);
    if (watch) watch.observe(el);
    else onResize();
    return () => {
      if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      window.removeEventListener("resize", onResize);
      watch?.disconnect();
    };
  }, [tabKeys, tabSignature, syncMore]);

  // The tab in front stays in sight whenever it or the open tabs change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: looked at again when the tab in front or the tabs change.
  useLayoutEffect(() => {
    const el = stripRef.current;
    // ResizeObserver handles the initial strip after layout, including an overflowing first selection.
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    if (!el || el.scrollWidth <= el.clientWidth + 1) return;
    const active = el.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (active) {
      const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
      scrollTabIntoView(el, active, behavior);
      syncMore();
    }
  }, [currentRoot, tabKeys, syncMore]);

  if (!api.sessions) return null;

  const overflowing = more.start || more.end;
  const showMenu = closed.length > 0 || overflowing;
  const menuLabel = overflowing ? t("lab.sessionsTabs") : t("lab.sessions");

  const scrollStripBy = (direction: -1 | 1) => {
    const el = stripRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    if (maxScroll <= 1) return;
    const step = Math.max(MIN_SCROLL_STEP, Math.round(el.clientWidth * SCROLL_STEP_RATIO));
    const target = Math.max(0, Math.min(maxScroll, el.scrollLeft + direction * step));
    const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
    if (behavior === "auto" || typeof el.scrollTo !== "function") {
      setInstantScrollLeft(el, target);
    } else {
      el.scrollTo({ left: target, behavior });
    }
    syncMore();
  };

  const onStripPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.pointerType === "touch" || renaming !== null) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest(".lab-sessions__close, input")) return;
    const el = stripRef.current;
    if (!el || el.scrollWidth <= el.clientWidth + 1) return;
    panRef.current = { pointerId: e.pointerId, startX: e.clientX, startScrollLeft: el.scrollLeft, moved: false };
  };
  const onStripPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    const el = stripRef.current;
    if (!pan || !el || pan.pointerId !== e.pointerId) return;
    const dx = e.clientX - pan.startX;
    if (!pan.moved) {
      if (Math.abs(dx) < PAN_SLOP) return;
      pan.moved = true;
      setPanning(true);
      try {
        el.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore capture errors for synthetic pointer events.
      }
    }
    e.preventDefault();
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const next = Math.max(0, Math.min(maxScroll, pan.startScrollLeft - dx));
    setInstantScrollLeft(el, next);
    syncMore();
  };
  const finishPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    const el = stripRef.current;
    if (!pan || pan.pointerId !== e.pointerId) return;
    panRef.current = null;
    try {
      if (el?.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore release errors when capture was never established.
    }
    if (pan.moved) {
      setPanning(false);
      suppressClickRef.current = true;
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
  };
  const onStripClickCapture = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    e.preventDefault();
    e.stopPropagation();
  };

  const fresh = needsFresh && (messageFlags ? messageFlags.endsWith(":1") : true);
  // A switch of tab shows at once and goes to the server in order (`useReopenSession`): only a "+" on its way holds.
  const busy = start.isPending || parallel?.busy || (parallel && !sessions.data);
  const failed = (e: unknown) => toast.show(errorText(t, e), "error");
  const titleOf = (tab: SessionTab) => {
    const s = tab.session;
    if (!s) return t("lab.sessionFirst");
    if ((tab.current ? fresh : tab.isEmpty) && !s.name) return t("lab.sessionNew");
    return (
      sessionTitle(s)?.trim() || (tab.rootKey === FIRST_SESSION_KEY ? t("lab.sessionFirst") : t("lab.sessionUntitled"))
    );
  };
  const listTitle = (s: ConversationSession) =>
    sessionTitle(s)?.trim() || (s.id === null ? t("lab.sessionFirst") : t("lab.sessionUntitled"));
  // A lone tab closes only when it is an empty new one and there is somewhere to go back to.
  const closable = tabs.length > 1 || (tabs.length === 1 && fresh && closed.length > 0);

  const activate = (s: ConversationSession, rollback?: () => void) => {
    const id = child(s);
    if (parallel && (id || sessions.data?.some((item) => item.current && item.id === s.id) || !sessions.data?.length)) {
      parallel.select(id ?? channelId);
      setClosing(null);
      return;
    }
    reopen.mutate(s.id, {
      onSuccess: () => parallel?.select(channelId),
      onError: (e) => {
        rollback?.();
        failed(e);
      },
      onSettled: () => setClosing(null),
    });
  };
  const goTo = (tab: SessionTab) => {
    if (tab.current || !tab.session || busy) return;
    activate(tab.session);
  };
  const close = (tab: SessionTab) => {
    if (!closable || busy) return;
    const { openKeys: rest, next } = closeSessionTab(openKeys, tab.rootKey, currentRoot);
    if (!tab.current) {
      keep(rest);
      return;
    }
    const nextTab = next ? tabs.find((x) => x.rootKey === next) : undefined;
    const target = nextTab?.session ?? (next ? null : (closed[0] ?? null));
    if (!target) return;
    const before = openKeys;
    keep(nextTab ? rest : openSessionTab(rest, sessionRootKey(target, list)));
    setClosing(tab.rootKey);
    activate(target, () => keep(before));
  };
  // A tab is named once it has a session (a conversation that never had a boundary has none to name).
  const nameable = (tab: SessionTab) =>
    Boolean(tab.session && api.sessions?.rename && (!parallel || tab.session.id || sessions.data?.length));
  const named = (tab: SessionTab, typed: string | null) => {
    setRenaming(null);
    const s = tab.session;
    if (typed === null || !s) return;
    const next = typed.replace(/\s+/g, " ").trim();
    // Unchanged: nothing to ask. Blank gives a named tab back its first line.
    if (next === (sessionTitle(s)?.trim() ?? "") && (next !== "" || !s.name)) return;
    const id = child(s);
    if (id && parallel) void parallel.rename(id, next).catch(failed);
    else rename.mutate({ sessionId: s.id, title: next }, { onError: failed });
  };
  const menuOf = (tab: SessionTab): MenuEntry[] => [
    ...(nameable(tab)
      ? [
          {
            kind: "item" as const,
            id: "rename",
            label: t("lab.sessionRename"),
            icon: "edit" as const,
            run: () => setRenaming(tab.rootKey),
          },
        ]
      : []),
    ...(closable
      ? [
          {
            kind: "item" as const,
            id: "close",
            label: t("lab.sessionCloseTab"),
            icon: "close" as const,
            disabled: busy,
            run: () => close(tab),
          },
        ]
      : []),
  ];
  /** `opener`: the tab the keys were on, which gets them back when the menu closes. */
  const openMenu = (tab: SessionTab, x: number, y: number, opener?: HTMLElement) => {
    const entries = menuOf(tab);
    if (entries.length) openContextMenu(x, y, entries, undefined, opener);
  };
  const newTab = () =>
    parallel
      ? void parallel.create().catch(failed)
      : start.mutate(undefined, {
          onSuccess: ({ session }) => {
            if (session) keep(openSessionTab(openKeys, sessionRootKey(session, [session])));
            onScreen(".ac-composer textarea")?.focus();
          },
          onError: failed,
        });
  const onStripKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    const el = stripRef.current;
    const all = [...(el?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    if (!el || all.length === 0) return;
    const at = all.indexOf(document.activeElement as HTMLElement);
    const from = at < 0 ? all.findIndex((node) => node.getAttribute("aria-selected") === "true") : at;
    const to =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? all.length - 1
          : (from + (e.key === "ArrowRight" ? 1 : -1) + all.length) % all.length;
    const target = all[to];
    if (!target) return;
    e.preventDefault();
    target.focus({ preventScroll: true });
    scrollTabIntoView(el, target, prefersReducedMotion() ? "auto" : "smooth");
    syncMore();
  };
  const newLabel = t("lab.sessionNewWith", { name });

  return (
    <div className="lab-sessions" data-overflowing={overflowing || undefined}>
      {parallel &&
        [...new Set(tabs.map((tab) => (tab.session && child(tab.session)) || channelId))]
          .filter((id) => id !== parallel.active)
          .map((id) => <BackgroundTab key={id} orgId={org.id} channelId={id} />)}
      {overflowing && (
        <button
          type="button"
          className="lab-sessions__btn lab-sessions__scroll"
          aria-label={t("lab.sessionsScrollPrev")}
          title={t("lab.sessionsScrollPrev")}
          disabled={!more.start}
          onClick={() => scrollStripBy(-1)}
        >
          <Icon name="chevronLeft" size={16} />
        </button>
      )}
      <div
        ref={stripRef}
        className="lab-sessions__strip"
        role="tablist"
        aria-label={t("lab.sessionsTabs")}
        data-overflowing={overflowing || undefined}
        data-panning={panning || undefined}
        data-more-start={more.start || undefined}
        data-more-end={more.end || undefined}
        onKeyDown={onStripKey}
        onPointerDown={onStripPointerDown}
        onPointerMove={onStripPointerMove}
        onPointerUp={finishPan}
        onPointerCancel={finishPan}
        onLostPointerCapture={finishPan}
        onClickCapture={onStripClickCapture}
      >
        {tabs.map((tab) => {
          const title = titleOf(tab);
          const working = !tab.current && busyRoots.has(tab.rootKey);
          return (
            <div
              key={tab.rootKey}
              className="lab-sessions__tab"
              role="presentation"
              data-active={tab.current || undefined}
            >
              {renaming === tab.rootKey && tab.session ? (
                <span className="lab-sessions__select" data-renaming="">
                  <Icon name="thread" size={16} />
                  <RenameField
                    name={sessionTitle(tab.session)?.trim() ?? ""}
                    label={t("lab.sessionRenameLabel")}
                    className="lab-sessions__rename"
                    maxLength={SESSION_TITLE_MAX}
                    minSize={8}
                    onDone={(typed) => named(tab, typed)}
                  />
                </span>
              ) : (
                <button
                  type="button"
                  role="tab"
                  className="lab-sessions__select"
                  aria-selected={tab.current}
                  tabIndex={tab.current ? 0 : -1}
                  title={title}
                  onClick={() => goTo(tab)}
                  onMouseDown={(e) => {
                    if (e.button === 1) e.preventDefault();
                  }}
                  onAuxClick={(e) => {
                    if (e.button !== 1 || !closable) return;
                    e.preventDefault();
                    close(tab);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openMenu(tab, e.clientX, e.clientY);
                  }}
                  onDoubleClick={() => nameable(tab) && setRenaming(tab.rootKey)}
                  onKeyDown={(e) => {
                    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                      e.preventDefault();
                      const r = e.currentTarget.getBoundingClientRect();
                      openMenu(tab, r.left, r.bottom, e.currentTarget);
                    } else if (e.key === "F2" && nameable(tab)) {
                      e.preventDefault();
                      setRenaming(tab.rootKey);
                    }
                  }}
                >
                  <Icon name="thread" size={16} />
                  {working && <span className="lab-sessions__dot" aria-hidden="true" />}
                  <span className="lab-sessions__title">{title}</span>
                </button>
              )}
              {closable && (
                <button
                  type="button"
                  className="lab-sessions__close"
                  aria-label={`${t("lab.sessionCloseTab")}: ${title}`}
                  title={t("lab.sessionCloseTab")}
                  tabIndex={tab.current ? 0 : -1}
                  disabled={busy}
                  onClick={() => close(tab)}
                >
                  <Icon name="close" size={14} />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {overflowing && (
        <button
          type="button"
          className="lab-sessions__btn lab-sessions__scroll"
          aria-label={t("lab.sessionsScrollNext")}
          title={t("lab.sessionsScrollNext")}
          disabled={!more.end}
          onClick={() => scrollStripBy(1)}
        >
          <Icon name="chevronRight" size={16} />
        </button>
      )}
      <button
        type="button"
        className="lab-sessions__btn"
        aria-label={newLabel}
        title={fresh ? t("lab.sessionAlreadyNew") : newLabel}
        disabled={fresh || busy}
        onClick={newTab}
      >
        <Icon name="plus" size={18} />
      </button>
      {showMenu && (
        <Menu
          align="end"
          label={menuLabel}
          onOpenChange={setClosedMenuOpen}
          trigger={
            <button type="button" className="lab-sessions__btn" aria-label={menuLabel} title={menuLabel}>
              <Icon name="chevronDown" size={18} />
            </button>
          }
        >
          {bots.data?.bots.map((bot) => {
            const amount = usageLine(t, i18n.language, bot.usage);
            return amount ? (
              <div key={bot.agentId} className="lab-sessions__bot">
                <b>{bot.name}</b> · {amount} · {t("usageSummary.last7Days")}
              </div>
            ) : null;
          })}
          {overflowing && (
            <>
              {closed.length > 0 && <MenuHeading>{t("lab.sessionsOpen")}</MenuHeading>}
              {tabs.map((tab) => {
                const title = titleOf(tab);
                const working = !tab.current && busyRoots.has(tab.rootKey);
                return (
                  <MenuItem
                    key={tab.rootKey}
                    icon="thread"
                    current={tab.current}
                    hint={working ? <span className="lab-sessions__dot" aria-hidden="true" /> : undefined}
                    onSelect={() => {
                      if (tab.current) {
                        const el = stripRef.current;
                        const activeEl = el?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
                        if (el && activeEl) {
                          scrollTabIntoView(el, activeEl, prefersReducedMotion() ? "auto" : "smooth");
                          syncMore();
                        }
                        return;
                      }
                      goTo(tab);
                    }}
                  >
                    {title}
                  </MenuItem>
                );
              })}
              {closed.length > 0 && (
                <>
                  <MenuSeparator />
                  <MenuHeading>{t("lab.sessions")}</MenuHeading>
                </>
              )}
            </>
          )}
          {closed.map((s) => (
            <MenuItem
              key={s.id ?? "first"}
              icon="thread"
              description={formatShortDate(i18n.language, s.startedAt)}
              onSelect={() => {
                keep(openSessionTab(openKeys, sessionRootKey(s, list)));
                activate(s);
              }}
            >
              {listTitle(s)}
            </MenuItem>
          ))}
        </Menu>
      )}
    </div>
  );
}
