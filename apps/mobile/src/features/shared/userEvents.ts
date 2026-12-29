import {
  type Approval,
  applyNotificationRemovals,
  applyUserEvent,
  cacheApproval,
  invalidate,
  isNotificationEvent,
  keys,
  type UserEvent,
  useApi,
} from "@dougbot/client";
import { playSound, soundForEvent } from "@dougbot/client/lib/sounds";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { feedIsland, island } from "../island/island";
import { clearPresentedPushes, countsDropped, sweepStalePushes } from "../push/stale";
import { useConnection, useOrgId } from "./hooks";

/**
 * Events for the signed-in person, whatever screen is open: requests they
 * can decide, the inbox and its badge, missions waiting on them, computers going offline or back. Keeps
 * Início, Atividade and the tab badges live, and "Seguir" in step across
 * devices.
 */
export function useUserEvents() {
  const api = useApi();
  const connection = useConnection();
  const orgId = useOrgId();
  const qc = useQueryClient();
  useEffect(() => {
    if (!connection) return;
    const receive = (event: UserEvent) => {
      if ((event.type === "approval.created" || event.type === "approval.decided") && "approval" in event) {
        cacheApproval(qc, orgId, event.approval as Approval);
        void qc.invalidateQueries({ queryKey: keys.approvals(orgId) });
      }
      const prevCounts = applyUserEvent(qc, orgId, event);
      if (isNotificationEvent(event)) {
        // The island at the top (ADR 0071 §9): what reaches me while the app is open, and what I settled elsewhere.
        feedIsland(event);
        // Clear stale delivered pushes on this phone when items are read/done here or on another device.
        if (event.type === "notification.removed") {
          void clearPresentedPushes([event.id]);
        } else if (event.type === "notification.counts") {
          if (countsDropped(prevCounts, { unread: event.unread, waiting: event.waiting })) void sweepStalePushes(api);
        } else if (event.notification.readAt || event.notification.doneAt) {
          void clearPresentedPushes([event.notification.id]);
        }
        // Something new reached you somewhere: the conversation list's unread and last lines. A fetch under way
        // serves a burst (the undo of "Concluir todas" restores row by row).
        if (event.type === "notification.upserted") {
          void qc.invalidateQueries({ queryKey: keys.channels(orgId) }, { cancelRefetch: false });
          void qc.invalidateQueries({ queryKey: keys.dms(orgId) }, { cancelRefetch: false });
          // Its sound (ADR 0070); the push covers the app in the background.
          const sound = soundForEvent(event);
          if (sound) playSound(sound);
        }
      }
    };
    const offUser = connection.onUserEvent(receive, (ids) => {
      applyNotificationRemovals(qc, orgId, ids);
      for (const id of ids) island.settle(id);
      void clearPresentedPushes(ids);
    });
    // Missed while offline: the inbox, its badge and the requests catch up.
    const offReconnect = connection.onReconnect(() => {
      invalidate(qc, keys.notifications(orgId), keys.approvals(orgId));
      // The organization's standing may have changed meanwhile (the suspended screen), and so may the workspace's
      // computer on its way, the computers and the agents' screens.
      invalidate(qc, keys.me, keys.computerSetup(orgId), keys.machines(orgId), keys.agentDesktops(orgId));
      invalidate(
        qc,
        keys.agentGroups(orgId),
        keys.dashboards(orgId),
        keys.artifacts(orgId),
        keys.wiki(orgId),
        keys.calendar(orgId),
        keys.routines(orgId),
        keys.invitations(orgId),
      );
    });
    return () => {
      offUser();
      offReconnect();
      // In the background, or another workspace: its notices go (the inbox keeps them).
      island.clear();
    };
  }, [api, connection, orgId, qc]);
}
