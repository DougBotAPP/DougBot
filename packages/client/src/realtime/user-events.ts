import type { QueryClient } from "@tanstack/react-query";
import { invalidate, keys, patchLoaded } from "../api/keys";
import { refreshMission } from "../api/missions";
import {
  applyIssueEvent,
  applyNotificationEvent,
  applyUnreadEvent,
  isNotificationEvent,
  refreshProposals,
} from "../api/queries";
import type { NotificationCount, ThreadInfo, UserEvent } from "../api/types";
import { callKeys } from "../conversation/hooks";
import { applyDashboardEvent } from "../dashboards/realtime";
import { applyLiveEvent } from "../live/events";
import { applyWhatsAppEvent } from "../whatsapp/events";
import { applyComputerEvent, applyMachineEvent, applyWorkspaceEvent } from "./machines";

/** Shared cache updates. The phone compares the previous badge with the new one to retire stale pushes. */
export function applyUserEvent(qc: QueryClient, orgId: string, event: UserEvent) {
  if (isNotificationEvent(event)) {
    const previous =
      event.type === "notification.counts"
        ? qc.getQueryData<NotificationCount>(keys.notificationCount(orgId))
        : undefined;
    applyNotificationEvent(qc, orgId, event);
    if (event.type === "notification.upserted") applyIssueEvent(qc, orgId, event);
    return previous;
  }
  if (event.type === "thread.follow" && "threadId" in event) {
    patchLoaded<ThreadInfo>(qc, keys.threadInfo(orgId, event.threadId), (old) => ({
      ...old,
      following: event.following,
    }));
    invalidate(qc, keys.channels(orgId));
  }
  if (event.type === "channels.layout") invalidate(qc, keys.channels(orgId), keys.channelCategories(orgId));
  if (event.type === "channel.permissions" && "channelId" in event && typeof event.channelId === "string")
    invalidate(qc, keys.channels(orgId), keys.channelPermissions(orgId, event.channelId));
  if (event.type === "vault.changed") invalidate(qc, keys.vault(orgId));
  if (event.type === "issue.columns" && "columns" in event && Array.isArray(event.columns)) {
    qc.setQueryData(keys.issueColumns(orgId), event.columns);
    invalidate(qc, [...keys.issues(orgId), "list"]);
  } else if (event.type === "issue.columns" || event.type === "issue.projects") invalidate(qc, keys.issues(orgId));
  applyLiveEvent(qc, orgId, event);
  if (event.type === "proposal.created" || event.type === "proposal.decided") {
    void refreshProposals(qc, orgId);
    if (event.type === "proposal.decided") void qc.invalidateQueries({ queryKey: keys.agents(orgId) });
  }
  if (event.type.startsWith("mission.") && "missionId" in event && typeof event.missionId === "string")
    refreshMission(qc, orgId, event.missionId);
  if (event.type === "phone.caller_id")
    invalidate(qc, callKeys.callerId(orgId), callKeys.ready(orgId), callKeys.myNumber);
  applyUnreadEvent(qc, orgId, event);
  applyWhatsAppEvent(qc, orgId, event);
  applyIssueEvent(qc, orgId, event);
  applyComputerEvent(qc, orgId, event);
  applyMachineEvent(qc, orgId, event);
  applyWorkspaceEvent(qc, orgId, event);
  applyDashboardEvent(qc, orgId, event);
  return undefined;
}
