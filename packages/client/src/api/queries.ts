import type { OpeningPick } from "@dougbot/ui/blocks/spec";
import { addToGroup } from "@dougbot/ui/groups";
import { isQuietNotice, isSilentAutoWork } from "@dougbot/ui/message-notices";
import { compareUtc } from "@dougbot/ui/session-roots";
import type { VoiceFix } from "@dougbot/ui/voice-facts";
import {
  CancelledError,
  hashKey,
  type InfiniteData,
  type InvalidateQueryFilters,
  mutationOptions,
  notifyManager,
  type Query,
  type QueryClient,
  queryOptions,
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { dougCentralKeys } from "../doug-central/queries";
import { cardSendsMail } from "../lib/action-card-mail";
import { moveInGroups } from "../lib/agent-groups";
import { type LevelsBefore, levelsBefore, undoNeedsReason } from "../lib/approvals-level";
import { artifactRefs } from "../lib/artifacts";
import { blockEdits, newerBlockState, stateForPage } from "../lib/blocks";
import { channelById, resolveChannelRef } from "../lib/channel-refs";
import type { ChoiceAnswer } from "../lib/choices";
import {
  CONSULT_CONVERSATION_POLL_MS,
  CONSULT_GROUP_POLL_MS,
  consultationIndex,
  exchangeIds,
  pairItemOf,
} from "../lib/consult-group";
import { consultationsOf, forPeople } from "../lib/consultations";
import { dmOfChannel, frontOf, unreadOf, withTabRead } from "../lib/dm-tabs";
import { answerWithin, isGone, sendFailureOf, sendWaits, sessionEnded } from "../lib/error-checks";
import { openGoogleFileOf } from "../lib/google-docs-links";
import { houseAskAgainMs, houseAwayOf } from "../lib/house-texts";
import { heldBack } from "../lib/issues";
import { ISSUES_VIEW_DEFAULT, type IssuesViewChange, withIssuesView } from "../lib/issues-view";
import { channelPages, isMessageList, threadViews } from "../lib/live-query-client";
import { resolveWork, workEndsOf, workIsOver } from "../lib/long-work";
import { isMediaAfterReply, messageMediaOf, postedMedia } from "../lib/media";
import { isConnected } from "../lib/member-groups";
import { chronological, mayHaveLocal, messageKey, ordered, shareMessagePage, withLiveWork } from "../lib/message-order";
import { routineReportText } from "../lib/notices";
import {
  matchesFilter,
  type NotificationPages,
  notificationBatch,
  onlyRings,
  type ReplyTarget,
  snoozeTimes,
  updateNotificationPages,
  withServerCounts,
} from "../lib/notifications";
import { pageRefOf } from "../lib/page-ref";
import { workspaceUsesApi } from "../lib/plan-usage";
import { learnPlanModels } from "../lib/plans";
import { presenceOfAvailability } from "../lib/presence";
import { modelById } from "../lib/providers";
import { setMyReaction } from "../lib/reactions";
import { recentConversations } from "../lib/recent";
import { replyOf } from "../lib/reply";
import { firstVisitOf, teamAnswered } from "../lib/right-hand";
import { type LodiPrefs, type LodiPrefsPatch, legacyPatch } from "../lib/right-hand-prefs";
import { firstRow, revise, rowLookup } from "../lib/row-lookup";
import { withRead } from "../lib/seen";
import {
  knownToolOrder,
  sidebarDefaults,
  sidebarItemOrder,
  sidebarSections,
  withSidebarPlace,
} from "../lib/sidebar-items";
import { repinAgent, SIDEBAR_VIEW_DEFAULT, unpinAgents } from "../lib/sidebar-view";
import type { TeamWeekAct } from "../lib/team-week";
import { loadThreadRange, threadStartOf } from "../lib/threads";
import { upsertMessage, withLocalCopies } from "../lib/timeline";
import { unreadReplies } from "../lib/unread-threads";
import { listedText, pendingVoice } from "../lib/voice";
import { type FileComment, liveRefOf } from "../live/types";
import type { RealtimeConnection } from "../realtime/connection";
import { readUnknownMembers, setOrgDeletion } from "../realtime/machines";
import {
  BACK_TO_TAB,
  BOOT_PART_NAMES,
  BOOT_SEEDS,
  channelsQuery,
  instanceQuery,
  legalFactsQuery,
  meQuery,
  onQueryEvent,
  part,
  readBoot,
  rememberWorkspace,
  routinesQuery,
  unlessBooting,
  useMe,
  workspaces,
} from "./boot-queries";
import type { ApiClient } from "./client";
import { type AgentReactionEffect, useAgentReaction, useApi, useCardVia } from "./context";
import { ApiError } from "./http";
import { dropIssueFromLists, isIssue, issueListsOf, taskMarks, writeIssues } from "./issue-cache";
import {
  invalidate,
  keepWithin,
  keys,
  ME_HASH,
  mutationSession,
  perClient,
  queryEntry,
  refreshAll,
  sameSession,
} from "./keys";
import { keepSending, outbox } from "./outbox";
import { cardRows, refreshAccepted } from "./proposal-cards";
import { CHAT_KEPT_MS } from "./snapshot";
import type * as Api from "./types";
import { WORKSPACE_ACTION_IDS } from "./types";

export * from "./boot-queries";

import {
  dmsQuery,
  MESSAGES_PAGE,
  THREAD_PAGE,
  threadMessagesQuery,
  useAgents,
  useChannels,
  useDms,
} from "./core-queries";

export * from "./core-queries";

/**
 * React Query hooks over the `ApiClient`. Reads are cached per organization;
 * writes invalidate what they change. Mutation errors become toasts in
 * `createQueryClient` (src/app/query-client.ts).
 */

export const useLegalFacts = () => useQuery(legalFactsQuery(useApi()));

/**
 * Whether the server is updating now (`/api/health`'s `restart`, ADR doug-0005): read every 20 s, so the apps can say
 * why agents' new work waits for a minute or two (the owner, 25 November 2026).
 */
export const useServerUpdating = () => {
  const api = useApi();
  const health = useQuery({
    queryKey: [...keys.health, "restart"],
    queryFn: () => api.system.health(),
    refetchInterval: 20_000,
    refetchIntervalInBackground: false,
    retry: false,
  });
  return health.data?.restart !== undefined;
};

/** The usage report's switch: `null` for everyone but the installation's owner. */
export const useServerTelemetry = () => useApiQuery(keys.telemetry, (api) => api.system.telemetry());

/** How often `/api/app/server-update` polls while an update runs, while reconnecting after restart, and when idle. */
export const SERVER_UPDATE_POLL_MS = 10_000;
export const SERVER_UPDATE_RECONNECT_POLL_MS = 3_000;
export const SERVER_UPDATE_IDLE_POLL_MS = 30 * 60_000;

/**
 * Whether a newer DougBot is published (ADR doug-0063): `null` for everyone but the installation's owner. Read again
 * every 10 seconds while an update runs (every 3 seconds if the server is temporarily unreachable while restarting),
 * and every half hour otherwise.
 */
export const useServerUpdate = () =>
  useApiQuery(keys.serverUpdate, (api) => api.system.serverUpdate(), {
    refetchInterval: (q) => {
      const state = q.state.data?.state;
      const active = state === "requested" || state === "updating";
      if (!active) return SERVER_UPDATE_IDLE_POLL_MS;
      return q.state.error ? SERVER_UPDATE_RECONNECT_POLL_MS : SERVER_UPDATE_POLL_MS;
    },
    retry: false,
  });

export function useRequestServerUpdate() {
  return useApiChange(
    (api) => api.system.requestServerUpdate(),
    (qc, update) => qc.setQueryData(keys.serverUpdate, update),
  );
}

export function useSetServerTelemetry() {
  return useApiChange(
    (api, enabled: boolean) => api.system.setTelemetry(enabled),
    (qc, telemetry) => qc.setQueryData(keys.telemetry, telemetry),
  );
}

/** The installation's Jev key: `null` for everyone but its owner on a self-hosted server. */
export const useJevKey = () => useApiQuery(keys.jev, (api) => api.system.jev());

// A setting takes the server's reply immediately. Related surfaces read again in the background.
// A form which shows its own error opts out of the global toast.
function useSettingChange<T, Result>(
  key: readonly string[],
  change: (api: ApiClient, input: T) => Promise<Result>,
  silent: boolean,
  predicate?: (q: Query) => boolean,
) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: T) => change(api, input),
    onSuccess: (value) => {
      qc.setQueryData(key, value);
      if (predicate) void qc.invalidateQueries({ predicate });
    },
    ...(silent && { meta: { silent: true } }),
  }));
}

function useJevChange<T>(change: (api: ApiClient, input: T) => Promise<Api.JevKey>, silent = false) {
  return useSettingChange(keys.jev, change, silent, (q) => q.queryKey[3] === "ai-status");
}
export const useSaveJevKey = () => useJevChange((api, input: Api.JevKeyInput) => api.system.saveJev(input), true);
export const useCheckJevKey = () => useJevChange<void>((api) => api.system.checkJev());
export const useRemoveJevKey = () => useJevChange<void>((api) => api.system.removeJev());
/** Stops using DougBot's courtesy week here (docs/adr/doug-0105-jev-courtesy-relay.md). */
export const useStopJevTrial = () => useJevChange<void>((api) => api.system.stopJevTrial());
/** Starts the courtesy week: the browser then goes to DougBot's consent page. */
export const useStartJevTrial = () => useApiWrite((api, redirect: string) => api.system.startJevTrial(redirect));
/** On DougBot's own site: this account's courtesy week. */
export const useJevCourtesy = () => useApiQuery([...keys.jev, "courtesy"], (api) => api.system.jevCourtesy());
export const useGrantJevCourtesy = () =>
  useApiWrite((api, input: Api.JevCourtesyAsk) => api.system.grantJevCourtesy(input), { silent: true });

/** The installation's GIPHY key (ADR 0091): `null` for everyone but its owner on a self-hosted server. */
export const useGifKey = () => useApiQuery(keys.gifKey, (api) => api.system.gifKey());

function useGifKeyChange<T>(change: (api: ApiClient, input: T) => Promise<Api.GifKey>, silent = false) {
  return useSettingChange(
    keys.gifKey,
    change,
    silent,
    (q) => q.queryKey[0] === "org" && (q.queryKey[2] === "settings" || q.queryKey[2] === "gifs"),
  );
}
export const useSaveGifKey = () => useGifKeyChange((api, apiKey: string) => api.system.saveGifKey(apiKey), true);
export const useRemoveGifKey = () => useGifKeyChange<void>((api) => api.system.removeGifKey());

/** The installation's speech engine (ADR 0100): `null` for everyone but its owner on a self-hosted server. */
export const useSpeechKey = () => useApiQuery(keys.speechKey, (api) => api.system.speechKey());

function useSpeechKeyChange<T>(change: (api: ApiClient, input: T) => Promise<Api.SpeechKey>, silent = false) {
  return useSettingChange(
    keys.speechKey,
    change,
    silent,
    (q) => q.queryKey[0] === "org" && q.queryKey[2] === "settings",
  );
}
export const useSaveSpeechKey = () =>
  useSpeechKeyChange((api, input: Api.SpeechKeyInput) => api.system.saveSpeechKey(input), true);
export const useRemoveSpeechKey = () => useSpeechKeyChange<void>((api) => api.system.removeSpeechKey());

/**
 * The company requests, for the installation's owner (`null` to everyone else, and on DougBot itself), one page
 * at a time, filtered by step and by a search over the company, the person and the address.
 */
export const useCompanyRequests = (query: { status?: string; q?: string } = {}) => {
  const api = useApi();
  const key = JSON.stringify(query);
  return useInfiniteQuery({
    queryKey: keys.companyRequests(key),
    queryFn: ({ pageParam }) => api.system.companyRequests({ ...query, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last?.next ?? undefined,
  });
};

function cacheCompany(qc: QueryClient, request: Api.CompanyRequest) {
  qc.setQueryData(keys.companyRequest(request.id), request);
  invalidate(qc, keys.companyLists);
}

function useCompanyChange<T>(change: (api: ApiClient, input: T) => Promise<Api.CompanyRequest>) {
  return useApiChange(change, cacheCompany);
}
export const useSetCompanyStatus = () =>
  useCompanyChange((api, input: { id: string; status: Api.CompanyRequestStatus }) =>
    api.system.setCompanyStatus(input.id, input.status),
  );
export const useSaveCompanyNotes = () =>
  useCompanyChange((api, input: { id: string; notes: string }) => api.system.saveCompanyNotes(input.id, input.notes));
export const useSaveCompanyClientCode = () =>
  useCompanyChange((api, input: { id: string; clientCode: string | null }) =>
    api.system.saveCompanyClientCode(input.id, input.clientCode),
  );

/** Erases a request and everything it holds (LGPD): the list and the counts are read again. */
export const useDeleteCompanyRequest = () =>
  useFormChange(
    (api, id: string) => api.system.deleteCompanyRequest(id),
    (qc, _done, id) => {
      qc.removeQueries({ queryKey: keys.companyRequest(id) });
      invalidate(qc, keys.companyLists);
    },
  );

/** The Invite: its answer's outcome is the caller's to read (an email sent, one too recent, an account allowed). */
export const useInviteCompany = () =>
  useFormChange(
    (api, id: string): Promise<Api.CompanyRequestInvite> => api.system.inviteCompany(id),
    (qc, { request }) => cacheCompany(qc, request),
  );

/** Whether the house AI stands in here, its switch and its monthly limit (docs/adr/doug-0047-house-ai.md). */
export const useHouseAi = (orgId: string, enabled = true) =>
  useApiQuery(keys.houseAi(orgId), (api) => api.houseAi.get(orgId), { staleTime: 60_000, enabled });
/** Turns the house AI on or off here, or sets its monthly limit (`configure`). */
export const useSetHouseAi = (orgId: string) =>
  useApiChange(
    (api, change: { on?: boolean; monthlyCredits?: number | null }): Promise<Api.HouseAi> =>
      api.houseAi.set(orgId, change),
    (qc, view) => {
      qc.setQueryData(keys.houseAi(orgId), view);
      // The Doug may think again with it: its no-AI cards read the AI status.
      invalidate(qc, keys.aiStatus(orgId));
    },
  );

/** The workspace's fixed Brazilian IP: its switch and what the wallet said (docs/adr/doug-0075-ip-fixo.md). */
export const useFixedIp = (orgId: string, enabled = true) =>
  useApiQuery(keys.fixedIp(orgId), (api) => api.fixedIp.get(orgId), { staleTime: 60_000, enabled });
/** Turns the fixed IP on (the wallet charges the first month) or off (`configure`). */
export const useSetFixedIp = (orgId: string, monthlyCredits?: number | null) =>
  useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (on: boolean): Promise<Api.FixedIp> => api.fixedIp.set(orgId, on, monthlyCredits ?? undefined),
    onError: () => qc.invalidateQueries({ queryKey: keys.fixedIp(orgId) }),
    onSuccess: (view) => {
      qc.setQueryData(keys.fixedIp(orgId), view);
      // The first month came out of the credits.
      void qc.invalidateQueries({ queryKey: ["org", orgId, "media"] });
    },
  }));

/** Whether calls with agents and "Ouvir" work in this workspace (ADR doug-0006). */
export const useLiveVoice = (orgId: string) =>
  useApiQuery(keys.liveVoice(orgId), (api) => api.liveVoice.get(orgId), { staleTime: 60_000 });

function useLiveVoiceChange<T>(orgId: string, change: (api: ApiClient, input: T) => Promise<Api.LiveVoice>) {
  return useSettingChange(keys.liveVoice(orgId), change, true);
}
export const useSaveLiveVoiceKey = (orgId: string) =>
  useLiveVoiceChange(orgId, (api, apiKey: string) => api.liveVoice.saveKey(orgId, apiKey));
export const useRemoveLiveVoiceKey = (orgId: string) =>
  useLiveVoiceChange<void>(orgId, (api) => api.liveVoice.removeKey(orgId));
/** The voice of calls here (docs/adr/doug-0036-house-voice.md): the house voice, GPT-Live, or null for the default. */
export const useSetLiveVoiceEngine = (orgId: string) =>
  useLiveVoiceChange(orgId, (api, engine: Api.LiveVoiceEngine | null) => api.liveVoice.setEngine(orgId, engine));
/** The most credits the house voice may spend here in a month; null: no limit. */
export const useSetLiveVoiceLimit = (orgId: string) =>
  useLiveVoiceChange(orgId, (api, credits: number | null) => api.liveVoice.setMonthlyLimit(orgId, credits));
/** The workspace's notes on how its agents behave on calls (docs/adr/doug-0006-live-voice.md §11). */
export const useSaveCallNotes = (orgId: string) =>
  useLiveVoiceChange(orgId, (api, notes: string) => api.liveVoice.saveCallNotes(orgId, notes));

/** The person's own phone line for their Doug, and whether the Doug here may call (docs/adr/doug-0035-phone-calls.md). */
export const usePhoneLine = (orgId: string) =>
  useApiQuery(keys.phoneLine(orgId), (api) => api.liveVoice.phoneLine(orgId), { staleTime: 60_000 });
function usePhoneLineChange<T>(orgId: string, change: (api: ApiClient, input: T) => Promise<Api.PhoneLine>) {
  return useSettingChange(keys.phoneLine(orgId), change, true);
}
export const useSavePhoneLine = (orgId: string) =>
  usePhoneLineChange(orgId, (api, input: { url: string; token: string }) => api.liveVoice.savePhoneLine(orgId, input));
export const useRemovePhoneLine = (orgId: string) =>
  usePhoneLineChange<void>(orgId, (api) => api.liveVoice.removePhoneLine(orgId));
export const useSetPhoneEngine = (orgId: string) =>
  usePhoneLineChange(orgId, (api, engine: Api.PhoneEngine) => api.liveVoice.setPhoneEngine(orgId, engine));

/** A conversation's live voice room, for its Join banner: kept fresh by `live.room` events and a slow poll. */
export const useChannelLiveRoom = (orgId: string, channelId: string, enabled = true) =>
  useApiQuery(
    keys.liveRoom(orgId, channelId),
    async (api) => (await api.liveVoice.channelRoom(orgId, channelId)).room,
    { enabled, refetchInterval: 30_000 },
  );

/**
 * The server's Web Push key (ADR 0071): `null` when this server has Web Push off. Asked only where this
 * browser could take pushes (`enabled`); the key changes only when the server's does.
 */
export const useWebPushKey = (enabled = true) =>
  useApiQuery(keys.webPushKey, (api) => api.push.webKey(), { enabled, staleTime: 60 * 60_000 });

/** How often `useClosingMe` asks `GET /me` again: no event says that a deletion was undone. */
export const CLOSING_POLL_MS = 30_000;

/**
 * `GET /me` while a workspace's line on top, or an account's screen, says it is being deleted: every 30 s and whenever
 * the app comes back to the front, so a restore shows at once and a deletion done drops it from the list.
 */
export const useClosingMe = () =>
  useQuery({ ...meQuery(useApi()), refetchInterval: CLOSING_POLL_MS, refetchOnWindowFocus: "always" });

/**
 * Brings my account back; `GET /me` then opens its workspaces again. Refused for no session (deleting the account
 * ended them all): nobody is signed in, as `GET /me` says with the same answer, so the screen that offered it yields.
 */
export function useRestoreAccount() {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: () => api.account.restore(),
    onSuccess: () => qc.refetchQueries({ queryKey: keys.me }),
    onError: (error) => {
      if (sessionEnded(error)) qc.setQueryData(keys.me, null);
    },
  }));
}

/** What deleting my account would do (`GET /account/deletion`): asked anew each time. */
export const useAccountDeletionPlan = (enabled = true) =>
  useApiQuery(keys.accountDeletion, (api) => api.account.deletionPlan(), { enabled, staleTime: 0, gcTime: 0 });

/**
 * Deletes the workspace (owners), with the proof that it's them (the emailed code, or the password). Its line on top
 * shows here at once, and through `org.deleting` everywhere else. The dialog says its refusals.
 */
export function useDeleteWorkspace(orgId: string) {
  return useFormChange(
    (api, proof: Api.DeletionProofInput) => api.orgs.deleteWorkspace(orgId, proof),
    (qc, { dueAt }) => {
      const me = qc.getQueryData<Api.Me | null>(keys.me);
      setOrgDeletion(qc, orgId, {
        dueAt,
        requestedAt: new Date().toISOString(),
        requestedBy: me ? { id: me.user.id, name: me.user.name } : null,
      });
      invalidate(qc, keys.me);
    },
  );
}

/** Resets a workspace (owners): its apps read everything again when it is done (`org.reset`). */
export function useResetWorkspace(orgId: string) {
  return useApiWrite((api, proof: Api.DeletionProofInput) => api.orgs.reset(orgId, proof), { silent: true });
}

/** Restores a workspace being deleted (owners): it opens again for everyone. */
export function useRestoreWorkspace(orgId: string) {
  return useApiChange(
    (api) => api.orgs.restore(orgId),
    (qc) => {
      setOrgDeletion(qc, orgId, null);
      // An unfinished one resumes its onboarding: `GET /me` says so again.
      invalidate(qc, keys.me);
    },
  );
}

// ── Organization ────────────────────────────────────────────────────────────

export function useChangeRole(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const via = useCardVia();
  return useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: Api.Role }) => api.orgs.changeRole(orgId, userId, role, via),
    onSettled: () => refreshRoles(qc, orgId),
  });
}

/** Roles changed: the roles, the people (their roles) and `me` (what you may do now) are read again. */
export const refreshRoles = (qc: QueryClient, orgId: string) =>
  refreshAll(qc, keys.roles(orgId), keys.people(orgId), keys.members(orgId), keys.me);

/** `silent`: the caller shows a failure itself (in its dialog). */
export function useCreateRole(orgId: string, silent = false) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent },
    mutationFn: (input: Api.RoleInput) => api.roles.create(orgId, input),
    onSettled: () => refreshRoles(qc, orgId),
  }));
}

/**
 * Changes a role at once on screen (the toggles save by themselves), then reads the truth back. `silent`: the caller
 * shows a failure itself.
 */
export function useUpdateRole(orgId: string, silent = false) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent },
    mutationFn: ({ roleId, patch }: { roleId: string; patch: Partial<Api.RoleInput> }) =>
      api.roles.update(orgId, roleId, patch),
    onMutate: async ({ roleId, patch }) => {
      await qc.cancelQueries({ queryKey: keys.roles(orgId) });
      const before = qc.getQueryData<Api.OrgRoles>(keys.roles(orgId));
      if (before)
        qc.setQueryData<Api.OrgRoles>(keys.roles(orgId), {
          ...before,
          roles: before.roles.map((r) => (r.id === roleId ? { ...r, ...patch } : r)),
        });
      return { before };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.before) qc.setQueryData(keys.roles(orgId), ctx.before);
    },
    onSettled: () => refreshRoles(qc, orgId),
  }));
}

/** `silent`: the caller shows a failure itself (in its dialog). */
export function useDeleteRole(orgId: string, silent = false) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent },
    mutationFn: (roleId: string) => api.roles.remove(orgId, roleId),
    onSettled: () => refreshRoles(qc, orgId),
  }));
}

export function useReorderRoles(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (ids: string[]) => api.roles.reorder(orgId, ids),
    onMutate: async (ids) => {
      await qc.cancelQueries({ queryKey: keys.roles(orgId) });
      const before = qc.getQueryData<Api.OrgRoles>(keys.roles(orgId));
      if (before) {
        const at = new Map(ids.map((id, i) => [id, i]));
        qc.setQueryData<Api.OrgRoles>(keys.roles(orgId), {
          ...before,
          roles: [...before.roles]
            .map((r) => (at.has(r.id) ? { ...r, position: at.get(r.id) ?? r.position } : r))
            .sort(
              (a, b) => (a.kind === "everyone" ? 1 : 0) - (b.kind === "everyone" ? 1 : 0) || a.position - b.position,
            ),
        });
      }
      return { before };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.before) qc.setQueryData(keys.roles(orgId), ctx.before);
    },
    onSettled: () => refreshRoles(qc, orgId),
  }));
}

/**
 * "Quem pode…": who holds one row, `everyone` and the roles in one call (`PUT …/permissions/{row}`); the roles it
 * answers with replace the cached ones. `silent`: the caller shows a failure itself.
 */
export function useSetRowHolders(orgId: string, silent = false) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent },
    mutationFn: ({ row, holders }: { row: string; holders: Api.RowHolders }) => api.roles.setRow(orgId, row, holders),
    onSuccess: (roles) => qc.setQueryData(keys.roles(orgId), roles),
    onSettled: () => refreshRoles(qc, orgId),
  }));
}

/**
 * Sets a person's roles (exactly these). `mailLossSeen`: the mailboxes they were told agents lose
 * (`api.roles.mailLoss`); one given since refuses it with `agent.mail_loss_changed`, to ask again.
 */
export function useSetMemberRoles(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const via = useCardVia();
  return useMutation({
    mutationFn: ({ userId, roleIds, mailLossSeen }: { userId: string; roleIds: string[]; mailLossSeen?: string[] }) =>
      api.roles.setFor(orgId, userId, roleIds, via, mailLossSeen),
    onMutate: async ({ userId, roleIds }) => {
      await qc.cancelQueries({ queryKey: keys.people(orgId) });
      const before = qc.getQueryData<Api.Person[]>(keys.people(orgId));
      if (before)
        qc.setQueryData<Api.Person[]>(
          keys.people(orgId),
          before.map((p) => (p.userId === userId ? { ...p, roleIds } : p)),
        );
      return { before };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.before) qc.setQueryData(keys.people(orgId), ctx.before);
    },
    onSettled: () => refreshRoles(qc, orgId),
  });
}

/** What removing this person (or leaving) does, while the confirmation is open. */
export const useRemovalPreview = (orgId: string, userId: string | null) =>
  useApiQuery(["org", orgId, "removal", userId], (api) => api.orgs.removal(orgId, userId ?? ""), {
    enabled: userId !== null,
    staleTime: 0,
  });

/** Removes a member, or leaves: the row goes at once; their agents' new owner and the counts follow. */
export function useRemoveMember(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const via = useCardVia();
  return useMutation({
    mutationFn: (userId: string) => api.orgs.removeMember(orgId, userId, via),
    onMutate: async (userId) => {
      await qc.cancelQueries({ queryKey: keys.people(orgId) });
      const before = qc.getQueryData<Api.Person[]>(keys.people(orgId));
      if (before)
        qc.setQueryData<Api.Person[]>(
          keys.people(orgId),
          before.filter((p) => p.userId !== userId),
        );
      return { before };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.before) qc.setQueryData(keys.people(orgId), ctx.before);
    },
    onSettled: () => {
      for (const key of [keys.people(orgId), keys.members(orgId), keys.overview(orgId), keys.agents(orgId), keys.me])
        void qc.invalidateQueries({ queryKey: key });
    },
  });
}

export const useInvitations = (orgId: string, enabled = true) =>
  useApiQuery(keys.invitations(orgId), (api) => api.orgs.invitations(orgId), { enabled });

export function useRevokeInvitation(orgId: string) {
  return useRefreshOnSuccess(keys.invitations(orgId), (api, id: string) => api.orgs.revokeInvitation(orgId, id));
}

// ── Agents ──────────────────────────────────────────────────────────────────

/** The directory includes former agents. Navigation waits only for that list. */
export function refreshAgentRoster(qc: QueryClient, orgId: string) {
  const directory = qc.invalidateQueries({ queryKey: keys.agents(orgId) });
  invalidate(qc, keys.overview(orgId), keys.team(orgId));
  return directory;
}

/** Restaurar on an archived agent (Equipe, the phone's Agentes): back in the team and its lists. */
export function useUnarchiveAgent(orgId: string) {
  return useApiChange(
    (api, agentId: string) => api.agents.unarchive(orgId, agentId),
    (qc) => void refreshAgentRoster(qc, orgId),
  );
}

/** The team screen: refetched every 30 s and on focus, so new consultations show up. */
export const useTeam = (orgId: string) =>
  useApiQuery(keys.team(orgId), (api) => api.agents.team(orgId), {
    staleTime: 15_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });

export const useModels = (enabled = true) => {
  const api = useApi();
  const models = useQuery({
    queryKey: keys.models,
    queryFn: () => api.agents.models(),
    enabled,
    staleTime: 10 * 60_000,
  });
  if (models.data?.planModels) learnPlanModels(models.data.planModels);
  return models;
};

/**
 * "Atualizar modelos" (docs/adr/doug-0150-youtube-cards.md §5): the server reads the model lists again now; the
 * pickers then show its answer, and what an agent's AI and the workspace's AI status say is read again with them.
 */
export const useRefreshModels = (orgId?: string) =>
  useApiChange(
    async (api) => {
      if (!api.agents.refreshModels) return null;
      return api.agents.refreshModels();
    },
    (qc, data) => {
      if (data) {
        if (data.planModels) learnPlanModels(data.planModels);
        qc.setQueryData(keys.models, data);
      }
      invalidate(qc, keys.models);
      if (orgId) {
        invalidate(qc, keys.aiStatus(orgId), keys.agents(orgId));
        // Every agent's AI (`keys.agentBrain`): the models its picker offers.
        void qc.invalidateQueries({ queryKey: ["org", orgId, "agent"] });
      }
    },
  );

/** A YouTube link's video for its card: null when YouTube doesn't show it, or on a server without the route. */
export const useYouTubeVideo = (orgId: string, videoId: string) =>
  useApiQuery(
    keys.youtube(orgId, videoId),
    async (api) => {
      if (!api.youtube) return null;
      try {
        return await api.youtube.video(orgId, videoId);
      } catch (err) {
        if ((err as { status?: number }).status === 404) return null;
        throw err;
      }
    },
    { staleTime: 60 * 60_000, gcTime: 60 * 60_000, retry: 1 },
  );

/** A catalog model's name ("Claude Haiku 5.5") once the list is in: its id for one the list doesn't have, null before. */
export function useModelLabel() {
  const models = useModels();
  return (id: string) => (models.data ? (modelById(models.data.models, id)?.label ?? id) : null);
}

export const useCredentials = (orgId: string, enabled = true) =>
  useApiQuery(keys.credentials(orgId), (api) => api.agents.credentials(orgId), { enabled });

/** `data` is null when the person can't see usage (members). */
export const useUsage = (orgId: string) =>
  useApiQuery(keys.usage(orgId), (api) => api.agents.usage(orgId), { staleTime: 30_000 });

export function useCreateAgent(orgId: string) {
  return useApiChange(
    (api, input: Api.AgentInput) => api.agents.create(orgId, input),
    (qc, _agent, input) => {
      void refreshAgentRoster(qc, orgId);
      // Made from a card: the card says so (its conversation gets the change live too).
      if (input.proposal) void qc.invalidateQueries({ queryKey: keys.agentProposal(orgId, input.proposal) });
    },
  );
}

/** An agent's proposal of a new agent (ADR 0081), by its card's message; `null` id: none. */
export function useAgentProposal(orgId: string, messageId: string | null) {
  return useApiQuery(keys.agentProposal(orgId, messageId ?? ""), (api) => api.agents.proposal(orgId, messageId ?? ""), {
    enabled: Boolean(messageId),
  });
}

/** The right hand's card of a workspace change, whole (its event or a click): in the conversation and its own query. */
export function cacheActionCard(
  qc: QueryClient,
  orgId: string,
  where: { channelId: string; messageId: string },
  card: Api.WorkspaceActionCard,
  source: "event" | "decision" = "event",
) {
  // A local decision already refreshes the invitations prefix, including allInvitations.
  if (source === "event" && cardSendsMail(card)) invalidate(qc, keys.allInvitations(orgId));
  cacheMessageMeta(qc, orgId, where.channelId, where.messageId, () => ({ actionCard: card }));
  qc.setQueryData<Api.WorkspaceActionCardView>(keys.actionCard(orgId, where.messageId), (old) =>
    old ? { ...old, card } : old,
  );
}

/** The card where it was sent (the inbox of whoever may): read on its own, since its conversation isn't theirs. */
export function useActionCard(orgId: string, messageId: string | null) {
  return useApiQuery(
    keys.actionCard(orgId, messageId ?? ""),
    (api) => part(api, "actionCards").get(orgId, messageId ?? ""),
    { enabled: Boolean(messageId) },
  );
}

/**
 * Aplicar, Descartar or Pedir a quem pode on the right hand's card of a workspace change: the card comes back as it is
 * now, and what the change touches (roles, people, channels) is read again.
 */
export function useDecideActionCard(
  orgId: string,
  /** `action`: the card's catalog action. Sent back as `knows` when this build words it, so the server can refuse to
   * apply a change this build would show without saying what it is. */
  where: { channelId: string; messageId: string; action?: string },
) {
  const api = useApi();
  const qc = useQueryClient();
  const knows = (WORKSPACE_ACTION_IDS as readonly string[]).includes(where.action ?? "") ? where.action : undefined;
  return useMutation({
    mutationFn: (decision: "apply" | "dismiss" | "ask") =>
      part(api, "actionCards").decide(orgId, where.messageId, decision, knows),
    onSuccess: ({ card }) => {
      cacheActionCard(qc, orgId, where, card, "decision");
      invalidate(
        qc,
        keys.roles(orgId),
        keys.members(orgId),
        keys.channels(orgId),
        keys.invitations(orgId),
        keys.credentials(orgId),
      );
    },
    // A refusal may have rewritten the card (what it names moved): read it again before anyone taps a second time.
    // Who reads it from their inbox is not in its conversation, so no event brings them the new card.
    onError: () => void qc.invalidateQueries({ queryKey: keys.actionCard(orgId, where.messageId) }),
  });
}

/**
 * "Criar" on an agent's proposal: the agent as proposed, in one click. The card shows it at once, with what it got;
 * the agents, channels and routines lists take it in.
 */
export function useCreateProposedAgent(orgId: string) {
  return useApiChange(
    (api, { messageId, test, edits }: { messageId: string; test?: boolean; edits?: Api.ProposalEdits }) =>
      api.agents.createProposed(
        orgId,
        messageId,
        test || edits ? { ...(test ? { test } : {}), ...(edits ? { edits } : {}) } : undefined,
      ),
    (qc, { proposal }) => {
      cacheAgentProposal(qc, orgId, proposal, proposal);
      void refreshAgentRoster(qc, orgId);
      invalidate(qc, keys.channels(orgId), keys.routines(orgId));
    },
  );
}

/** The right hand's team card as it is now (its mutations and `team.proposal.updated`), in every list of its channel. */
export function cacheTeamCard(
  qc: QueryClient,
  orgId: string,
  where: { channelId: string; messageId: string },
  card: Api.TeamProposalCard,
) {
  cacheMessageMeta(qc, orgId, where.channelId, where.messageId, () => ({ actionCard: card }));
}

/** "Criar o time", "Descartar", "Desfazer" and "Ajustar" on the team card: the card comes back as it is now. */
export function useTeamCard(orgId: string, where: { channelId: string; messageId: string }) {
  const api = useApi();
  const qc = useQueryClient();
  const settle = ({ card }: { card: Api.TeamProposalCard }) => {
    cacheTeamCard(qc, orgId, where, card);
    if (card.state === "created" || card.state === "undone") void refreshAgentRoster(qc, orgId);
    else invalidate(qc, keys.agents(orgId));
    invalidate(qc, keys.channels(orgId), keys.routines(orgId), ["org", orgId, "team-templates"]);
  };
  const { messageId } = where;
  return {
    create: useMutation({ mutationFn: () => api.agents.createTeam(orgId, messageId), onSuccess: settle }),
    deny: useMutation({ mutationFn: () => api.agents.denyTeam(orgId, messageId), onSuccess: settle }),
    undo: useMutation({ mutationFn: () => api.agents.undoTeam(orgId, messageId), onSuccess: settle }),
    adjust: useMutation({
      mutationFn: ({
        handle,
        patch,
      }: {
        handle: string;
        patch: Parameters<ApiClient["agents"]["adjustTeamAgent"]>[3];
      }) => api.agents.adjustTeamAgent(orgId, messageId, handle, patch),
      onSuccess: settle,
    }),
  };
}

/** "Ver modelos de time": the six templates in this language. */
export function useTeamTemplates(orgId: string, locale: string, enabled = true) {
  return useApiQuery(keys.teamTemplates(orgId, locale), (api) => api.agents.teamTemplates(orgId, locale), {
    enabled,
    staleTime: 60_000,
  });
}

/** "Sua marca" (docs/adr/doug-0030-time-doug.md): the brand, the tones to tap in this language, and whether it waits. */
export function useBrand(orgId: string, locale: string, enabled = true) {
  return useApiQuery(keys.brand(orgId, locale), (api) => api.orgs.brand(orgId, locale), { enabled });
}

/**
 * The Doug team's card (docs/adr/doug-0030-time-doug.md): not a gallery template, so it is asked for apart. `enabled`
 * false (an app that doesn't draw it) asks for nothing.
 */
export function useDougTemplate(orgId: string, locale: string, enabled = true) {
  const api = useApi();
  return useQuery({
    ...dougAnswerQuery(api, orgId, locale, enabled),
    // A server from before the Doug team sends none: `null`, never `undefined` (which a screen reads as loading).
    select: (answer: Api.DougTeamAnswer) => answer.doug ?? null,
  });
}

/**
 * Why the Doug team is away on a server that should offer it, for the screens that list it: `unavailable` null when it
 * isn't. While the server keeps asking, the screen asks again by itself; `retry` asks now. A gallery still marked basic
 * once the team is here (read while it was away, or answered just before its texts opened) is read again.
 */
export function useDougUnavailable(orgId: string, locale: string, enabled = true) {
  const api = useApi();
  const qc = useQueryClient();
  const query = useQuery({
    ...dougAnswerQuery(api, orgId, locale, enabled),
    select: (answer: Api.DougTeamAnswer) => answer.unavailable ?? null,
    refetchInterval: (q) => (q.state.data?.unavailable?.retrying ? DOUG_ASK_AGAIN_MS : false),
  });
  // The gallery as last read, watched here and never asked for by this one.
  const standingIn = useQuery({
    queryKey: keys.teamTemplates(orgId, locale),
    queryFn: () => api.agents.teamTemplates(orgId, locale),
    enabled: false,
    select: (templates) => templates.some((x) => x.basic === true),
  });
  const stale = enabled && query.isSuccess && !query.data && standingIn.data === true;
  useEffect(() => {
    if (stale) void qc.invalidateQueries({ queryKey: keys.teamTemplates(orgId, locale), exact: true });
  }, [stale, qc, orgId, locale]);
  return { unavailable: query.data ?? null, retry: () => void query.refetch(), asking: query.isFetching };
}

/**
 * Why this server is without the house's texts (an agent made from them runs without its instructions and skills), or
 * null while it has them. Asked again by itself, soon while the server is still trying. `retry` asks the server to try
 * now (who may create agents), then reads where it stands.
 */
export function useHouseAway(orgId: string, locale: string, enabled = true) {
  const api = useApi();
  const qc = useQueryClient();
  const query = useQuery({
    ...instanceQuery(api),
    enabled,
    refetchOnMount: "always",
    refetchInterval: (q) => houseAskAgainMs(q.state.data?.houseTexts),
    select: (instance) => houseAwayOf(instance.houseTexts),
  });
  const retry = useMutation({
    mutationFn: () => api.agents.dougTemplate(orgId, locale),
    onSettled: async () => {
      await qc.invalidateQueries({ queryKey: keys.dougTemplate(orgId, locale), exact: true });
      await qc.invalidateQueries({ queryKey: keys.instance, exact: true });
    },
  });
  return { away: query.data ?? null, retry: () => retry.mutate(), asking: retry.isPending };
}

/** How often a screen asks whether the Doug team is back while the server is still trying. */
const DOUG_ASK_AGAIN_MS = 30_000;

const dougAnswerQuery = (api: ApiClient, orgId: string, locale: string, enabled: boolean) => ({
  queryKey: keys.dougTemplate(orgId, locale),
  queryFn: () => api.agents.dougTemplate(orgId, locale),
  enabled,
  staleTime: 60_000,
});

/**
 * "Usar este modelo": its card and the right hand's first question land in the person's DM with it. Made, it stays
 * pending until the team is in the agents' list, its routines and channels read before it: a screen that shows the
 * team (the onboarding's last step, the sidebar) finds them there, and nothing on it changes while it arrives.
 * `handles`: the Doug team's agents chosen (docs/adr/doug-0030-time-doug.md), every one when absent.
 */
export function useApplyTeamTemplate(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      templateId,
      locale,
      handles,
      basic,
      add,
    }: {
      templateId: string;
      locale?: string;
      handles?: readonly string[];
      basic?: boolean | undefined;
      /** The Doug team only: add the chosen agents its team here lacks. */
      add?: boolean | undefined;
    }) => api.agents.applyTeamTemplate(orgId, templateId, locale, handles, basic, add),
    onSuccess: async ({ channelId, state }) => {
      invalidate(qc, keys.messages(orgId, channelId));
      if (state === "created")
        await Promise.all([
          qc.prefetchQuery({ ...routinesQuery(api, orgId), staleTime: 0 }),
          qc.prefetchQuery({ ...channelsQuery(api, orgId), staleTime: 0 }),
        ]);
      // The gallery reads this workspace: the @names now taken, and whether it has the Doug team.
      void qc.invalidateQueries({ queryKey: ["org", orgId, "team-templates"] });
      if (state === "created") await refreshAgentRoster(qc, orgId);
      else await qc.invalidateQueries({ queryKey: keys.agents(orgId) });
    },
  });
}

/** The routine a proposal came with, once its agent is where it reports (the card's "Criar a rotina"). */
export function useCreateProposedRoutine(orgId: string) {
  return useApiChange(
    (api, messageId: string) => api.agents.proposalRoutine(orgId, messageId),
    (qc, proposal) => {
      cacheAgentProposal(qc, orgId, proposal, proposal);
      invalidate(qc, keys.routines(orgId));
    },
  );
}

/** "Pedir a um admin" on an agent's proposal the viewer can't create (ADR 0137): the card says it was sent. */
export function useAskAgentProposal(orgId: string) {
  return useApiChange(
    (api, messageId: string) => api.agents.askProposal(orgId, messageId),
    (qc, proposal) => cacheAgentProposal(qc, orgId, proposal, proposal),
  );
}

/** "Recusar" on an agent's proposal: the card shows it at once. */
export function useDenyAgentProposal(orgId: string) {
  return useApiChange(
    (api, messageId: string) => api.agents.denyProposal(orgId, messageId),
    (qc, proposal) => cacheAgentProposal(qc, orgId, proposal, proposal),
  );
}

function agentChanged(qc: QueryClient, orgId: string, agentId: string) {
  invalidate(qc, keys.agents(orgId), keys.agentDetail(orgId, agentId), keys.overview(orgId), keys.usageReport(orgId));
}

/** An agent's photo shows wherever it does: the lists (former agents too), its page and the team. */
function agentPhotoChanged(qc: QueryClient, orgId: string, agentId: string) {
  agentChanged(qc, orgId, agentId);
  invalidate(qc, keys.team(orgId));
}

export function useUpdateAgent(orgId: string, agentId: string) {
  return useApiChange(
    (api, input: Partial<Api.AgentInput>) => api.agents.update(orgId, agentId, input),
    (qc) => agentChanged(qc, orgId, agentId),
  );
}

/**
 * Sets an agent's real photo (its owner or who manages agents): a form with the image, already cropped square, in
 * `file`. The answer is only `{ photo }`, so the agent lists, its page and the team reload.
 */
export function useSetAgentPhoto(orgId: string, agentId: string) {
  return useApiChange(
    (api, body: FormData) => api.agents.setAgentPhoto(orgId, agentId, body),
    (qc) => agentPhotoChanged(qc, orgId, agentId),
  );
}

/** Removes an agent's photo: back to its drawn look. The same lists reload. */
export function useRemoveAgentPhoto(orgId: string, agentId: string) {
  return useApiChange(
    (api) => api.agents.removeAgentPhoto(orgId, agentId),
    (qc) => agentPhotoChanged(qc, orgId, agentId),
  );
}

/** One click's id: a retried request finds the generation it started and pays once (also on phones without `crypto`). */
const clickId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;

/**
 * An agent's picture studio (docs/adr/doug-0167-animated-agent-pictures.md): asked again every few seconds while a
 * portrait or a state is being made, so each shows as soon as it is ready.
 */
export function useAgentPictures(orgId: string, agentId: string, enabled = true) {
  return useApiQuery(keys.agentPictures(orgId, agentId), (api) => api.agents.pictures(orgId, agentId), {
    enabled,
    refetchInterval: (q) => {
      const d = q.state.data;
      const running =
        d?.portraits.some((p) => p.status === "running") ||
        Object.values(d?.moods ?? {}).some((p) => p?.status === "running");
      return running ? 4000 : false;
    },
  });
}

/** What changes when a picture starts, becomes the photo or its states go: the studio and everywhere the face shows. */
function picturesChanged(qc: QueryClient, orgId: string, agentId: string) {
  invalidate(qc, keys.agentPictures(orgId, agentId));
  agentPhotoChanged(qc, orgId, agentId);
}

/** A portrait in a look, from the agent's name and role, on Muse Images, paid from the wallet. */
export function useDrawPortrait(orgId: string, agentId: string) {
  return useApiChange(
    (api, input: { style: Api.PortraitStyle; details?: string }) =>
      api.agents.drawPortrait(orgId, agentId, { ...input, clientId: clickId() }),
    (qc) => void qc.invalidateQueries({ queryKey: keys.agentPictures(orgId, agentId) }),
  );
}

/** A finished portrait becomes the agent's photo. */
export function useChoosePortrait(orgId: string, agentId: string) {
  return useApiChange(
    (api, pictureId: string) => api.agents.choosePortrait(orgId, agentId, pictureId),
    (qc) => picturesChanged(qc, orgId, agentId),
  );
}

/** Its photo animated in each state asked. */
export function useAnimatePhoto(orgId: string, agentId: string) {
  return useApiChange(
    (api, moods: Api.PhotoMood[]) => api.agents.animatePhoto(orgId, agentId, { moods, clientId: clickId() }),
    (qc) => void qc.invalidateQueries({ queryKey: keys.agentPictures(orgId, agentId) }),
  );
}

/** The person's own file for one state. */
export function useSetMoodFile(orgId: string, agentId: string) {
  return useApiChange(
    (api, { mood, file }: { mood: Api.PhotoMood; file: File }) => {
      const body = new FormData();
      body.append("file", file);
      return api.agents.setMoodFile(orgId, agentId, mood, body);
    },
    (qc) => picturesChanged(qc, orgId, agentId),
  );
}

/** Back to the still photo in every state. */
export function useClearPhotoMoods(orgId: string, agentId: string) {
  return useApiChange(
    (api) => api.agents.clearPhotoMoods(orgId, agentId),
    (qc) => picturesChanged(qc, orgId, agentId),
  );
}

/** Confirms a step of a new agent's setup checklist (ADR 0155 §2); the agent lists show it at once. */
export function useConfirmSetup(orgId: string, agentId: string) {
  return useApiChange(
    (api, step: Api.SetupStep) => api.agents.confirmSetup(orgId, agentId, step),
    (qc, saved) => {
      qc.setQueryData<Api.Agent[]>(keys.agents(orgId), (list) =>
        list?.map((a) => (a.id === agentId ? { ...a, setup: saved.setup } : a)),
      );
      agentChanged(qc, orgId, agentId);
    },
  );
}

/** Closes a new agent's checklist for good: every screen drops its card at once (ADR 0155 §2, addendum 2026-12-08). */
export function useCloseSetup(orgId: string, agentId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: () => api.agents.closeSetup(orgId, agentId),
    onMutate: () => {
      qc.setQueryData<Api.Agent[]>(keys.agents(orgId), (list) =>
        list?.map((a) => (a.id === agentId && a.setup ? { ...a, setup: { ...a.setup, closed: true } } : a)),
      );
    },
    onSuccess: (saved) => {
      qc.setQueryData<Api.Agent[]>(keys.agents(orgId), (list) =>
        list?.map((a) => (a.id === agentId ? { ...a, setup: saved.setup } : a)),
      );
      agentChanged(qc, orgId, agentId);
    },
    onError: () => agentChanged(qc, orgId, agentId),
  }));
}

/** `silent`: the caller shows a failure itself (a refused key, in its dialog with the way to fix it). */
export function useAddCredential(orgId: string, silent = false) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent },
    mutationFn: (input: Parameters<ApiClient["agents"]["addCredential"]>[1]) => api.agents.addCredential(orgId, input),
    onSuccess: () => {
      // An OpenRouter key brings its models into the pickers.
      invalidate(qc, keys.models);
      return qc.invalidateQueries({ queryKey: keys.credentials(orgId) });
    },
  }));
}

/** What an endpoint lists before it is saved (ADR 0146). */
export function useEndpointModels(orgId: string) {
  return useApiWrite((api, input: Parameters<ApiClient["agents"]["endpointModels"]>[1]) =>
    api.agents.endpointModels(orgId, input),
  );
}

/** Changes an endpoint's models and prices; its models in the pickers follow. */
export function useSetEndpointModels(orgId: string) {
  return useApiChange(
    (api, input: { credentialId: string; models: Api.EndpointModel[] }) =>
      api.agents.setEndpointModels(orgId, input.credentialId, input.models),
    (qc) => {
      invalidate(qc, keys.models);
      return qc.invalidateQueries({ queryKey: keys.credentials(orgId) });
    },
  );
}

/** The team map's drag (ADR 0148): the right hand posts a settings card in my DM with it; nothing changes yet. */
export function useProposeChannelMove(orgId: string) {
  return useApiWrite(
    (api, input: { agentId: string; fromChannelId: string | null; toChannelId: string; reason: string }) =>
      api.agents.proposeChannelMove(orgId, input),
  );
}

/**
 * Responde a (ADR 0148 addendum): sets who agents report to at once; the team and the agents read again. Resolves with
 * what they were (for Desfazer, the same mutation with it).
 */
export function useSetAgentLines(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (changes: Api.AgentLineChange[]) => api.agents.setLines(orgId, changes),
    onSettled: () => {
      invalidate(qc, keys.team(orgId), keys.agents(orgId));
      void qc.invalidateQueries({ queryKey: ["org", orgId, "agent"] });
    },
  }));
}

// ── Agent groups (ADR 0083) ─────────────────────────────────────────────────

export const useAgentGroups = (orgId: string) =>
  useApiQuery(keys.agentGroups(orgId), (api) => api.agentGroups.list(orgId), { staleTime: 30_000 });

export type AgentGroupAction =
  | { type: "create"; name: string; agentIds?: string[]; color?: string; icon?: string; instructions?: string }
  | ({ type: "update"; groupId: string } & Api.AgentGroupPatch)
  | { type: "remove"; groupId: string }
  | {
      type: "move";
      agentId: string;
      groupId: string | null;
      index?: number;
      /** Desfazer of a move that took the agent's pin off: pinned again at this place. */
      pinAt?: number;
    };

/**
 * Every change answers with all the groups. A move shows at once, and goes back if the server refuses it. Agents I put
 * in a group leave my pins (`unpinAgents`), so they land where I put them; `pinnedAt` in a move's result says where one
 * was.
 */
export function useAgentGroupAction(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const key = keys.agentGroups(orgId);
  const setView = useSetSidebarView(orgId);
  const pinnedAt = (agentId: string) =>
    qc.getQueryData<Api.SidebarView>(keys.sidebarView(orgId))?.pins?.agents.indexOf(agentId) ?? -1;
  const unpin = (ids: readonly string[]) => {
    if (ids.some((id) => pinnedAt(id) >= 0)) setView((now) => unpinAgents(now, ids) ?? now);
  };
  return useMutation({
    mutationFn: (action: AgentGroupAction): Promise<Api.AgentGroup[]> => {
      switch (action.type) {
        case "create":
          return api.agentGroups.create(orgId, {
            name: action.name,
            agentIds: action.agentIds,
            color: action.color,
            icon: action.icon,
            instructions: action.instructions,
          });
        case "update": {
          const { type: _, groupId, ...patch } = action;
          return api.agentGroups.update(orgId, groupId, patch);
        }
        case "remove":
          return api.agentGroups.remove(orgId, action.groupId);
        case "move":
          return api.agentGroups.move(orgId, action.agentId, { groupId: action.groupId, index: action.index });
      }
    },
    onMutate: async (action) => {
      if (action.type !== "move") return undefined;
      await qc.cancelQueries({ queryKey: key });
      const before = qc.getQueryData<Api.AgentGroup[]>(key);
      if (before) qc.setQueryData(key, moveInGroups(before, action.agentId, action.groupId, action.index));
      const { agentId, pinAt } = action;
      const at = action.groupId ? pinnedAt(agentId) : -1;
      if (pinAt !== undefined) setView((now) => repinAgent(now, agentId, pinAt));
      else if (at >= 0) unpin([agentId]);
      return { before, pinnedAt: at };
    },
    onError: (_error, action, context) => {
      if (context?.before) qc.setQueryData(key, context.before);
      if (action.type === "move" && context && context.pinnedAt >= 0)
        setView((now) => repinAgent(now, action.agentId, context.pinnedAt));
    },
    onSuccess: (groups, action) => {
      qc.setQueryData(key, groups);
      if (action.type === "create") unpin(action.agentIds ?? []);
    },
  });
}

// ── Chat ────────────────────────────────────────────────────────────────────

/** The sidebar's channel categories, in order (ADR 0080). */
export const channelCategoriesQuery = (api: ApiClient, orgId: string) =>
  queryOptions({
    queryKey: keys.channelCategories(orgId),
    queryFn: () => api.chat.categories(orgId),
    staleTime: 30_000,
  });
export const useChannelCategories = (orgId: string) => useQuery(channelCategoriesQuery(useApi(), orgId));

/** After any layout change: the channels (their category and order) and the categories refetch. */
function refreshLayout(qc: QueryClient, orgId: string) {
  return refreshAll(qc, keys.channels(orgId), keys.channelCategories(orgId));
}

/** Admins: a new category at the end, optionally taking channels along. */
export function useCreateChannelCategory(orgId: string) {
  return useApiChange(
    (api, input: { name: string; channelIds?: string[] }) => api.chat.createCategory(orgId, input),
    (qc) => refreshLayout(qc, orgId),
  );
}

export function useRenameChannelCategory(orgId: string) {
  return useApiChange(
    (api, input: { categoryId: string; name: string }) => api.chat.renameCategory(orgId, input.categoryId, input.name),
    (qc) => refreshLayout(qc, orgId),
  );
}

export function useDeleteChannelCategory(orgId: string) {
  return useApiChange(
    (api, categoryId: string) => api.chat.deleteCategory(orgId, categoryId),
    (qc) => refreshLayout(qc, orgId),
  );
}

export function usePlaceChannelCategory(orgId: string) {
  return useApiChange(
    (api, input: { categoryId: string; beforeCategoryId: string | null }) =>
      api.chat.placeCategory(orgId, input.categoryId, input.beforeCategoryId),
    (qc) => refreshLayout(qc, orgId),
  );
}

/**
 * Puts a channel in a category (null: none), before another channel or at its end. The list moves at once
 * (the channel takes its new category) and refetches for the exact order.
 */
export function usePlaceChannel(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: { channelId: string; categoryId: string | null; beforeChannelId?: string | null }) =>
      api.chat.place(orgId, input.channelId, { categoryId: input.categoryId, beforeChannelId: input.beforeChannelId }),
    onMutate: (input) => {
      qc.setQueryData<Api.Channel[]>(keys.channels(orgId), (list) =>
        list?.map((c) => (c.id === input.channelId ? { ...c, categoryId: input.categoryId } : c)),
      );
    },
    onSettled: () => refreshLayout(qc, orgId),
  }));
}

function channelList<K extends readonly string[], T extends { type: "person" | "agent"; id: string }[]>(
  queryKey: K,
  orgId: string,
  read: () => Promise<T>,
) {
  return queryOptions({
    queryKey,
    queryFn: async ({ client }) => {
      const rows = await read();
      readUnknownMembers(client, orgId, rows);
      return rows;
    },
    staleTime: 30_000,
    ...BACK_TO_TAB,
  });
}

export const channelMembersQuery = (api: ApiClient, orgId: string, channelId: string, together = false) =>
  channelList(keys.channelMembers(orgId, channelId), orgId, () => api.chat.members(orgId, channelId, together));

/** Keep every channel's query key, freshness and invalidation even when the requests leave together. */
export function useChannelMemberLists(orgId: string, channels: readonly { id: string }[]) {
  const api = useApi();
  const lists = useQueries({ queries: channels.map((c) => channelMembersQuery(api, orgId, c.id, true)) });
  return { pending: lists.some((l) => l.isPending), byId: new Map(channels.map((c, i) => [c.id, lists[i]?.data])) };
}

export const useChannelMembers = (orgId: string, channelId: string, enabled = true) =>
  useQuery({ ...channelMembersQuery(useApi(), orgId, channelId), enabled });

/** The groups an agent is in. */
export const useAgentChannels = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.agentChannels(orgId, agentId), (api) => api.agents.channels(orgId, agentId), { enabled });

/** Overlap kept before the newest cached message on incremental `after` reads so simultaneous inserts stay ordered cleanly. */
export const NEWER_READ_MARGIN_MS = 60_000;

const OPEN_RECEIPT_STATUSES = new Set(["queued", "running", "waiting_approval", "waiting_input"]);

function receiptOpen({ handled, pickedBy }: NonNullable<Api.Message["receipts"]>) {
  if (handled.some((h) => OPEN_RECEIPT_STATUSES.has(h.status))) return true;
  if (pickedBy.length <= 1) return pickedBy.length === 1 && !handled.some((h) => h.agentId === pickedBy[0]);
  const answered = new Set(handled.map((h) => h.agentId));
  return pickedBy.some((id) => !answered.has(id));
}

/** Reach back to open work, and on subscription to any question the first read might have missed. */
function readAfter(list: readonly Api.Message[] | undefined, receipts = false) {
  let newest: string | undefined;
  let open = Infinity;
  for (const m of list ?? []) {
    if (m.local) continue;
    if (!newest || m.createdAt > newest) newest = m.createdAt;
    if ((m.longWork && !workIsOver(m.longWork)) || (receipts && m.receipts && receiptOpen(m.receipts))) {
      const ms = Date.parse(m.createdAt);
      if (Number.isFinite(ms)) open = Math.min(open, ms);
    }
  }
  if (!newest) return;
  const anchor = Math.min(Date.parse(newest), open);
  return Number.isFinite(anchor) ? new Date(anchor - NEWER_READ_MARGIN_MS).toISOString() : undefined;
}

/** Merges an incremental page. Last server copy wins. Local copies are reconciled by withLocalCopies. */
export function withNewer(kept: readonly Api.Message[], newer: readonly Api.Message[]): Api.Message[] {
  const page = new Map(newer.map((m) => [m.id, m]));
  const merged = kept.filter((m) => !m.local && !page.has(m.id));
  merged.push(...page.values());
  const ends = workEndsOf(newer);
  if (ends.size)
    for (const [i, m] of merged.entries()) {
      if (!m.longWork) continue;
      const longWork = resolveWork(m.longWork, ends);
      if (longWork !== m.longWork) merged[i] = { ...m, longWork };
    }
  return ordered(merged);
}

import {
  previewEdits,
  refreshAfterEdits,
  useApiChange,
  useApiMutation,
  useApiQuery,
  useApiWrite,
  useFormChange,
  usePreference,
  useRefreshOnSettled,
  useRefreshOnSuccess,
} from "./api-hooks";
import { cardsInto, type Page, pageOf, pagesOf, seedCards } from "./cards-seed";

export { cardsInto, seedCards };

/**
 * The latest page of a conversation. Cached per channel and fresh for 30 s
 * (real-time events keep it current, and what they missed before the
 * channel's subscription was confirmed is added then), so switching back is
 * instant; then it revalidates in the background. Kept for days after leaving
 * it (`CHATS_KEPT` of them), so going back later still shows it at once. A read (a reconnect's
 * included) keeps my messages still sending or waiting for the connection.
 *
 * When a screen has kept this conversation continuously live since its last full-page read (`keptLive`), subsequent
 * reads ask only for `after` (`NEWER_READ_MARGIN_MS` before the newest kept message) and fall back to a whole page if
 * `newer.length === MESSAGES_PAGE`.
 */
export const messagesQuery = (api: ApiClient, orgId: string, channelId: string) =>
  queryOptions({
    queryKey: keys.messages(orgId, channelId),
    structuralSharing: shareMessagePage,
    queryFn: async ({ client, queryKey }) => {
      const start = client.getQueryData<Api.Message[]>(queryKey);
      const onCards = cardsInto(client, orgId, queryKey);
      const source = messagePageOf(client, orgId, channelId);
      const scope = conversations(client).get(orgId);
      const connection = scope?.left;
      const session = scope?.open.get(channelId);
      const after = keptLive(client, orgId, channelId) ? readAfter(start) : undefined;
      const { read: page, incremental } = await channelPage(api, orgId, channelId, onCards, after);
      if (!onCards.current() || source !== messagePageOf(client, orgId, channelId)) return page;
      const now = client.getQueryData<Api.Message[]>(queryKey);
      const read = withLiveWork(page, start, now);
      letOldChatsGo(client);
      if (source) {
        source.served = true;
        if (session && scope?.left === connection && scope?.open.get(channelId) === session) {
          session.reopened = false;
          if (!incremental) session.whole = source;
        }
      }
      patchOlder(client, orgId, channelId, workPatch(read));
      if (incremental && start) return withLocalCopies(withNewer(now ?? start, read), now, outbox.has, now);
      return withLocalCopies(read, now, outbox.has, start);
    },
    staleTime: 30_000,
    gcTime: CHAT_KEPT_MS,
    retryDelay: 300,
  });

/**
 * Conversations kept in memory. `CHAT_KEPT_MS` alone would keep every one a person passed by; half an hour, the limit
 * before this one, emptied them all while the phone had the app asleep, so each opened with nothing to show.
 */
export const CHATS_KEPT = 30;

/** Lets go of the lists least recently read past `CHATS_KEPT`, never one on screen or with a message still sending. */
function letOldChatsGo(qc: QueryClient) {
  const lists = channelPages(qc)
    .filter((q) => q.queryKey[2] === "channel" && q.queryKey.length === 5)
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
  for (const q of lists.slice(CHATS_KEPT)) {
    const idle = q.getObserversCount() === 0 && q.state.fetchStatus === "idle";
    if (idle && !(q.state.data as Api.Message[] | undefined)?.some((m) => m.local)) qc.getQueryCache().remove(q);
  }
}

export const useMessages = (orgId: string, channelId: string, enabled = true) => {
  const api = useApi();
  return useQuery({ ...messagesQuery(api, orgId, channelId), enabled });
};

/** Older scroll-up / carried-session messages cached per channel under `keys.olderPages`. */
export type OlderPages = { pages: Api.Message[]; done: boolean };

/** Capture the current page before asking for older history. A reset retires even an in-flight response.
 * A numeric limit means scrollback. A carried session fills holes without changing the end of scrollback. */
export function olderPageWriter(qc: QueryClient, orgId: string, channelId: string, limit?: number) {
  const source = messagePageOf(qc, orgId, channelId);
  const key = keys.olderPages(orgId, channelId);
  const prior = qc.getQueryData<OlderPages>(key)?.pages;
  return (read: Api.Message[]) => {
    if (!source || pagesOf(qc).get(source.query) !== source) return false;
    const latest = source.query.state.data as Api.Message[] | undefined;
    if (!latest) return false;
    const start = latest[0]?.createdAt;
    const fresh = new Map<string, Api.Message>();
    for (const m of withLiveWork(read, prior, qc.getQueryData<OlderPages>(key)?.pages)) {
      if (limit === undefined && start && compareUtc(m.createdAt, start) >= 0) continue;
      fresh.set(m.id, m);
    }
    const seen = new Set(latest.map((m) => m.id));
    for (const id of seen) fresh.delete(id);
    qc.setQueryData<OlderPages>(key, (cur = EMPTY_OLDER_PAGES) => {
      const pages = revise(cur.pages, (m) => {
        if (seen.has(m.id)) return;
        seen.add(m.id);
        const update = fresh.get(m.id);
        fresh.delete(m.id);
        return update ?? m;
      });
      const done = limit === undefined ? cur.done : read.length < limit;
      if (!fresh.size && pages === cur.pages) return done === cur.done ? undefined : { pages, done };
      const next = limit === undefined ? [...pages, ...fresh.values()] : [...fresh.values(), ...pages];
      // Carried stretches can arrive out of order or overlap a scroll already in flight.
      return { pages: ordered(next), done };
    });
    return true;
  };
}

const EMPTY_OLDER_PAGES: OlderPages = { pages: [], done: false };

/**
 * Reads `keys.olderPages(orgId, channelId)` reactively so live updates (`agent.work`, `meta.workEnd`, and active-run
 * reconciliation) immediately propagate to anchors that scrolled above the latest page or were loaded for a session tab.
 */
export function useOlderPages(orgId: string, channelId: string): OlderPages {
  const qc = useQueryClient();
  const key = useMemo(() => keys.olderPages(orgId, channelId), [orgId, channelId]);
  const hash = useMemo(() => hashKey(key), [key]);
  const subscribe = useCallback(
    (onChange: () => void) =>
      qc.getQueryCache().subscribe((event) => {
        if (event.query.queryHash === hash) onChange();
      }),
    [qc, hash],
  );
  const snapshot = useCallback(() => qc.getQueryData<OlderPages>(key) ?? EMPTY_OLDER_PAGES, [qc, key]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

const NO_MESSAGES: readonly Api.Message[] = [];

// A routine reply usually reads one report. Share the lookup across rows until TanStack
// replaces the immutable page. A duplicate id still returns every match in page order.
const reportsByPage = new WeakMap<readonly Api.Message[], Map<string, Api.Message | Api.Message[]>>();
function messagesFor(page: readonly Api.Message[] | undefined, ids: readonly string[]): readonly Api.Message[] {
  if (!page?.length) return NO_MESSAGES;
  const id = ids[0];
  if (ids.length !== 1 || id === undefined) {
    const wanted = new Set(ids);
    return page.filter((m) => wanted.has(m.id));
  }
  let index = reportsByPage.get(page);
  if (!index) {
    index = new Map();
    for (const m of page) {
      const key = m.id;
      const prev = index.get(key);
      if (Array.isArray(prev)) prev.push(m);
      else index.set(key, prev ? [prev, m] : m);
    }
    reportsByPage.set(page, index);
  }
  const match = index.get(id);
  return !match ? NO_MESSAGES : Array.isArray(match) ? match : [match];
}

/**
 * These messages as their conversation's cached lists hold them (its channel's latest page and, in a thread, the
 * thread's), for a row that shows a piece of another message. The reader draws again when one of them arrives or
 * changes, never for the rest of the list; with no ids it listens to nothing.
 */
export function useCachedMessages(
  orgId: string,
  channelId: string,
  threadId: string | null | undefined,
  ids: readonly string[],
): readonly Api.Message[] {
  const cache = useQueryClient().getQueryCache();
  const enabled = ids.length > 0;
  const hashes = useMemo(
    () =>
      enabled
        ? [
            hashKey(keys.messages(orgId, channelId)),
            ...(threadId ? [hashKey(keys.thread(orgId, channelId, threadId))] : []),
          ]
        : [],
    [orgId, channelId, threadId, enabled],
  );
  const subscribe = useCallback(
    (changed: () => void) => {
      const stops = hashes.map((h) => onQueryEvent(cache, h, ["added", "updated", "removed"], changed));
      return () => {
        for (const stop of stops) stop();
      };
    },
    [cache, hashes],
  );
  const last = useRef(NO_MESSAGES);
  const read = () => {
    const first = hashes[0];
    if (!first) return NO_MESSAGES;
    const select = (hash: string) => messagesFor(cache.get<Api.Message[]>(hash)?.state.data, ids);
    const found = hashes.length === 1 ? select(first) : hashes.flatMap(select);
    const before = last.current;
    if (found.length === before.length && found.every((m, i) => m === before[i])) return before;
    last.current = found;
    return found;
  };
  return useSyncExternalStore(subscribe, read, read);
}

/** A routine's report may arrive after its reply, on either cached page. */
export function useRoutineReport(
  orgId: string,
  m: Pick<Api.Message, "channelId" | "threadId">,
  id: string | null | undefined,
) {
  const found = useCachedMessages(orgId, m.channelId, m.threadId, id ? [id] : []);
  return id ? routineReportText(found, id) : null;
}

/** Sidebar hover/focus: load a conversation before the click. */
export function usePrefetchMessages(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useCallback(
    (channelId: string) => {
      void qc.prefetchQuery(messagesQuery(api, orgId, channelId));
    },
    [api, qc, orgId],
  );
}

/** Conversations loaded when the workspace opens (no hover on a phone, nor before the first click). */
export const RECENT_PREFETCH = 20;

/** Prefetches a conversation's latest page (or thread) along with its thread summaries and consultations. */
export function prefetchConversation(
  qc: QueryClient,
  api: ApiClient,
  orgId: string,
  channelId: string,
  threadId?: string | null,
) {
  if (threadId) void qc.prefetchQuery(threadMessagesQuery(api, orgId, channelId, threadId));
  else {
    void qc.prefetchQuery(messagesQuery(api, orgId, channelId));
    void qc.prefetchQuery(channelThreadsQuery(api, orgId, channelId, "all"));
  }
  void qc.prefetchQuery(consultationsQuery(api, orgId, channelId));
}

/** Returns whether a conversation's cached list already contains `lastId` (and thread/consultation caches when `whole`). */
export function conversationKept(
  qc: QueryClient,
  orgId: string,
  channelId: string,
  lastId: string | null,
  whole = false,
): boolean {
  const list = qc.getQueryData<Api.Message[]>(keys.messages(orgId, channelId));
  if (!list || (lastId !== null && !list.some((m) => m.id === lastId))) return false;
  if (!whole) return true;
  return (
    qc.getQueryData(keys.channelThreads(orgId, channelId, "all")) !== undefined &&
    qc.getQueryData(keys.consultations(orgId, channelId)) !== undefined
  );
}

/**
 * Once the lists arrive, loads the unread and most recent conversations while
 * the app is idle, once per organization: opening them is then instant. `whole`: also warms thread lists and
 * consultations (`prefetchConversation`). `enabled`: false until the screen that asks is ready for it (the web's first
 * screen, `useAfterBoot`).
 */
export function usePrefetchRecent(
  orgId: string,
  count = RECENT_PREFETCH,
  { whole = false, enabled = true }: { whole?: boolean; enabled?: boolean } = {},
) {
  const api = useApi();
  const qc = useQueryClient();
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  const ready = Boolean(channels.data && dms.data);
  useEffect(() => rememberWorkspace(qc, api, orgId), [qc, api, orgId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once the lists are in; later updates don't run it again
  useEffect(() => {
    if (!ready || !enabled) return;
    // The conversation already on screen loads its own page. Keep the same request budget for
    // the next conversations, even when this one ranks first in the list.
    const ids = recentConversations(channels.data ?? [], dms.data ?? [], count + 1);
    const lastIds = new Map<string, string | null>();
    for (const c of channels.data ?? []) lastIds.set(c.id, c.lastMessage?.id ?? null);
    for (const d of dms.data ?? [])
      for (const c of [d, ...(d.tabs ?? [])]) lastIds.set(c.channelId, c.lastMessage?.id ?? null);
    // One conversation at a time (docs/adr/doug-0154-mobile-chat-fast-scroll.md): five pages with their cards asked
    // together took the connection from the first screen's own reads and the conversation the person opened.
    let stopped = false;
    const run = async () => {
      let remaining = count;
      for (const id of ids) {
        if (stopped || remaining <= 0) return;
        if (conversationKept(qc, orgId, id, lastIds.get(id) ?? null, whole)) continue;
        remaining--;
        if (whole) prefetchConversation(qc, api, orgId, id);
        await qc.prefetchQuery(messagesQuery(api, orgId, id));
      }
    };
    const idle = globalThis as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    const start = () => void run();
    if (!idle.requestIdleCallback) {
      const timer = setTimeout(start, 300);
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    }
    const handle = idle.requestIdleCallback(start, { timeout: 2_000 });
    return () => {
      stopped = true;
      idle.cancelIdleCallback?.(handle);
    };
  }, [ready, enabled, orgId, count, whole, api, qc]);
}

/** A `#channel` link's card, when it opens (or when the link names a channel the list doesn't have). */
export const useChannelCard = (orgId: string, channelId: string, enabled = true) =>
  useApiQuery(keys.channelCard(orgId, channelId), (api) => api.chat.card(orgId, channelId), {
    enabled,
    subscribed: enabled,
    staleTime: 30_000,
    retry: false,
  });

/** Subscribe only to the channel this link shows. A saved id can refer to an archived channel outside the list. */
export function useChannelRef(orgId: string, name: string, refs?: Record<string, string>) {
  const select = useCallback((channels: Api.Channel[]) => resolveChannelRef(name, refs, channels), [name, refs]);
  const selected = useQuery({ ...channelsQuery(useApi(), orgId), select }).data;
  const ref = selected === undefined ? select([]) : selected;
  const lookup = useChannelCard(orgId, ref?.id ?? "", Boolean(ref && !ref.known));
  const target = ref?.known ?? lookup.data;
  return ref && target ? { id: ref.id, target, archived: !ref.known && lookup.data?.archived === true } : null;
}

/**
 * The server's "not for you" (403) or "no such thing" (404) as an answer, `null`, instead of an error. A query that
 * fails keeps no data, so every refetch (a row coming back on screen, the app coming forward, an invalidation
 * while an agent writes) puts it back in `pending`: a pill fed by it would switch between its loading mark and its
 * words each time, and the message around it would change height.
 */
const orNothing = <T>(ask: Promise<T>): Promise<T | null> =>
  ask.catch((e: unknown) => {
    if (e instanceof ApiError && (e.status === 403 || e.status === 404)) return null;
    throw e;
  });

/** A pasted message link's pill: where the message is and who wrote it (`null`: one I can't see). */
export const useMessageCard = (orgId: string, messageId: string) =>
  useApiQuery(keys.messageCard(orgId, messageId), (api) => orNothing(api.chat.messageCard(orgId, messageId)), {
    enabled: Boolean(messageId),
    staleTime: 60_000,
    retry: false,
  });

/** What an internal id in a text names (`IdRef`), for its pill; `null` (404) leaves the text as written. */
export const useIdRef = (orgId: string, id: string) =>
  useApiQuery(keys.idRef(orgId, id), (api) => orNothing(api.chat.idRef(orgId, id)), {
    staleTime: 5 * 60_000,
    retry: false,
  });

export function useJoinChannel(orgId: string, channelId: string) {
  return useApiChange(
    (api) => api.chat.join(orgId, channelId),
    (qc) => invalidate(qc, keys.channels(orgId), ["org", orgId, "channel", channelId]),
  );
}

export function useAddChannelMember(orgId: string) {
  return useApiChange(
    (api, { channelId, member }: { channelId: string; member: { userId: string } | { agentId: string } }) =>
      api.chat.addMember(orgId, channelId, member),
    (qc, _v, { channelId }) => qc.invalidateQueries({ queryKey: keys.channelMembers(orgId, channelId) }),
  );
}

/**
 * Puts a message in the right cache: the channel list, or its thread. Replaces the optimistic copy (same
 * `clientId`), which always waits in the channel list (a thread may not be loaded yet): a reply's copy is removed
 * from there too, or it would stay "sending…" next to the real one.
 */
export function cacheMessage(qc: QueryClient, orgId: string, message: Api.Message) {
  strategiesMoved(qc, orgId, message.actions ?? []);
  cacheWorkEnd(qc, orgId, message);
  const channelKey = keys.messages(orgId, message.channelId);
  const echo = message.clientId && messageKey(message);
  const withoutLocal = (list: Api.Message[] | undefined) =>
    echo && list && mayHaveLocal(list)
      ? revise(list, (m) => (m.local && messageKey(m) === echo ? undefined : m))
      : list;
  if (!message.threadId) {
    qc.setQueryData<Api.Message[]>(channelKey, (list) => upsertMessage(withoutLocal(list), message, true));
    return;
  }
  if (echo)
    qc.setQueryData<Api.Message[]>(channelKey, (list) => {
      const next = withoutLocal(list);
      if (next !== list) return next;
    });

  // Match actual thread keys, independent of custom hashes. Never seed a closed thread with a single reply.
  const key = keys.thread(orgId, message.channelId, message.threadId);
  const cache = qc.getQueryCache();
  for (const q of cache.findAll({ queryKey: key })) {
    if (q.queryKey.length !== key.length || cache.get(q.queryHash) !== q) continue;
    const { data, fetchStatus } = q.state;
    if (data === undefined && fetchStatus !== "fetching") {
      // A thread open on a failed read must recover the whole page.
      if (q.isActive() && !q.isStatic()) void q.fetch().catch(() => {});
      continue;
    }
    const root = data === undefined ? cachedTopLevel(qc, orgId, message.threadId, message.channelId) : undefined;
    q.setData(upsertMessage(withoutLocal(data as Api.Message[] | undefined) ?? (root && [root]), message, true), {
      manual: true,
    });
  }
}

/**
 * The thread whose count a `message.created` moves. One too big for its event still says it; an agent's sticker or
 * GIF after its reply (ADR 0091) moves none.
 */
export function repliedThread(event: Extract<Api.ChannelEvent, { type: "message.created" }>) {
  const threadId = event.message ? event.message.threadId : event.threadId;
  const meta = event.message?.meta;
  return threadId && !isMediaAfterReply(meta) && !isSilentAutoWork(meta) && !isQuietNotice(meta) ? threadId : null;
}

export { threadViews };

/** A reply landed: the lists behind the thread lines and the changed headers. */
export function refreshRepliedThread(qc: QueryClient, orgId: string, threadId: string) {
  refreshReplies(qc, orgId, new Set([threadId]));
}

function refreshReplies(qc: QueryClient, orgId: string, ids: ReadonlySet<string>) {
  if (!ids.size) return;
  void qc.invalidateQueries(threadViews(orgId, ids));
  // One board refresh covers every task conversation in the catch-up.
  for (const id of ids) {
    if (qc.getQueryData<Api.ThreadInfo>(keys.threadInfo(orgId, id))?.channelKind === "task") {
      invalidate(qc, keys.issues(orgId));
      break;
    }
  }
}

/**
 * A new top-level message may get agent replies in its thread: its thread's list starts now, with the message as
 * its root (what the server lists first), so a thread opened on it before any reply still shows it.
 */
export function startThreadCache(qc: QueryClient, orgId: string, message: Api.Message) {
  if (message.threadId) return;
  qc.setQueryData<Api.Message[]>(keys.thread(orgId, message.channelId, message.id), (list) => list ?? [message]);
}

/**
 * A message straight into a DM (Início's "Peça a um agente", ADR 0108, and the profile card's box): the DM (made if
 * new), the message sent there and kept in its cache, so the conversation opens with it (and the agent at work).
 */
export function useSendDm(orgId: string) {
  return useApiChange(
    async (api, { body, ...target }: Api.DmTarget & { body: string }) => {
      const { channelId } = await api.dms.open(orgId, target);
      return api.chat.post(orgId, channelId, { body, clientId: newClientId() });
    },
    (qc, message) => {
      cacheMessage(qc, orgId, message);
      invalidate(qc, keys.dms(orgId));
    },
  );
}

/**
 * Reads a channel's open lists again once its events reach us (`subscribed`: what happened there before was
 * never sent to us) and adds what they lack, taking nothing away: a message heard live while this read was on
 * its way stays. A list's first read lands before; a list already shown waits for nothing (a read lost on a dead
 * connection held the new messages back until its deadline), and a read of it that lands later keeps what this one
 * added (`withLocalCopies`). Returns what it read.
 */
export async function catchUpChannel(
  api: ApiClient,
  qc: QueryClient,
  orgId: string,
  channelId: string,
): Promise<Api.Message[]> {
  const prefix = ["org", orgId, "channel", channelId];
  const first = (q: Query) => isMessageList(q) && q.state.data === undefined;
  await qc.refetchQueries({ queryKey: prefix, fetchStatus: "fetching", predicate: first }, { cancelRefetch: false });
  const cache = qc.getQueryCache();
  // Bind the read and its inline cards to this exact page, including its reset lifetime.
  const lists = cache.findAll({ queryKey: prefix, type: "active", predicate: isMessageList }).map((query) => ({
    query,
    data: query.state.data as Api.Message[] | undefined,
    onCards: cardsInto(qc, orgId, query),
  }));
  const older = () => qc.getQueryData<OlderPages>(keys.olderPages(orgId, channelId))?.pages;
  const previous = older();
  const settled = await Promise.allSettled(
    lists.map(async ({ query, data, onCards }) => {
      const root = query.queryKey[5];
      if (typeof root === "string")
        return api.chat.messages(orgId, channelId, { threadId: root, limit: THREAD_PAGE, onCards });
      const after = readAfter(data, true);
      return (await channelPage(api, orgId, channelId, onCards, after)).read;
    }),
  );
  const pages = new Map<Query, { rows: Map<string, Api.Message>; current: () => boolean }>();
  const read: Api.Message[] = [];
  const echoes = new Set<string>();
  for (const [i, result] of settled.entries()) {
    const list = lists[i];
    if (!list?.onCards.current()) continue;
    const { query } = list;
    if (result.status === "rejected") {
      void qc.invalidateQueries({ queryKey: query.queryKey, exact: true });
      continue;
    }
    const page = new Map<string, Api.Message>();
    for (const m of result.value) {
      read.push(m);
      page.set(m.id, m);
      if (m.clientId) echoes.add(messageKey(m));
    }
    pages.set(query, { rows: page, current: list.onCards.current });
  }
  if (!read.length) return read;
  let anchors = withLiveWork(read, previous, older());
  for (const { query, data, onCards } of lists)
    if (onCards.current()) anchors = withLiveWork(anchors, data, query.state.data as Api.Message[] | undefined);
  const patch = workPatch(anchors);
  const threads = new Set<string>();
  notifyManager.batch(() => {
    for (const q of cache.findAll({ queryKey: prefix, predicate: isMessageList })) {
      const source = pages.get(q);
      if (source && !source.current()) continue;
      const page = source?.rows;
      if (!page?.size && !patch && !echoes.size) continue;
      const before = (q.state.data as Api.Message[] | undefined) ?? [];
      let next = revise(before, (m) => {
        page?.delete(m.id);
        if (m.local && m.clientId && echoes.has(messageKey(m))) return;
        return patch?.(m) ?? m;
      });
      if (page?.size) {
        if (next === before) next = before.slice();
        for (const m of page.values()) {
          next.push(patch?.(m) ?? m);
          if (m.threadId) threads.add(m.threadId);
          if (m.actions?.length) strategiesMoved(qc, orgId, m.actions);
        }
        next = ordered(next);
      }
      if (next !== before && (source ? source.current() : cache.get(q.queryHash) === q))
        q.setData(next, { manual: true });
    }
    patchOlder(qc, orgId, channelId, patch);
  });
  refreshReplies(qc, orgId, threads);
  return read;
}

/**
 * What a channel's latest page lacks since it was read (docs/adr/doug-0154-mobile-chat-fast-scroll.md): what came
 * after its newest message, less `NEWER_READ_MARGIN_MS`, never the whole page again. Opening a conversation read its
 * page and then, once its events reached us, the same page with its cards a second time. A list with nothing kept, or
 * whose gap is a page or more, is read whole. A message changed while the list wasn't listening is the list's own read
 * to bring (`messagesQuery`, which a screen opening or the app coming back starts).
 */
async function channelPage(
  api: ApiClient,
  orgId: string,
  channelId: string,
  onCards: ReturnType<typeof cardsInto>,
  after?: string,
) {
  const read = () => api.chat.messages(orgId, channelId, { limit: MESSAGES_PAGE, onCards });
  if (after) {
    const newer = await api.chat.messages(orgId, channelId, { after, limit: MESSAGES_PAGE, onCards });
    if (newer.length < MESSAGES_PAGE || !onCards.current()) return { read: newer, incremental: true };
  }
  return { read: await read(), incremental: false };
}

/** A quick return may reuse the same server page unless a gap in live events intervened. */
export const REOPEN_NEWER_MS = 5 * 60_000;

type Stay = { screens: number; whole?: Page; reopened?: boolean };
type Conversations = { open: Map<string, Stay>; left: WeakMap<Page, number> };
const conversations = perClient(() => new Map<string, Conversations>());
function messagePageOf(qc: QueryClient, orgId: string, channelId: string) {
  const query = queryEntry(qc, keys.messages(orgId, channelId));
  return pageOf(qc, query);
}
const liveSession = (qc: QueryClient, orgId: string, channelId: string) =>
  conversations(qc).get(orgId)?.open.get(channelId);

/** A short snapshot restored from disk has never established the start of this conversation. */
export function messagesServed(qc: QueryClient, orgId: string, channelId: string): boolean {
  const page = messagePageOf(qc, orgId, channelId);
  return !!page?.served && page.query.state.data !== undefined;
}

export function openConversationIds(qc: QueryClient, orgId: string): string[] {
  return [...(conversations(qc).get(orgId)?.open.keys() ?? [])];
}

/**
 * Catches a workspace up on a socket reconnect (`ADR 0268`): nothing sent while the socket was down reached this app, so
 * everything cached is marked stale and everything on screen reads again. Open conversations and `me` ask first, the
 * first-screen lists come in one `GET …/boot` (their own reads when it fails), and every other query on screen reads on
 * its own. What isn't shown waits until it is, and so does the message page of a conversation no screen has open. Falls
 * back to invalidating/refetching active queries when no workspace was registered via `rememberWorkspace`.
 */
export function catchUpWorkspace(qc: QueryClient, full: boolean): Promise<unknown> {
  const options = { cancelRefetch: false };
  const shown = workspaces.get(qc);
  // Nothing was heard while the socket was down: a list kept from before reads whole when it shows again.
  if (full) forgetKeptLists(qc, shown?.orgId ?? "");
  if (!shown) return full ? qc.invalidateQueries(undefined, options) : qc.refetchQueries({ type: "active" }, options);
  const { api, orgId } = shown;
  const open = new Set(openConversationIds(qc, orgId));
  const inOrg = (k: readonly unknown[]) => k[0] === "org" && k[1] === orgId;
  const conversation = (k: readonly unknown[]) =>
    inOrg(k) &&
    ((k[2] === "channel" && open.has(k[3] as string)) ||
      (k[2] === "threads" && k[3] === "channel" && open.has(k[4] as string)) ||
      (k[2] === "dmReads" && open.has(k[3] as string)));
  const messagePage = (k: readonly unknown[]) => k[0] === "org" && k[2] === "channel" && k[4] === "messages";
  const page = (k: readonly unknown[]) => conversation(k) && messagePage(k);
  const first = (q: Query) => q.queryHash === ME_HASH || conversation(q.queryKey);
  const covered = new Set(BOOT_PART_NAMES.map((n) => hashKey(BOOT_SEEDS[n].key(orgId))));
  void qc.invalidateQueries({ refetchType: "none", predicate: (q) => full || !page(q.queryKey) });
  const openFirst = qc.refetchQueries({ type: "active", predicate: first }, options);
  const lists = readBoot(qc, api, orgId, { force: true }).then((read) =>
    read ? undefined : qc.refetchQueries({ type: "active", predicate: (q) => covered.has(q.queryHash) }, options),
  );
  // Whatever else is on screen (a thread's header, who is online, a plan's limits, a board): an answer asked before the
  // reconnect may be older than what was missed, so it is asked anew.
  const rest = qc.refetchQueries({
    type: "active",
    predicate: (q) => !first(q) && !covered.has(q.queryHash) && !messagePage(q.queryKey),
  });
  return Promise.all([openFirst, lists, rest]);
}

/** Only this stay's full page can be extended with an incremental read. */
export function keptLive(qc: QueryClient, orgId: string, channelId: string): boolean {
  const stay = liveSession(qc, orgId, channelId);
  const page = stay?.whole;
  return (
    !!page &&
    page.query.state.data !== undefined &&
    pagesOf(qc).get(page.query) === page &&
    (!page.query.state.isInvalidated || stay.reopened === true)
  );
}

function forgetKeptLists(qc: QueryClient, orgId: string) {
  for (const [id, scope] of conversations(qc)) {
    if (orgId && orgId !== id) continue;
    // The new map also identifies the connection that started a pending read.
    scope.left = new WeakMap();
    for (const stay of scope.open.values()) stay.whole = undefined;
  }
}

/** Mark the conversation stale when the last screen stops applying live events. */
export function openConversation(qc: QueryClient, orgId: string, channelId: string): () => void {
  const scopes = conversations(qc);
  const scope: Conversations = scopes.get(orgId) ?? { open: new Map(), left: new WeakMap() };
  scopes.set(orgId, scope);
  let stay = scope.open.get(channelId);
  if (!stay) {
    stay = { screens: 0 };
    scope.open.set(channelId, stay);
    const page = messagePageOf(qc, orgId, channelId);
    if (page) {
      const left = scope.left.get(page);
      scope.left.delete(page);
      if (left !== undefined && Date.now() - left < REOPEN_NEWER_MS) {
        stay.whole = page;
        stay.reopened = true;
      }
    }
  }
  stay.screens++;
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    if (--stay.screens) return;
    if (stay.whole && keptLive(qc, orgId, channelId)) scope.left.set(stay.whole, Date.now());
    scope.open.delete(channelId);
    const conversation = ["org", orgId, "channel", channelId];
    // A read still on its way would be joined by the next showing, which would take an answer older than itself.
    void qc.cancelQueries({ queryKey: conversation, predicate: (q) => q.getObserversCount() === 0 });
    void qc.invalidateQueries({ queryKey: conversation, refetchType: "none" });
    void qc.invalidateQueries({ queryKey: keys.threads(orgId), refetchType: "none" });
  };
}

type MessagePatch = (message: Api.Message) => Api.Message;

function patchOlder(qc: QueryClient, orgId: string, channelId: string, patch?: MessagePatch, id?: string) {
  if (!patch) return;
  const key = keys.olderPages(orgId, channelId);
  const current = qc.getQueryData<OlderPages>(key);
  if (!current?.pages.length) return;
  const pages = revise(current.pages, patch, id);
  if (pages !== current.pages) qc.setQueryData(key, { ...current, pages });
}

/** Update only changed pages. No write means no observer notification or freshness change. */
function patchLists(qc: QueryClient, orgId: string, channelId: string, patch?: MessagePatch, id?: string) {
  if (!patch) return;
  const cache = qc.getQueryCache();
  notifyManager.batch(() => {
    for (const q of cache.findAll({ queryKey: ["org", orgId, "channel", channelId] })) {
      const list = q.state.data as Api.Message[] | undefined;
      if (!isMessageList(q) || !list?.length) continue;
      const next = revise(list, patch, id);
      if (next !== list && cache.get(q.queryHash) === q) q.setData(next, { manual: true });
    }
    patchOlder(qc, orgId, channelId, patch, id);
  });
}

export function patchMessage(qc: QueryClient, orgId: string, channelId: string, id: string, patch: MessagePatch) {
  patchLists(qc, orgId, channelId, (m) => (m.id === id ? patch(m) : m), id);
}

/** A read's receipts on the copies of its messages the channel's lists hold (nothing else of them changes). */
export function cacheReceipts(qc: QueryClient, orgId: string, channelId: string, read: Api.Message[]) {
  const receipts = new Map(read.flatMap((m) => (m.receipts ? [[m.id, m.receipts] as const] : [])));
  if (receipts.size)
    patchLists(qc, orgId, channelId, (m) => {
      const r = receipts.get(m.id);
      return r && r !== m.receipts ? { ...m, receipts: r } : m;
    });
}

/**
 * A card's meta changed (`patch` gives the keys that change, from the meta it has): that message in every loaded
 * list of its channel.
 */
export function cacheMessageMeta(
  qc: QueryClient,
  orgId: string,
  channelId: string,
  messageId: string,
  patch: (meta: Record<string, unknown>) => Record<string, unknown>,
) {
  patchMessage(qc, orgId, channelId, messageId, (m) => ({ ...m, meta: { ...m.meta, ...patch(m.meta ?? {}) } }));
}

/**
 * An agent's proposal of a new agent was decided (ADR 0081): the decision on its card in the chat, which already
 * holds the draft, and its own query again.
 */
export function cacheAgentProposal(
  qc: QueryClient,
  orgId: string,
  where: { channelId: string; messageId: string },
  { state, agentId, decidedByUserId, decidedAt, applied, routineId, askedAt }: Api.AgentProposalDecision,
) {
  cacheMessageMeta(qc, orgId, where.channelId, where.messageId, (meta) => ({
    actionCard: {
      ...(meta.actionCard as Record<string, unknown> | undefined),
      state,
      agentId,
      decidedByUserId,
      decidedAt,
      ...(applied ? { applied } : {}),
      ...(routineId ? { routineId } : {}),
      ...(askedAt ? { askedAt } : {}),
    },
  }));
  void qc.invalidateQueries({ queryKey: keys.agentProposal(orgId, where.messageId) });
}

/**
 * A new message's `clientId`: sent again with the same one (its answer was lost), it's written only once. A v4 UUID
 * also on a plain-http page, where `crypto.randomUUID` is missing but `getRandomValues` isn't, since some routes take
 * only a UUID.
 */
export const newClientId = (): string => {
  // Read off `globalThis`: a runtime with no `crypto` at all (the phone's Hermes before its shim) throws on the bare name.
  const c = (globalThis as { crypto?: Partial<Crypto> }).crypto;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  const b = new Uint8Array(16);
  // Only a duplicate guard, never a secret: with no random source at all, `Math.random` is enough.
  if (typeof c?.getRandomValues === "function") c.getRandomValues(b);
  else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

/**
 * What `chat.post` gets for a message of mine: the quoted message, the files by id and a GIF or a sticker by what
 * names it (ADR 0091), from which the server builds the real meta (it checks them).
 */
function postBody({ body, clientId, threadId, meta, steer }: PostInput) {
  const replyTo = replyOf(meta)?.messageId;
  const attachments = artifactRefs(meta).map((r) => r.id);
  const media = messageMediaOf(meta);
  // The quote bar of a live file's conversation (ADR 0199): the server adds the file's kind and title.
  const about = liveRefOf(meta);
  // The page beside the conversation, from the browser extension (docs/adr/doug-0078-browser-extension.md).
  const page = pageRefOf(meta);
  // The Google Docs/Sheets/Slides file currently active in the side panel.
  const googleFile = openGoogleFileOf(meta);
  return {
    body,
    clientId,
    ...(threadId ? { threadId } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(threadId && meta?.[OPEN_THREAD] === true ? { openThread: true } : {}),
    ...(steer ? { steer } : {}),
    ...(media ? { media: postedMedia(media) } : {}),
    ...(about
      ? { liveRef: { artifactId: about.artifactId, ...(about.selection ? { selection: about.selection } : {}) } }
      : {}),
    ...(page ? { page } : {}),
    ...(googleFile
      ? { googleFile: { url: googleFile.url, ...(googleFile.title ? { title: googleFile.title } : {}) } }
      : {}),
  };
}

/** The server's copy of a message I sent, in place of its local one. */
function cacheSent(qc: QueryClient, orgId: string, message: Api.Message, { clientId, threadId, meta }: PostInput) {
  // Written in the thread panel: it stays out of the channel while the thread list catches up
  // (the realtime event may come later, or not at all).
  const opened = Boolean(threadId) && meta?.[OPEN_THREAD] === true;
  const echoed = {
    ...message,
    clientId: message.clientId ?? clientId,
    ...(opened ? { meta: { ...message.meta, [OPEN_THREAD]: true } } : {}),
  };
  cacheMessage(qc, orgId, echoed);
  // Who I wrote to last just changed: read again the next time a conversation opens, not on every message.
  void qc.invalidateQueries({ queryKey: keys.mostTalkedAgents(orgId), refetchType: "none" });
  if (opened) {
    void qc.invalidateQueries(threadViews(orgId));
  }
  return echoed;
}

/**
 * Sends a message optimistically: it appears at once (`local: "pending"`),
 * is replaced by the server's copy (matched by `clientId`, from the response
 * or the WebSocket, whichever comes first), or turns `failed` with a retry.
 * One with no answer from the server waits in the `outbox` instead.
 */
export function usePostMessage(orgId: string, channelId: string, options: PostMessageOptions) {
  return useMutation(postMessageMutation(useApi(), useQueryClient(), orgId, channelId, options));
}

export interface PostMessageOptions {
  me: { id: string };
  /** Agents the text mentions (client-side guess, for the instant "pensando…" row). */
  mentioned?: (body: string) => string[];
  onSent?: (message: Api.Message, local: Api.Message) => void;
  onOptimistic?: (local: Api.Message) => void;
  /**
   * The server refused it, or no answer came (the message turns "failed" either way: with a retry, or waiting in
   * the `outbox` when `waits`). `clientId` is the failed message's (its optimistic copy's).
   */
  onFailed?: (error: unknown, failed: { clientId: string; waits: boolean }) => void;
}

/** `usePostMessage`'s mutation, for a `MutationObserver` outside React (tests). */
export function postMessageMutation(
  api: ApiClient,
  qc: QueryClient,
  orgId: string,
  channelId: string,
  options: PostMessageOptions,
) {
  const key = keys.messages(orgId, channelId);
  // A new sign-in, even by the same person, has its own queue and composer.
  const cache = qc.getQueryCache();
  const session = cache.get(ME_HASH);
  const current = () =>
    cache.get(ME_HASH) === session &&
    (!session || (session.state.data as Api.Me | null | undefined)?.user.id === options.me.id);
  return mutationOptions({
    meta: { silent: true },
    // Always tried: paused while the browser says offline, it would stay "enviando…" (and out of the outbox) until an
    // `online` event a sleep or a webview may never fire. Offline it fails at once and waits in the outbox instead.
    networkMode: "always",
    // A POST a dead connection holds would keep it "enviando…" for good: past `SEND_ANSWER_MS` it waits in the outbox
    // and goes again with the same `clientId` (written once), unless its copy comes over the socket first.
    mutationFn: (input: PostInput) => {
      if (!current()) throw new CancelledError({ silent: true });
      return answerWithin(api.chat.post(orgId, channelId, postBody(input)), SEND_ANSWER_MS);
    },
    onMutate: ({ body, clientId, threadId, meta }) => {
      if (!current()) throw new CancelledError({ silent: true });
      const local: Api.Message = {
        id: `local-${clientId}`,
        channelId,
        threadId: threadId ?? null,
        author: { type: "person", id: options.me.id },
        body,
        mentionedAgentIds: options.mentioned?.(body) ?? [],
        agentRunId: null,
        meta: meta ?? {},
        clientId,
        local: "pending",
        createdAt: new Date().toISOString(),
      };
      qc.setQueryData<Api.Message[]>(key, (list) => upsertMessage(list, local));
      options.onOptimistic?.(local);
      return { local, current };
    },
    onSuccess: (message, input, ctx) => {
      if (!ctx?.current()) return;
      outbox.remove(input.clientId);
      const echoed = cacheSent(qc, orgId, message, input);
      options.onSent?.(echoed, ctx.local);
    },
    onError: (error, { clientId }, ctx) => {
      if (!ctx?.current()) return;
      // No answer from the server (no internet, or it is restarting): it waits, and goes out again from whatever
      // screen is open once the connection is back (`useSendWaiting`).
      const waits = sendWaits(error);
      if (waits) outbox.add(orgId, ctx.local);
      options.onFailed?.(error, { clientId, waits });
      qc.setQueryData<Api.Message[]>(key, (list) =>
        list?.map((m) =>
          m.local && m.clientId === clientId
            ? { ...m, local: "failed" as const, sendFailure: waits ? undefined : sendFailureOf(error) }
            : m,
        ),
      );
    },
  });
}

/** How long a send waits for the server's answer before it counts as unanswered (`answerWithin`). */
export const SEND_ANSWER_MS = 20_000;

/** Local copies of recordings on their way, to play before the server has them: `clientId` → object URL. */
const voiceLocal = new Map<string, string>();
export const voiceLocalUrl = (clientId: string | null | undefined) => (clientId ? voiceLocal.get(clientId) : undefined);

/** Client-only key on a recording's optimistic meta: it waits for a connection. */
export const VOICE_WAITING = "voiceWaiting";

const VOICE_RETRY_MS = [3_000, 10_000, 30_000];

/** Until the connection seems back, or a little while. */
function voiceRetryWait(attempt: number) {
  const ms = VOICE_RETRY_MS[Math.min(attempt, VOICE_RETRY_MS.length - 1)] ?? 30_000;
  return new Promise<void>((done) => {
    const finish = () => {
      clearTimeout(timer);
      globalThis.removeEventListener?.("online", finish);
      done();
    };
    const timer = setTimeout(finish, ms);
    globalThis.addEventListener?.("online", finish);
  });
}

/** A recording that won't become a message: its bubble goes, and its local copy with it. */
export function dropLocalVoice(qc: QueryClient, orgId: string, channelId: string, clientId: string) {
  const url = voiceLocal.get(clientId);
  if (url) URL.revokeObjectURL(url);
  voiceLocal.delete(clientId);
  const without = (list: Api.Message[] | undefined) => list?.filter((m) => !(m.local && m.clientId === clientId));
  qc.setQueryData<Api.Message[]>(keys.messages(orgId, channelId), without);
}

/**
 * Sends a recording (ADR 0100): its bubble appears at once and stays until the server's message replaces it (same
 * `clientId`). Without a connection the recording waits in memory and goes when it comes back, with the same
 * `clientId`, so a send whose answer was lost is stored once. `onRefused`: the server said no, and the bubble went.
 * `text` and the files in `meta.artifacts` (as `localMeta` writes them) go in the same message. Resolves false when
 * the server refused it, so the caller can give the text and the files back.
 */
export function useSendVoice(
  orgId: string,
  channelId: string,
  options: { me: { id: string }; onRefused?: (error: unknown) => void },
) {
  const api = useApi();
  const qc = useQueryClient();
  const key = keys.messages(orgId, channelId);
  const latest = useRef(options);
  latest.current = options;
  return useCallback(
    async (input: {
      blob: Blob;
      durationMs: number;
      peaks: number[];
      threadId: string | null;
      replyTo: string | null;
      language: string | null;
      meta?: Record<string, unknown>;
      text?: string;
      /** The voice eraser (ADR 0100, addendum 2026-12-15): the words read back and the facts put right. */
      review?: { said: string; fixes: VoiceFix[] } | null;
    }): Promise<boolean> => {
      const { blob, durationMs, peaks, threadId, replyTo, language, meta, review } = input;
      const text = input.text?.trim() ?? "";
      const attachments = artifactRefs(meta).map((r) => r.id);
      const clientId = newClientId();
      voiceLocal.set(clientId, URL.createObjectURL(blob));
      const local = pendingVoice(
        {
          clientId,
          channelId,
          threadId,
          authorId: latest.current.me.id,
          text,
          durationMs,
          peaks,
          createdAt: new Date().toISOString(),
        },
        meta,
      );
      qc.setQueryData<Api.Message[]>(key, (list) => upsertMessage(list, local));
      const waiting = (on: boolean) =>
        qc.setQueryData<Api.Message[]>(key, (list) =>
          list?.map((m) =>
            m.local && m.clientId === clientId ? { ...m, meta: { ...m.meta, [VOICE_WAITING]: on } } : m,
          ),
        );
      for (let attempt = 0; ; attempt++) {
        try {
          await api.voice.send(orgId, channelId, {
            blob,
            durationMs,
            peaks,
            clientId,
            threadId,
            replyTo,
            language,
            ...(text ? { text } : {}),
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(review ? { review } : {}),
          });
          waiting(false);
          return true;
        } catch (error) {
          if (!sendWaits(error)) {
            dropLocalVoice(qc, orgId, channelId, clientId);
            latest.current.onRefused?.(error);
            return false;
          }
          waiting(true);
          await voiceRetryWait(attempt);
        }
      }
    },
    [api, qc, key, orgId, channelId],
  );
}

/**
 * Client-only key on a reply's optimistic meta: written in the thread panel ("Responder"), so the
 * server marks the thread `openedByReplyAt` (a retry sends it again).
 */
export const OPEN_THREAD = "openThread";

/**
 * A message to post. `meta` is the optimistic copy's (`replyTo`, `artifacts`, `media`): only the quoted
 * message id, the file ids and what names a GIF or a sticker go to the server, which writes the real meta.
 */
interface PostInput {
  body: string;
  clientId: string;
  threadId?: string | null;
  meta?: Record<string, unknown>;
  /** "Parar e mandar": an agent working here stops its current step and reads it now. */
  steer?: "now";
}

/** How a message goes out while an agent works: joins its task (default) or stops it to read now. */
export interface SendOptions {
  steer?: "now";
}

/**
 * `send(body)` for a new message; `retry(local)` for one that failed (same quote and files).
 * `send(body, threadId, { steer: "now" })` ("Parar e mandar"): `steer` may come in the third
 * argument (it never reaches the optimistic copy's meta) or in `options`. A retry joins the task.
 */
export function sendHelpers(mutation: ReturnType<typeof usePostMessage>) {
  return {
    send: (body: string, threadId?: string | null, meta?: Record<string, unknown>, options: SendOptions = {}) => {
      const given: Record<string, unknown> = meta ?? {};
      const { steer: inMeta, ...rest } = given;
      const steer = options.steer ?? (inMeta === "now" ? "now" : undefined);
      mutation.mutate({
        body,
        clientId: newClientId(),
        threadId,
        meta: meta ? rest : undefined,
        ...(steer ? { steer } : {}),
      });
    },
    retry: (local: Api.Message) =>
      mutation.mutate({
        body: local.body,
        clientId: local.clientId ?? newClientId(),
        threadId: local.threadId,
        meta: local.meta,
      }),
  };
}

const flushes = perClient(() => new Map<string, Promise<boolean>>());

/**
 * Sends my messages that wait in the organization (`outbox`), whatever screen is open: in the order they were
 * written, and one run at a time, so none goes out twice at once. The server's copy takes the waiting one's place.
 * While the server still doesn't answer, the rest keeps waiting. One it refuses leaves the outbox and turns
 * "Não enviada" (`onRefused`). True while something still waits.
 */
export function flushOutbox(
  api: ApiClient,
  qc: QueryClient,
  orgId: string,
  onRefused?: (error: unknown) => void,
): Promise<boolean> {
  if (!outbox.belongsTo(qc)) return Promise.resolve(false);
  const flushing = flushes(qc);
  const running = flushing.get(orgId);
  if (running) return running;
  const run = (async () => {
    const account = () => qc.getQueryData<Api.Me | null>(keys.me)?.user.id;
    const me = account();
    for (const local of outbox.of(orgId)) {
      if (!me || account() !== me) return outbox.of(orgId).length > 0;
      if (!outbox.includes(local)) continue;
      const clientId = local.clientId ?? "";
      // Someone else's, from before a sign-in on this device: never sent as me.
      if (local.author.id !== me) {
        outbox.remove(clientId);
        continue;
      }
      const input: PostInput = { body: local.body, clientId, threadId: local.threadId, meta: local.meta };
      try {
        const message = await answerWithin(api.chat.post(orgId, local.channelId, postBody(input)), SEND_ANSWER_MS);
        if (account() !== me || !outbox.includes(local)) continue;
        outbox.remove(clientId);
        // A conversation the cache let go meanwhile reads it from the server when it opens.
        if (qc.getQueryData(keys.messages(orgId, local.channelId))) cacheSent(qc, orgId, message, input);
      } catch (error) {
        if (account() !== me || !outbox.includes(local)) continue;
        if (sendWaits(error)) return true;
        outbox.remove(clientId);
        qc.setQueryData<Api.Message[]>(keys.messages(orgId, local.channelId), (list) =>
          list?.map((m) => (m.local && m.clientId === clientId ? { ...m, sendFailure: sendFailureOf(error) } : m)),
        );
        onRefused?.(error);
      }
    }
    return false;
  })().finally(() => flushing.delete(orgId));
  flushing.set(orgId, run);
  return run;
}

/**
 * What I sent while the connection was down goes out when it's back, whatever screen is open (`flushOutbox`), and
 * again every `OUTBOX_RETRY_MS` while the socket stays open and it still waits. `onRefused`: the server refused one.
 */
export function useSendWaiting(
  orgId: string,
  connection: RealtimeConnection | null,
  onRefused: (error: unknown) => void,
) {
  const api = useApi();
  const qc = useQueryClient();
  const refused = useRef(onRefused);
  refused.current = onRefused;
  useEffect(() => {
    if (!connection) return;
    return keepSending(connection, () => flushOutbox(api, qc, orgId, (error) => refused.current(error)));
  }, [api, qc, orgId, connection]);
}

// ── Management (phase 4) ────────────────────────────────────────────────────

export const useOverview = (orgId: string) =>
  useApiQuery(keys.overview(orgId), (api) => api.orgs.overview(orgId), { staleTime: 30_000 });

/**
 * Whether the workspace bills per use (`workspaceUsesApi`): only then a screen shows a budget, the API per agent or
 * what the API cost. False while loading, so a workspace on plans alone never shows a budget that then leaves.
 */
export function useWorkspaceUsesApi(orgId: string) {
  const overview = useOverview(orgId).data;
  const agents = useAgents(orgId).data ?? [];
  const ai = useAiStatus(orgId).data;
  return workspaceUsesApi(agents, ai, overview?.budgetUsedPercent ?? 0);
}

export const useSettings = (orgId: string) => useApiQuery(keys.settings(orgId), (api) => api.orgs.settings(orgId));

export function useUpdateSettings(orgId: string) {
  return useApiChange(
    (api, input: Parameters<ApiClient["orgs"]["updateSettings"]>[1]) => api.orgs.updateSettings(orgId, input),
    (qc, settings) => {
      qc.setQueryData(keys.settings(orgId), settings);
      invalidate(qc, keys.me, keys.overview(orgId));
      // The default agent budget moves every percentage that follows it.
      invalidate(qc, keys.usageReport(orgId), keys.agents(orgId));
      // A new GIF rating (or GIFs back on) changes what every search finds (ADR 0091).
      invalidate(qc, keys.gifs(orgId));
      void qc.invalidateQueries({
        predicate: (q) => q.queryKey[0] === "org" && q.queryKey[1] === orgId && q.queryKey[4] === "detail",
      });
    },
  );
}

/** Sets the workspace's approvals level: the settings and every agent's level show it at once. */
export function useSetWorkspaceApprovalsLevel(orgId: string) {
  return useApiChange(
    (api, input: { level: Api.ApprovalsLevel; everyAgent?: boolean; neverAskReason?: string }) =>
      api.orgs.setApprovalsLevel(orgId, input),
    (qc, { level }) => {
      qc.setQueryData<Api.OrgSettings>(keys.settings(orgId), (s) => (s ? { ...s, approvalsLevel: level } : s));
      levelsChanged(qc, orgId);
    },
  );
}

/** A change of when an agent asks: its own level, or with `everyAgent` the workspace's for every agent. */
export interface WhenAsksChange {
  agentId: string;
  level: Api.ApprovalsLevel;
  everyAgent?: boolean;
  /** Why it never asks, with "never" when none is written yet (docs/adr/doug-0152-auditable-ai-governance.md). */
  neverAskReason?: string;
}

/**
 * When an agent asks ("Change when it asks" on the web, the request's screen on the phone): one agent's own level, or
 * with `everyAgent` the workspace's for every agent (their own choices cleared). Resolves to the levels before, for
 * "Undo" (`undoWhenAsksMutation`). Saved, the new levels are in the agents' list before it is read again
 * (`showLevels`): between the save and that read, a row showing the level went back to the old one. For a
 * `MutationObserver` outside React (tests); `useChangeWhenAsks` in the apps.
 */
export function changeWhenAsksMutation(api: ApiClient, qc: QueryClient, orgId: string) {
  return mutationOptions({
    mutationFn: async ({ agentId, level, everyAgent, neverAskReason }: WhenAsksChange) => {
      const [agents, settings] = await Promise.all([
        qc.ensureQueryData({ queryKey: keys.agents(orgId), queryFn: () => api.agents.list(orgId) }),
        everyAgent
          ? qc.ensureQueryData({ queryKey: keys.settings(orgId), queryFn: () => api.orgs.settings(orgId) })
          : null,
      ]);
      const before = levelsBefore(settings?.approvalsLevel ?? "risky", agents, everyAgent ? undefined : agentId);
      const why = neverAskReason ? { neverAskReason } : {};
      if (everyAgent) await api.orgs.setApprovalsLevel(orgId, { level, everyAgent: true, ...why });
      else await api.agents.update(orgId, agentId, { approvalsLevel: level, ...why });
      return before;
    },
    onSuccess: (_before: LevelsBefore, { agentId, level, everyAgent }: WhenAsksChange) => {
      // As the server saved it: the agent's own choice, or every agent following the workspace's new level.
      showLevels(
        qc,
        orgId,
        (a) =>
          everyAgent
            ? { approvalsLevel: level, approvalsLevelOwn: false }
            : a.id === agentId
              ? { approvalsLevel: level, approvalsLevelOwn: true }
              : undefined,
        everyAgent ? level : undefined,
      );
      levelsChanged(qc, orgId);
    },
  });
}

export function useChangeWhenAsks(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation(changeWhenAsksMutation(api, qc, orgId));
}

/**
 * "Undo" after a change of when an agent asks: the workspace's level (for every agent) and each agent's choice come
 * back, in the agents' list at once as the server answered each one (`showLevels`), before it is read again.
 */
export function undoWhenAsksMutation(api: ApiClient, qc: QueryClient, orgId: string) {
  return mutationOptions({
    mutationFn: async ({ before, everyAgent }: { before: LevelsBefore; everyAgent?: boolean }) => {
      // Checked before any change, so Undo never stops halfway: "Nunca perguntar" put back needs the reason each agent
      // kept (the server keeps it when the level changes; docs/adr/doug-0152-auditable-ai-governance.md).
      const agents = await qc.ensureQueryData({ queryKey: keys.agents(orgId), queryFn: () => api.agents.list(orgId) });
      if (undoNeedsReason(before, agents, everyAgent)) {
        throw new ApiError(
          400,
          "aiGov.neverAskReasonRequired",
          'Say why this agent may act without asking before choosing "Never ask"',
        );
      }
      if (everyAgent) await api.orgs.setApprovalsLevel(orgId, { level: before.workspace });
      const saved: Api.Agent[] = [];
      // ponytail: one request per agent that had its own choice, a batch call if workspaces with many appear.
      for (const a of before.agents) saved.push(await api.agents.update(orgId, a.id, { approvalsLevel: a.level }));
      return saved;
    },
    onSuccess: (saved: Api.Agent[], { before, everyAgent }: { before: LevelsBefore; everyAgent?: boolean }) => {
      const back = new Map(saved.map((a) => [a.id, a]));
      showLevels(
        qc,
        orgId,
        (a) => {
          const own = back.get(a.id);
          if (own) return { approvalsLevel: own.approvalsLevel, approvalsLevelOwn: own.approvalsLevelOwn };
          // For every agent, the ones given no choice of their own back follow the workspace's level, put back too.
          return everyAgent && a.approvalsLevelOwn === false ? { approvalsLevel: before.workspace } : undefined;
        },
        everyAgent ? before.workspace : undefined,
      );
      levelsChanged(qc, orgId);
    },
  });
}

export function useUndoWhenAsks(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation(undoWhenAsksMutation(api, qc, orgId));
}

/**
 * Saved levels in the agents' list (`level`: an agent's level and whether it is its own, undefined to leave it as
 * listed) and the workspace's in its settings, before `levelsChanged` reads them again.
 */
function showLevels(
  qc: QueryClient,
  orgId: string,
  level: (a: Api.Agent) => Pick<Api.Agent, "approvalsLevel" | "approvalsLevelOwn"> | undefined,
  workspace?: Api.ApprovalsLevel,
) {
  qc.setQueryData<Api.Agent[]>(keys.agents(orgId), (list) =>
    list?.map((a) => {
      const now = level(a);
      return now ? { ...a, ...now } : a;
    }),
  );
  if (workspace)
    qc.setQueryData<Api.OrgSettings>(keys.settings(orgId), (s) => (s ? { ...s, approvalsLevel: workspace } : s));
}

function levelsChanged(qc: QueryClient, orgId: string) {
  invalidate(qc, keys.settings(orgId), keys.agents(orgId));
  void qc.invalidateQueries({
    predicate: (q) => q.queryKey[0] === "org" && q.queryKey[1] === orgId && q.queryKey[4] === "detail",
  });
}

export const usePeople = (orgId: string) =>
  useApiQuery(keys.people(orgId), (api) => api.orgs.people(orgId), { staleTime: 30_000 });

// TanStack serializes requests per scope, while all previews appear immediately.
// Reapply pending edits to the last confirmed value after either success or refusal.
function previewQueue<Value, Input, Reply>(
  apply: (value: Value, input: Input) => Value,
  accept: (value: Value, reply: Reply, input: Input) => Value,
) {
  type Saves = { confirmed: Value; pending: Input[]; current: () => boolean };
  const sessions = new WeakMap<Query, Map<string, Saves>>();
  return (entry: Query, key: string, current: () => boolean, value: Value, input: Input, put: (v: Value) => void) => {
    const queues = sessions.get(entry) ?? new Map<string, Saves>();
    sessions.set(entry, queues);
    const prior = queues.get(key);
    const saves: Saves = prior?.current() ? prior : { confirmed: value, pending: [], current };
    queues.set(key, saves);
    saves.pending.push(input);
    put(apply(value, input));
    return (reply: Reply | undefined) => {
      if (!current()) return;
      saves.pending.shift();
      if (reply !== undefined) saves.confirmed = accept(saves.confirmed, reply, input);
      if (!saves.pending.length) queues.delete(key);
      put(saves.pending.reduce(apply, saves.confirmed));
    };
  };
}

const previewStatus = previewQueue<Api.Person, Api.StatusInput, Api.Person>(withStatus, (_, me) => me);

/** Only the fields edited by the status picker belong to this save (ADR 0084). */
export function useSetMyStatus(orgId: string, userId: string | undefined) {
  const api = useApi();
  const qc = useQueryClient();
  const key = keys.people(orgId);
  const { id, current, check } = mutationSession(qc);
  const put = ({ userId, availability, online, presence, status }: Api.Person) =>
    qc.setQueryData<Api.Person[]>(key, (people) =>
      people?.map((p) => {
        if (p.userId !== userId) return p;
        const next = { ...p, online, presence, status };
        if (availability) next.availability = availability;
        else delete next.availability;
        return next;
      }),
    );
  return useMutation({
    mutationKey: ["status", orgId, id],
    scope: { id: `status:${orgId}:${id}` },
    mutationFn: (input: Api.StatusInput) => {
      check();
      return api.orgs.setStatus(orgId, input);
    },
    onMutate: (input) => {
      check();
      void qc.cancelQueries({ queryKey: key });
      const cache = qc.getQueryCache();
      const entry = queryEntry(qc, key);
      const me = qc.getQueryData<Api.Person[]>(key)?.find((p) => p.userId === userId);
      if (!entry || !me)
        return (reply: Api.Person | undefined) => {
          if (reply && current()) put(reply);
        };
      return previewStatus(entry, me.userId, () => current() && cache.get(entry.queryHash) === entry, me, input, put);
    },
    onSettled: (reply, _error, _input, finish) => finish?.(reply),
  });
}

function workspacePreference<K extends "start" | "showActivity" | "agentStyle" | "chatPrefs">(
  field: K,
  write: (
    api: ApiClient,
    org: string,
    value: NonNullable<Api.OrgSummary[K]>,
  ) => Promise<NonNullable<Api.OrgSummary[K]>>,
  apply: (
    value: Api.OrgSummary[K],
    patch: NonNullable<Api.OrgSummary[K]>,
    request?: NonNullable<Api.OrgSummary[K]>,
  ) => Api.OrgSummary[K] = (_, patch) => patch,
) {
  type Value = Api.OrgSummary[K];
  type Input = NonNullable<Value>;
  const preview = previewQueue<Value, Input, Input>(apply, apply);
  return function useWorkspacePreference(orgId: string) {
    const api = useApi();
    const qc = useQueryClient();
    const { id, current, check } = mutationSession(qc);
    const put = (value: Value) =>
      qc.setQueryData<Api.Me | null>(
        keys.me,
        (me) =>
          me && {
            ...me,
            organizations: me.organizations.map((org) => {
              if (org.id !== orgId) return org;
              const next = { ...org, [field]: value };
              if (value === undefined) delete next[field];
              return next;
            }),
          },
      );
    return useMutation({
      mutationKey: ["profile", field, orgId, id],
      scope: { id: `profile:${field}:${orgId}:${id}` },
      mutationFn: (input: Input) => {
        check();
        return write(api, orgId, input);
      },
      onMutate: (input) => {
        check();
        void qc.cancelQueries({ queryKey: keys.me });
        const entry = qc.getQueryCache().get(ME_HASH);
        const org = qc.getQueryData<Api.Me>(keys.me)?.organizations.find((o) => o.id === orgId);
        if (!entry || !org) return;
        return preview(entry, orgId, current, org[field], input, put);
      },
      onSettled: (reply, _error, _input, finish) => finish?.(reply),
    });
  };
}

export const useSetStart = workspacePreference("start", (api, org, v) => api.orgs.setStart(org, v));
export const useSetShowActivity = workspacePreference("showActivity", (api, org, v) =>
  api.orgs.setShowActivity(org, v),
);
export const useSetAgentStyle = workspacePreference("agentStyle", (api, org, v) => api.orgs.setAgentStyle(org, v));
export const useSetChatPrefs = workspacePreference(
  "chatPrefs",
  (api, org, v) => api.orgs.setChatPrefs(org, v),
  (value, patch, request = patch) => {
    const next = { ...value, ...patch };
    // A successful reset omits the cleared key from the server's reply.
    if (request.groupsName?.trim() === "" && !patch.groupsName?.trim()) delete next.groupsName;
    return next;
  },
);

/** Your own row with a status change applied, as the server will answer it. */
function withStatus(p: Api.Person, input: Api.StatusInput): Api.Person {
  const presence = input.availability === undefined ? p.presence : presenceOfAvailability(input.availability);
  const status =
    input.status === undefined
      ? p.status
      : input.status?.text.trim()
        ? { text: input.status.text.trim(), emoji: input.status.emoji ?? null, until: input.status.until ?? null }
        : null;
  const availability = input.availability ?? p.availability;
  return {
    ...p,
    presence,
    online: isConnected(presence),
    status,
    ...(availability ? { availability } : {}),
  };
}

/**
 * What an agent picks up when its plan or budget is back (ADR 0118). `agent.status` events refetch it (a row joined,
 * started or ended); while anything waits it also refetches every 30 s, so "Respondendo agora" moves down the line.
 */
export const useUsageQueue = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.usageQueue(orgId, agentId), (api) => api.agents.usageQueue(orgId, agentId), {
    enabled: enabled && orgId.length > 0 && agentId.length > 0,
    retry: false,
    refetchInterval: (q) => ((q.state.data?.rows.length ?? 0) + (q.state.data?.hidden ?? 0) > 0 ? 30_000 : false),
    meta: { quiet: true },
  });

/** "Don't run any" on an agent's usage queue: the queue and the statuses follow. */
export function useCancelUsageQueue(orgId: string, agentId: string) {
  return useRefreshOnSettled(keys.agentStatus(orgId), (api) => api.agents.cancelUsageQueue(orgId, agentId));
}

/** An agent's ronda (ADR 9004). Under the routines' key: a slot that ends or passes refetches it with Rotinas. */
export const useRonda = (orgId: string, agentId: string) =>
  useApiQuery(keys.ronda(orgId, agentId), (api) => api.agents.ronda(orgId, agentId), {
    enabled: orgId.length > 0 && agentId.length > 0,
  });

/** Turns an agent's ronda on or off, in the browser's time zone; the ronda and Rotinas follow. */
export function useSetRonda(orgId: string, agentId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    /** `model`: the API model its runs think with, null for the agent's own brain, absent to keep it (ADR 9004 §5). */
    mutationFn: ({
      schedule,
      model,
      level,
      sources,
      scheduledAi,
    }: {
      schedule: Api.RondaSchedule;
      scheduledAi?: boolean;
      model?: string | null;
      level?: Api.ProactivityLevel;
      sources?: Api.RondaSources;
    }) =>
      api.agents.setRonda(orgId, agentId, schedule, Intl.DateTimeFormat().resolvedOptions().timeZone, model, {
        ...(scheduledAi !== undefined ? { scheduledAi } : {}),
        ...(level !== undefined ? { level } : {}),
        ...(sources !== undefined ? { sources } : {}),
      }),
    onSuccess: (ronda) => qc.setQueryData(keys.ronda(orgId, agentId), ronda),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.routines(orgId) }),
  }));
}

/**
 * Each agent's presence and line (ADR 0084). Refetched on `agent.status`, and every 30 s: presence also follows
 * time (busy after 2 minutes on one run, away after 30 idle) and runs elsewhere in the workspace.
 */
export const useAgentStatuses = (orgId: string, enabled = true) =>
  useApiQuery(keys.agentStatus(orgId), (api) => api.agents.statuses(orgId), {
    staleTime: 15_000,
    refetchInterval: 30_000,
    refetchOnMount: unlessBooting,
    enabled: enabled && orgId.length > 0,
  });

/**
 * Whether the team answered the person once (`teamAnswered`), from the agents' statuses the sidebar keeps fresh: no
 * poll of its own.
 */
export const useTeamAnswered = (orgId: string, team: readonly Pick<Api.Agent, "id">[]) => {
  const api = useApi();
  const statuses = useQuery({
    queryKey: keys.agentStatus(orgId),
    queryFn: () => api.agents.statuses(orgId),
    staleTime: 15_000,
    refetchOnMount: unlessBooting,
    enabled: orgId.length > 0,
  }).data;
  return teamAnswered(team, statuses);
};

export const useAllInvitations = (orgId: string, enabled = true) =>
  useApiQuery(keys.allInvitations(orgId), (api) => api.orgs.allInvitations(orgId), { enabled });

export function useInviteMany(orgId: string) {
  return useRefreshOnSuccess(keys.invitations(orgId), (api, input: Api.InviteBatch) =>
    api.orgs.inviteMany(orgId, input),
  );
}

/** What a pending invitation gives (ADR 0090, 0184): its cargos, channels and agents. The same link, nothing is sent. */
export function useUpdateInvitation(orgId: string) {
  return useRefreshOnSettled(
    keys.invitations(orgId),
    (api, { id, ...change }: { id: string; roleIds?: string[]; channelIds?: string[]; agentIds?: string[] }) =>
      api.orgs.updateInvitation(orgId, id, change),
  );
}

/** A member's suggestions that still wait (ADR 0090). */
export const useMySuggestions = (orgId: string, enabled = true) =>
  useApiQuery(keys.mySuggestions(orgId), (api) => api.joinRequests.mine(orgId), { enabled });

/**
 * A member suggests someone to the people who may invite (ADR 0090). Its refusals are about the person suggested
 * (`join.member`: they're in already), so the screen says them in its own words, never the generic toast's.
 */
export function useSuggestPerson(orgId: string) {
  return useRefreshOnSettled(
    keys.invitations(orgId),
    (api, input: { email: string; note?: string }) => api.joinRequests.suggest(orgId, input),
    { silent: true },
  );
}

export function useCancelSuggestion(orgId: string) {
  return useRefreshOnSettled(keys.invitations(orgId), (api, id: string) => api.joinRequests.cancel(orgId, id));
}

export function useResendInvitation(orgId: string) {
  return useRefreshOnSuccess(keys.invitations(orgId), (api, invitationId: string) =>
    api.orgs.resendInvitation(orgId, invitationId),
  );
}

/** The workspace's invitation links (admins, ADR 0068). */
export const useInviteLinks = (orgId: string, enabled = true) =>
  useApiQuery(keys.inviteLinks(orgId), (api) => api.invites.links(orgId), { enabled });

/** "Make a link": the active one, or a new one; with choices, a link of its own (ADR 0184). */
export function useMakeInviteLink(orgId: string) {
  return useRefreshOnSuccess(keys.inviteLinks(orgId), (api, choices?: Api.InviteLinkChoices) =>
    api.invites.createLink(orgId, choices),
  );
}

/** "Editar link" (ADR 0184): what it gives, at the same address. */
export function useEditInviteLink(orgId: string) {
  return useRefreshOnSettled(
    keys.inviteLinks(orgId),
    (api, { id, ...choices }: Api.InviteLinkChoices & { id: string }) => api.invites.editLink(orgId, id, choices),
  );
}

/** Turning a link off closes its requests too: the links, the requests and the pending list refresh. */
export function useTurnOffInviteLink(orgId: string) {
  return useRefreshOnSettled(keys.invitations(orgId), (api, linkId: string) => api.invites.turnOff(orgId, linkId));
}

/**
 * Requests to join waiting for an answer (admins, ADR 0068). Refreshed on focus, after each answer and when a
 * `join_request` notice arrives (`applyNotificationEvent`).
 */
export const useJoinRequests = (orgId: string, enabled = true) =>
  useApiQuery(keys.joinRequests(orgId), (api) => api.joinRequests.list(orgId), { enabled, refetchOnWindowFocus: true });

/**
 * Whoever got in shows in the people and in the workspace's counts (the sidebar's "2 members"); an invitation, in
 * the pending list. Refetched after a refusal too.
 */
function refreshAnswered(qc: QC, orgId: string) {
  return refreshAll(qc, keys.invitations(orgId), keys.people(orgId), keys.members(orgId), keys.overview(orgId));
}

export function useApproveJoinRequest(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: { id: string; roleIds?: string[]; channelIds?: string[]; agentIds?: string[] }) =>
      input.channelIds || input.agentIds
        ? api.joinRequests.approve(orgId, input.id, input.roleIds, {
            channelIds: input.channelIds,
            agentIds: input.agentIds,
          })
        : api.joinRequests.approve(orgId, input.id, input.roleIds),
    onSettled: () => refreshAnswered(qc, orgId),
  }));
}

export function useDenyJoinRequest(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: { id: string; reason?: string }) => api.joinRequests.deny(orgId, input.id, input.reason),
    onSettled: () => refreshAnswered(qc, orgId),
  }));
}

export const useUsageReport = (orgId: string, enabled = true) =>
  useApiQuery(keys.usageReport(orgId), (api) => api.orgs.usageReport(orgId), { enabled });

/** The workspace's Composio calls this month (Uso, and Conectores past 80%). */
export const useComposioUsage = (orgId: string, enabled = true) =>
  useApiQuery(keys.composioUsage(orgId), (api) => api.connectors.composioUsage(orgId), { enabled, staleTime: 60_000 });

/** Configurações › Auditoria: pages of 50, newest first (admins). */
export function useAudit(orgId: string, query: Api.AuditQuery, enabled = true) {
  const api = useApi();
  return useInfiniteQuery({
    enabled,
    queryKey: keys.audit(orgId, query),
    queryFn: ({ pageParam }) => api.orgs.audit(orgId, { ...query, ...(pageParam ? { before: pageParam } : {}) }),
    initialPageParam: "",
    getNextPageParam: (page) => page.next ?? undefined,
    placeholderData: keepWithin(keys.org(orgId)),
    staleTime: 15_000,
  });
}

/**
 * One row of the audit log already on screen (the phone's detail screen, pushed over the list): read from the
 * pages loaded for any filter; null when none holds it.
 */
export function useAuditRow(orgId: string, id: string): Api.AuditRow | null {
  const qc = useQueryClient();
  const pages = qc.getQueriesData<InfiniteData<Api.AuditPage>>({ queryKey: ["org", orgId, "audit"] });
  for (const [, data] of pages) {
    const row = data?.pages.flatMap((p) => p.rows).find((r) => r.id === id);
    if (row) return row;
  }
  return null;
}

/**
 * "Verificar integridade": asked only when pressed, never kept stale. The latest rows by default; `{ full: true }`
 * walks the whole chain (docs/adr/doug-0152-auditable-ai-governance.md).
 */
export function useAuditIntegrity(orgId: string) {
  return useApiWrite((api, options?: { full?: boolean }) => api.orgs.auditIntegrity(orgId, options));
}

/** Configurações › Uso: every plan account by computer and the API per agent (ADR 0063). */
export const usePlanUsage = (orgId: string) => useApiQuery(keys.planUsage(orgId), (api) => api.orgs.planUsage(orgId));

/** Daily/monthly usage caps in USD or tokens for this workspace and its agents. */
export const useUsageCaps = (orgId: string, enabled = true) =>
  useApiQuery(keys.usageCaps(orgId), (api) => api.orgs.usageCaps(orgId), { enabled });

export const useSetUsageCaps = (orgId: string) =>
  useApiChange(
    (api, input: Api.SetUsageCapsInput) => api.orgs.setUsageCaps(orgId, input),
    (qc, data) => {
      qc.setQueryData(keys.usageCaps(orgId), data);
      void qc.invalidateQueries({ queryKey: ["org", orgId, "usage-caps"] });
    },
  );

// ── Guardrails and governance (docs/adr/doug-0136-guardrails-and-governance.md) ──

/** The audit's lists, every filter: a guardrail change or a pause adds a row to them. */
const auditPrefix = (orgId: string) => ["org", orgId, "audit"] as const;

/** Settings › Governance: guardrails, who may change what, agents' levels and pauses, the last events. */
export const useGovernanceOverview = (orgId: string, enabled = true) =>
  useApiQuery(keys.governance(orgId), (api) => api.orgs.governance(orgId), { enabled });

/** The 15 Data Foundation protocols against the workspace (docs/adr/doug-0152-data-foundation.md). */
export const useDataFoundation = (orgId: string, enabled = true) =>
  useApiQuery(keys.dataFoundation(orgId), (api) => api.orgs.dataFoundation(orgId), { enabled });

/** The sources agents read, each with its catalog entry. */
export const useDataCatalog = (orgId: string, enabled = true) =>
  useApiQuery(keys.dataCatalog(orgId), (api) => api.orgs.dataCatalog(orgId), { enabled });

/** Catalogs one source; the catalog, the protocols and the audit read again. */
export function useSetDataCatalogEntry(orgId: string) {
  return useApiChange(
    (
      api,
      {
        kind,
        sourceId,
        patch,
      }: {
        kind: Api.DataSourceKind;
        sourceId: string;
        patch: Api.DataCatalogPatch;
      },
    ) => api.orgs.setDataCatalogEntry(orgId, kind, sourceId, patch),
    (qc) => {
      invalidate(qc, keys.dataCatalog(orgId), keys.dataFoundation(orgId));
      void qc.invalidateQueries({ queryKey: auditPrefix(orgId) });
    },
  );
}

/** Saves a change to the policies; the overview takes the config the server answered with. */
export function useUpdateGuardrailPolicies(orgId: string) {
  return useApiChange(
    (api, patch: Api.GuardrailPoliciesPatch) => api.orgs.updateGuardrailPolicies(orgId, patch),
    (qc, config) => {
      qc.setQueryData<Api.GovernanceOverview>(keys.governance(orgId), (prev) => (prev ? { ...prev, config } : prev));
      void qc.invalidateQueries({ queryKey: keys.governance(orgId) });
      void qc.invalidateQueries({ queryKey: auditPrefix(orgId) });
    },
  );
}

/** The workspace's kill switch: autonomous work or every agent. */
export function useSetWorkspacePause(orgId: string) {
  return useApiChange(
    (api, input: Api.WorkspacePauseInput) => api.orgs.setWorkspacePause(orgId, input),
    (qc, { config }) => {
      qc.setQueryData<Api.GovernanceOverview>(keys.governance(orgId), (prev) => (prev ? { ...prev, config } : prev));
      invalidate(qc, keys.governance(orgId), keys.agents(orgId));
      void qc.invalidateQueries({ queryKey: auditPrefix(orgId) });
    },
  );
}

/** Pauses or resumes one agent. */
export function useSetAgentPause(orgId: string) {
  return useApiChange(
    (api, { agentId, ...input }: Api.AgentPauseInput & { agentId: string }) =>
      api.orgs.setAgentPause(orgId, agentId, input),
    (qc, { config }, { agentId }) => {
      qc.setQueryData<Api.GovernanceOverview>(keys.governance(orgId), (prev) => (prev ? { ...prev, config } : prev));
      invalidate(qc, keys.governance(orgId), keys.agents(orgId), keys.agentDetail(orgId, agentId));
      void qc.invalidateQueries({ queryKey: auditPrefix(orgId) });
    },
  );
}

/** Every "Aprovar sempre" rule the reader may see, by agent. */
export const useOrgApprovalRules = (orgId: string, enabled = true) =>
  useApiQuery(keys.orgApprovalRules(orgId), async (api) => (await api.orgs.orgApprovalRules(orgId)).rules, { enabled });

/** Revokes one rule from the governance screen; its agent's own list follows. */
export function useRemoveOrgApprovalRule(orgId: string) {
  return useApiChange(
    (api, ruleId: string) => api.orgs.removeOrgApprovalRule(orgId, ruleId),
    (qc, { agentId, ruleId }) => {
      qc.setQueryData<Api.OrgApprovalRuleView[]>(keys.orgApprovalRules(orgId), (prev) =>
        prev?.filter((r) => r.id !== ruleId),
      );
      invalidate(qc, keys.orgApprovalRules(orgId), keys.governance(orgId), keys.approvalRules(orgId, agentId));
      void qc.invalidateQueries({ queryKey: auditPrefix(orgId) });
    },
  );
}

/** Reads a text with DLP, nothing recorded. */
export function useTestDlp(orgId: string) {
  return useApiWrite((api, input: Api.DlpTestInput) => api.orgs.testDlp(orgId, input));
}

/** Uso › Pessoas (ADR 0141): each person's use; "Agora" stays live while the page is open. */
export const usePeopleUsage = (orgId: string, period: { since?: string; until?: string } = {}, enabled = true) => {
  const api = useApi();
  return useQuery({
    queryKey: keys.peopleUsage(orgId, period),
    queryFn: () => api.orgs.peopleUsage(orgId, period),
    enabled,
    // ponytail: "Agora" polls; the runs' realtime events could refresh it instead.
    refetchInterval: 15_000,
  });
};

/** A person's month (the drawer), or one's own ("Seu uso", in percentages). */
export const usePersonUsage = (orgId: string, userId: string | null) =>
  useApiQuery(keys.personUsage(orgId, userId ?? ""), (api) => api.orgs.personUsage(orgId, userId as string), {
    enabled: !!userId,
  });

export const usePersonLimits = (orgId: string, enabled = true) =>
  useApiQuery(keys.personLimits(orgId), (api) => api.orgs.personLimits(orgId), { enabled });

/** Saving limits, raising or refusing moves every meter of Uso › Pessoas. */
const usePeopleUsageMutation = <A extends unknown[], R>(orgId: string, run: (...args: A) => Promise<R>) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: A) => run(...args),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["org", orgId, "people-usage"] }),
  });
};

export const useSetPersonLimits = (orgId: string) => {
  const api = useApi();
  return usePeopleUsageMutation(orgId, (limits: Api.PersonLimits) => api.orgs.setPersonLimits(orgId, limits));
};

export const useRaisePersonLimit = (orgId: string) => {
  const api = useApi();
  return usePeopleUsageMutation(orgId, (userId: string, limitUsd: number) =>
    api.orgs.raisePersonLimit(orgId, userId, limitUsd),
  );
};

export const useRefuseMoreUsage = (orgId: string) => {
  const api = useApi();
  return usePeopleUsageMutation(orgId, (userId: string) => api.orgs.refuseMoreUsage(orgId, userId));
};

/** What Lodi does for me by itself: when its daily and weekly cards come, and its other switches (ADR 0137 §9). */
export const useTeamWeekPrefs = (orgId: string, enabled = true) =>
  useApiQuery(keys.teamWeek(orgId), (api) => api.orgs.teamWeek(orgId), { enabled });

export const useSetTeamWeekPrefs = (orgId: string) =>
  useApiMutation((api: ApiClient, qc: QueryClient) => ({
    // A server from before the two cards is saved in the words it knows: it would drop these and answer 200.
    mutationFn: (patch: LodiPrefsPatch) =>
      api.orgs.setTeamWeek(
        orgId,
        qc.getQueryData<LodiPrefs>(keys.teamWeek(orgId))?.legacy ? legacyPatch(patch) : patch,
      ),
    onSuccess: (prefs) => qc.setQueryData(keys.teamWeek(orgId), prefs),
  }));

/** A row of my weekly card, or "Agora não": the card comes back changed through its message's event. */
export const useActOnTeamWeek = (orgId: string) =>
  useApiChange(
    (api, { messageId, act }: { messageId: string; act: TeamWeekAct }) => api.orgs.actOnTeamWeek(orgId, messageId, act),
    (qc) => void qc.invalidateQueries({ queryKey: keys.routines(orgId) }),
  );

/** The agent's "Uso" tab: its month by account and day, and the account it thinks with now. */
export const useAgentPlanUsage = (orgId: string, agentId: string) =>
  useApiQuery(keys.agentPlanUsage(orgId, agentId), (api) => api.agents.planUsage(orgId, agentId));

export const useAgentUsageCaps = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.agentUsageCaps(orgId, agentId), (api) => api.agents.usageCaps(orgId, agentId), { enabled });

export const useSetAgentUsageCaps = (orgId: string, agentId: string) =>
  useApiChange(
    (api, limits: Api.UsageCapLimits) => api.agents.setUsageCaps(orgId, agentId, limits),
    (qc, data) => {
      qc.setQueryData(keys.agentUsageCaps(orgId, agentId), data);
      invalidate(qc, keys.usageCaps(orgId));
    },
  );

export const usePlatformKey = (orgId: string) =>
  useApiQuery(keys.platformKey(orgId), (api) => api.agents.platformKeyAvailable(orgId), { staleTime: 10 * 60_000 });

/**
 * Whether each agent has an AI to think with (the no-AI banner, card and chip). `pollMs` where no socket is open
 * (the onboarding), a time or one picked from the last answer.
 */
export const useAiStatus = (
  orgId: string,
  enabled = true,
  pollMs: number | false | ((status: Api.AiStatus | undefined) => number | false) = false,
) =>
  useApiQuery(keys.aiStatus(orgId), (api) => api.agents.aiStatus(orgId), {
    staleTime: 30_000,
    enabled: enabled && orgId.length > 0,
    refetchInterval: typeof pollMs === "function" ? (query) => pollMs(query.state.data) : pollMs,
  });

/**
 * The AI status as read after `waiting` turned true (it is read again then), undefined until it is: one kept from
 * before something started waiting for an AI may still call its agent ready, and a build asked on it is only refused.
 */
export function useAiStatusSince(orgId: string, waiting: boolean): Api.AiStatus | undefined {
  const status = useAiStatus(orgId, waiting);
  const [since, setSince] = useState<number | null>(null);
  const { refetch } = status;
  useEffect(() => {
    if (!waiting) {
      setSince(null);
      return;
    }
    setSince(Date.now());
    void refetch({ cancelRefetch: false });
  }, [waiting, refetch]);
  return since !== null && status.dataUpdatedAt >= since ? status.data : undefined;
}

export function useRotateCredential(orgId: string, silent = false) {
  return useRefreshOnSuccess(
    keys.credentials(orgId),
    (api, { id, apiKey }: { id: string; apiKey: string }) => api.agents.rotateCredential(orgId, id, { apiKey }),
    { silent },
  );
}

export function useRemoveCredential(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: ({ id, purge, release }: { id: string; purge?: boolean; release?: boolean }) =>
      api.agents.removeCredential(orgId, id, purge, release),
    // `aiStatus` lives under `credentials`; the agents that used it have no key of their own now.
    onSuccess: () => {
      invalidate(qc, keys.agents(orgId), keys.agentPages(orgId));
      return qc.invalidateQueries({ queryKey: keys.credentials(orgId) });
    },
  }));
}

/** "Remover cópias": the copies' agents now think with the kept key. */
export function useRemoveCredentialCopies(orgId: string) {
  return useApiChange(
    (api, id: string) => api.agents.removeCredentialCopies(orgId, id),
    (qc) => {
      invalidate(qc, keys.agents(orgId), keys.agentPages(orgId), keys.models);
      return qc.invalidateQueries({ queryKey: keys.credentials(orgId) });
    },
  );
}

export const useAgentDetail = (orgId: string, agentId: string) =>
  useApiQuery(keys.agentDetail(orgId, agentId), (api) => api.agents.detail(orgId, agentId), { staleTime: 15_000 });

/** An agent's runs this month (newest first). */
export const useRuns = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.runs(orgId, agentId), (api) => api.agents.runs(orgId, { agentId, limit: 200 }), { enabled });

export const useRun = (orgId: string, runId: string | null) =>
  useApiQuery(keys.run(orgId, runId ?? ""), (api) => api.agents.run(orgId, runId ?? ""), { enabled: runId !== null });

/**
 * The questions agents asked other agents from a conversation (`GET …/consultations`), for the block inside the
 * reply that asked. The page reloads it on `agent.consulting`, `agent.consulted` and `agent.consultation`; while a
 * question is out it also reloads every `CONSULT_GROUP_POLL_MS`.
 */
export const consultationsQuery = (api: ApiClient, orgId: string, channelId: string) =>
  queryOptions({
    queryKey: keys.consultations(orgId, channelId),
    queryFn: () => api.agents.consultations(orgId, channelId),
    staleTime: 10_000,
  });

export const useConsultations = (orgId: string, channelId: string, enabled = true) => {
  const api = useApi();
  return useQuery({
    ...consultationsQuery(api, orgId, channelId),
    enabled,
    refetchInterval: (q) => (q.state.data?.some((c) => c.status === "open") ? CONSULT_GROUP_POLL_MS : false),
  });
};

/**
 * One of those questions opened beside the conversation (`GET …/consultations/{id}`). The agents' DM sends this
 * page no events: while the question is out it reloads every `CONSULT_CONVERSATION_POLL_MS`, and with the list
 * (its key sits under the list's) on every consult event.
 */
const consultationQuery = (
  api: ReturnType<typeof useApi>,
  orgId: string,
  channelId: string,
  consultationId: string | null,
) => ({
  queryKey: keys.consultation(orgId, channelId, consultationId ?? ""),
  // The relay line the server opens a mention to an agent outside the conversation with is the agent's, not people's.
  queryFn: async () => {
    const talk = await api.agents.consultation(orgId, channelId, consultationId ?? "");
    return talk && { ...talk, ...forPeople(talk) };
  },
  enabled: consultationId !== null,
  refetchInterval: (q: { state: { data?: { consultation: { status: string } } | null } }) =>
    q.state.data?.consultation.status === "open" ? CONSULT_CONVERSATION_POLL_MS : false,
});

export const useConsultationConversation = (orgId: string, channelId: string, consultationId: string | null) => {
  const api = useApi();
  return useQuery(consultationQuery(api, orgId, channelId, consultationId));
};

/** Older direct hand-offs may be absent from the latest page. The embedded answer
 * keeps the row available while the individual query is pending or unavailable. */
export function useReachConsultation(orgId: string, message: Api.Message, id: string | undefined) {
  const { channelId } = message;
  const list = useConsultations(orgId, channelId, Boolean(id));
  const listed = id ? consultationIndex(list.data).byId.get(id) : undefined;
  const alone = useConsultationConversation(orgId, channelId, id && list.isSuccess && !listed ? id : null);
  if (!id) return null;
  const found = listed ?? alone.data?.consultation;
  if (found) return found;
  const embedded = consultationsOf(message.meta).find((c) => c.consultationId === id);
  return embedded ? pairItemOf(embedded) : null;
}

/** Stable, so `useQueries` keeps the same list while no conversation changed. */
const messagesOfTalks = (results: { data?: { messages: Api.Message[] } | null }[]) =>
  results.flatMap((r) => r.data?.messages ?? []);

/**
 * What a pair row opens: the question's own conversation (`useConsultationConversation`) with the rest of its
 * exchange (`exchangeIds`: the other questions and hand-offs between the same two agents its row stands for), one
 * conversation, oldest first.
 */
export const useExchangeConversation = (orgId: string, channelId: string, consultationId: string | null) => {
  const api = useApi();
  const own = useConsultationConversation(orgId, channelId, consultationId);
  const list = useConsultations(orgId, channelId, consultationId !== null);
  const others = useMemo(
    () => (consultationId ? exchangeIds(list.data ?? [], consultationId).filter((id) => id !== consultationId) : []),
    [list.data, consultationId],
  );
  const rest = useQueries({
    queries: others.map((id) => consultationQuery(api, orgId, channelId, id)),
    combine: messagesOfTalks,
  });
  const data = useMemo(() => {
    if (!own.data || rest.length === 0) return own.data;
    const byId = new Map([...own.data.messages, ...rest].map((m) => [m.id, m]));
    return {
      ...own.data,
      messages: [...byId.values()].sort(chronological),
    };
  }, [own.data, rest]);
  return { ...own, data };
};

export const useRoster = (orgId: string, channelId: string, enabled = true) => {
  const api = useApi();
  return useQuery({
    ...channelList(keys.roster(orgId, channelId), orgId, () => api.chat.roster(orgId, channelId)),
    enabled,
  });
};

/** A channel's exceptions (ADR 0134), for who manages it. */
export const useChannelPermissions = (orgId: string, channelId: string, enabled = true) =>
  useApiQuery(keys.channelPermissions(orgId, channelId), (api) => api.chat.permissions(orgId, channelId), { enabled });

const previewOverrides = previewEdits<Api.ChannelOverride[]>([]);

/**
 * Sets one exception of a channel, at once on screen (the three-state control keeps its focus under the arrow keys),
 * one save at a time in order; then its list and everyone's channel list (`can`) refetch.
 */
export function useSetChannelPermission(orgId: string, channelId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const key = keys.channelPermissions(orgId, channelId);
  return useMutation({
    scope: { id: `channel-permissions:${channelId}` },
    mutationFn: (override: Api.ChannelOverride) => api.chat.setPermission(orgId, channelId, override),
    onMutate: async (override) => {
      await qc.cancelQueries({ queryKey: key });
      return previewOverrides(qc, key, (before) => {
        const rest = before.filter((o) => o.target.type !== override.target.type || o.target.id !== override.target.id);
        return override.allow.length || override.deny.length ? [...rest, override] : rest;
      });
    },
    onSettled: (_reply, error, _input, finish) => {
      finish?.(error === null);
      void refreshAfterEdits(qc, key);
      invalidate(qc, keys.channels(orgId));
    },
  });
}

export function useUpdateChannel(orgId: string, channelId: string) {
  return useRefreshOnSuccess(keys.channels(orgId), (api, input: Api.ChannelInput & { name?: string }) =>
    api.chat.update(orgId, channelId, input),
  );
}

/** The channel's photo (whoever may rename it): set from a cropped square, or removed (`null`). */
export function useSetChannelIcon(orgId: string, channelId: string) {
  return useApiChange(
    async (api, image: { imageBase64: string; contentType: string } | null) => {
      if (image) await api.chat.setIcon(orgId, channelId, image);
      else await api.chat.removeIcon(orgId, channelId);
    },
    (qc) => invalidate(qc, keys.channels(orgId), keys.channelCard(orgId, channelId)),
  );
}

/** Archives a channel (creator or admin): it leaves the list. */
export function useArchiveChannel(orgId: string) {
  return useRefreshOnSuccess(keys.channels(orgId), (api, channelId: string) => api.chat.archive(orgId, channelId));
}

/** The archived channels the viewer may bring back (`enabled`: only where they're offered). */
export const useArchivedChannels = (orgId: string, enabled = true) =>
  useApiQuery(keys.archivedChannels(orgId), (api) => api.chat.archived(orgId), { enabled, staleTime: 60_000 });

/** "Restaurar" an archived channel: back in everyone's list as it was. */
export function useUnarchiveChannel(orgId: string) {
  return useRefreshOnSuccess(keys.channels(orgId), (api, channelId: string) => api.chat.unarchive(orgId, channelId));
}

/** "Sair do canal": it leaves my list, or stays in it to join again when it is public. */
export function useLeaveChannel(orgId: string) {
  return useRefreshOnSuccess(keys.channels(orgId), (api, channelId: string) => api.chat.leave(orgId, channelId));
}

/** "Apagar canal" (owners and admins): `name` as the person typed it. */
export function useDeleteChannel(orgId: string) {
  return useRefreshOnSuccess(keys.channels(orgId), (api, { channelId, name }: { channelId: string; name: string }) =>
    api.chat.deleteChannel(orgId, channelId, name),
  );
}

// ── Direct messages ─────────────────────────────────────────────────────────

/**
 * Warms a DM route synchronously when its channel ID is already in the DM list cache, or fetches the DM list in the
 * background without blocking navigation.
 */
export function prefetchDmRoute(
  qc: QueryClient,
  api: ApiClient,
  orgId: string,
  kind: "agent" | "person",
  id: string,
): void {
  const seedAndPrefetch = (dm: Api.DirectMessage | undefined) => {
    if (!dm) return;
    const dmKey = ["org", orgId, "dm", kind, id] as const;
    if (!qc.getQueryData(dmKey)) {
      qc.setQueryData(dmKey, { channelId: dm.channelId, dm });
    }
    // The conversation its row stands for: a tab said to last, or the DM itself.
    const front = frontOf(dm).channelId;
    void qc.prefetchQuery(messagesQuery(api, orgId, front));
    void qc.prefetchQuery(channelMembersQuery(api, orgId, front));
  };

  const cached = qc.getQueryData<Api.DirectMessage[]>(keys.dms(orgId));
  if (cached) {
    seedAndPrefetch(cached.find((d) => d.with.type === kind && d.with.id === id));
    return;
  }
  void qc
    .ensureQueryData(dmsQuery(api, orgId))
    .then((list) => seedAndPrefetch(list.find((d) => d.with.type === kind && d.with.id === id)))
    .catch(() => {});
}

/** "Visto" in a DM between people: where the others stopped reading (live: `channel.read`). */
export function useDmReads(orgId: string, channelId: string, enabled: boolean) {
  return useApiQuery(keys.dmReads(orgId, channelId), (api) => api.dms.reads(orgId, channelId), {
    enabled,
    staleTime: 60_000,
  });
}

/** `channel.read`: someone in a DM read up to a moment ("Visto" moves). */
export function cacheDmRead(
  qc: QueryClient,
  orgId: string,
  event: { channelId: string; userId: string; lastReadAt: string },
) {
  qc.setQueryData<Api.DmRead[]>(keys.dmReads(orgId, event.channelId), (reads) =>
    withRead(reads, { userId: event.userId, lastReadAt: event.lastReadAt }),
  );
}

// ── Knowledge (phase 5) ─────────────────────────────────────────────────────

/** Reactions on one message, loaded when its actions are shown or used. */
export const useReactions = (orgId: string, messageId: string, enabled: boolean) =>
  useApiQuery(keys.reactions(orgId, messageId), (api) => api.chat.reactions(orgId, messageId), {
    enabled,
    staleTime: 30_000,
  });

export function useToggleReaction(orgId: string, messageId: string) {
  const api = useApi();
  const onAgentReaction = useAgentReaction();
  const qc = useQueryClient();
  const meId = useMe().data?.user.id;
  const mutationKey = ["reaction", orgId, messageId];
  const queryKey = keys.reactions(orgId, messageId);
  return useMutation({
    mutationKey,
    mutationFn: ({ reaction, on }: { reaction: string; on: boolean }) =>
      on ? api.chat.react(orgId, messageId, reaction) : api.chat.unreact(orgId, messageId, reaction),
    // The pill shows at once; a refused reaction goes back to what was there.
    onMutate: ({ reaction, on }) => {
      if (!meId) return undefined;
      void qc.cancelQueries({ queryKey });
      const before = knownReactions(qc, orgId, messageId);
      applyReactions(qc, orgId, messageId, setMyReaction(before, reaction, meId, on), onAgentReaction);
      return { before };
    },
    onError: (_error, _input, context) => {
      if (context) qc.setQueryData(queryKey, context.before);
    },
    // An earlier answer mustn't undo a later tap (👍 then 👎 is two calls): only the last one in flight is the truth.
    onSuccess: (reactions) => {
      if (qc.isMutating({ mutationKey }) <= 1) applyReactions(qc, orgId, messageId, reactions, onAgentReaction);
    },
  });
}

/** A message's reactions as this client knows them: the reactions cache, else the message in a cached list. */
function knownReactions(qc: QueryClient, orgId: string, messageId: string) {
  const cached = qc.getQueryData<Api.ReactionCount[]>(keys.reactions(orgId, messageId));
  if (cached) return cached;
  for (const kind of ["channel", "older-pages"]) {
    for (const query of qc.getQueryCache().findAll({ queryKey: ["org", orgId, kind] })) {
      if (kind === "channel" && !isMessageList(query)) continue;
      const data = query.state.data as Api.Message[] | OlderPages | undefined;
      const list = Array.isArray(data) ? data : data?.pages;
      if (!list) continue;
      const m = list[firstRow(list, messageId)];
      if (m) return m.reactions ?? [];
    }
  }
  return [];
}

/**
 * New reactions for a message (the reactor's response or `message.reactions`,
 * whichever comes first): the pills, and when a person just gave 👍/👎 the
 * agent who wrote it makes a face for everyone watching (`onAgentReaction`, the
 * web's `playAgentReaction`: only agent messages' avatars carry the message id
 * as their reaction key).
 */
export function applyReactions(
  qc: QueryClient,
  orgId: string,
  messageId: string,
  next: Api.ReactionCount[],
  onAgentReaction?: AgentReactionEffect,
) {
  if (onAgentReaction) {
    const before = knownReactions(qc, orgId, messageId);
    for (const [reaction, kind] of [
      ["+1", "up"],
      ["-1", "down"],
    ] as const) {
      const had = new Set(before.find((r) => r.reaction === reaction)?.userIds ?? []);
      if (next.find((r) => r.reaction === reaction)?.userIds.some((u) => !had.has(u))) onAgentReaction(messageId, kind);
    }
  }
  qc.setQueryData(keys.reactions(orgId, messageId), next);
}

/**
 * `message.pinned` / `message.unpinned` (and "Fixar" / "Desafixar" optimistically): the message's pin mark in every
 * cached list of that channel (timeline and threads).
 */
export function cachePinned(qc: QueryClient, orgId: string, channelId: string, messageId: string, pinned: boolean) {
  patchMessage(qc, orgId, channelId, messageId, (m) => (m.pinned === pinned ? m : { ...m, pinned }));
}

/**
 * `message.actions` (and undo/redo results): an agent message's receipts, in
 * every cached list of that channel (timeline and threads). Replaces the list.
 */
export function cacheMessageActions(
  qc: QueryClient,
  orgId: string,
  channelId: string,
  messageId: string,
  actions: Api.AgentAction[],
) {
  patchMessage(qc, orgId, channelId, messageId, (m) => ({ ...m, actions }));
  strategiesMoved(qc, orgId, actions);
}

/** A strategy swapped or undone: every card that says which one holds reads it again. */
function strategiesMoved(qc: QueryClient, orgId: string, actions: Api.AgentAction[]) {
  if (actions.some((a) => a.kind === "strategy.changed")) invalidate(qc, keys.strategies(orgId));
}

/**
 * `message.comment` (and "Resolver" / "Reabrir" optimistically, doug-0152): a comment's `meta.comment` in every cached
 * list of that channel (timeline and threads). Replaces it.
 */
export function cacheMessageComment(
  qc: QueryClient,
  orgId: string,
  channelId: string,
  messageId: string,
  comment: FileComment,
) {
  cacheMessageMeta(qc, orgId, channelId, messageId, () => ({ comment }));
}

/** "Resolver" / "Reabrir" a comment on a live file (doug-0152): the mark changes at once, the server's word wins. */
export function useSetFileComment(orgId: string, channelId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: ({ messageId, state }: { messageId: string; state: FileComment["state"] }) =>
      api.chat.setComment(orgId, messageId, state),
    onMutate: ({ messageId, state }) => cacheMessageComment(qc, orgId, channelId, messageId, { state }),
    onSuccess: (comment, { messageId }) => cacheMessageComment(qc, orgId, channelId, messageId, comment),
  }));
}

/** Resolve every cached anchor against its latest work view and any matching end in the same read. */
function workPatch(messages: readonly Api.Message[], work?: Api.WorkView): MessagePatch | undefined {
  const works = new Map<string, Api.WorkView>();
  if (work) works.set(work.anchorMessageId, work);
  for (const m of messages) if (m.longWork) works.set(m.id, m.longWork);
  const ends = workEndsOf(messages);
  if (!works.size && !ends.size) return;
  return (m) => {
    const view = works.get(m.id) ?? m.longWork;
    if (!view) return m;
    const longWork = resolveWork(view, ends);
    return longWork === m.longWork || JSON.stringify(m.longWork) === JSON.stringify(longWork) ? m : { ...m, longWork };
  };
}

export function cacheMessageWork(qc: QueryClient, orgId: string, channelId: string, work: Api.WorkView) {
  patchLists(qc, orgId, channelId, workPatch([], work), work.anchorMessageId);
}

export function cacheWorkEnd(qc: QueryClient, orgId: string, message: Api.Message) {
  if (!message.local && message.author.type === "agent" && message.meta?.workEnd)
    patchLists(qc, orgId, message.channelId, workPatch([message]));
}

const workRows = new WeakMap<readonly Api.Message[], Api.Message[]>();

/** Cached anchor messages with an active `longWork` in this channel (latest page, open threads, and older pages). */
function cachedActiveWorkAnchors(qc: QueryClient, orgId: string, channelId: string) {
  const byId = new Map<string, Api.Message>();
  const lists = qc.getQueryCache().findAll({
    queryKey: ["org", orgId, "channel", channelId],
    predicate: isMessageList,
  });
  const older = qc.getQueryData<OlderPages>(keys.olderPages(orgId, channelId))?.pages;
  const scan = (list: readonly Api.Message[] | undefined) => {
    if (!list?.length) return;
    let anchors = workRows.get(list);
    if (!anchors) {
      anchors = list.filter((m) => m?.longWork && !m.local);
      workRows.set(list, anchors);
    }
    for (const m of anchors) {
      if (!m.longWork || m.longWork.channelId !== channelId) continue;
      if (workIsOver(m.longWork)) byId.delete(m.id);
      else byId.set(m.id, m);
    }
  };
  scan(older);
  for (const q of lists) scan(q.state.data as Api.Message[] | undefined);
  return byId;
}

/** Whether any cached list for this channel (including `olderPages`) currently holds an active background work. */
export function hasCachedActiveWork(qc: QueryClient, orgId: string, channelId: string): boolean {
  return cachedActiveWorkAnchors(qc, orgId, channelId).size > 0;
}

// A thread id, a forward cursor in milliseconds, or NaN for the latest page.
const WORK_WINDOW = 20;
type WorkPage = string | number;

const workMessage = rowLookup<Api.Message>((m) => m.id, "first");
async function refreshWorkPage(
  api: ApiClient,
  qc: QueryClient,
  orgId: string,
  channelId: string,
  key: WorkPage,
  works: Api.WorkView[],
  current: () => boolean,
  anchors?: ReadonlyMap<string, Api.Message>,
): Promise<boolean> {
  const after = typeof key === "number" ? new Date(key - 10) : null;
  const options =
    typeof key === "string"
      ? { threadId: key, limit: THREAD_PAGE }
      : after && Number.isFinite(after.getTime())
        ? { after: after.toISOString(), limit: WORK_WINDOW }
        : { limit: MESSAGES_PAGE };
  let page: Api.Message[] = [];
  try {
    page = await api.chat.messages(orgId, channelId, options);
  } catch {
    // Older servers can still answer by run, independently for each anchor.
  }
  if (!current()) return false;
  let fallback: Set<Api.WorkView> | undefined;
  function lookup(w: Api.WorkView) {
    fallback ??= new Set();
    fallback.add(w);
  }
  let closed = false;
  // A live completion or a new run from "Continuar" can arrive during either read.
  function accepts(m: Api.Message, work: Api.WorkView) {
    return !m.longWork || (m.longWork.id === work.id && m.longWork.runId === work.runId && !workIsOver(m.longWork));
  }
  function apply(m: Api.Message, work: Api.WorkView, next: Api.WorkView) {
    if (!accepts(m, work)) return m;
    if (workIsOver(next)) closed = true;
    else if (next.runId === work.runId) lookup(next);
    return { ...m, longWork: next };
  }
  const missed = anchors && new Map<number, Api.WorkView[]>();
  const updates = works.length > 1 ? new Map<string, { work: Api.WorkView; next: Api.WorkView }>() : null;
  for (const work of works) {
    const id = work.anchorMessageId;
    const next = (updates ? workMessage(page, id) : page.find((m) => m.id === id))?.longWork;
    if (next?.id !== work.id || next.anchorMessageId !== id || next.channelId !== channelId) {
      // Intervening messages may have filled the page. Retry at the original cursor once.
      const at = Date.parse(anchors?.get(id)?.createdAt ?? "");
      if (missed && Number.isFinite(at) && at !== key) addToGroup(missed, at, work);
      else lookup(work);
    } else if (updates) updates.set(id, { work, next });
    else patchMessage(qc, orgId, channelId, id, (m) => apply(m, work, next));
  }
  if (updates?.size)
    patchLists(qc, orgId, channelId, (m) => {
      const entry = updates.get(m.id);
      return entry ? apply(m, entry.work, entry.next) : m;
    });
  if (!current()) return false;
  const retries = missed?.size
    ? Promise.all(Array.from(missed, ([at, group]) => refreshWorkPage(api, qc, orgId, channelId, at, group, current)))
    : null;
  if (fallback)
    await Promise.all(
      Array.from(fallback, async (latest) => {
        if (!latest.runId || !current()) return;
        try {
          const { run } = await api.agents.run(orgId, latest.runId);
          // The live typing indicator also disappears while a run waits for input.
          if (!current() || !workIsOver(run)) return;
          const { status } = run;
          patchMessage(qc, orgId, channelId, latest.anchorMessageId, (m) => {
            if (!accepts(m, latest)) return m;
            closed = true;
            return {
              ...m,
              longWork: {
                ...latest,
                status,
                state: null,
                nextUpdateAt: null,
                finishedAt: run.finishedAt ?? new Date().toISOString(),
                errorCode: status === "failed" ? (run.errorCode ?? latest.errorCode) : latest.errorCode,
                retrying: undefined,
              },
            };
          });
        } catch {
          // A failed lookup leaves this run alone.
        }
      }),
    );
  if (retries && (await retries).some(Boolean)) closed = true;
  return closed && current();
}

export function refreshWorkAnchor(
  api: ApiClient,
  qc: QueryClient,
  orgId: string,
  work: Api.WorkView,
  anchorCreatedAt?: string,
) {
  const page =
    work.homeThreadId ||
    Date.parse(
      anchorCreatedAt ?? cachedActiveWorkAnchors(qc, orgId, work.channelId).get(work.anchorMessageId)?.createdAt ?? "",
    );
  return refreshWorkPage(api, qc, orgId, work.channelId, page, [work], sameSession(qc));
}

/** Refresh missing runs from the active-runs snapshot, allowing two seconds for a concurrent start. */
export async function reconcileChannelWorks(
  api: ApiClient,
  qc: QueryClient,
  orgId: string,
  channelId: string,
  active: readonly Api.ActiveRun[],
  askedAt: number,
): Promise<boolean> {
  const anchors = cachedActiveWorkAnchors(qc, orgId, channelId);
  if (!anchors.size) return false;
  const activeIds = new Set(active.map((a) => a.runId));
  const pages = new Map<WorkPage, Api.WorkView[]>();
  for (const m of anchors.values()) {
    const w = m.longWork;
    if (!w?.runId || activeIds.has(w.runId) || Date.parse(w.startedAt) >= askedAt - 2000) continue;
    addToGroup(pages, w.homeThreadId || Date.parse(m.createdAt), w);
  }
  if (!pages.size) return false;
  const current = sameSession(qc);
  const reads: Promise<boolean>[] = [];
  const times: number[] = [];
  for (const [key, works] of pages) {
    if (pages.size > 1 && typeof key === "number" && Number.isFinite(key)) times.push(key);
    else reads.push(refreshWorkPage(api, qc, orgId, channelId, key, works, current));
  }
  // Forward pages start at the oldest cursor. Keep equal timestamps together.
  times.sort((a, b) => a - b);
  for (let i = 0; i < times.length; i += WORK_WINDOW) {
    const group = times.slice(i, i + WORK_WINDOW).flatMap((at) => pages.get(at) ?? []);
    reads.push(refreshWorkPage(api, qc, orgId, channelId, times[i] as number, group, current, anchors));
  }
  const anyClosed = reads.length === 1 ? await reads[0] : (await Promise.all(reads)).some(Boolean);
  const closed = !!anyClosed && current();
  if (closed) void qc.invalidateQueries({ queryKey: keys.messages(orgId, channelId) });
  return closed;
}

export function useStopWork(orgId: string, work: Api.WorkView, onError: () => void) {
  const api = useApi();
  const qc = useQueryClient();
  const { current, check, id } = mutationSession(qc);
  return useMutation({
    meta: { silent: true },
    mutationKey: ["stop-work", orgId, work.id, work.runId, id],
    mutationFn: async (runId: string) => {
      check();
      try {
        await api.agents.cancelRun(orgId, runId);
      } catch (error) {
        // A work that already ended needs the same refresh as a successful stop.
        if (!(error instanceof ApiError && error.status === 409)) throw error;
      }
    },
    onError: () => {
      if (current()) onError();
    },
    onSettled: () => {
      if (!current()) return;
      void refreshWorkAnchor(api, qc, orgId, work);
      void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", work.channelId] });
    },
  });
}

export function useShareIssueWork(
  orgId: string,
  issue: Api.Issue,
  meId: string | null,
  admin: boolean,
  notify: (key: "work.shared" | "work.shareFailed") => void,
) {
  const channels = useChannels(orgId);
  const api = useApi();
  const qc = useQueryClient();
  const { current, check, id } = mutationSession(qc);
  const share = useMutation({
    meta: { silent: true },
    mutationKey: ["share-work", orgId, issue.id, id],
    mutationFn: () => {
      check();
      return api.issues.share(orgId, issue.id);
    },
    onSuccess: () => {
      if (!current()) return;
      notify("work.shared");
      void qc.invalidateQueries({ queryKey: keys.issues(orgId) });
    },
    onError: () => {
      if (current()) notify("work.shareFailed");
    },
  });
  const work = issue.backgroundWork;
  const mayShare =
    !work ||
    admin ||
    (meId && (work.requestedByUserId === meId || (issue.createdBy.type === "person" && issue.createdBy.id === meId)));
  return mayShare && heldBack(issue, channels.data) ? share : null;
}

export function threadHasWorkUpdate(qc: QueryClient, orgId: string, work: Api.WorkView) {
  const key = keys.thread(orgId, work.channelId, work.threadId ?? work.anchorMessageId);
  return !!qc
    .getQueryData<Api.Message[]>(key)
    ?.some((m) => (m.meta?.workUpdate as { id?: unknown } | undefined)?.id === work.id);
}

/** One receipt changed: put it in its message's cached list (keeps the others). */
function cacheOneAction(qc: QueryClient, orgId: string, channelId: string, action: Api.AgentAction) {
  if (action.messageId !== null)
    patchMessage(qc, orgId, channelId, action.messageId, (m) => ({
      ...m,
      actions: (m.actions ?? []).map((a) => (a.id === action.id ? action : a)),
    }));
  strategiesMoved(qc, orgId, [action]);
}

/**
 * Desfazer / Refazer / Desfazer tudo on an agent's receipts. The cached
 * message updates from the answer (the `message.actions` event follows for
 * everyone). Errors are `ApiError` with `code` (`action.changed_since`…):
 * silent for the global handler, the screen says them (`actionErrorKey`).
 */
export function useAgentActions(orgId: string, channelId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const one = (result: Api.AgentAction) => cacheOneAction(qc, orgId, channelId, result);
  return {
    undo: useMutation({
      mutationFn: (actionId: string) => part(api, "actions").undo(orgId, actionId),
      onSuccess: one,
      meta: { silent: true },
    }),
    redo: useMutation({
      mutationFn: (actionId: string) => part(api, "actions").redo(orgId, actionId),
      onSuccess: one,
      meta: { silent: true },
    }),
    undoAll: useMutation({
      mutationFn: (messageId: string) => part(api, "actions").undoMessage(orgId, messageId),
      onSuccess: (result, messageId) => cacheMessageActions(qc, orgId, channelId, messageId, result.actions),
      meta: { silent: true },
    }),
  };
}

export function useCorrectMessage(orgId: string) {
  return useApiWrite((api, { messageId, body }: { messageId: string; body: string }) =>
    api.chat.correct(orgId, messageId, body),
  );
}

/** "Faça assim daqui pra frente": a correction kept for this conversation or one kind of work. */
export function useKeepCorrection(orgId: string) {
  // The rule shows among the workspace's memories right away.
  return useRefreshOnSuccess(
    keys.orgMemories(orgId),
    (api, { messageId, ...input }: { messageId: string } & Parameters<typeof api.chat.keepCorrection>[2]) =>
      api.chat.keepCorrection(orgId, messageId, input),
  );
}

// ── Invites, custom MCP ─────────────────────────────────────────────────────

/** `others`: also everyone else's personal ones (who manages connectors gets them, as read-only rows). */
export const useCustomServers = (orgId: string, enabled = true, { others = false } = {}) =>
  useApiQuery(
    others ? [...keys.customServers(orgId), "others"] : keys.customServers(orgId),
    (api) => api.customConnectors.list(orgId, { others }),
    { enabled },
  );

export function useCustomServerAction(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: keys.customServers(orgId) });
  return {
    connect: useMutation({
      mutationFn: (input: {
        serverUrl: string;
        apiKey?: string;
        label?: string;
        returnTo: string;
        connectionId?: string;
        headers?: Api.RequestHeader[];
        /** The person's own connection, which any member adds (ADR 0099 addendum). */
        personal?: boolean;
      }) => api.customConnectors.connect(orgId, input),
      // A new server is every agent's: their access trees change too.
      onSuccess: () => Promise.all([done(), qc.invalidateQueries({ queryKey: keys.access(orgId) })]),
      // The form says its own failures: a refused header shows on its row.
      meta: { silent: true },
    }),
    refresh: useMutation({ mutationFn: (id: string) => api.customConnectors.refresh(orgId, id), onSuccess: done }),
    save: useMutation({
      mutationFn: ({
        id,
        ...input
      }: {
        id: string;
        label: string;
        tools: { name: string; access: Api.ToolDecision; label: string }[];
      }) => api.customConnectors.saveTools(orgId, id, input),
      onSuccess: done,
    }),
    disconnect: useMutation({
      mutationFn: (id: string) => api.customConnectors.disconnect(orgId, id),
      onSuccess: done,
    }),
  };
}

// ── Memory and proposals (phase 5) ──────────────────────────────────────────

export const useMemory = (orgId: string, agentId: string) =>
  useApiQuery(keys.memory(orgId, agentId), (api) => api.memory.list(orgId, agentId));

/** What all the agents know (the viewer's share of it), for the map of the workspace's memory. */
export const useOrgMemories = (orgId: string) =>
  useApiQuery(keys.orgMemories(orgId), (api) => api.memory.listAll(orgId));

/** "O que sabe sobre você": the agent's memories that came from the viewer, each with the message. */
export const useMemoryAboutMe = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.memoryAboutMe(orgId, agentId), (api) => api.memory.list(orgId, agentId, { about: "me" }), {
    enabled,
  });

/** "O que fez por você": the agent's receipts, files and approvals that involve the viewer. */
export function useAgentForYou(orgId: string, agentId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.agentForYou(orgId, agentId),
    queryFn: () => part(api, "agentForYou").get(orgId, agentId),
    enabled: enabled && Boolean(api.agentForYou),
    staleTime: 15_000,
  });
}

export function useMemoryAction(orgId: string, agentId: string) {
  return useApiChange(
    (
      api,
      action:
        | { type: "edit"; id: string; text: string }
        | { type: "pin"; id: string; pinned: boolean }
        | { type: "archive"; id: string; archived: boolean }
        | { type: "confirm"; id: string }
        | { type: "team"; id: string }
        | { type: "addTeam"; text: string }
        | { type: "reach"; id: string; reach: "all" | "here" },
    ): Promise<unknown> => {
      if (action.type === "edit") return api.memory.edit(orgId, action.id, action.text);
      if (action.type === "pin") return api.memory.setPinned(orgId, action.id, action.pinned);
      if (action.type === "confirm") return api.memory.confirm(orgId, action.id);
      if (action.type === "team") return api.memory.makeTeam(orgId, action.id);
      if (action.type === "addTeam") return api.memory.addTeam(orgId, action.text);
      if (action.type === "reach") return api.memory.setReach(orgId, action.id, action.reach);
      return api.memory.setArchived(orgId, action.id, action.archived);
    },
    (qc) =>
      refreshAll(
        qc,
        keys.memory(orgId, agentId),
        keys.orgMemories(orgId),
        keys.teamMemories(orgId),
        keys.strategies(orgId),
      ),
  );
}

/** Memória do time (ADR 0167). */
export const useTeamMemories = (orgId: string) =>
  useApiQuery(keys.teamMemories(orgId), (api) => api.memory.listTeam(orgId));

/**
 * Each client's strategy as it stands now (docs/adr/doug-0173-strategy-in-force.md). Its cards draw from what their
 * message carries and only learn here that another took its place.
 */
export const useStrategies = (orgId: string) =>
  useApiQuery(keys.strategies(orgId), (api) => api.memory.strategies(orgId), { meta: { quiet: true } });

/** The newest 200, decided ones with their whole texts: only where those are shown (`useOpenProposals` elsewhere). */
export const useProposals = (orgId: string, options?: { enabled?: boolean }) =>
  useApiQuery(keys.proposals(orgId), (api) => api.proposals.list(orgId), options);

/** The proposals still waiting, what every screen but the full list shows. */
export const useOpenProposals = (orgId: string) =>
  useApiQuery(keys.openProposals(orgId), (api) => api.proposals.list(orgId, { status: "pending" }));

/**
 * A proposal card's rows, in the card's order, read by id: the list only holds the newest, and a card stays whole
 * however many came after it. (A server without `ids` sends the list: the card's rows are picked from it.)
 */
export function useCardProposals(orgId: string, ids: string[]) {
  const api = useApi();
  const query = useQuery({
    queryKey: keys.cardProposals(orgId, ids),
    queryFn: () => api.proposals.list(orgId, { ids }),
  });
  return useMemo(() => cardRows(query.data ?? [], ids), [query.data, ids]);
}

/** The proposals and the sidebar's count of them: after a decision here, or a `proposal.*` event from elsewhere. */
export function refreshProposals(qc: QueryClient, orgId: string) {
  invalidate(qc, keys.overview(orgId));
  return qc.invalidateQueries({ queryKey: keys.proposals(orgId) });
}

export function useDecideProposal(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: { id: string; decision: "accept" | "refuse"; text?: string }) =>
      input.decision === "accept"
        ? api.proposals.accept(orgId, input.id, input.text)
        : api.proposals.refuse(orgId, input.id),
    // The page explains a stale proposal (409) itself.
    meta: { silent: true },
    onSuccess: (row) => refreshAccepted(qc, orgId, [row]),
    onSettled: () => refreshProposals(qc, orgId),
  }));
}

/** "Pedir a um admin" on a settings row the viewer can't decide (ADR 0137): the card says whom it went to. */
export function useAskProposal(orgId: string) {
  return useRefreshOnSettled(keys.proposals(orgId), (api, id: string) => api.proposals.ask(orgId, id));
}

/**
 * A card's rows accepted or refused at once: one request per row, so each applies on its own and a stale one
 * never stops the rest, then one refresh. Resolves with the rows decided and the ones that failed and why.
 */
export function useDecideProposals(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: async (input: { ids: string[]; decision: "accept" | "refuse" }) => {
      const decided: Api.Proposal[] = [];
      const failed: { id: string; error: unknown }[] = [];
      for (const id of input.ids) {
        try {
          decided.push(
            await (input.decision === "accept" ? api.proposals.accept(orgId, id) : api.proposals.refuse(orgId, id)),
          );
        } catch (error) {
          failed.push({ id, error });
        }
      }
      return { decided, failed };
    },
    meta: { silent: true },
    onSuccess: ({ decided }) => refreshAccepted(qc, orgId, decided),
    onSettled: () => refreshProposals(qc, orgId),
  }));
}

/** People, files and today's uploads against the workspace's limits (ADR 0079): any member. */
export const useWorkspaceLimits = (orgId: string, enabled = true) =>
  useApiQuery(keys.limits(orgId), (api) => api.orgs.limits(orgId), { enabled });

export const useStorage = (orgId: string, enabled = true) =>
  useApiQuery(keys.storage(orgId), (api) => api.storage.get(orgId), { enabled });

export function useTestStorage(orgId: string) {
  return useApiWrite((api, input: Api.S3Input) => api.storage.test(orgId, input));
}

export function useSaveStorage(orgId: string) {
  return useApiChange(
    (api, input: Api.StorageSave) => api.storage.save(orgId, input),
    (qc, config) => {
      qc.setQueryData(keys.storage(orgId), config);
      qc.removeQueries({ queryKey: keys.storageMigration(orgId) });
      invalidate(qc, keys.limits(orgId));
    },
  );
}

/** Copy status; polls while the copy runs. */
export const useStorageMigration = (orgId: string, enabled: boolean) => {
  const api = useApi();
  const qc = useQueryClient();
  return useQuery({
    queryKey: keys.storageMigration(orgId),
    queryFn: async () => {
      const was = qc.getQueryData<Api.StorageMigration | null>(keys.storageMigration(orgId))?.status;
      const m = await api.storage.migration(orgId);
      // A copy that stops has moved files from one storage to the other: what each holds (`usage`, and what the
      // storage limit counts) is stale.
      if (was === "running" && m?.status !== "running") {
        void qc.invalidateQueries({ queryKey: keys.storage(orgId), exact: true });
        void qc.invalidateQueries({ queryKey: keys.limits(orgId) });
      }
      return m;
    },
    enabled,
    refetchInterval: (q) => (q.state.data?.status === "running" ? 1500 : false),
    refetchIntervalInBackground: true,
  });
};

export function useStartMigration(orgId: string) {
  return useApiChange(
    (api) => api.storage.migrate(orgId),
    (qc, m) => qc.setQueryData(keys.storageMigration(orgId), m),
  );
}

/**
 * "Entregas da semana": the files the agents (or people) made on each of the last seven days, in this device's time
 * zone, oldest first and today last. One count on the server: a busy week is counted whole.
 */
export function useArtifactsWeek(orgId: string, who: "agents" | "people", enabled = true) {
  const api = useApi();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return useQuery({
    queryKey: keys.artifactWeek(orgId, who, tz),
    queryFn: () => api.artifacts.week(orgId, who, tz),
    enabled,
    staleTime: 60_000,
  });
}

/**
 * The Drive's files for `filters`, a page of 100 at a time (`fetchNextPage` while `hasNextPage`): `artifacts` is what
 * loaded so far, `counts` how many each kind has for these filters (kinds left out), from the first page.
 */
export function useArtifacts(orgId: string, filters: Api.ArtifactFilters, enabled = true) {
  const api = useApi();
  const query = useInfiniteQuery({
    enabled,
    queryKey: keys.artifactList(orgId, filters),
    queryFn: ({ pageParam }) => api.artifacts.page(orgId, filters, pageParam || undefined),
    initialPageParam: "",
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    placeholderData: keepWithin(keys.org(orgId)),
  });
  const pages = query.data?.pages;
  // A file that moved to another page while the next one loaded comes once, where it came first.
  const artifacts = useMemo(
    () => [...new Map((pages ?? []).flatMap((p) => p.artifacts).map((a) => [a.id, a])).values()],
    [pages],
  );
  return { ...query, artifacts: query.data ? artifacts : undefined, counts: pages?.[0]?.counts ?? null };
}

/** One artifact at a version (latest when omitted). */
/** `GET …/artifacts-trash`: deleted files (30 days). */
export const useArtifactTrash = (orgId: string) =>
  useApiQuery([...keys.artifacts(orgId), "trash"] as const, (api) => api.artifacts.trash(orgId));

/**
 * Where a live file's conversation lives (ADR 0199): the one the file already carries, or, once `open`, the one the
 * server makes on first use. Null until then. `useTaskConversation` for a file.
 */
export function useFileConversation(
  orgId: string,
  artifact: Pick<Api.Artifact, "id" | "conversation">,
  open: boolean,
): Api.FileConversationRef | null {
  const api = useApi();
  const made = useQuery({
    queryKey: [...keys.artifact(orgId, artifact.id), "conversation"],
    queryFn: () => api.artifacts.conversation(orgId, artifact.id),
    enabled: open && !artifact.conversation,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const known: Api.FileConversation | null | undefined = artifact.conversation;
  return known ?? made.data ?? null;
}

export const useArtifact = (orgId: string, id: string | null, version?: number) => {
  const api = useApi();
  return useQuery({
    queryKey: keys.artifact(orgId, id ?? "", version),
    queryFn: () => api.artifacts.get(orgId, id ?? "", version),
    enabled: Boolean(id),
    // Old versions never change.
    staleTime: version ? Number.POSITIVE_INFINITY : 0,
  });
};

/** A vote: the answers come in over the socket (`poll.updated`). */
export const usePoll = (orgId: string, id: string | null) =>
  useApiQuery(keys.poll(orgId, id ?? ""), (api) => api.artifacts.poll(orgId, id ?? ""), { enabled: Boolean(id) });

export const useVote = (orgId: string, id: string) =>
  useApiChange(
    (api, options: number[]) => api.artifacts.vote(orgId, id, options),
    (qc, poll) => qc.setQueryData(keys.poll(orgId, id), poll),
  );

/** A choice card's answer (ADR 0124): it comes in over the socket too (`choices.updated`). */
export const useChoices = (orgId: string, id: string | null) =>
  useApiQuery(keys.choices(orgId, id ?? ""), (api) => api.artifacts.choices(orgId, id ?? ""), { enabled: Boolean(id) });

export const useAnswerChoices = (orgId: string, id: string) =>
  useFormChange(
    (api, { picks, others }: ChoiceAnswer) => api.artifacts.answerChoices(orgId, id, picks, newClientId(), others),
    (qc, out) => qc.setQueryData(keys.choices(orgId, id), out.choices),
  );

export const useKeepBlock = (orgId: string, id: string) =>
  useRefreshOnSuccess(keys.artifacts(orgId), (api) => api.artifacts.keep(orgId, id));

export const useBlockReply = (orgId: string, id: string) =>
  useApiWrite((api, { text, clientId, opening }: { text: string; clientId: string; opening?: OpeningPick }) =>
    api.artifacts.reply(orgId, id, text, clientId, opening),
  );

/**
 * A card's button that runs on the server (`act`, docs/adr/doug-0020-doug-sector-cards.md): pressed once; the button
 * shows it done when `block.state` comes back with `_acted`.
 */
export const useBlockAct = (orgId: string, id: string) =>
  useApiChange(
    (api, act: string) => api.artifacts.blockAct(orgId, id, act),
    (qc) => invalidate(qc, [...keys.org(orgId), "proactivity"], dougCentralKeys.overview),
  );

/**
 * Where a content block's next step is kept: its own key, so a block's state read again (each change, each socket
 * event) never asks the server to decide the next step again. The block's `rev` is part of it: an approval or a step
 * done by someone else moves the rev, and the plan is read again for it.
 */
const blockPipelineKey = (orgId: string, id: string, version: number, rev = 0) =>
  ["org", orgId, "block-pipeline", id, version, rev] as const;

/**
 * Keeps the plan an approval or a step answered with under the block's new rev, so the block moving to that rev finds
 * it without asking again, and marks the plans kept for its other revs stale.
 */
function keepBlockPipelinePlan(
  qc: QueryClient,
  orgId: string,
  id: string,
  block: Api.BlockState,
  plan: Api.BlockPipelinePlan,
) {
  qc.setQueryData<Api.BlockPipelinePlan>(blockPipelineKey(orgId, id, block.version, block.rev), plan);
  void qc.invalidateQueries({
    queryKey: ["org", orgId, "block-pipeline", id, block.version],
    predicate: (q) => q.queryKey[5] !== block.rev,
  });
}

/** A content block's next step as the server decides it: the stage, the suggestion and the choices. */
export function useBlockPipelinePlan(orgId: string, id: string, version: number, enabled = true, rev = 0) {
  return useApiQuery(
    blockPipelineKey(orgId, id, version, rev),
    (api) => api.artifacts.blockPipelinePlan(orgId, id, { version }),
    { enabled: enabled && !!orgId && !!id, staleTime: 30_000 },
  );
}

/** A person approves a content block's work: everyone sees it approved, and the next step comes with it. */
export function useBlockPipelineApprove(orgId: string, id: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: Api.BlockPipelineApproveInput) => api.artifacts.blockPipelineApprove(orgId, id, input),
    onSuccess: (res) => {
      qc.setQueryData<Api.BlockState>(keys.blockState(orgId, id, res.block.version), (old) =>
        newerBlockState(old, res.block),
      );
      keepBlockPipelinePlan(qc, orgId, id, res.block, res.plan);
    },
    onError: (_err, vars) => {
      void qc.invalidateQueries({ queryKey: keys.blockState(orgId, id, vars.version) });
    },
  }));
}

/** Does the next step a person confirmed; the board and the tasks it touched are read again. */
export function useBlockPipelineExecute(orgId: string, id: string) {
  return useApiChange(
    (api, input: Api.BlockPipelineExecuteInput) => api.artifacts.blockPipelineExecute(orgId, id, input),
    (qc, res) => {
      qc.setQueryData<Api.BlockState>(keys.blockState(orgId, id, res.block.version), (old) =>
        newerBlockState(old, res.block),
      );
      keepBlockPipelinePlan(qc, orgId, id, res.block, res.plan);
      invalidate(qc, keys.portal(orgId), keys.issues(orgId));
    },
  );
}

/** One queue per block version. Switching away flushes the old queue to its own destination. */
function useBlockSession(orgId: string, id: string, version: number) {
  const api = useApi();
  const qc = useQueryClient();
  const key = useMemo(() => keys.blockState(orgId, id, version), [orgId, id, version]);
  const query = useQuery({ queryKey: key, queryFn: () => api.artifacts.blockState(orgId, id, version) });
  const keep = useCallback(
    (next: Api.BlockState) => qc.setQueryData<Api.BlockState>(key, (old) => newerBlockState(old, next)),
    [qc, key],
  );
  const edits = useMemo(
    () =>
      blockEdits(async (values) => {
        try {
          keep(await api.artifacts.setBlockState(orgId, id, version, values));
        } catch {
          invalidate(qc, key);
        }
      }),
    [api, qc, key, keep, orgId, id, version],
  );
  useEffect(() => edits.flush, [edits]);
  const pending = useSyncExternalStore(edits.subscribe, edits.snapshot, edits.snapshot);
  const set = useCallback(
    (values: Record<string, unknown>) => {
      const current = qc.getQueryData<Api.BlockState>(key);
      if (current) edits.edit(values, current.state);
    },
    [edits, qc, key],
  );
  const draw = useCallback(
    (name: string, options: string[]) =>
      api.artifacts.drawBlock(orgId, id, version, name, options).then(keep, () => {}),
    [api, keep, orgId, id, version],
  );
  return { block: query.data, loaded: query.isSuccess || query.isError, pending, set, draw };
}

/** Embedded pages only share edits after a person interacts. Don't echo their pending keys back to them. */
export function useSharedBlock(orgId: string, id: string, version: number) {
  const { block, loaded, pending, set, draw } = useBlockSession(orgId, id, version);
  const changing = useMemo(() => new Set(Object.keys(pending)), [pending]);
  const forPage = useMemo(() => (block ? stateForPage(block, changing) : null), [block, changing]);
  const fromPage = useCallback(
    (local: Record<string, unknown>, used: boolean) => {
      if (used) set(local);
    },
    [set],
  );
  return { block, loaded, forPage, changing, fromPage, draw };
}

/** Declarative blocks render pending inputs immediately. Keep the same snapshot between edits and socket updates. */
export function useBlockValues(orgId: string, id: string, version: number) {
  const { block, loaded, pending, set, draw } = useBlockSession(orgId, id, version);
  const base = block?.state;
  const state = useMemo(() => ({ ...base, ...pending }), [base, pending]);
  return { state, changes: block?.changes ?? {}, rev: block?.rev ?? 0, loaded, set, draw };
}

/**
 * Exports a block's continuous carousel (`panorama`) as numbered slides in its conversation; the block's state comes
 * back with their ids, so every app offers them at once. Errors are the caller's to say.
 */
export function useExportPanorama(orgId: string, id: string, version: number) {
  return useFormChange(
    (api, name: string) => api.artifacts.exportPanorama(orgId, id, version, name),
    (qc, res) => {
      qc.setQueryData<Api.BlockState>(keys.blockState(orgId, id, version), (old) => newerBlockState(old, res.block));
      invalidate(qc, keys.artifacts(orgId));
    },
  );
}

export const useArtifactVersions = (orgId: string, id: string | null) =>
  useApiQuery(keys.artifactVersions(orgId, id ?? ""), (api) => api.artifacts.versions(orgId, id ?? ""), {
    enabled: Boolean(id),
  });

/** A file's approved versions (docs/adr/doug-0195-delivery-kit.md); empty from an API without them. */
export const useDeliveryApprovals = (orgId: string, id: string | null) => {
  const api = useApi();
  return useQuery({
    queryKey: keys.deliveryApprovals(orgId, id ?? ""),
    queryFn: () => api.artifacts.approvals?.(orgId, id ?? "") ?? Promise.resolve([]),
    enabled: Boolean(id) && Boolean(api.artifacts.approvals),
  });
};

/** Approve a version, or take its approval back; the file's approvals and its conversation's kit read again. */
export function useApproveDelivery(orgId: string, id: string) {
  return useApiChange(
    async (api, input: { version: number; approved: boolean }) => {
      if (!api.artifacts.approve) throw new Error("approvals unavailable");
      return api.artifacts.approve(orgId, id, input.version, input.approved);
    },
    (qc, approvals) => {
      qc.setQueryData(keys.deliveryApprovals(orgId, id), approvals);
      void qc.invalidateQueries({ queryKey: ["org", orgId, "artifacts", "approved-deliveries"] });
    },
  );
}

/** A conversation's approved versions, for "Baixar aprovados"; null while there is no channel or no API for it. */
export const useApprovedDeliveries = (orgId: string, channelId: string | null) => {
  const api = useApi();
  return useQuery({
    queryKey: keys.approvedDeliveries(orgId, channelId ?? ""),
    queryFn: () =>
      api.artifacts.approvedDeliveries?.(orgId, channelId ?? "") ?? Promise.resolve({ conversation: null, items: [] }),
    enabled: Boolean(channelId) && Boolean(api.artifacts.approvedDeliveries),
  });
};

export function useSaveArtifact(orgId: string, id: string) {
  // The viewer explains a stale version (409) itself.
  return useRefreshOnSettled(
    keys.artifacts(orgId),
    (api, input: { content: Api.ArtifactContent; note?: string | null; baseVersion: number }) =>
      api.artifacts.update(orgId, id, input),
    { silent: true },
  );
}

/** The Drive's folders and how many files the viewer sees in each (docs/adr/doug-0036-drive-folders.md). */
export function useDriveFolders(orgId: string) {
  return useApiQuery(keys.driveFolders(orgId), (api) => api.artifacts.folders(orgId));
}

/**
 * Makes, renames, moves and removes folders, files files and keeps drafts; every one reads the Drive again. Errors
 * are the caller's to say.
 */
export function useDriveOrganize(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const settled = () => qc.invalidateQueries({ queryKey: keys.artifacts(orgId) });
  const opts = { meta: { silent: true }, onSettled: settled };
  return {
    createFolder: useMutation({
      mutationFn: (input: { name: string; parentId?: string | null }) => api.artifacts.createFolder(orgId, input),
      ...opts,
    }),
    updateFolder: useMutation({
      mutationFn: (input: { id: string; name?: string; parentId?: string | null }) =>
        api.artifacts.updateFolder(orgId, input.id, { name: input.name, parentId: input.parentId }),
      ...opts,
    }),
    removeFolder: useMutation({ mutationFn: (id: string) => api.artifacts.removeFolder(orgId, id), ...opts }),
    file: useMutation({
      mutationFn: (input: { ids: string[]; folderId: string | null }) =>
        api.artifacts.file(orgId, input.ids, input.folderId),
      ...opts,
    }),
    keepDraft: useMutation({ mutationFn: (id: string) => api.artifacts.keepDraft(orgId, id), ...opts }),
  };
}

/** "Compartilhar" (ADR 0157): who sees a file on top of its conversation. The dialog says a failure itself. */
export function useSetArtifactSharing(orgId: string) {
  return useRefreshOnSettled(
    keys.artifacts(orgId),
    (api, input: { id: string; sharing: Parameters<typeof api.artifacts.setSharing>[2] }) =>
      api.artifacts.setSharing(orgId, input.id, input.sharing),
    { silent: true },
  );
}

/** Uploads a file to the Drive, or a new version of `artifactId`. Errors are shown by the caller. */
export function useUploadFile(orgId: string) {
  return useRefreshOnSettled(
    keys.artifacts(orgId),
    (
      api,
      input: {
        file: File;
        title?: string;
        channelId?: string | null;
        artifactId?: string;
        note?: string;
      },
    ): Promise<Api.ArtifactDetail> =>
      input.artifactId
        ? api.artifacts.uploadVersion(orgId, input.artifactId, input.file, { note: input.note })
        : api.artifacts.upload(orgId, input.file, { title: input.title, channelId: input.channelId }),
    { silent: true },
  );
}

/** The bytes of a file version as an object URL (previews); never refetched (versions don't change). */
export const useArtifactBlob = (orgId: string, id: string, version: number, enabled: boolean) =>
  useApiQuery(keys.artifactBlob(orgId, id, version), (api) => api.artifacts.fileBlob(orgId, id, version), {
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
    retry: false,
    meta: { quiet: true },
  });

// ── Threads (ADR 0029) ──────────────────────────────────────────────────────

/** The Threads page: one page per cursor, most recent activity first. */
export function useThreadList(orgId: string, filters: Api.ThreadFilters, enabled = true) {
  const api = useApi();
  return useInfiniteQuery({
    enabled,
    queryKey: keys.threadList(orgId, filters),
    queryFn: ({ pageParam }) => api.threads.list(orgId, { ...filters, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: "",
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    placeholderData: keepWithin(keys.org(orgId)),
    staleTime: 15_000,
  });
}

/** A channel's threads (its "Threads (N)", closed lines and context marks). One page of 100. */
export const channelThreadsQuery = (api: ApiClient, orgId: string, channelId: string, tab: "all" | "archived") =>
  queryOptions({
    queryKey: keys.channelThreads(orgId, channelId, tab),
    queryFn: () => api.threads.inChannel(orgId, channelId, { tab, limit: 100 }),
    staleTime: 30_000,
  });

export function useChannelThreads(orgId: string, channelId: string, tab: "all" | "archived", enabled = true) {
  const api = useApi();
  return useQuery({ ...channelThreadsQuery(api, orgId, channelId, tab), enabled });
}

export function olderUnreadTopicsQuery(
  api: ApiClient,
  orgId: string,
  channelId: string,
  userId: string | null,
  first?: Api.ThreadPage,
) {
  const cursor = first?.nextCursor ?? null;
  const filtered = Boolean(first?.readThrough);
  return queryOptions({
    queryKey: [...keys.channelThreads(orgId, channelId, "all"), "unread", userId, cursor, filtered],
    queryFn: async ({ signal }): Promise<Api.ThreadPage> => {
      const seen = new Set<string>();
      const threads: Api.ThreadInfo[] = [];
      let next = cursor;
      while (next) {
        if (signal.aborted || seen.has(next)) throw new Error("Incomplete thread list");
        seen.add(next);
        const page = await api.threads.inChannel(orgId, channelId, {
          tab: "all",
          limit: 100,
          cursor: next,
          unreadOnly: filtered || undefined,
        });
        threads.push(...page.threads.filter((thread) => thread.channelId === channelId && unreadReplies(thread) > 0));
        next = page.nextCursor;
      }
      return { threads, nextCursor: null };
    },
    staleTime: 30_000,
  });
}

export function channelTopics(channelId: string, first: Api.ThreadPage, older?: Api.ThreadPage) {
  const byId = new Map<string, Api.ThreadInfo>();
  for (const thread of [...first.threads, ...(older?.threads ?? [])]) {
    if (thread.channelId === channelId && !byId.has(thread.id)) byId.set(thread.id, thread);
  }
  const threads = Array.from(byId.values());
  const complete = !first.nextCursor || older?.nextCursor === null;
  return {
    threads,
    unread: complete ? threads.filter((thread) => unreadReplies(thread) > 0) : [],
    readThrough: complete ? first.readThrough : undefined,
  };
}

export function useChannelTopics(orgId: string, channelId: string, enabled = true) {
  const api = useApi();
  const userId = useMe().data?.user.id ?? null;
  const active = enabled && Boolean(userId);
  const first = useChannelThreads(orgId, channelId, "all", active);
  const cursor = first.data?.nextCursor ?? null;
  const older = useQuery({
    ...olderUnreadTopicsQuery(api, orgId, channelId, userId, first.data),
    enabled: active && Boolean(cursor),
  });
  const isError = first.isError || (Boolean(cursor) && older.isError);
  const data = useMemo(
    () =>
      active && !first.isError && first.data
        ? channelTopics(channelId, first.data, older.isError ? undefined : older.data)
        : undefined,
    [active, first.isError, channelId, first.data, older.isError, older.data],
  );
  return {
    data,
    isError,
    isFetching: first.isFetching || older.isFetching,
    isSuccess: first.isSuccess && (!cursor || older.isSuccess),
    refetch: () => Promise.all([first.refetch(), cursor && older.refetch()]),
  };
}

/** A top-level message some channel's cache already holds (its first page or the older ones). */
function cachedTopLevel(qc: QueryClient, orgId: string, id: string, channelId?: string): Api.Message | undefined {
  for (const { queryKey: k, state } of channelPages(qc)) {
    if (k[0] !== "org" || k[1] !== orgId || (channelId !== undefined && k[3] !== channelId)) continue;
    const data = state.data as Api.Message[] | OlderPages | undefined;
    const list = Array.isArray(data) ? data : data?.pages;
    if (!list) continue;
    for (let i = firstRow(list, id); i < list.length; i++) {
      const m = list[i];
      if (m?.id === id && !m.threadId && !m.local) return m;
    }
  }
  return undefined;
}

/**
 * A thread as the caches already know it, shown while its own read is on its way: its row in a channel's thread
 * list or, not a thread yet, its root message as the server makes one from it. None for a range's root (its context
 * comes from the server) or a conversation not in the lists.
 */
export function cachedThreadInfo(qc: QueryClient, orgId: string, threadId: string): Api.ThreadInfo | undefined {
  for (const [, page] of qc.getQueriesData<Api.ThreadPage>({ queryKey: ["org", orgId, "threads", "channel"] })) {
    const found = page?.threads.find((x) => x.id === threadId);
    if (found) return found;
  }
  const root = cachedTopLevel(qc, orgId, threadId);
  if (!root || threadStartOf(root.meta)) return undefined;
  const channel = qc.getQueryData<Api.Channel[]>(keys.channels(orgId))?.find((c) => c.id === root.channelId);
  const dm = channel ? undefined : dmOfChannel(qc.getQueryData<Api.DirectMessage[]>(keys.dms(orgId)), root.channelId);
  if (!channel && !dm) return undefined;
  const author = { type: root.author.type, id: root.author.id ?? null } as Api.ThreadInfo["rootAuthor"];
  return {
    id: root.id,
    channelId: root.channelId,
    channelName: channel?.name ?? "",
    channelKind: channel ? "channel" : "dm",
    title: null,
    rootText: listedText(root.body, root.meta).replace(/\s+/g, " ").trim(),
    rootAuthor: author,
    state: "open",
    createdBy: null,
    closedBy: null,
    closedAt: null,
    archivedBy: null,
    archivedAt: null,
    context: null,
    replyCount: 0,
    lastActivityAt: root.createdAt,
    lastMessage: null,
    participants: [author],
    working: false,
    needsYou: false,
    openedByReplyAt: null,
    suggestedResolved: false,
    canManage: false,
    unread: 0,
    mission: null,
    createdAt: root.createdAt,
  };
}

export function useThreadInfo(orgId: string, threadId: string | null | undefined) {
  const api = useApi();
  const qc = useQueryClient();
  return useQuery({
    queryKey: keys.threadInfo(orgId, threadId ?? ""),
    queryFn: () => api.threads.get(orgId, threadId ?? ""),
    enabled: Boolean(threadId),
    staleTime: 15_000,
    // Every opening reads it, as its replies: the open thread clears its unread in this cache before this query
    // mounts, which would pass for a fresh read, and its count and people kept what they were when it last read.
    refetchOnMount: "always",
    placeholderData: () => (threadId ? cachedThreadInfo(qc, orgId, threadId) : undefined),
  });
}

export function useThreadMessages(orgId: string, channelId: string | undefined, rootId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useQuery({
    ...threadMessagesQuery(api, orgId, channelId ?? "", rootId),
    placeholderData: () => {
      const root = channelId ? cachedTopLevel(qc, orgId, rootId, channelId) : undefined;
      return root ? [root] : undefined;
    },
    enabled: Boolean(channelId),
  });
}

export { loadThreadRange };

export function useThreadRange(orgId: string, thread: Api.ThreadInfo | undefined, enabled = true) {
  const api = useApi();
  const ctx = thread?.context;
  return useQuery({
    queryKey: [...keys.threadRange(orgId, thread?.id ?? ""), ctx],
    queryFn: () => (thread ? loadThreadRange(api, orgId, thread) : Promise.resolve([])),
    enabled: Boolean(enabled && thread?.context),
    staleTime: 30_000,
  });
}

/** After a change: lists, the thread, and both conversations (markers, moved messages). */
function refreshThread(qc: QueryClient, orgId: string, thread: Api.ThreadInfo, gone = false) {
  if (gone) qc.removeQueries({ queryKey: keys.threadInfo(orgId, thread.id) });
  else qc.setQueryData(keys.threadInfo(orgId, thread.id), thread);
  void qc.invalidateQueries(threadViews(orgId));
  for (const channelId of new Set([thread.channelId, thread.context?.channelId].filter(Boolean) as string[])) {
    void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", channelId] });
  }
}

/**
 * Every change to one thread: rename or adjust (`update`), the actions
 * (move, return, close, reopen, archive, unarchive) and undoing a new one
 * (`delete`). Errors are the caller's to say (translated by code).
 */
export function useThreadMutation(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: async (
      change:
        | { type: "update"; thread: Api.ThreadInfo; patch: Api.ThreadPatch }
        | { type: "action"; thread: Api.ThreadInfo; action: Api.ThreadAction }
        | { type: "delete"; thread: Api.ThreadInfo },
    ): Promise<Api.ThreadInfo | null> => {
      if (change.type === "update") return api.threads.update(orgId, change.thread.id, change.patch);
      if (change.type === "action") return api.threads.act(orgId, change.thread.id, change.action);
      await api.threads.remove(orgId, change.thread.id);
      return null;
    },
    // The view a change came back with (its `canManage` is ours); a deleted thread leaves the cache.
    onSuccess: (thread, change) => refreshThread(qc, orgId, thread ?? change.thread, change.type === "delete"),
  }));
}

// ── Notifications ────────────────────────────────────────────────────────────

type QC = ReturnType<typeof useQueryClient>;

/** One filter's list (pages of 50), with the counts of every filter on the first page. */
export function useNotifications(orgId: string, filter: Api.NotificationFilter) {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: keys.notificationList(orgId, filter),
    queryFn: ({ pageParam }) =>
      api.notifications.list(orgId, { filter, limit: 50, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: "",
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    placeholderData: keepWithin(keys.org(orgId)),
    staleTime: 30_000,
  });
}

/** The badge on the bell: unread (and how many wait on me). Live via `notification.counts`. */
export const useNotificationCount = (orgId: string) =>
  useApiQuery(keys.notificationCount(orgId), (api) => api.notifications.count(orgId), {
    staleTime: 60_000,
    refetchOnMount: unlessBooting,
    meta: { quiet: true },
  });

/**
 * "Esperando você" (ADR 0172): what waits on me in this workspace, oldest first. Live through the inbox's own events
 * (`applyNotificationEvent`).
 */
export const useWaitingOnMe = (orgId: string) =>
  useApiQuery(keys.waiting(orgId), (api) => api.notifications.waiting(orgId), {
    staleTime: 60_000,
    meta: { quiet: true },
  });

/**
 * A routine's alert settled from "Esperando você" (doug-0165): `done` resolves it for everyone it reached, `tomorrow`
 * brings it back at 9 the next morning. The list follows through the inbox's events, and is read again besides.
 */
export function useSettleAlert(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: ({ id, how }: { id: string; how: "done" | "tomorrow" | "undo" }) =>
      how === "tomorrow"
        ? api.notifications.snooze(orgId, id, snoozeTimes().tomorrow.toISOString())
        : api.notifications.done(orgId, id, how === "done"),
    onSettled: () => invalidate(qc, keys.waiting(orgId), keys.notificationCount(orgId)),
  }));
}

/** What reaches my devices as a notification in this workspace (ADR 0071 §8). */
export const useNoticePrefs = (orgId: string) =>
  useApiQuery(keys.noticePrefs(orgId), (api) => api.notifications.prefs(orgId));

/** One category on or off: the switch moves at once, and goes back if the server refuses. */
export function useSetNoticePref(orgId: string) {
  return usePreference(
    keys.noticePrefs(orgId),
    (api, { category, on }: { category: Api.NoticeCategory; on: boolean }) =>
      api.notifications.setPref(orgId, category, on),
    (prefs: Api.NoticePrefs | undefined, { category, on }) =>
      prefs && { ...prefs, categories: prefs.categories.map((c) => (c.id === category ? { ...c, on } : c)) },
  );
}

/** "Pedir a um admin" (`admin_ask`): sent to whoever may do it. */
export function useAskAdmins(orgId: string) {
  return useApiWrite((api, ask: Api.AdminAsk) => api.notifications.askAdmins(orgId, ask));
}

/** Where I put the tools at the top of my sidebar in this workspace (only the ones I moved). */
export const useSidebarItems = (orgId: string) =>
  useApiQuery(keys.sidebarItems(orgId), (api) => api.orgs.sidebarItems(orgId), { staleTime: 60_000 });

/**
 * Moves one tool, or with `null` puts every tool back on its default: the sidebar changes at once and goes back if the
 * server refuses. The server keeps my other choices as it has them, so one made on another device stays, and answers
 * with every choice it keeps. The requests go one at a time, so the last answer is what stays (`onMutate` still runs
 * at once for one that waits its turn). A tool put where the workspace's mode has it by default (`personal`, ADR
 * 0158) is no choice: it is dropped, and follows the mode from then on.
 */
export function useSetSidebarItem(orgId: string, personal = false) {
  return usePreference(
    keys.sidebarItems(orgId),
    (api, move: { item: Api.SidebarItem; place: Api.SidebarPlace } | null) =>
      move
        ? api.orgs.setSidebarItem(
            orgId,
            move.item,
            move.place === sidebarDefaults(personal)[move.item] ? null : move.place,
          )
        : api.orgs.setSidebarItems(orgId, {}),
    (items: Api.SidebarItems | undefined, move) =>
      move ? withSidebarPlace(items, move.item, move.place, personal) : {},
  );
}

/**
 * A sidebar order's cache, per mode: the server answers an order never saved with the default of the workspace's mode
 * (ADR 0159), so a workspace that changes mode reads it again at once.
 */
const sidebarOrderKey = (orgId: string, personal: boolean) =>
  [...keys.sidebarOrder(orgId), personal ? "personal" : "team"] as const;
const sidebarToolOrderKey = (orgId: string, personal: boolean) =>
  [...keys.sidebarToolOrder(orgId), personal ? "personal" : "team"] as const;

/**
 * My section order and whether I saved it (`saved`: true, false for the default, null while unknown: an older server, or
 * before the answer). An app places the default for the workspace's state (a team with no clients' rooms shows its
 * Time first); an order I saved stays mine.
 */
export function useSidebarOrderState(
  orgId: string,
  personal = false,
): { order: Api.SidebarSection[]; saved: boolean | null } {
  const api = useApi();
  const data = useQuery({
    queryKey: sidebarOrderKey(orgId, personal),
    queryFn: async (): Promise<SidebarOrderState> =>
      api.orgs.sidebarOrderState
        ? api.orgs.sidebarOrderState(orgId)
        : { order: await api.orgs.sidebarOrder(orgId), saved: null },
    staleTime: 60_000,
  }).data;
  return data ?? { order: [...sidebarSections(personal)], saved: null };
}
type SidebarOrderState = { order: Api.SidebarSection[]; saved: boolean | null };

/** Saves my section order (`null`: the default): the sidebar changes at once and goes back if the server refuses. */
export function useSetSidebarOrder(orgId: string, personal = false) {
  return usePreference(
    sidebarOrderKey(orgId, personal),
    (api, order: Api.SidebarSection[] | null) => api.orgs.setSidebarOrder(orgId, order),
    (_before, order): SidebarOrderState => ({ order: order ?? [...sidebarSections(personal)], saved: order !== null }),
    (order, input) => ({ order, saved: input !== null }),
  );
}

/** Apply whole-view edits synchronously so a second edit sees the first before the next render. */
function useViewChange<View, Change>(
  key: readonly ["org", string, string],
  fallback: View,
  write: (api: ApiClient, view: View) => Promise<View>,
  edit: (now: View, change: Change) => View,
) {
  const qc = useQueryClient();
  const save = usePreference(key, write);
  const scope = useRef(key[1]);
  useEffect(() => {
    scope.current = key[1];
  }, [key[1]]);
  const apply = (change: Change) => {
    const current = qc.getQueryData<View>(key) ?? fallback;
    const next = edit(current, change);
    if (next === current) return;
    void qc.cancelQueries({ queryKey: key });
    qc.setQueryData(key, next);
    save.mutate(next);
  };
  return (change: Change) => {
    const read = queryEntry(qc, key);
    // A whole-view write based on defaults would erase the other device's choices.
    if (read && read.state.data === undefined && read.state.fetchStatus !== "idle" && read.promise) {
      const current = sameSession(qc);
      void read.promise.then(
        () => {
          if (current() && scope.current === key[1] && queryEntry(qc, key) === read && read.state.data !== undefined)
            apply(change);
        },
        () => {},
      ); // A canceled or failed read supplies no safe base for this edit.
    } else apply(change);
  };
}

/**
 * Changes my sidebar view: the sidebar changes at once and the whole view goes to the server, one request at a time,
 * so the last change is what stays. Each change starts from the latest view on screen, so two quick ones never undo
 * each other; a refusal brings back what the server keeps.
 */
export function useSetSidebarView(orgId: string) {
  return useViewChange(
    keys.sidebarView(orgId),
    SIDEBAR_VIEW_DEFAULT,
    (api, view) => api.orgs.setSidebarView(orgId, view),
    (now, change: (view: Api.SidebarView) => Api.SidebarView) => change(now),
  );
}

/** How I look at Tarefas in this workspace (the default until it loads, or when it can't). */
export const useIssuesView = (orgId: string) => {
  const api = useApi();
  return useQuery({
    queryKey: keys.issuesView(orgId),
    // Whole even from a server of before a part of it.
    queryFn: async () => withIssuesView(await api.orgs.issuesView(orgId), {}),
    staleTime: 60_000,
  });
};

/**
 * Changes how I look at Tarefas (`null`: back to the default): the screen changes at once and the whole view goes to
 * the server, one request at a time, so the last change is what stays. Each change starts from the screen's latest
 * view, so two quick ones never undo each other; a refusal brings back what the server keeps.
 */
export function useSetIssuesView(orgId: string) {
  return useViewChange(
    keys.issuesView(orgId),
    ISSUES_VIEW_DEFAULT,
    (api, view) => api.orgs.setIssuesView(orgId, view),
    (now, change: IssuesViewChange | null) => withIssuesView(change ? now : ISSUES_VIEW_DEFAULT, change ?? {}),
  );
}

/**
 * The sidebar's tools in my order in this workspace (the default of its mode until it loads); a tool the app gained
 * since the order was saved goes at its end, as the server's `sidebarToolOrderOf` does.
 */
export const useSidebarToolOrder = (orgId: string, personal = false): Api.SidebarItem[] => {
  const api = useApi();
  const saved = useQuery({
    queryKey: sidebarToolOrderKey(orgId, personal),
    queryFn: () => api.orgs.sidebarToolOrder(orgId),
    staleTime: 60_000,
  }).data;
  return knownToolOrder(saved ?? [], personal);
};

/** Saves my order of the tools (`null`: the default): the sidebar changes at once and goes back if the server refuses. */
export function useSetSidebarToolOrder(orgId: string, personal = false) {
  return usePreference(
    sidebarToolOrderKey(orgId, personal),
    (api, order: Api.SidebarItem[] | null) => api.orgs.setSidebarToolOrder(orgId, order),
    (_before, order) => order ?? [...sidebarItemOrder(personal)],
  );
}

const listCaches = (qc: QC, orgId: string) =>
  qc.getQueriesData<NotificationPages>({ queryKey: [...keys.notifications(orgId), "list"] });

function inbox(qc: QC, orgId: string, id?: string, keepDone = false) {
  const lists = listCaches(qc, orgId);
  const known = new Map<string, Api.AppNotification>();
  outer: for (const [k, data] of lists) {
    // The done tab may already have fetched the completed copy while active tabs still show the old one.
    if (!data || (keepDone && k[4] === "done")) continue;
    for (const page of data.pages)
      for (const item of page.items) {
        if (id !== undefined && item.id !== id) continue;
        if (!known.has(item.id)) known.set(item.id, item);
        if (id !== undefined) break outer;
      }
  }
  const key = keys.notificationCount(orgId);
  const badge = qc.getQueryData<Api.NotificationCount>(key);
  return { lists, known, key, badge, keepDone };
}

type NoticeEdits = Map<string, Api.AppNotification | undefined>;

function updateInbox(
  qc: QC,
  { lists, known, key, badge, keepDone }: ReturnType<typeof inbox>,
  edits: NoticeEdits,
  now: number,
  readAll = false,
  extraUnread = 0,
) {
  const batch = notificationBatch(known, edits, now);
  batch.delta.unread += extraUnread;
  notifyManager.batch(() => {
    for (const [k, data] of lists) {
      if (!data) continue;
      const filter = k[4] as Api.NotificationFilter;
      const changes = keepDone && filter === "done" ? { ...batch, after: new Map() } : batch;
      const next = updateNotificationPages(data, filter, changes, readAll);
      if (data !== next) qc.setQueryData(k, next);
    }
    if (!badge) return;
    const unread = readAll ? 0 : Math.max(0, badge.unread + batch.delta.unread);
    const waiting = Math.max(0, badge.waiting + batch.delta.waiting);
    if (badge.unread !== unread || badge.waiting !== waiting) qc.setQueryData(key, { unread, waiting });
  });
}

/** A fresh notification in every loaded list and the badge. */
export function cacheNotification(qc: QC, orgId: string, item: Api.AppNotification) {
  updateInbox(qc, inbox(qc, orgId, item.id), new Map([[item.id, item]]), Date.now());
}

/** A removed event only says the row left the inbox. An explicit drop also removes it from Concluídas. */
export function dropNotification(qc: QC, orgId: string, id: string, keepDone = false) {
  dropNotifications(qc, orgId, [id], keepDone);
}

function dropNotifications(qc: QC, orgId: string, ids: readonly string[], keepDone: boolean) {
  const state = inbox(qc, orgId, ids.length === 1 ? ids[0] : undefined, keepDone);
  const edits: NoticeEdits = new Map();
  for (const id of ids) {
    const item = state.known.get(id);
    if (item && !(keepDone && item.doneAt)) edits.set(id, undefined);
  }
  if (edits.size) updateInbox(qc, state, edits, Date.now());
}

/** One committed change may remove many rows. Refresh each dependent list once, even for unloaded IDs. */
export function applyNotificationRemovals(qc: QC, orgId: string, ids: readonly string[]) {
  if (!ids.length) return;
  void qc.invalidateQueries({ queryKey: keys.waiting(orgId) }, { cancelRefetch: false });
  dropNotifications(qc, orgId, ids, true);
  void qc.invalidateQueries({ queryKey: keys.notificationList(orgId, "done") }, { cancelRefetch: false });
}

/** `notification.upserted` / `removed` / `counts` (user scope). */
export function applyNotificationEvent(qc: QC, orgId: string, event: Api.NotificationEvent) {
  if (event.type === "notification.removed") return applyNotificationRemovals(qc, orgId, [event.id]);
  if (event.type === "notification.upserted") {
    if (event.notification.kind === "join_request") invalidate(qc, keys.joinRequests(orgId));
    if (event.notification.waiting)
      void qc.invalidateQueries({ queryKey: keys.waiting(orgId) }, { cancelRefetch: false });
    // A WhatsApp message only rings (docs/adr/doug-0001-whatsapp-numbers.md): the server never lists nor counts it.
    if (!onlyRings(event.notification.kind)) cacheNotification(qc, orgId, event.notification);
  } else {
    const count = { unread: event.unread, waiting: event.waiting };
    qc.setQueryData<Api.NotificationCount>(keys.notificationCount(orgId), count);
    for (const [key, data] of listCaches(qc, orgId))
      if (data) {
        const updated = withServerCounts(data, count.unread, count.waiting);
        if (updated !== data) qc.setQueryData(key, updated);
      }
  }
}

export const isNotificationEvent = (e: { type: string }): e is Api.NotificationEvent =>
  e.type === "notification.upserted" || e.type === "notification.removed" || e.type === "notification.counts";

export type NotificationAction =
  | { type: "read"; item: Api.AppNotification; read: boolean }
  | { type: "done"; item: Api.AppNotification; done: boolean }
  /** `until: null` undoes a snooze ("Desfazer"). */
  | { type: "snooze"; item: Api.AppNotification; until: string | null }
  | { type: "readAll"; filter: Api.NotificationFilter }
  /** Undo of "Marcar tudo como lido": the ids it changed. */
  | { type: "unreadMany"; ids: string[] }
  /** "Concluir todas" in a filter: what waits on me stays. */
  | { type: "doneAll"; filter: Api.NotificationFilter }
  /** Undo of "Concluir todas": the ids it changed, back in the inbox. */
  | { type: "undoneMany"; ids: string[] };

/** The changed items as the server sent them, and the ids "Marcar tudo como lido" touched. */
export interface NotificationActionResult {
  gone?: string[];
  items: Api.AppNotification[];
  ids: string[];
}

/** The active filter can be only partly loaded. Other tabs also hold rows affected by a bulk action. */
function optimistic(known: Map<string, Api.AppNotification>, action: NotificationAction, time: number) {
  const edits = new Map<string, Api.AppNotification>();
  const now = new Date(time).toISOString();
  if ("item" in action) {
    const item = known.get(action.item.id) ?? action.item;
    edits.set(
      item.id,
      action.type === "read"
        ? { ...item, readAt: action.read ? (item.readAt ?? now) : null }
        : action.type === "done"
          ? { ...item, doneAt: action.done ? (item.doneAt ?? now) : null }
          : { ...item, snoozedUntil: action.until },
    );
  } else if ("ids" in action) {
    for (const id of action.ids) {
      const row = known.get(id);
      if (row && !edits.has(id))
        edits.set(id, action.type === "unreadMany" ? { ...row, readAt: null } : { ...row, doneAt: null });
    }
  } else if (action.filter !== "done") {
    for (const row of known.values()) {
      if (!matchesFilter(row, action.filter, time)) continue;
      if (action.type === "readAll") {
        if (!row.readAt) edits.set(row.id, { ...row, readAt: now });
      } else if (!row.waiting) edits.set(row.id, { ...row, doneAt: now });
    }
  }
  return edits;
}

/** A reply may race a live update, a different action, or a switch to another account. */
async function changeInbox(qc: QC, orgId: string, action: NotificationAction) {
  const cache = qc.getQueryCache();
  const sameAccount = sameSession(qc);
  const queries = cache.findAll({ queryKey: keys.notifications(orgId) });
  const current = () => sameAccount() && (!queries.length || queries.some((q) => cache.get(q.queryHash) === q));
  await qc.cancelQueries({ queryKey: keys.notifications(orgId) });
  if (!current()) throw new CancelledError({ silent: true });
  const id = "item" in action ? action.item.id : undefined;
  const before = inbox(qc, orgId, id);
  const time = Date.now();
  const edits = optimistic(before.known, action, time);
  const readAll = action.type === "readAll" && (action.filter === "all" || action.filter === "unread");
  const unread =
    before.badge?.unread ?? before.lists.find(([, d]) => d?.pages.length)?.[1]?.pages[0]?.counts.unread ?? 0;
  updateInbox(qc, before, edits, time, readAll);
  return (result?: NotificationActionResult) => {
    if (!current() || (result && "filter" in action)) return;
    const state = inbox(qc, orgId, id);
    const changes: NoticeEdits = new Map();
    for (const item of result?.items ?? []) changes.set(item.id, item);
    for (const gone of result?.gone ?? []) changes.set(gone, undefined);
    for (const [key, draft] of edits) {
      const row = state.known.get(key);
      // A newer change to the same notification wins. Hidden rows (snoozed or off the loaded tabs)
      // still contributed their optimistic count, even when no list now contains them.
      if (
        row
          ? row.updatedAt !== draft.updatedAt ||
            row.doneAt !== draft.doneAt ||
            row.readAt !== draft.readAt ||
            row.snoozedUntil !== draft.snoozedUntil
          : before.lists.some(
              ([k, data]) => data?.pages.length && matchesFilter(draft, k[4] as Api.NotificationFilter, time),
            )
      ) {
        changes.delete(key);
        continue;
      }
      if (!row) state.known.set(key, draft);
      if (!changes.has(key)) changes.set(key, before.known.get(key));
    }
    updateInbox(qc, state, changes, Date.now(), false, readAll ? Math.max(0, unread - edits.size) : 0);
  };
}

const notificationActionKey = (orgId: string) => ["notificationAction", orgId] as const;

const isBulk = (action: NotificationAction | undefined) =>
  action?.type === "readAll" ||
  action?.type === "unreadMany" ||
  action?.type === "doneAll" ||
  action?.type === "undoneMany";

/**
 * "Concluir todas" or its undo under way, from any screen or row: the inbox's own actions wait for it (each row runs
 * its own mutation on the phone).
 */
export function useNotificationBulkPending(orgId: string) {
  const pending = useIsMutating({
    mutationKey: notificationActionKey(orgId),
    predicate: (mutation) => isBulk(mutation.state.variables as NotificationAction | undefined),
  });
  return pending > 0;
}

/**
 * Read, Feito, Lembrar depois, Marcar tudo como lido (and their undo): the
 * lists and the badge change at once; a refusal puts them back.
 */
export function useNotificationAction(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationKey: notificationActionKey(orgId),
    mutationFn: async (action: NotificationAction): Promise<NotificationActionResult> => {
      switch (action.type) {
        case "read":
          return { items: [await api.notifications.read(orgId, action.item.id, action.read)], ids: [action.item.id] };
        case "done":
          return { items: [await api.notifications.done(orgId, action.item.id, action.done)], ids: [action.item.id] };
        case "snooze":
          return {
            items: [await api.notifications.snooze(orgId, action.item.id, action.until)],
            ids: [action.item.id],
          };
        case "readAll":
          return { items: [], ids: (await api.notifications.readAll(orgId, action.filter)).ids };
        case "doneAll":
          return { items: [], ids: (await api.notifications.doneAll(orgId, action.filter)).ids };
        case "unreadMany":
        case "undoneMany": {
          const ids = [...new Set(action.ids)];
          const settled = await Promise.allSettled(
            ids.map((id) =>
              action.type === "unreadMany"
                ? api.notifications.read(orgId, id, false)
                : api.notifications.done(orgId, id, false),
            ),
          );
          const items: Api.AppNotification[] = [],
            gone: string[] = [];
          let failure: unknown;
          for (const [i, id] of ids.entries()) {
            const response = settled[i];
            if (!response) continue;
            if (response.status === "fulfilled") items.push(response.value);
            else if (isGone(response.reason)) gone.push(id);
            else failure ??= response.reason;
          }
          if (!items.length && failure) throw failure;
          return { items, ids: items.map((n) => n.id), ...(gone.length ? { gone } : {}) };
        }
      }
    },
    onMutate: (action) => changeInbox(qc, orgId, action),
    onError: (_error, _action, finish) => finish?.(),
    onSuccess: (result, _action, finish) => finish?.(result),
    onSettled: (_r, _e, action) => {
      invalidate(qc, keys.notificationCount(orgId));
      // A bulk action touches items beyond the loaded pages (and "Concluídas").
      if (isBulk(action)) void qc.invalidateQueries({ queryKey: [...keys.notifications(orgId), "list"] });
    },
  }));
}

/**
 * "Responder" in the inbox, through the endpoints that already exist: a
 * message (channel, thread or DM), an issue comment, or an answer to an agent's
 * question.
 */
export function useNotificationReply(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: async ({ target, text, choice }: { target: ReplyTarget; text: string; choice?: boolean }) => {
      switch (target.kind) {
        case "message": {
          const message = await api.chat.post(orgId, target.channelId, {
            body: text,
            clientId: newClientId(),
            ...(target.threadId ? { threadId: target.threadId } : {}),
          });
          cacheMessage(qc, orgId, message);
          return { kind: "message" as const, message };
        }
        case "issue":
          await api.issues.comment(orgId, target.issueId, text);
          invalidate(qc, keys.issueActivity(orgId, target.issueId), keys.issues(orgId));
          return { kind: "issue" as const };
        case "question":
          return {
            kind: "question" as const,
            question: await api.questions.answer(orgId, target.questionId, choice ? { choice: text } : { text }),
          };
        case "routine_alert": {
          const result = await api.notifications.reply(orgId, target.notificationId, text);
          cacheNotification(qc, orgId, result.notification);
          invalidate(qc, keys.waiting(orgId));
          return { kind: "routine_alert" as const, ...result };
        }
      }
    },
  }));
}

// ── Phone app: read state, pins, following, working now, reminders ─────────────

/**
 * A read that didn't reach the server (the network dropped, the server restarting) goes again: nothing else would
 * send it until the conversation's next message, and its mark would stay meanwhile. A refusal is final.
 */
const retryRead = (count: number, error: unknown) => !(error instanceof ApiError && error.status < 500) && count < 3;

/** Replies heard in each conversation's threads since this app started, per query client (`useThreadActivity`). */
const threadActivityOf = perClient(() => ({ counts: new Map<string, number>(), heard: new Set<() => void>() }));

/**
 * Changes each time a thread of this conversation gets a reply that counts as unread for me (the server tells only
 * a thread's followers and the people it mentions). Such a reply counts in the conversation's own mark too, and is
 * no new message of its timeline: the screen showing the conversation reads it again on this.
 */
export function useThreadActivity(orgId: string, channelId: string): number {
  const store = threadActivityOf(useQueryClient());
  const subscribe = useCallback(
    (heard: () => void) => {
      store.heard.add(heard);
      return () => void store.heard.delete(heard);
    },
    [store],
  );
  const read = () => store.counts.get(hashKey([orgId, channelId])) ?? 0;
  return useSyncExternalStore(subscribe, read, read);
}

const recentlyMarkedRead = perClient(() => new Map<string, number>());

/** Marks a channel or DM read now; the channel and DM lists show it with no unread at once. */
export function useMarkChannelRead(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    retry: retryRead,
    mutationFn: (channelId: string) => api.dms.markRead(orgId, channelId),
    onMutate: (channelId) => {
      const channels = qc.getQueryData<Api.Channel[]>(keys.channels(orgId));
      const dms = qc.getQueryData<Api.DirectMessage[]>(keys.dms(orgId));
      const ch = channelById(channels, channelId);
      const dm = dms && dmOfChannel(dms, channelId);
      const hadUnread = Boolean(
        (ch && ((ch.unreadCount ?? 0) > 0 || (ch.mentionCount ?? 0) > 0)) || (dm && unreadOf(dm) > 0),
      );
      recentlyMarkedRead(qc).set(hashKey([orgId, channelId]), Date.now());
      clearUnread(qc, orgId, channelId);
      return { hadUnread, isChannel: Boolean(ch), isDm: Boolean(dm) };
    },
    onSettled: (_data, error, _channelId, context) => {
      if (!error && !context?.hadUnread) return;
      const both = Boolean(error) || (!context?.isChannel && !context?.isDm);
      if (both || context?.isChannel) void qc.invalidateQueries({ queryKey: keys.channels(orgId) });
      if (both || context?.isDm) void qc.invalidateQueries({ queryKey: keys.dms(orgId) });
      const unreadThreads = qc.getQueryData<unknown[]>(keys.unreadThreads(orgId));
      if (error || (Array.isArray(unreadThreads) && unreadThreads.length > 0)) {
        invalidate(qc, keys.unreadThreads(orgId));
      }
    },
  }));
}

/**
 * The right hand waves under its greeting on the person's first visit to its DM (ADR 0137 §6): decided once, as the
 * DM opens, and kept for the visit. That visit marks the DM read, even with nothing in it yet, so the next one, on
 * any device, has no wave.
 */
export function useRightHandWave(orgId: string, agentId: string): boolean {
  const dms = useDms(orgId);
  const markRead = useMarkChannelRead(orgId).mutate;
  const first = firstVisitOf(dms.data, agentId);
  const [wave, setWave] = useState(first);
  const channelId = dms.data?.find((d) => d.with.type === "agent" && d.with.id === agentId)?.channelId;
  useEffect(() => {
    if (first === undefined) return;
    setWave((w) => w ?? first);
    if (first && channelId) markRead(channelId);
  }, [first, channelId, markRead]);
  return wave === true;
}

/**
 * A DM just opened, from `dms.open`'s answer, in the cached DM list: its header and the search find it without the
 * list being read again. A list not loaded yet loads whole by itself.
 */
export function addDm(qc: QueryClient, orgId: string, dm: Api.DirectMessage) {
  const key = keys.dms(orgId);
  const add = () =>
    qc.setQueryData<Api.DirectMessage[]>(key, (list) =>
      list && !list.some((d) => d.channelId === dm.channelId) ? [...list, dm] : list,
    );
  add();
  // A read of the list already on its way (the sidebar's, started with the page) may have left before this DM
  // existed, and its answer would replace the list: once it lands, the DM goes in again, with no read of its own.
  void qc.refetchQueries({ queryKey: key, exact: true, fetchStatus: "fetching" }, { cancelRefetch: false }).then(add);
}

/** A conversation shows nothing unread in the cached lists (read here or on another device). */
function clearUnread(qc: QueryClient, orgId: string, channelId: string) {
  const channels = qc.getQueryData<Api.Channel[]>(keys.channels(orgId));
  if (channels?.some((c) => c.id === channelId && ((c.unreadCount ?? 0) > 0 || (c.mentionCount ?? 0) > 0))) {
    qc.setQueryData<Api.Channel[]>(keys.channels(orgId), (list) =>
      list?.map((c) => (c.id === channelId ? { ...c, unreadCount: 0, mentionCount: 0 } : c)),
    );
  }
  const dms = qc.getQueryData<Api.DirectMessage[]>(keys.dms(orgId));
  if (dms && withTabRead(dms, channelId) !== dms)
    qc.setQueryData<Api.DirectMessage[]>(keys.dms(orgId), (list) => list && withTabRead(list, channelId));
}

/** Mutes or unmutes a channel for me: it never looks unread while muted (a mention of me still counts). */
export function useMuteChannel(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: ({ channelId, muted }: { channelId: string; muted: boolean }) =>
      part(api, "reads").mute(orgId, channelId, muted),
    onMutate: ({ channelId, muted }) => setMuted(qc, orgId, channelId, muted),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.channels(orgId) }),
  }));
}

function setMuted(qc: QueryClient, orgId: string, channelId: string, muted: boolean) {
  qc.setQueryData<Api.Channel[]>(keys.channels(orgId), (list) =>
    list?.map((c) => (c.id === channelId ? { ...c, muted } : c)),
  );
}

/** Marks a thread's replies read now (the thread open at its end); its unread and the Threads mark follow. */
export function useMarkThreadRead(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    retry: retryRead,
    // A client without reads (a test's fake) has nothing to mark.
    mutationFn: async (threadId: string) => api.reads?.markThreadRead(orgId, threadId),
    onMutate: (threadId) => clearThreadUnread(qc, orgId, threadId),
    onSettled: () => refreshThreadUnread(qc, orgId),
  }));
}

export function markChannelTopicsReadOptions(api: ApiClient, qc: QueryClient, orgId: string, channelId: string) {
  return mutationOptions({
    meta: { silent: true },
    retry: false,
    mutationFn: async ({ ids, through, userId }: { ids: string[]; through: string; userId: string }) => {
      const mark = api.reads?.markChannelThreadsRead;
      if (!mark) throw new Error("Channel thread reads unavailable");
      for (let start = 0; start < ids.length; start += 100) {
        if (qc.getQueryData<Api.Me | null>(keys.me)?.user.id !== userId) throw new Error("Account changed");
        await mark(orgId, channelId, { ids: ids.slice(start, start + 100), through });
      }
    },
    onSettled: (_data, _error, { ids }) => refreshThreadUnread(qc, orgId, ids),
  });
}

export function useMarkChannelTopicsRead(orgId: string, channelId: string) {
  return useMutation(markChannelTopicsReadOptions(useApi(), useQueryClient(), orgId, channelId));
}

function clearThreadUnread(qc: QueryClient, orgId: string, threadId: string) {
  qc.setQueryData<Api.ThreadInfo>(keys.threadInfo(orgId, threadId), (t) => (t ? { ...t, unread: 0 } : t));
}

/**
 * The thread lists, the Threads mark, the channels and DMs (a thread's replies count there too) and the tasks read
 * again.
 */
function refreshThreadUnread(qc: QueryClient, orgId: string, ids?: string[]) {
  void qc.invalidateQueries(threadViews(orgId, new Set(ids), "read"));
  invalidate(qc, keys.channels(orgId), keys.dms(orgId), keys.unreadTasks(orgId), keys.unreadFiles(orgId));
}

/**
 * The Threads entry's marks: how many threads I follow have a reply I haven't read, and how many wait on me; read again
 * with the thread lists (`keys.threads`).
 */
export function useUnreadThreads(orgId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.unreadThreads(orgId),
    queryFn: () => part(api, "reads").unreadThreads(orgId),
    enabled: enabled && Boolean(api.reads),
    staleTime: 30_000,
    refetchOnMount: unlessBooting,
  });
}

// Older servers can lack either list. Both refresh with their parent resource, notices and reads.
function useUnreadRows<T>(
  queryKey: readonly string[],
  orgId: string,
  select: (api: ApiClient) => ((orgId: string) => Promise<T[]>) | undefined,
) {
  const api = useApi();
  const read = select(api);
  return useQuery({
    queryKey,
    queryFn: () => read?.call(api.reads, orgId) ?? Promise.resolve([]),
    enabled: !!read,
    staleTime: 30_000,
  });
}

export const useUnreadTasks = (orgId: string) =>
  useUnreadRows(keys.unreadTasks(orgId), orgId, (api) => api.reads?.unreadTasks);
export const useUnreadFiles = (orgId: string) =>
  useUnreadRows(keys.unreadFiles(orgId), orgId, (api) => api.reads?.unreadFiles);

export function useTaskUnread(orgId: string, issueId: string) {
  return taskMarks(useUnreadTasks(orgId).data, issueId);
}

const fileRow = rowLookup<Api.UnreadFile>((row) => row.artifactId, "first");
export function useFileUnread(orgId: string, artifactId: string) {
  const found = fileRow(useUnreadFiles(orgId).data, artifactId);
  return { unread: found?.unread ?? 0, mentions: found?.mentions ?? 0 };
}

/**
 * The Tarefas entry's marks, as a channel's: how many tasks have a reply I haven't read in their conversation (it goes
 * bold) and every mention of me there not read yet (its red number).
 */
export function useTasksUnread(orgId: string) {
  return taskMarks(useUnreadTasks(orgId).data);
}

/**
 * How long `channel.activity` waits for more before a list reads again: a burst of messages (an agent's steps) is one
 * read per client, however many members hear it.
 */
export const UNREAD_REFRESH_MS = 2000;
/** And up to this much more, at random: every member hears the same message, and their reads must not land at once. */
export const UNREAD_SPREAD_MS = 3000;
const pendingReads = perClient(() => new Map<string, InvalidateQueryFilters>());
const recentChannelActivity = perClient(() => new Set<string>());

/** Marks an inactive channel cache stale at most once per short burst so WS bursts skip redundant cache scans. */
function markStaleOncePerBurst(qc: QueryClient, orgId: string, channelId: string) {
  const seen = recentChannelActivity(qc);
  const key = hashKey([orgId, channelId]);
  if (seen.has(key)) return;
  seen.add(key);
  setTimeout(() => seen.delete(key), 500);
  void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", channelId], refetchType: "none" });
}

/** The first event sets the deadline. Remove the entry before dispatch so a synchronous event starts a new burst. */
function oncePerBurst<T>(pending: Map<string, T>, key: string, value: T, read: (value: T) => void) {
  const scheduled = pending.has(key);
  pending.set(key, value);
  if (scheduled) return;
  setTimeout(
    () => {
      const next = pending.get(key);
      pending.delete(key);
      if (next !== undefined) read(next);
    },
    UNREAD_REFRESH_MS + Math.random() * UNREAD_SPREAD_MS,
  );
}

function readOncePerBurst(qc: QueryClient, filters: InvalidateQueryFilters & { queryKey: readonly unknown[] }) {
  oncePerBurst(pendingReads(qc), hashKey(filters.queryKey), filters, (next) => void qc.invalidateQueries(next));
}

// Each scope includes the ones before it. A later event can widen a scheduled read, never narrow it.
const boardScopes = ["unread", "counts", "details", "all"] as const;
const pendingBoards = perClient(() => new Map<string, number>());
const taskDetail = (q: Query) => q.queryKey[3] === "one" || q.queryKey[3] === "activity";

function readBoardOnce(qc: QueryClient, orgId: string, scope: (typeof boardScopes)[number]) {
  const pending = pendingBoards(qc);
  const widest = Math.max(pending.get(orgId) ?? 0, boardScopes.indexOf(scope));
  oncePerBurst(pending, orgId, widest, (index) => {
    const read = boardScopes[index];
    if (read === "unread") return void qc.invalidateQueries({ queryKey: keys.unreadTasks(orgId) });
    void qc.invalidateQueries({
      queryKey: keys.issues(orgId),
      predicate: (q) => read === "all" || (q.queryKey[3] !== "list" && (read === "details" || !taskDetail(q))),
    });
  });
}

/**
 * What else a board reads beside its tasks (their unread marks, the projects' counts, the agenda): read again, while the
 * lists themselves only go stale, to be read when shown next. One change doesn't read every task of the workspace.
 * `now`: a change of mine also reads its own task and its history at once (the page or dialog that asked for it).
 */
export function refreshBoardReads(qc: QueryClient, orgId: string, now = false) {
  // The lists go stale at once and are not read: what an answer or an event wrote is what they show.
  void qc.invalidateQueries({ ...issueListsOf(orgId), refetchType: "none" });
  if (now) void qc.invalidateQueries({ queryKey: keys.issues(orgId), predicate: taskDetail });
  readBoardOnce(qc, orgId, now ? "counts" : "details");
}

/**
 * A task changed, a reply in its conversation too (ADR 0145): it goes into the board's lists at once, as the event
 * carries it; what else a board reads reads again, once per burst. A notice about a live file's conversation (ADR 0199)
 * refreshes the file's unread marks and its page's conversation.
 */
export function applyIssueEvent(
  qc: QueryClient,
  orgId: string,
  event: { type: string; issue?: unknown; issueId?: unknown },
) {
  // A task's news may be mine: my days (docs/adr/doug-0222-agenda.md), where they are on screen.
  if (event.type.startsWith("issue.")) readOncePerBurst(qc, { queryKey: keys.agenda(orgId) });
  if (event.type === "issue.created" || event.type === "issue.updated") {
    // The whole task comes with the event; a server that names none still has the board read.
    if (isIssue(event.issue)) {
      writeIssues(qc, orgId, [event.issue]);
    } else readBoardOnce(qc, orgId, "all");
    refreshBoardReads(qc, orgId);
  } else if (event.type === "issue.deleted" && typeof event.issueId === "string") {
    dropIssueFromLists(qc, orgId, event.issueId);
    refreshBoardReads(qc, orgId);
  } else if (event.type === "issue.audience" || event.type === "issue.queue")
    // Who sees it changed, or it moved in someone's queue (ADR doug-0022): the board reads, its lists included.
    readBoardOnce(qc, orgId, "all");
  else if (event.type === "notification.upserted" && taskNoticeOf(event))
    // A task's conversation has no members to hear `channel.activity`: a notice about the task is my news of it.
    readBoardOnce(qc, orgId, "unread");
  // So has a live file's (ADR 0199): a notice about the file refreshes its unread marks and its conversation's line.
  else if (event.type === "notification.upserted") {
    const fileId = fileNoticeOf(event);
    if (!fileId) return;
    readOncePerBurst(qc, { queryKey: keys.unreadFiles(orgId) });
    readOncePerBurst(qc, { queryKey: keys.artifact(orgId, fileId), exact: true });
  }
}

const taskNoticeOf = (event: { type: string }) =>
  Boolean((event as { notification?: { source?: { issueId?: unknown } } }).notification?.source?.issueId);

const fileNoticeOf = (event: { type: string }) => {
  const id = (event as { notification?: { source?: { artifactId?: unknown } } }).notification?.source?.artifactId;
  return typeof id === "string" ? id : null;
};

/**
 * My own topic's unread marks, on the web and the phone: a message in a conversation I'm in has its list read again
 * (the DMs or the channels; a thread's reply, which the server sends only to its followers, the threads too), once
 * per burst; a read or a mute from any of my devices shows at once.
 */
export function applyUnreadEvent(qc: QueryClient, orgId: string, event: { type: string }) {
  const e = event as Api.UnreadEvent;
  if (e.type === "channel.activity") {
    // Said where no screen of this app listens (a list loaded ahead, on hover or at start, counts as fresh): that
    // conversation reads again when it is shown.
    if (!liveSession(qc, orgId, e.channelId)) markStaleOncePerBurst(qc, orgId, e.channelId);
    if (e.dm) {
      readOncePerBurst(qc, { queryKey: keys.dms(orgId) });
      // Said in a tab: its name is its first message, and the latest one is where another window opens.
      if (!qc.getQueryData<Api.DirectMessage[]>(keys.dms(orgId))?.some((d) => d.channelId === e.channelId))
        readOncePerBurst(qc, { queryKey: keys.dmTabs(orgId) });
    } else readOncePerBurst(qc, { queryKey: keys.channels(orgId) });
    if (e.threadId) {
      const store = threadActivityOf(qc);
      const key = hashKey([orgId, e.channelId]);
      store.counts.set(key, (store.counts.get(key) ?? 0) + 1);
      for (const heard of store.heard) heard();
      readOncePerBurst(qc, threadViews(orgId));
    }
  } else if (e.type === "channel.read") {
    clearUnread(qc, orgId, e.channelId);
    const markedAt = recentlyMarkedRead(qc).get(hashKey([orgId, e.channelId])) ?? -Infinity;
    if (Date.now() - markedAt >= 5_000) {
      invalidate(qc, keys.channels(orgId), keys.dms(orgId), keys.unreadThreads(orgId));
    }
  } else if (e.type === "channel.muted") setMuted(qc, orgId, e.channelId, e.muted);
  else if (e.type === "thread.read") {
    if (!e.threadIds) clearThreadUnread(qc, orgId, e.threadId);
    refreshThreadUnread(qc, orgId, e.threadIds);
  }
}

/**
 * The returns agents set in a conversation, still to come, the soonest first (ADR 0037): the bar above the composer
 * holds them. Live: a `follow_up` line's `message.created` refreshes it (`isReturnLine`).
 */
export function useFollowUps(orgId: string, channelId: string, enabled = true) {
  return useApiQuery(keys.followUps(orgId, channelId), (api) => api.chat.followUps(orgId, channelId), {
    enabled,
    staleTime: 30_000,
  });
}

/**
 * Cancels a return: it leaves the conversation's list at once (also when it had already come or gone: there is nothing
 * left to cancel), then the lists read again.
 */
export function useCancelFollowUp(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const drop = (channelId: string, messageId: string) =>
    qc.setQueryData<Api.PendingReturn[]>(keys.followUps(orgId, channelId), (old) =>
      old?.filter((r) => r.messageId !== messageId),
    );
  return useMutation({
    mutationFn: async ({ messageId }: { channelId: string; messageId: string }) => {
      try {
        await api.chat.cancelFollowUp(orgId, messageId);
      } catch (error) {
        if (!(error instanceof ApiError && (error.status === 404 || error.status === 409))) throw error;
      }
    },
    onSuccess: (_done, { channelId, messageId }) => drop(channelId, messageId),
    onSettled: (_done, _error, { channelId }) =>
      invalidate(qc, keys.followUps(orgId, channelId), keys.taskManager(orgId), keys.agentStatus(orgId)),
  });
}

/** A channel's pinned messages, newest pin first (live: `message.pinned` / `message.unpinned`). */
export function usePins(orgId: string, channelId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.pins(orgId, channelId),
    queryFn: () => part(api, "pins").list(orgId, channelId),
    enabled: enabled && Boolean(api.pins),
    staleTime: 30_000,
  });
}

/** Pin or unpin a message; refreshes the pins and the conversation (its `pinned` marks). */
export function usePinMessage(orgId: string) {
  return useApiChange(
    async (api, { channelId, messageId, pinned }: { channelId: string; messageId: string; pinned: boolean }) => {
      const pins = part(api, "pins");
      if (pinned) await pins.pin(orgId, channelId, messageId);
      else await pins.unpin(orgId, channelId, messageId);
    },
    (qc, _v, { channelId }) => {
      invalidate(qc, keys.pins(orgId, channelId), keys.messages(orgId, channelId));
      void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", channelId, "thread"] });
    },
  );
}

/** The people I blocked in this workspace (docs/adr/doug-0120-report-and-block.md); empty where the server has no blocks. */
export function useBlockedPeople(orgId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.blocks(orgId),
    queryFn: () => part(api, "safety").blocks(orgId),
    enabled: enabled && Boolean(api.safety),
    staleTime: 60_000,
  });
}

/** Block or unblock a person; the blocked list follows. */
export function useBlockPerson(orgId: string) {
  return useRefreshOnSettled(keys.blocks(orgId), (api, { userId, blocked }: { userId: string; blocked: boolean }) => {
    const safety = part(api, "safety");
    return blocked ? safety.block(orgId, userId) : safety.unblock(orgId, userId);
  });
}

/** Report a message: `reported` is false when this person had already reported it. */
export function useReportMessage(orgId: string) {
  return useApiWrite((api, input: { channelId: string; messageId: string; reason: Api.ReportReason; note?: string }) =>
    part(api, "safety").report(orgId, input),
  );
}

/** Follow or unfollow a thread; the thread views and the channel list (unread) follow. */
export function useFollowThread(orgId: string) {
  return useApiChange(
    (api, { threadId, following }: { threadId: string; following: boolean }) => {
      const follows = part(api, "threadFollows");
      return following ? follows.follow(orgId, threadId) : follows.unfollow(orgId, threadId);
    },
    (qc, result) => {
      qc.setQueryData<Api.ThreadInfo>(keys.threadInfo(orgId, result.threadId), (t) =>
        t ? { ...t, following: result.following } : t,
      );
      void qc.invalidateQueries(threadViews(orgId));
      void qc.invalidateQueries({ queryKey: keys.channels(orgId) });
    },
  );
}

/**
 * "Trabalhando agora": agent runs in progress where you are (refetch on `agent.run` / `run.finished`). `pollMs`: asked
 * again this often where no channel's events reach (Início).
 */
export function useWorkingRuns(orgId: string, enabled = true, pollMs: number | false = false) {
  const api = useApi();
  return useQuery({
    queryKey: keys.working(orgId),
    queryFn: () => part(api, "working").list(orgId),
    enabled: enabled && Boolean(api.working),
    staleTime: 10_000,
    refetchInterval: pollMs,
    refetchOnMount: unlessBooting,
  });
}

/** How often the task manager asks again while it's open (ADR 0128): it follows every conversation at once. */
export const TASK_MANAGER_POLL_MS = 3_000;

/** With no task there is nothing to follow second by second (ADR doug-0223): only whether one started. */
export const TASK_MANAGER_IDLE_POLL_MS = 15_000;

/** The wait before the next ask: `asked` while a task is listed, never under the idle wait while none is. */
export function taskManagerPoll(
  asked: number | false,
  view: Pick<Api.TaskManagerView, "tasks"> | undefined,
): number | false {
  if (asked === false) return false;
  return view && view.tasks.length === 0 ? Math.max(asked, TASK_MANAGER_IDLE_POLL_MS) : asked;
}

/**
 * The task manager (ADR 0128): what the agents are doing now, what each one uses, each agent's last hour and what
 * ended since `since` (default: the last 24 h). Asked again every `pollMs` while shown. `doneToday` also asks the
 * count of tasks done since `since`, for the screen that shows it.
 */
export function useTaskManager(
  orgId: string,
  options: { since?: string; enabled?: boolean; pollMs?: number | false; doneToday?: boolean } = {},
) {
  const api = useApi();
  const qc = useQueryClient();
  const since = options.since ?? null;
  const counted = options.doneToday ?? false;
  return useQuery({
    queryKey: [...keys.taskManager(orgId), since, counted],
    queryFn: () => {
      const working = part(api, "working");
      if (!working.taskManager) throw new Error("This server has no task manager yet");
      return working.taskManager(orgId, options.since, counted);
    },
    // The counted answer holds everything the other one does, so a screen opened from the task manager shows it at once.
    placeholderData: counted
      ? undefined
      : () => qc.getQueryData<Api.TaskManagerView>([...keys.taskManager(orgId), since, true]),
    enabled: (options.enabled ?? true) && Boolean(api.working?.taskManager),
    staleTime: 1_000,
    refetchInterval: (query) => taskManagerPoll(options.pollMs ?? TASK_MANAGER_POLL_MS, query.state.data),
  });
}

type UsageOptions = { enabled?: boolean; pollMs?: number | false };

function useUsageRead<T>(
  queryKey: readonly unknown[],
  read: (() => Promise<T>) | undefined,
  what: string,
  enabled: boolean,
  refresh?: { staleTime: number; refetchInterval?: number | false },
) {
  return useQuery({
    queryKey,
    queryFn: () => {
      if (!read) throw new Error(`This server has no ${what} yet`);
      return read();
    },
    enabled: enabled && !!read,
    ...(refresh && { ...refresh, refetchOnWindowFocus: false }),
  });
}

/** Usage run by run in a period (ADR 0063 addendum 2026-12-11). */
export function useRunsUsage(orgId: string, query: Api.RunUsageQuery, options: { enabled?: boolean } = {}) {
  const read = useApi().orgs.usageRuns;
  return useUsageRead(
    keys.runsUsage(orgId, query),
    read && (() => read(orgId, query)),
    "usage by run",
    !!orgId && options.enabled !== false,
  );
}

/** One run's steps: each model call's tokens and each tool it called. */
export function useRunUsage(orgId: string, runId: string | null) {
  const read = useApi().orgs.usageRun;
  return useUsageRead(
    keys.runUsage(orgId, runId ?? ""),
    read && runId ? () => read(orgId, runId) : undefined,
    "usage by run",
    !!orgId,
  );
}

/** Top-level or thread usage. Refresh at the requested interval while visible. */
export function useConversationUsage(
  orgId: string,
  channelId: string,
  threadId?: string | null,
  options: UsageOptions = {},
) {
  const read = useApi().orgs.usageConversation;
  return useUsageRead(
    keys.conversationUsage(orgId, channelId, threadId),
    read && (() => read(orgId, channelId, threadId ?? undefined)),
    "conversation usage",
    !!channelId && options.enabled !== false,
    { staleTime: 15_000, refetchInterval: options.pollMs ?? 30_000 },
  );
}

/** Seven days across all conversations of each bot here. Read once when previous sessions open. */
export function useBotsUsage(orgId: string, channelId: string, options: { enabled?: boolean } = {}) {
  const read = useApi().orgs.usageBots;
  return useUsageRead(
    keys.botsUsage(orgId, channelId),
    read && (() => read(orgId, channelId)),
    "bot usage",
    !!channelId && options.enabled !== false,
    { staleTime: 60_000 },
  );
}

const sidebarRefresh = ({ pollMs }: UsageOptions) => ({ staleTime: 45_000, refetchInterval: pollMs ?? 60_000 });

/** Each sidebar section's use today (ADR 0063 addendum): one read for the whole sidebar, refreshed every minute. */
export function useSectionUsage(orgId: string, options: UsageOptions = {}) {
  const read = useApi().orgs.usageSections;
  return useUsageRead(
    keys.sectionUsage(orgId),
    read && (() => read(orgId)),
    "section usage",
    options.enabled !== false,
    sidebarRefresh(options),
  );
}

/** The lab sidebar's sections (folders and sectors), each as its conversations' channels: one read for the list. */
export function useSidebarUsage(
  orgId: string,
  sections: { key: string; channelIds: string[] }[],
  options: UsageOptions = {},
) {
  const read = useApi().orgs.usageSidebar;
  const signature = sections.map((s) => `${s.key}:${[...s.channelIds].sort().join(",")}`).join("|");
  return useUsageRead(
    keys.sidebarUsage(orgId, signature),
    read && (() => read(orgId, sections)),
    "sidebar usage",
    sections.length > 0 && options.enabled !== false,
    sidebarRefresh(options),
  );
}

/**
 * A task's steps for "Ver passos" (ADR 0128), to whoever sees it in the task manager: `workFromSteps(data.steps,
 * data.run)` draws them like the chat's work block. `pollMs` while it still works.
 */
export function useTaskSteps(orgId: string, runId: string | null, pollMs: number | false = false) {
  const api = useApi();
  return useQuery({
    queryKey: keys.taskSteps(orgId, runId ?? ""),
    queryFn: () => {
      const working = part(api, "working");
      if (!working.taskSteps) throw new Error("This server can't show a task's steps yet");
      return working.taskSteps(orgId, runId ?? "");
    },
    enabled: runId !== null && Boolean(api.working?.taskSteps),
    refetchInterval: pollMs,
  });
}

/**
 * "Parar" from the task manager or the chat's strip (ADR 0128): stops each task (with the reason the agent reads)
 * and refreshes the lists. Stopping several (an agent's "Parar todas") stops them one by one; one refused doesn't
 * keep the others running. `chain`: what each asked of other agents stops with it.
 */
export function useStopTasks(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: async (input: { runIds: string[]; reason?: string; chain?: boolean }) => {
      const results = await Promise.allSettled(
        input.runIds.map((id) => api.agents.cancelRun(orgId, id, input.reason, input.chain)),
      );
      const failed = results.filter((r) => r.status === "rejected").length;
      if (failed === results.length && failed > 0) throw (results[0] as PromiseRejectedResult).reason;
      return { stopped: results.length - failed, failed };
    },
    onSettled: () => invalidate(qc, keys.taskManager(orgId), keys.working(orgId)),
  }));
}

/** Continuar agora on runs paused near a limit (the task manager's line over them). */
export function useContinueTasks(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (runIds: string[]) => {
      if (!api.working?.continueTasks) throw new Error("This server can't continue tasks yet");
      return api.working.continueTasks(orgId, runIds);
    },
    onSettled: () => invalidate(qc, keys.taskManager(orgId), keys.working(orgId)),
  }));
}

/** "Dizer por quê" after stopping a task: the agent reads it (only who stopped it, once). */
export function useStopReason(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: { runId: string; reason: string }) => {
      if (!api.agents.stopReason) throw new Error("This server can't take a reason yet");
      return api.agents.stopReason(orgId, input.runId, input.reason);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.taskManager(orgId) }),
  }));
}

/** "Lembrar" (create) and cancel. Errors are the caller's to say (translated by code). */
export function useReminderAction(orgId: string) {
  return useFormChange(
    (api, action: { type: "create"; input: Api.ReminderInput } | { type: "cancel"; id: string }) => {
      const reminders = part(api, "reminders");
      return action.type === "create" ? reminders.create(orgId, action.input) : reminders.cancel(orgId, action.id);
    },
    (qc) => invalidate(qc, keys.reminders(orgId), keys.routines(orgId), keys.calendar(orgId)),
  );
}
