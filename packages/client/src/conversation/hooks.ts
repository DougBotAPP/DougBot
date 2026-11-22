import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { keys } from "../api/keys";
import type { PhoneCallRequest } from "./types";

/*
 * "Nova sessão" (docs/adr/doug-0056-conversation-sessions.md) and "Me ligue" / "Ligar para alguém"
 * (docs/adr/doug-0055-redesign-vidro.md) in the apps. The web and the phone app read the same hooks.
 */

/** The sessions' query keys: the realtime event `conversation.session` refreshes `list` (web and phone). */
export const sessionKeys = {
  list: (orgId: string, channelId: string) => ["org", orgId, "channel", channelId, "sessions"] as const,
  messages: (orgId: string, channelId: string, sessionId: string) =>
    ["org", orgId, "channel", channelId, "sessions", sessionId, "messages"] as const,
};
const callKeys = {
  ready: (orgId: string) => ["org", orgId, "phone-calls", "ready"] as const,
  one: (orgId: string, callId: string) => ["org", orgId, "phone-calls", callId] as const,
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

/** "Nova sessão": the screen empties and the agent starts fresh. */
export function useStartSession(orgId: string, channelId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => sessionsOf(api).start(orgId, channelId),
    onSuccess: () => qc.invalidateQueries({ queryKey: sessionKeys.list(orgId, channelId) }),
  });
}

/** Reopens an earlier session (`first` for the conversation's first) to go on with it. */
export function useReopenSession(orgId: string, channelId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sessionId: string | null) => sessionsOf(api).reopen(orgId, channelId, sessionId ?? "first"),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: sessionKeys.list(orgId, channelId) });
      // The carried messages may be older than the latest page: read the conversation again.
      await qc.invalidateQueries({ queryKey: keys.messages(orgId, channelId) });
    },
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

/** One call, read again every few seconds while it goes on (the card's progress), then still. */
export function usePhoneCall(orgId: string, callId: string | null) {
  const api = useApi();
  return useQuery({
    queryKey: callKeys.one(orgId, callId ?? ""),
    queryFn: () => callsOf(api).get(orgId, callId ?? ""),
    enabled: Boolean(orgId && callId && api.phoneCalls),
    refetchInterval: (q) => (q.state.data?.status === "calling" || !q.state.data ? 4000 : false),
  });
}

/** My own number for "Me ligue" (every workspace). */
export function useMyPhoneNumber() {
  const api = useApi();
  return useQuery({
    queryKey: callKeys.myNumber,
    queryFn: async () => (await callsOf(api).myNumber()).number,
    enabled: Boolean(api.phoneCalls),
  });
}

export function useSaveMyPhoneNumber() {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (number: string | null) => callsOf(api).saveMyNumber(number),
    onSuccess: (r) => qc.setQueryData(callKeys.myNumber, r.number),
  });
}
