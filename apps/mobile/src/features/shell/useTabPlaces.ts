import { reviewFeedRows, usePortalToSchedule, useVideoReviews } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { projectManagementOff } from "@dougbot/client/lib/sidebar-items";
import { labShape } from "@dougbot/client/lib/simple-mode";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { usePortalOn } from "@/features/portal/hooks";
import { pendingBadge, toScheduleRows } from "@/features/portal/schedule";
import { useBootSettled, useMeId } from "@/features/shared/hooks";
import { useUnreadConversations, useUnreadThreads, useWaitingCount } from "@/features/shared/queries";
import { useOrg } from "@/providers/org";
import { noticesButton, PLACES, type Place, type ResolvedPlace, resolvedPlaces } from "./places";

const ZERO_COUNTS: Record<Place, number> = { chats: 0, portal: 0, review: 0, tools: 0 };

function useBootedToScheduleCount(): number {
  const { orgId, org } = useOrg();
  const booted = useBootSettled(orgId);
  const portalOn = usePortalOn();
  const shown = portalOn && can(org, "assign_work");
  const list = usePortalToSchedule(orgId, shown && booted);
  return useMemo(() => (shown ? toScheduleRows(list.data?.items ?? []).length : 0), [shown, list.data]);
}

/**
 * Lightweight place metadata (routes, icons, labels) without any badge queries: depends only on `usePortalOn()` and
 * `projectManagementOff(org)` so keyboard shortcuts and layout probes do not re-render on unread/badge ticks.
 */
export function useTabPlaceMeta(): ResolvedPlace[] {
  const { t } = useTranslation();
  const { org } = useOrg();
  const portalOn = usePortalOn();
  const portalOff = projectManagementOff(org);
  return useMemo(() => resolvedPlaces(t, ZERO_COUNTS, portalOn, portalOff), [t, portalOn, portalOff]);
}

/** Lightweight count of visible places in the tab bar (zero badge queries). */
export function useTabPlaceCount(): number {
  const { org } = useOrg();
  const portalOn = usePortalOn();
  const portalOff = projectManagementOff(org);
  void portalOn;
  return PLACES.length - (portalOff ? 1 : 0);
}

/**
 * The places of the tab bar resolved with live unread/waiting counts and portal visibility.
 * Shared by both `app/(app)/(tabs)/_layout.tsx` (native iOS/Android) and `app/(app)/(tabs)/_layout.web.tsx` (web)
 * so order, labels, icons and badges can never drift across platforms.
 */
export function useTabPlaces(): ResolvedPlace[] {
  const { t } = useTranslation();
  const unread = useUnreadConversations() + useUnreadThreads();
  const toSchedule = useBootedToScheduleCount();
  const id = useMeId();
  const { orgId, org } = useOrg();
  const booted = useBootSettled(orgId);
  const reviews = useVideoReviews(orgId, booted).data;
  const toReview = id ? reviewFeedRows(reviews ?? [], id, "all", false).length : 0;
  const portalOn = usePortalOn();
  const counts = { chats: unread, portal: toSchedule, review: toReview, tools: 0 };
  return resolvedPlaces(t, counts, portalOn, projectManagementOff(org));
}

/**
 * The top bar's button for what waits on the person (`noticesButton`): what waits on their decision and what is ready to
 * schedule, the count the bar's fifth place carried; the bell in the lab's shape, Decisões' check with Modo Dev.
 */
export function useNoticesButton() {
  const { t } = useTranslation();
  const count = pendingBadge(useWaitingCount(), useBootedToScheduleCount());
  return noticesButton(t, count, labShape(useOrg().org));
}
