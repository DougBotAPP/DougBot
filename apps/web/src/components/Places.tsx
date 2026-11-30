import type { Channel, PortalItem, ThreadInfo } from "@dougbot/client";
import {
  useChannels,
  useDms,
  useNotificationCount,
  usePortalOverview,
  usePortalToSchedule,
  useSidebarView,
  useTasksUnread,
  useThreadList,
  useVideoReviews,
} from "@dougbot/client";
import { hiddenAgentIds } from "@dougbot/client/lib/audience";
import { can } from "@dougbot/client/lib/permissions";
import { type PLACE_PATHS, PLACES, type Place, placeOfPath } from "@dougbot/client/lib/places";
import { portalTotals } from "@dougbot/client/lib/portal";
import { labShape } from "@dougbot/client/lib/simple-mode";
import { badgeCount, looksUnread } from "@dougbot/client/lib/unread";
import { Icon, type IconName, type MobilePlaceGlyph, MobileTabBar, type MobileTabItem } from "@dougbot/ui";
import { Link, useRouterState } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDirectory } from "@/hooks/useDirectory";
import { inDesktopApp } from "@/lib/desktop";
import { useNavDrawer } from "./NavDrawer";
import { useOrg } from "./org-context";
import { useHiddenTools, usePortalOn } from "./SidebarSetup";

type NavPlace = Place | "issues";

const LAB_PLACES: readonly NavPlace[] = ["conversations", "portal", "issues", "review", "tools"];

const PLACE_ICONS: Record<NavPlace, IconName> = {
  conversations: "message",
  portal: "approve",
  decisions: "decide",
  issues: "issues",
  review: "video",
  tools: "tiles",
};

/** Where each place's link goes (the router's own paths). */
const PLACE_TO = {
  conversations: "/org/$orgId/home",
  portal: "/org/$orgId/portal",
  decisions: "/org/$orgId/waiting",
  issues: "/org/$orgId/issues",
  review: "/org/$orgId/review",
  tools: "/org/$orgId/tools",
} as const satisfies Record<NavPlace, `/org/$orgId${(typeof PLACE_PATHS)[Place] | "/issues"}`>;

/**
 * The five places at the top of the desktop sidebar (docs/adr/doug-0055-redesign-vidro.md): Conversas, Portal,
 * Decisões, Revisão and Ferramentas. Kept unchanged for the desktop sidebar.
 */
export function PlacesNav({ waiting }: { waiting: number }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const drawer = useNavDrawer();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const lab = labShape(org);
  const rawHere = placeOfPath(pathname);
  const isIssues = /^\/org\/[^/]+\/issues(?:\/|$)/.test(pathname);
  const here: NavPlace | null = lab ? (isIssues ? "issues" : rawHere === "decisions" ? "review" : rawHere) : rawHere;
  const portalOn = usePortalOn();
  const hidden = useHiddenTools();
  const overview = usePortalOverview(org.id, portalOn && !hidden.includes("portal"));
  const reviews = useVideoReviews(org.id);
  const portalWaits = (() => {
    const counts = portalTotals(overview.data?.clients ?? []).counts;
    return counts.adjusting + counts.approved > 0;
  })();
  const reviewsWaiting = (reviews.data ?? []).filter((r) => r.status === "in_review").length;
  const reviewTotal = reviewsWaiting + waiting;
  const reviewAria = [
    reviewsWaiting > 0 ? t("lab.review.waitingMaterials", { count: reviewsWaiting }) : "",
    waiting > 0 ? t("lab.review.waitingDecisions", { count: waiting }) : "",
  ]
    .filter(Boolean)
    .join(", ");
  // Tarefas is a tile of Ferramentas: a mention of me in a task's conversation counts on Ferramentas (red, as on a
  // channel), a reply I haven't read makes it bold (ADR 0145).
  const tasks = useTasksUnread(org.id);
  const source: readonly NavPlace[] = lab ? LAB_PLACES : PLACES;
  const shown = source.filter(
    (p) =>
      (p !== "portal" || !hidden.includes("portal")) &&
      (p !== "issues" || !hidden.includes("issues")) &&
      (p !== "review" || (!hidden.includes("review") && (reviews.isSuccess || (lab && waiting > 0)))),
  );
  const label = (p: NavPlace) => (p === "issues" ? t("shell.issues") : t(`places.${p}`));
  const onHome = pathname.replace(/\/$/, "") === `/org/${org.id}/home`;
  const mark = (p: NavPlace) =>
    p === "tools" && tasks.mentions > 0 ? (
      <span
        className="places__count places__count--mention"
        role="img"
        aria-label={t("shell.unreadMentions", { count: tasks.mentions })}
      >
        {badgeCount(tasks.mentions)}
      </span>
    ) : p === "decisions" && waiting > 0 ? (
      <span className="places__count" role="img" aria-label={t("notifications.summaryWaiting", { count: waiting })}>
        {badgeCount(waiting)}
      </span>
    ) : p === "review" && lab && reviewTotal > 0 ? (
      <span className="places__count" role="img" aria-label={reviewAria}>
        {badgeCount(reviewTotal)}
      </span>
    ) : (p === "portal" && portalWaits) || (p === "review" && !lab && reviewsWaiting > 0) ? (
      <span
        className="places__dot"
        role="img"
        aria-label={p === "review" ? t("places.reviewWaiting", { count: reviewsWaiting }) : t("places.portalWaiting")}
      />
    ) : null;
  return (
    <nav className="places" aria-label={t("places.nav")}>
      {shown.map((p) => (
        <Link
          key={p}
          to={PLACE_TO[p]}
          params={{ orgId: org.id }}
          className="places__item"
          data-place={p}
          aria-current={here === p ? "page" : undefined}
          data-unread={p === "tools" ? tasks.unread > 0 : undefined}
          onClick={
            p === "conversations" && drawer?.compact && !drawer.open && onHome
              ? (e) => {
                  e.preventDefault();
                  drawer.show();
                }
              : undefined
          }
        >
          <Icon name={PLACE_ICONS[p]} size={18} />
          <span className="places__label">{label(p)}</span>
          {mark(p)}
        </Link>
      ))}
    </nav>
  );
}

// ── Phone browser bottom tab bar (1:1 parity with the iPhone app's tab bar) ──

/** The five places of the mobile tab bar, in the exact order of `apps/mobile/src/features/shell/places.ts`. */
export const MOBILE_TABS: readonly {
  id: Place;
  mobilePlace: "chats" | "portal" | "decisions" | "review" | "tools";
  to: `/org/$orgId${(typeof PLACE_PATHS)[Place]}`;
  glyph: MobilePlaceGlyph;
}[] = [
  { id: "conversations", mobilePlace: "chats", to: "/org/$orgId/home", glyph: "chat" },
  { id: "portal", mobilePlace: "portal", to: "/org/$orgId/portal", glyph: "portal" },
  { id: "decisions", mobilePlace: "decisions", to: "/org/$orgId/waiting", glyph: "decisions" },
  { id: "review", mobilePlace: "review", to: "/org/$orgId/review", glyph: "review" },
  { id: "tools", mobilePlace: "tools", to: "/org/$orgId/tools", glyph: "tools" },
];

/** The text of a tab's badge: nothing at zero, the count up to 99, then "99+" (matches `apps/mobile/src/lib/nav.ts`). */
export function mobileTabBadge(count: number): string | undefined {
  if (!Number.isFinite(count) || count <= 0) return undefined;
  return count > 99 ? "99+" : String(Math.floor(count));
}

/** Channels and DMs with unread messages, leaving out muted channels and hidden agents (matches `apps/mobile`). */
export function countUnreadConversations(input: {
  channels: readonly Pick<Channel, "isMember" | "unreadCount" | "muted">[];
  dms: readonly { unread: number; with: { type: string; id: string } }[];
  hiddenAgents?: ReadonlySet<string>;
}): number {
  const unreadChannels = input.channels.filter(looksUnread).length;
  const unreadDms = input.dms.filter(
    (d) => d.unread > 0 && !(d.with.type === "agent" && input.hiddenAgents?.has(d.with.id)),
  ).length;
  return unreadChannels + unreadDms;
}

/** Thread and mission rows with unread replies (matches `apps/mobile`). */
export function countUnreadThreads(threads: readonly Pick<ThreadInfo, "unread">[]): number {
  return threads.filter((thread) => (thread.unread ?? 0) > 0).length;
}

/** Approved portal items ready to schedule (matches `apps/mobile/src/features/portal/schedule.ts`). */
export function countToSchedule(items: readonly Pick<PortalItem, "status" | "released">[]): number {
  return items.filter((item) => item.status === "approved" && !item.released).length;
}

/** Which tab is active for a workspace path in the phone browser. */
export function mobilePlaceOfPath(pathname: string, lab: boolean): Place | null {
  if (/^\/org\/[^/]+\/settings\/(?:vault|devices)(?:\/|$)/.test(pathname)) return "tools";
  if (lab && /^\/org\/[^/]+\/notifications(?:\/|$)/.test(pathname)) return "decisions";
  return placeOfPath(pathname);
}

/** Builds the five mobile tab bar items with labels, glyphs, routes, and badges matching `apps/mobile`. */
export function mobileTabItems(
  t: TFunction,
  orgId: string,
  pathname: string,
  counts: Record<Place, number>,
  options: { portalOn: boolean; lab: boolean },
): MobileTabItem[] {
  const active = mobilePlaceOfPath(pathname, options.lab);
  return MOBILE_TABS.map((tab) => {
    const isLabNotif = options.lab && tab.id === "decisions";
    const to = isLabNotif ? "/org/$orgId/notifications" : tab.to;
    const href = to.replace("$orgId", orgId);
    const label = isLabNotif ? t("notifications.title") : t(`places.${tab.id}`);
    const glyph: MobilePlaceGlyph = isLabNotif ? "bell" : tab.glyph;
    const rawCount = tab.id === "portal" && !options.portalOn ? 0 : Math.max(0, Math.floor(counts[tab.id] || 0));
    const badge = mobileTabBadge(rawCount);
    return {
      id: tab.id,
      label,
      glyph,
      href,
      active: active === tab.id,
      ...(badge ? { badge, badgeLabel: t("notifications.summaryWaiting", { count: rawCount }) } : {}),
    };
  });
}

/** My threads and missions, the latest 50 (same query as `apps/mobile/src/features/shared/queries.ts`). */
const MOBILE_THREAD_LIST = { tab: "all", mine: true, limit: 50 } as const;

/** Minimum viewport shrink (px) treated as an open on-screen keyboard on mobile browsers. */
const KEYBOARD_SHRINK_PX = 140;

/**
 * Tracks whether the phone browser's soft keyboard is open using `visualViewport` resize only.
 * Zero `scroll` listeners.
 */
function useKeyboardOpen(enabled: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setOpen(false);
      return;
    }
    const vv = window.visualViewport;
    if (!vv) return;
    let baseline = window.innerHeight;
    const onResize = () => {
      // Orientation change or browser bar growth raises the baseline; soft keyboard shrinks only `vv.height`.
      if (window.innerHeight > baseline) baseline = window.innerHeight;
      setOpen(baseline - vv.height > KEYBOARD_SHRINK_PX);
    };
    onResize();
    vv.addEventListener("resize", onResize);
    return () => vv.removeEventListener("resize", onResize);
  }, [enabled]);
  return open;
}

/**
 * The phone browser's floating iOS Liquid Glass tab bar: exact same five places, order, names, glyphs, and
 * `@dougbot/client` badge counts as the iPhone app (`apps/mobile/app/(app)/(tabs)/_layout.tsx`). Only shown in
 * phone browsers (`compact && !inDesktopApp()`); desktop keeps its sidebar unchanged.
 */
export function PlacesTabBar() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const drawer = useNavDrawer();
  const shown = Boolean(drawer?.compact && !inDesktopApp());
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const portalOn = usePortalOn();
  const lab = labShape(org);
  const keyboardOpen = useKeyboardOpen(shown);

  // Same counts as `apps/mobile/app/(app)/(tabs)/_layout.tsx`, read from shared `@dougbot/client` queries.
  const dir = useDirectory(org.id);
  const channels = useChannels(org.id).data ?? [];
  const dms = useDms(org.id).data ?? [];
  const sidebarView = useSidebarView(org.id);
  const threads = useThreadList(org.id, MOBILE_THREAD_LIST, shown);
  const waiting = useNotificationCount(org.id).data?.waiting ?? 0;
  const toScheduleQuery = usePortalToSchedule(org.id, shown && portalOn && can(org, "assign_work"));
  const reviews = useVideoReviews(org.id).data ?? [];

  const hiddenAgents = useMemo(() => {
    const all = hiddenAgentIds(org, dir.agents);
    for (const id of sidebarView.hiddenAgents ?? []) all.add(id);
    return all;
  }, [org, dir.agents, sidebarView.hiddenAgents]);

  if (!shown) return null;

  const unreadConversations = dir.loading ? 0 : countUnreadConversations({ channels, dms, hiddenAgents });
  const unreadThreads = countUnreadThreads(threads.data?.pages.flatMap((page) => page.threads) ?? []);
  const toSchedule = portalOn ? countToSchedule(toScheduleQuery.data?.items ?? []) : 0;
  const inReview = reviews.filter((review) => review.status === "in_review").length;

  const items = mobileTabItems(
    t,
    org.id,
    pathname,
    {
      conversations: unreadConversations + unreadThreads,
      portal: toSchedule,
      decisions: waiting + toSchedule,
      review: inReview,
      tools: 0,
    },
    { portalOn, lab },
  );

  return (
    <MobileTabBar
      items={items}
      label={t("places.nav")}
      hidden={keyboardOpen}
      renderLink={(item, props) => (
        <Link key={item.id} to={item.href as never} {...props}>
          {props.children}
        </Link>
      )}
    />
  );
}
