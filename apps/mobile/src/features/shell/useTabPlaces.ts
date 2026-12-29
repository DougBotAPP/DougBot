import { reviewFeedRows, useVideoReviews } from "@dougbot/client";
import { projectManagementOff } from "@dougbot/client/lib/sidebar-items";
import { labShape } from "@dougbot/client/lib/simple-mode";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { usePortalOn, useToSchedule } from "@/features/portal/hooks";
import { pendingBadge } from "@/features/portal/schedule";
import { useMeId } from "@/features/shared/hooks";
import { useUnreadConversations, useUnreadThreads, useWaitingCount } from "@/features/shared/queries";
import { useOrg } from "@/providers/org";
import { noticesButton, type ResolvedPlace, resolvedPlaces } from "./places";

/**
 * The places of the tab bar resolved with live unread/waiting counts and portal visibility.
 * Shared by both `app/(app)/(tabs)/_layout.tsx` (native iOS/Android) and `app/(app)/(tabs)/_layout.web.tsx` (web)
 * so order, labels, icons and badges can never drift across platforms.
 */
export function useTabPlaces(): ResolvedPlace[] {
  const { t } = useTranslation();
  const unread = useUnreadConversations() + useUnreadThreads();
  const toSchedule = useToSchedule().items.length;
  const id = useMeId();
  const { orgId, org } = useOrg();
  const reviews = useVideoReviews(orgId).data;
  const toReview = useMemo(
    () => (id && reviews?.length ? reviewFeedRows(reviews, id, "all", false).length : 0),
    [reviews, id],
  );
  const portalOn = usePortalOn();
  const pmOff = projectManagementOff(org);
  return useMemo(
    () => resolvedPlaces(t, { chats: unread, portal: toSchedule, review: toReview, tools: 0 }, portalOn, pmOff),
    [t, unread, toSchedule, toReview, portalOn, pmOff],
  );
}

/**
 * The top bar's button for what waits on the person (`noticesButton`): what waits on their decision and what is ready to
 * schedule, the count the bar's fifth place carried; the bell in the lab's shape, Decisões' check with Modo Dev.
 */
export function useNoticesButton() {
  const { t } = useTranslation();
  const count = pendingBadge(useWaitingCount(), useToSchedule().items.length);
  return noticesButton(t, count, labShape(useOrg().org));
}
