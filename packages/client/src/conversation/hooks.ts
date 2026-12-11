import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { keys } from "../api/keys";
import {
  type CompactConversationInput,
  type ConversationSession,
  isPhoneCallActive,
  type PhoneCallRequest,
} from "./types";

/*
 * "Nova sessão" (docs/adr/doug-0056-conversation-sessions.md) and "Me ligue" / "Ligar para alguém"
 * (docs/adr/doug-0055-redesign-vidro.md) in the apps. The web and the phone app read the same hooks.
 */

/** The sessions' query keys: the realtime event `conversation.session` refreshes `list` (web and phone). */
export const sessionKeys = {
  list: (orgId: string, channelId: string) => ["org", orgId, "channel", channelId, "sessions"] as const,
  messages: (orgId: string, channelId: string, sessionId: string) =>
    ["org", orgId, "channel", channelId, "sessions", sessionId, "messages"] as const,
  contextStatus: (orgId: string, channelId: string, threadId?: string | null, agentId?: string | null) =>
    ["org", orgId, "channel", channelId, "context-status", threadId ?? null, agentId ?? null] as const,
};
export const callKeys = {
  ready: (orgId: string) => ["org", orgId, "phone-calls", "ready"] as const,
  one: (orgId: string, callId: string) => ["org", orgId, "phone-calls", callId] as const,
  callerId: (orgId: string) => ["org", orgId, "phone-caller-id"] as const,
  myNumber: ["account", "phone"] as const,
};

function sessionsOf(api: ApiClient): NonNullable<ApiClient["sessions"]> {
  if (!api.sessions) throw new Error("This server has no sessions");
  return api.sessions;
}
function callsOf(api: ApiClient): NonNullable<ApiClient["phoneCalls"]> {
  if (!api.phoneCalls) throw new Error("This server has no phone calls");
  return api.phoneCalls;
}

/** A conversation's sessions, the current one first; empty while it never had a new one. */
export function useSessions(orgId: string, channelId: string | null | undefined) {
  const api = useApi();
  return useQuery({
    queryKey: sessionKeys.list(orgId, channelId ?? ""),
    queryFn: async () => (await sessionsOf(api).list(orgId, channelId ?? "")).sessions,
    enabled: Boolean(orgId && channelId && api.sessions),
    staleTime: 30_000,
  });
}

/** The current session of a conversation, or null when it never had a boundary. */
export function useCurrentSession(orgId: string, channelId: string | null | undefined) {
  const sessions = useSessions(orgId, channelId).data;
  return sessions?.find((s) => s.current) ?? null;
}

/** One earlier session's messages (its read-only view). `first`: the conversation's first. */
export function useSessionMessages(orgId: string, channelId: string, sessionId: string | null, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: sessionKeys.messages(orgId, channelId, sessionId ?? ""),
    queryFn: async () => (await sessionsOf(api).messages(orgId, channelId, sessionId ?? "first")).messages,
    enabled: enabled && Boolean(orgId && channelId && sessionId !== undefined && api.sessions),
  });
}

/** The list with a session the server just started in front, current, and the one it closed ended. */
export const withCurrent =
  (session: ConversationSession) =>
  (list: ConversationSession[] | undefined): ConversationSession[] | undefined =>
    // A conversation's first boundary: the list read again brings the first session with it, which this one closed.
    !list || list.length === 0
      ? list
      : [
          session,
          ...list
            .filter((s) => s.id !== session.id)
            .map((s) => (s.current ? { ...s, current: false, endedAt: s.endedAt ?? session.startedAt } : s)),
        ];

/** "Nova sessão": the screen empties and the agent starts fresh. */
export function useStartSession(orgId: string, channelId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => sessionsOf(api).start(orgId, channelId),
    onSuccess: ({ session }) => {
      if (session) qc.setQueryData(sessionKeys.list(orgId, channelId), withCurrent(session));
      void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", channelId, "context-status"] });
      return qc.invalidateQueries({ queryKey: sessionKeys.list(orgId, channelId) });
    },
  });
}

/** Reopens an earlier session (`first` for the conversation's first) to go on with it. */
export function useReopenSession(orgId: string, channelId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sessionId: string | null) => sessionsOf(api).reopen(orgId, channelId, sessionId ?? "first"),
    onSuccess: async ({ session }) => {
      // The tab switches at once: the new current session goes into the list before it is read again.
      if (session) qc.setQueryData(sessionKeys.list(orgId, channelId), withCurrent(session));
      await qc.invalidateQueries({ queryKey: sessionKeys.list(orgId, channelId) });
      // The carried messages may be older than the latest page: read the conversation again.
      await qc.invalidateQueries({ queryKey: keys.messages(orgId, channelId) });
    },
  });
}

/** Live context window occupancy, compaction settings and durable summary metadata (`/context`). */
export function useContextStatus(
  orgId: string,
  channelId: string | null | undefined,
  opts: { threadId?: string | null; agentId?: string | null } = {},
  enabled = true,
) {
  const api = useApi();
  return useQuery({
    queryKey: sessionKeys.contextStatus(orgId, channelId ?? "", opts.threadId, opts.agentId),
    queryFn: async () => {
      const fn = sessionsOf(api).contextStatus;
      if (!fn) throw new Error("This server does not expose context status");
      return fn(orgId, channelId ?? "", opts);
    },
    enabled: Boolean(enabled && orgId && channelId && api.sessions?.contextStatus),
    staleTime: 10_000,
  });
}

/** Triggers manual context compaction (`/compact [instructions]`) and refreshes `/context`. */
export function useCompactConversation(orgId: string, channelId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input?: CompactConversationInput) => {
      const fn = sessionsOf(api).compact;
      if (!fn) throw new Error("This server does not support /compact");
      return fn(orgId, channelId, input);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["org", orgId, "channel", channelId, "context-status"] }),
  });
}

/** Whether the Doug here can call for me, and my own number. */
export function usePhoneCallReadiness(orgId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: callKeys.ready(orgId),
    queryFn: () => callsOf(api).ready(orgId),
    enabled: enabled && Boolean(orgId && api.phoneCalls),
    staleTime: 60_000,
  });
}

/** Asks the Doug for a call; my number, given once, is kept (the readiness reads it again). */
export function useRequestPhoneCall(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: PhoneCallRequest) => callsOf(api).request(orgId, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: callKeys.ready(orgId) }),
  });
}

/** One call, updated live over WebSocket and polled while active as a fallback. */
export function usePhoneCall(orgId: string, callId: string | null) {
  const api = useApi();
  return useQuery({
    queryKey: callKeys.one(orgId, callId ?? ""),
    queryFn: () => callsOf(api).get(orgId, callId ?? ""),
    enabled: Boolean(orgId && callId && api.phoneCalls),
    refetchInterval: (q) => (!q.state.data || isPhoneCallActive(q.state.data.status) ? 4000 : false),
  });
}

/** Hangs up an active phone call cleanly. */
export function useEndPhoneCall(orgId: string, callId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => {
      const end = callsOf(api).end;
      if (!end) throw new Error("This server doesn't support ending phone calls");
      return end(orgId, callId);
    },
    onSuccess: (call) => qc.setQueryData(callKeys.one(orgId, callId), call),
  });
}

/** Takes over an active phone call live (in-app PCM relay or phone bridge). */
export function useTakeOverPhoneCall(orgId: string, callId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input?: { mode?: "relay" | "phone"; sampleRate?: number }) => {
      const takeOver = callsOf(api).takeOver;
      if (!takeOver) throw new Error("This server doesn't support taking over phone calls");
      return takeOver(orgId, callId, input);
    },
    onSuccess: (res) => qc.setQueryData(callKeys.one(orgId, callId), res.call),
  });
}

/** My own phone number and Verified Caller ID status for this workspace's line. */
export function usePhoneCallerId(orgId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: callKeys.callerId(orgId),
    queryFn: () => {
      const callerId = callsOf(api).callerId;
      if (!callerId) throw new Error("This server doesn't support caller ID verification");
      return callerId(orgId);
    },
    enabled: enabled && Boolean(orgId && api.phoneCalls?.callerId),
  });
}

/** Starts 1-step Caller ID verification for the user's own number. */
export function useVerifyCallerId(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (number: string) => {
      const verify = callsOf(api).verifyCallerId;
      if (!verify) throw new Error("This server doesn't support caller ID verification");
      return verify(orgId, number);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: callKeys.callerId(orgId) });
      void qc.invalidateQueries({ queryKey: callKeys.ready(orgId) });
    },
  });
}

/** Enables or disables calling with the user's verified number on eligible calls. */
export function useSetUseCallerId(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => {
      const setUse = callsOf(api).setUseCallerId;
      if (!setUse) throw new Error("This server doesn't support caller ID preferences");
      return setUse(enabled);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: callKeys.callerId(orgId) });
      void qc.invalidateQueries({ queryKey: callKeys.ready(orgId) });
    },
  });
}
