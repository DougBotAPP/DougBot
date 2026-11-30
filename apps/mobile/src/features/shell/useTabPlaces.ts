import { useVideoReviews } from "@dougbot/client";
import { labShape } from "@dougbot/client/lib/simple-mode";
import { useTranslation } from "react-i18next";
import { usePortalOn, useToSchedule } from "@/features/portal/hooks";
import { pendingBadge } from "@/features/portal/schedule";
import { useUnreadConversations, useUnreadThreads, useWaitingCount } from "@/features/shared/queries";
import { useOrg } from "@/providers/org";
import { type ResolvedPlace, resolvedPlaces } from "./places";

/**
 * The five places of the tab bar resolved with live unread/waiting counts, portal visibility and lab shape.
 * Shared by both `app/(app)/(tabs)/_layout.tsx` (native iOS/Android) and `app/(app)/(tabs)/_layout.web.tsx` (web)
 * so order, labels, icons and badges can never drift across platforms.
 */
export function useTabPlaces(): ResolvedPlace[] {
  const { t } = useTranslation();
  const unread = useUnreadConversations() + useUnreadThreads();
  const waiting = useWaitingCount();
  const toSchedule = useToSchedule().items.length;
  const toReview = (useVideoReviews(useOrg().orgId).data ?? []).filter((r) => r.status === "in_review").length;
  const portalOn = usePortalOn();
  const counts = {
    chats: unread,
    portal: toSchedule,
    decisions: pendingBadge(waiting, toSchedule),
    review: toReview,
    tools: 0,
  };
  // The lab's shape: Decisões' place is Notificações (`placeLook`).
  const lab = labShape(useOrg().org);
  return resolvedPlaces(t, counts, portalOn, lab);
}
