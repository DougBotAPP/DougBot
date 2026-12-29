import {
  type ChannelEvent,
  cacheChannelEvent,
  cacheMessageMeta,
  invalidate,
  keys,
  patchMessage,
} from "@dougbot/client";
import type { QueryClient } from "@tanstack/react-query";
import { onSessionEvent } from "../sessions/session-summary";
import { withContinued } from "./turn";

/**
 * A stopped reply was continued (my own "Continuar"; others' arrive as `run.continued`, `useContinuedRun`):
 * its "Continuar" goes away in every loaded list of the channel (`meta.canceled.continuedRunId`).
 */
export function cacheContinued(qc: QueryClient, orgId: string, channelId: string, messageId: string, newRunId: string) {
  cacheMessageMeta(qc, orgId, channelId, messageId, (meta) => withContinued(meta, newRunId));
}

/** What each event changes in the caches (the run rows are the reducer's). */
export function applyToCache(qc: QueryClient, orgId: string, channelId: string, event: ChannelEvent) {
  cacheChannelEvent(qc, orgId, channelId, event);
  switch (event.type) {
    // "Nova sessão" here, or the closed session's summary (docs/adr/doug-0056-conversation-sessions.md).
    case "conversation.session":
      onSessionEvent(qc, orgId, event);
      break;
    // A question to another agent went out, came back or waits on a person: the reply that asked redraws it, and its
    // thread's link says how the work stands.
    case "agent.consulting":
    case "agent.consulted":
    case "agent.consultation":
      invalidate(qc, keys.consultations(orgId, channelId), keys.channelThreads(orgId, channelId, "all"));
      break;
    case "message.created":
      invalidate(qc, keys.dms(orgId), keys.channels(orgId));
      break;
    case "agent.run":
    case "run.finished":
      // "Trabalhando agora" on Início, and the task manager (an agent's DM header counts its tasks here too).
      invalidate(qc, keys.working(orgId), keys.taskManager(orgId));
      break;
    case "message.reactions":
      patchMessage(qc, orgId, channelId, event.messageId, (m) => ({ ...m, reactions: event.reactions }));
      break;
    case "question.asked":
    case "question.answered":
      if (event.question.messageId)
        cacheMessageMeta(qc, orgId, channelId, event.question.messageId, () => ({ question: event.question }));
      break;
    case "secret.requested":
    case "secret.updated":
      if (event.secretRequest.messageId)
        cacheMessageMeta(qc, orgId, channelId, event.secretRequest.messageId, () => ({
          secretRequest: event.secretRequest,
        }));
      break;
    case "browser.handoff.updated": {
      const { handoff } = event;
      // The card's own copy too (`meta.browserHandoff`, as the server keeps it): one that ended is no longer asked
      // about. Its message has the request's id; a take over has no card.
      if (handoff.kind === "ask")
        cacheMessageMeta(qc, orgId, channelId, handoff.id, () => ({ browserHandoff: handoff }));
      break;
    }
  }
}
