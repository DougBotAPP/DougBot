import type { QueryClient } from "@tanstack/react-query";
import type { AgentReactionEffect } from "../api/context";
import { cacheApproval, cacheCardDelegate } from "../api/feature-queries";
import { invalidate, keys, patchLoaded } from "../api/keys";
import { cacheTask, refreshMission } from "../api/missions";
import {
  applyReactions,
  cacheActionCard,
  cacheAgentProposal,
  cacheDmRead,
  cacheMessage,
  cacheMessageActions,
  cacheMessageComment,
  cacheMessageMeta,
  cacheMessageWork,
  cachePinned,
  cacheTeamCard,
  refreshRepliedThread,
  repliedThread,
  startThreadCache,
  threadViews,
} from "../api/queries";
import type { BlockState, ChannelEvent, ThreadInfo } from "../api/types";
import { applyBrowserHandoff } from "../browser";
import { callKeys } from "../conversation/hooks";
import { DEV_PARTS } from "../dev/queries";
import { newerBlockState } from "../lib/blocks";
import { deviceWaitEventOf } from "../lib/devices";
import { isReturnLine } from "../lib/notices";
import { applyLiveEvent } from "../live/events";
import { applyConversationEvent, applyMembershipEvent } from "./machines";

const missionParts: Record<string, string[]> = {
  decision: ["decisions", "files"],
  review: ["reviews"],
  plan: ["plan", "files"],
  file_edited: ["files"],
  files: ["files"],
  participants: ["participants", "joinRequests"],
  owner: ["participants"],
  join_requests: ["joinRequests"],
  suggestion: [],
  // A session that ran or ended moved the folder the DEV area shows (doug-0217); `pull`: its branch on GitHub did.
  task: [DEV_PARTS.changes],
  code: [DEV_PARTS.changes, DEV_PARTS.diff],
  pull: [DEV_PARTS.pull],
  command: ["commands"],
  delivery: ["deliveries"],
  status: ["deliveries"],
};

/** A broadcast has no viewer-specific fields. Keep them on an existing header, otherwise ask the server. */
function updateThread(qc: QueryClient, orgId: string, event: Extract<ChannelEvent, { type: "thread.updated" }>) {
  const { threadId, channelId, change, thread } = event;
  const one = keys.threadInfo(orgId, threadId);
  if (change === "deleted") qc.removeQueries({ queryKey: one });
  else if (thread)
    patchLoaded<ThreadInfo>(qc, one, ({ canManage, following, unread, task }) => ({
      ...thread,
      canManage,
      following,
      unread,
      task,
    }));
  else invalidate(qc, one);
  void qc.invalidateQueries(threadViews(orgId));
  if (["created", "context", "moved", "returned", "deleted"].includes(change))
    invalidate(qc, keys.messages(orgId, channelId), keys.thread(orgId, channelId, threadId));
}

/** Shared by the open channel on both platforms. Web merges a missing body with its live stream. */
export function cacheChannelEvent(
  qc: QueryClient,
  orgId: string,
  channelId: string,
  event: ChannelEvent,
  effects?: { onMissingMessage: () => void; onAgentReaction: AgentReactionEffect },
) {
  switch (event.type) {
    case "thread.updated":
      return updateThread(qc, orgId, event);
    case "mission.updated": {
      const { missionId, threadId, change } = event;
      const parts = Object.hasOwn(missionParts, change) ? missionParts[change] : undefined;
      refreshMission(qc, orgId, missionId, parts, threadId);
      if (change === "task") invalidate(qc, keys.threadTasks(orgId, threadId));
      if (change === "suggestion" || change === "closed" || change === "done")
        invalidate(qc, keys.thread(orgId, event.channelId, threadId));
      break;
    }
    case "machine.task":
      return cacheTask(qc, orgId, event.task);
    case "browser.handoff.updated":
      return applyBrowserHandoff(qc, orgId, event.handoff, event);
    case "message.reactions":
      return applyReactions(qc, orgId, event.messageId, event.reactions, effects?.onAgentReaction);
    case "message.created": {
      if (event.message) {
        cacheMessage(qc, orgId, event.message);
        if (isReturnLine(event.message.meta)) invalidate(qc, keys.followUps(orgId, channelId));
        startThreadCache(qc, orgId, event.message);
      } else {
        void qc.invalidateQueries({
          queryKey: ["org", orgId, "channel", channelId],
          refetchType: effects ? "none" : "active",
        });
        effects?.onMissingMessage();
      }
      const threadId = repliedThread(event);
      if (threadId) refreshRepliedThread(qc, orgId, threadId);
      break;
    }
    case "phone.call":
      qc.setQueryData(callKeys.one(orgId, event.call.id), event.call);
      break;
    // A DM between people: the other one read it ("Visto" moves).
    case "channel.read":
      cacheDmRead(qc, orgId, event);
      break;
    case "message.pinned":
    case "message.unpinned":
      cachePinned(qc, orgId, channelId, event.messageId, event.type === "message.pinned");
      void qc.invalidateQueries({ queryKey: keys.pins(orgId, channelId) });
      break;
    case "message.comment":
      cacheMessageComment(qc, orgId, channelId, event.messageId, event.comment);
      break;
    case "poll.updated":
      qc.setQueryData(keys.poll(orgId, event.poll.id), event.poll);
      break;
    case "block.state":
      qc.setQueryData<BlockState>(keys.blockState(orgId, event.block.id, event.block.version), (old) =>
        newerBlockState(old, event.block),
      );
      break;
    case "choices.updated":
      qc.setQueryData(keys.choices(orgId, event.choices.id), event.choices);
      break;
    case "message.actions":
      // An agent's receipts changed (undone, redone, a new one): replace the list.
      cacheMessageActions(qc, orgId, channelId, event.messageId, event.actions);
      if (event.actions.some((a) => a.kind === "channel.created")) invalidate(qc, keys.channels(orgId));
      break;
    case "agent.work":
      // A long work moved, updated or ended (ADR 0121): its anchor's line redraws.
      cacheMessageWork(qc, orgId, channelId, event.work);
      if (event.work.issue) invalidate(qc, keys.issues(orgId));
      break;
    case "approval.created":
    case "approval.decided":
      cacheApproval(qc, orgId, event.approval);
      break;
    case "card.delegate":
      cacheCardDelegate(qc, orgId, event, event.delegate);
      break;
    case "agent.proposal.updated":
      // An agent's proposal of a new agent was created or denied (by anyone): its card.
      cacheAgentProposal(qc, orgId, event, event);
      break;
    case "team.proposal.updated":
      // The right hand's team card changed (created, failed, adjusted, dismissed, undone): the whole card.
      cacheTeamCard(qc, orgId, event, event.card);
      break;
    case "calendar.proposal.updated":
      // An agent's event proposal was confirmed or dismissed: its card says so.
      cacheMessageMeta(qc, orgId, channelId, event.messageId, () => ({ calendarProposal: event.proposal }));
      break;
    case "feedback_offer.updated":
      // A report an agent offered was sent or put away (on another device of the person's): its row follows.
      cacheMessageMeta(qc, orgId, channelId, event.messageId, () => ({ feedbackOffer: event.offer }));
      break;
    case "action_card.updated":
      // A right hand's card of a workspace change was applied, dismissed or sent on: the whole card.
      cacheActionCard(qc, orgId, event, event.card);
      break;
    default: {
      if (
        applyLiveEvent(qc, orgId, event) ||
        applyMembershipEvent(qc, orgId, event) ||
        applyConversationEvent(qc, orgId, event)
      )
        return;
      // An agent's wait for a device ended (or changed): its card says how, without a reload.
      const wait = deviceWaitEventOf(event);
      if (wait) {
        cacheMessageMeta(qc, orgId, wait.channelId, wait.messageId, () => ({ deviceWait: wait.deviceWait }));
        if (wait.threadId) void qc.invalidateQueries({ queryKey: keys.thread(orgId, wait.channelId, wait.threadId) });
      }
    }
  }
}
