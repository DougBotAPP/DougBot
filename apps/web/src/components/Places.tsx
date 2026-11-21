import { usePortalOverview, useTasksUnread, useVideoReviews } from "@dougbot/client";
import { type PLACE_PATHS, PLACES, type Place, placeOfPath } from "@dougbot/client/lib/places";
import { portalTotals } from "@dougbot/client/lib/portal";
import { badgeCount } from "@dougbot/client/lib/unread";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { Icon, type IconName } from "@dougbot/ui";
import { Link, useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useDecisionsCount } from "@/hooks/useDecisionsCount";
import { useNavDrawer } from "./NavDrawer";
import { useOrg } from "./org-context";
import { useHiddenTools, usePortalOn } from "./SidebarSetup";

const PLACE_ICONS: Record<Place, IconName> = {
  conversations: "message",
  portal: "portalHouse",
  decisions: "decide",
  review: "video",
  tools: "tiles",
};

/** Where each place's link goes (the router's own paths). */
const PLACE_TO = {
  conversations: "/org/$orgId/home",
  portal: "/org/$orgId/portal",
  decisions: "/org/$orgId/waiting",
  review: "/org/$orgId/review",
  tools: "/org/$orgId/tools",
} as const satisfies Record<Place, `/org/$orgId${(typeof PLACE_PATHS)[Place]}`>;

/**
 * The five places at the top of the sidebar (docs/adr/doug-0055-redesign-vidro.md): Conversas, Portal, Decisões,
 * Revisão and Ferramentas. Decisões counts what waits on me; Portal and Revisão show a dot while something there waits
 * on the team. Portal shows only where the workspace has the approval portal, Revisão only on a server with video
 * review: a place that would open on nothing isn't listed.
 */
export function PlacesNav({ waiting }: { waiting: number }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const here = placeOfPath(pathname);
  const portalOn = usePortalOn();
  const hidden = useHiddenTools();
  const overview = usePortalOverview(org.id, portalOn && !hidden.includes("portal"));
  const reviews = useVideoReviews(org.id);
  const portalWaits = (() => {
    const counts = portalTotals(overview.data?.clients ?? []).counts;
    return counts.adjusting + counts.approved > 0;
  })();
  const reviewsWaiting = (reviews.data ?? []).filter((r) => r.status === "in_review").length;
  // Tarefas is a tile of Ferramentas: a mention of me in a task's conversation counts on Ferramentas (red, as on a
  // channel), a reply I haven't read makes it bold (ADR 0145).
  const tasks = useTasksUnread(org.id);
  const shown = PLACES.filter(
    (p) =>
      (p !== "portal" || (portalOn && !hidden.includes("portal"))) &&
      (p !== "review" || (reviews.isSuccess && !hidden.includes("review"))),
  );
  const mark = (p: Place) =>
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
    ) : (p === "portal" && portalWaits) || (p === "review" && reviewsWaiting > 0) ? (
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
        >
          <Icon name={PLACE_ICONS[p]} size={18} />
          <span className="places__label">{t(`places.${p}`)}</span>
          {mark(p)}
        </Link>
      ))}
    </nav>
  );
}

/**
 * The five places as the phone's floating glass tab bar (docs/adr/doug-0055-redesign-vidro.md), at a narrow width
 * only, where the sidebar is a drawer: one tap to each place, the same marks as the sidebar's.
 */
export function PlacesTabBar() {
  const { org } = useOrg();
  const drawer = useNavDrawer();
  // The same count as the sidebar's, Decisões' "Tudo" and the home's widget.
  const waiting = useDecisionsCount() ?? 0;
  if (!drawer?.compact || isPersonal(org)) return null;
  return (
    <div className="vd-tabbar">
      <PlacesNav waiting={waiting} />
    </div>
  );
}
