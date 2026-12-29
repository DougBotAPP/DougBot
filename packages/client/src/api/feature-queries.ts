import { addToGroup } from "@dougbot/ui/groups";
import {
  notifyManager,
  type QueryClient,
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { approvalCardSettled, approvalIndex, approvalSettled, workApproval } from "../lib/approval-card";
import { approvalDrafts, draftBatch, pendingDraftEdits } from "../lib/approval-draft";
import { type ComputerBatch, newerSetup } from "../lib/computer";
import {
  PHONE_LOOK_MS,
  WIFI_IPHONES_POLL_MS,
  WIFI_PAIR_POLL_MS,
  wifiPairLive,
  XCODE_FIX_POLL_MS,
  xcodeFixLive,
} from "../lib/devices";
import { CLI_INSTALL_POLL_MS, LoginReadError, loginReadPasses } from "../lib/machines";
import { GIF_PAGE } from "../lib/media";
import { calmChat } from "../lib/simple-mode";
import { playSound } from "../lib/sounds";
import type { WikiAccess } from "../lib/wiki";
import {
  useApiChange,
  useApiMutation,
  useApiQuery,
  useApiWrite,
  useFormChange,
  usePreference,
  useRefreshOnSettled,
  useRefreshOnSuccess,
  useSilentChange,
} from "./api-hooks";
import { part, unlessBooting } from "./boot-queries";
import { decisionIsNewer } from "./cards-seed";
import type { ApiClient } from "./client";
import { useApi, useCardVia } from "./context";
import { ApiError, type UploadOptions } from "./http";
import { invalidate, keepWithin, keys, mutationSession, refreshAll, sameSession } from "./keys";
import { cacheMessageMeta, useAgents } from "./queries";
import type * as Api from "./types";

// ── Approvals ───────────────────────────────────────────────────────────────

/** Every approval you can see (pending and decided); `canDecide` says if you may act. */
export const useApprovals = (orgId: string) =>
  useApiQuery(keys.approvals(orgId), (api) => api.approvals.list(orgId), {
    staleTime: 15_000,
    refetchOnMount: unlessBooting,
  });

const cardApprovalsKey = (orgId: string, messageId: string) => [...keys.approvals(orgId), "card", messageId];

/** One approval (inline card when it isn't in the list yet). */
export const useApproval = (orgId: string, approvalId: string, enabled = true) =>
  useApiQuery(keys.approval(orgId, approvalId), (api) => api.approvals.get(orgId, approvalId), { enabled });

/**
 * The requests on one approval card, by its message: for a card older than the org's list reaches. Under the
 * list's key, so whatever refreshes the list refreshes it.
 */
export const useCardApprovals = (orgId: string, messageId: string, enabled = true) =>
  useApiQuery(cardApprovalsKey(orgId, messageId), (api) => api.approvals.list(orgId, { messageId }), { enabled });

/** Older requests need a separate read once the workspace list has arrived. */
export function useListedApproval(orgId: string, id: string | undefined, readDetail = false) {
  const list = useApprovals(orgId);
  const page = approvalIndex(list.data);
  const listed = id ? page.get(id) : undefined;
  const older = Boolean(id) && !listed && list.isSuccess;
  const detail = useApproval(orgId, id ?? "", readDetail || older);
  const approval = !id ? undefined : readDetail ? detail.data : (listed ?? detail.data);
  return { approval, older, page };
}

/** The phone reads the detail immediately, including when the list is still loading. */
export function useMessageApprovals(orgId: string, id: string, messageId: string, readDetail = false) {
  const { approval, older, page } = useListedApproval(orgId, id, readDetail);
  const card = useCardApprovals(orgId, messageId, older);
  return { approval, items: page.card(messageId, approval, card.data) };
}

/** A long work keeps the outcome on its own line unless the conversation already shows the card. */
export function useWorkApproval(
  orgId: string,
  runId: string | null,
  calm: boolean,
  exclude?: Pick<ReadonlySet<string>, "has">,
) {
  const { data } = useApprovals(orgId);
  const [shownId, setShownId] = useState<string | null>(null);
  const approval = workApproval(data, runId, shownId, undefined, exclude);
  if (approval && approval.id !== shownId) setShownId(approval.id);
  if (!approval?.messageId) return null;
  const items = approvalIndex(data).card(approval.messageId, approval);
  return calm && approvalCardSettled(items) ? null : { approval, items };
}

/** An approval's message the conversation doesn't draw. `reading`: its requests are still on their way. */
export interface HiddenApproval {
  approvalId: string;
  reading: boolean;
}

/** Stable, so `useQueries` keeps the same list while nothing in it changed. */
const readsOf = <T>(results: { data?: T; isPending: boolean }[]) =>
  results.map((r) => ({ data: r.data, isPending: r.isPending }));

/**
 * The approval messages a calm conversation leaves out, by message id (docs/adr/doug-0046, addendum 2026-12-24): those
 * whose every request is settled (`approvalCardSettled`), and those not read yet, whose row would be a name with nothing
 * under it. With "Mostrar o que os agentes fizeram em cada resposta" on, none. The same map while nothing in it changes.
 */
export function useHiddenApprovals(
  orgId: string,
  org: Pick<Api.OrgSummary, "showActivity"> | null | undefined,
  messages: readonly Pick<Api.Message, "id" | "meta">[],
): ReadonlyMap<string, HiddenApproval> {
  const api = useApi();
  const calm = calmChat(org);
  const approvals = useApprovals(orgId);
  const cards = useMemo(
    () =>
      calm
        ? messages.flatMap((m) =>
            typeof m.meta?.approvalId === "string" ? [{ messageId: m.id, approvalId: m.meta.approvalId }] : [],
          )
        : [],
    [calm, messages],
  );
  const listed = approvalIndex(approvals.data);
  // Older than the list reaches: its first request by id (a page of messages brings it), then, only when that one is
  // settled, the others on its card. The same reads its card makes (`useApproval`, `useCardApprovals`).
  const older = useMemo(() => cards.filter((c) => !listed.get(c.approvalId)), [cards, listed]);
  const firsts = useQueries({
    queries: older.map((c) => ({
      queryKey: keys.approval(orgId, c.approvalId),
      queryFn: () => api.approvals.get(orgId, c.approvalId),
      enabled: !approvals.isPending,
    })),
    combine: readsOf<Api.Approval>,
  });
  const rests = useQueries({
    queries: older.map((c, i) => {
      const first = firsts[i]?.data;
      return {
        queryKey: cardApprovalsKey(orgId, c.messageId),
        queryFn: () => api.approvals.list(orgId, { messageId: c.messageId }),
        enabled: !approvals.isPending && first !== undefined && approvalSettled(first),
      };
    }),
    combine: readsOf<Api.Approval[]>,
  });
  const { found, key } = useMemo(() => {
    const olderAt = new Map(older.map((c, i) => [c.messageId, i]));
    const found = cards.flatMap(({ messageId, approvalId }) => {
      const at = olderAt.get(messageId);
      const read = at === undefined ? undefined : firsts[at];
      const rest = at === undefined ? undefined : rests[at];
      const first = listed.get(approvalId) ?? read?.data;
      if (!first) return [{ messageId, approvalId, reading: read?.isPending ?? false }];
      const items = listed.card(messageId, first, rest?.data);
      if (!approvalCardSettled(items)) return [];
      return [{ messageId, approvalId, reading: rest?.isPending ?? false }];
    });
    return { found, key: JSON.stringify(found) };
  }, [cards, older, firsts, rests, listed]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is what `found` holds
  return useMemo(() => new Map(found.map(({ messageId, ...hidden }) => [messageId, hidden])), [key]);
}

/** Publish each affected list once. New rows stay in reverse arrival order, existing rows keep their places. */
function publishApprovals(qc: QueryClient, orgId: string, arrivals: readonly Api.Approval[]) {
  if (!arrivals.length) return;
  const current = sameSession(qc);
  const list = keys.approvals(orgId);
  const rows = qc.getQueryData<Api.Approval[]>(list);
  const updates = new Map<string, Api.Approval>();
  const cards = new Map<string, Map<string, Api.Approval>>();
  for (const a of arrivals) {
    // Any of the three reads may have overtaken the event. An old card can outlive the newest-100 list.
    const card = a.messageId ? qc.getQueryData<Api.Approval[]>(cardApprovalsKey(orgId, a.messageId)) : undefined;
    const known = updates.has(a.id)
      ? [updates.get(a.id)]
      : [
          qc.getQueryData<Api.Approval>(keys.approval(orgId, a.id)),
          rows && approvalIndex(rows).get(a.id),
          card && approvalIndex(card).get(a.id),
        ];
    const latest = known.reduce<Api.Approval>((current, old) => mergeApproval(old, current), a);
    // Older servers sent the decider flag even with a closed request.
    const merged = latest.canDecide && latest.status !== "pending" ? { ...latest, canDecide: false } : latest;
    updates.set(a.id, merged);
    if (card && a.messageId) {
      const changed = cards.get(a.messageId) ?? new Map<string, Api.Approval>();
      changed.set(a.id, merged);
      cards.set(a.messageId, changed);
    }
  }
  function publish(key: readonly string[], changed: Map<string, Api.Approval>) {
    qc.setQueryData<Api.Approval[]>(key, (old) => {
      if (!old) return;
      const added = new Map(changed);
      const next = old.map((a) => {
        added.delete(a.id);
        const replacement = changed.get(a.id);
        return replacement && !decisionIsNewer(a, replacement) ? replacement : a;
      });
      return added.size ? [...[...added.values()].reverse(), ...next] : next;
    });
  }
  notifyManager.batch(() => {
    if (rows) publish(list, updates);
    for (const [id, changed] of cards) {
      if (!current()) return;
      publish(cardApprovalsKey(orgId, id), changed);
    }
    for (const [id, value] of updates) {
      if (!current()) return;
      qc.setQueryData<Api.Approval>(keys.approval(orgId, id), (old) =>
        old && decisionIsNewer(old, value) ? undefined : value,
      );
    }
  });
}

/** An event can arrive without a message in the thread whose unread count changed. */
export function cacheApproval(qc: QueryClient, orgId: string, approval: Api.Approval) {
  publishApprovals(qc, orgId, [approval]);
  if (approval.routineId) invalidate(qc, keys.routines(orgId));
  if (approval.threadId) invalidate(qc, keys.unreadThreads(orgId));
}

/** A decision refreshes all threads once, including their unread count. */
function decided(qc: QueryClient, orgId: string, approvals: Api.Approval[], current: () => boolean) {
  for (const a of approvals) approvalDrafts.discard(a.id);
  if (!current()) return;
  publishApprovals(qc, orgId, approvals);
  if (!current()) return;
  if (approvals.some((a) => a.routineId)) invalidate(qc, keys.routines(orgId));
  invalidate(qc, keys.approvals(orgId), keys.threads(orgId));
}

/**
 * Channel events don't know who is asking (their `canDecide` is always false): our own `canDecide` stays until it's
 * decided, and our own `canCancel` while an action approved ahead may still run. Only the person's own event (or a
 * read) says they may decide, and it wins whichever arrives first: the channel's event usually lands before it, and
 * keeping the earlier false left the card with "Esperando <you>" and no buttons.
 */
function mergeApproval(previous: Api.Approval | undefined, approval: Api.Approval): Api.Approval {
  if (!previous) return approval;
  if (decisionIsNewer(previous, approval)) return previous;
  // A waiting request's call never changes: what we may edit of it stays too.
  if (approval.status === "pending") {
    return {
      ...approval,
      canDecide: approval.canDecide || previous.canDecide,
      editableDraft: approval.editableDraft ?? previous.editableDraft,
    };
  }
  if (approval.status === "approved" && approval.runAt && !approval.executedAt) {
    return { ...approval, canCancel: approval.canCancel || previous.canCancel };
  }
  return approval;
}

const decidingKey = (orgId: string) => ["approval-decision", orgId];

/** Whether any of these requests is being decided: each of a card's buttons runs its own mutation. */
export function useApprovalsDeciding(orgId: string, ids: readonly string[]) {
  const deciding = useIsMutating({
    mutationKey: decidingKey(orgId),
    predicate: (mutation) => {
      const input = mutation.state.variables as { id?: string; ids?: string[] } | undefined;
      return (input?.ids ?? [input?.id]).some((id) => id !== undefined && ids.includes(id));
    },
  });
  return deciding > 0;
}

/** What the panel beside the conversation shows: the document an edit's approval acts on, or one opened by its link. */
export type GoogleDocTarget =
  | { approvalId: string }
  /** `channelId`: the conversation it stands beside, whose edits alone it follows. */
  | { documentId: string; tabId: string | null; channelId: string };

const googleDocKey = (orgId: string, target: GoogleDocTarget) =>
  // Both under the approvals: a request asked, decided or run reads the document again at once.
  "approvalId" in target
    ? (["org", orgId, "approvals", target.approvalId, "google-doc"] as const)
    : (["org", orgId, "approvals", "google-docs", target.documentId, target.tabId ?? "", target.channelId] as const);

/** How long to the next reading of a document that last changed `still` ms ago: each one counts in an allowance. */
export function googleDocPollMs(still: number, hidden: boolean): number {
  if (hidden) return 60_000;
  return still < 2 * 60_000 ? 4000 : still < 30 * 60_000 ? 10_000 : 30_000;
}

/**
 * A Google Doc beside the conversation (doug-0233, step 2): asked again every few seconds while it is open, so what the
 * agent and anyone else writes shows as it lands. `follow` off (Google's own editor is what shows): read once, and again
 * only when a request on it is asked, decided or run. `target` null: nothing to read.
 */
export function useGoogleDocView(orgId: string, target: GoogleDocTarget | null, follow = true) {
  const api = useApi();
  const moved = useRef({ as: "", at: 0 });
  const view = useQuery({
    queryKey: target ? googleDocKey(orgId, target) : (["org", orgId, "approvals", "google-docs", ""] as const),
    enabled: target !== null,
    queryFn: () => {
      if (!target) throw new Error("google-doc view of nothing");
      const { googleDoc, googleDocByLink } = api.approvals;
      if ("approvalId" in target) {
        if (!googleDoc) throw new Error("google-doc view unavailable");
        return googleDoc(orgId, target.approvalId);
      }
      if (!googleDocByLink) throw new Error("google-doc view unavailable");
      return googleDocByLink(orgId, target.documentId, target.tabId, target.channelId);
    },
    refetchInterval: (query) => {
      if (!follow) return false;
      const doc = query.state.data;
      const as = doc ? `${doc.revisionId}:${doc.approvalId}:${doc.state}` : "";
      if (moved.current.as !== as) moved.current = { as, at: Date.now() };
      const page = (globalThis as { document?: { visibilityState?: string } }).document;
      const hidden = page?.visibilityState === "hidden";
      return googleDocPollMs(Date.now() - moved.current.at, hidden);
    },
    // The person writes in Google Docs in a window beside this one, which has no focus then: it still follows.
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: follow ? "always" : false,
    retry: 1,
  });
  // Followed again: what was read last may be from long ago, so it is read now, not at the next turn.
  const { refetch } = view;
  const followed = useRef(follow);
  useEffect(() => {
    if (follow && !followed.current) {
      moved.current.at = Date.now();
      void refetch();
    }
    followed.current = follow;
  }, [follow, refetch]);
  return view;
}

/** Whether a Docs link opens beside the conversation for the person; asked only where a message has one. */
export function useGoogleDocsAvailable(orgId: string, enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: ["org", orgId, "google-docs-available"] as const,
    queryFn: async () => (await api.approvals.googleDocsAvailable?.(orgId))?.available ?? false,
    enabled: enabled && Boolean(api.approvals.googleDocsAvailable),
    staleTime: 60_000,
    retry: false,
  });
}

/** What the panel's "Desfazer" will change, asked when the person presses it. */
export function useGoogleDocUndoPreview(orgId: string, approvalId: string, enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: ["org", orgId, "approvals", approvalId, "google-doc", "undo"] as const,
    queryFn: () => {
      const read = api.approvals.googleDocUndoPreview;
      if (!read) throw new Error("google-doc undo unavailable");
      return read(orgId, approvalId);
    },
    enabled: enabled && Boolean(api.approvals.googleDocUndoPreview),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

/** The person's own "Desfazer" of a Google Doc edit: the view comes back as it is after. */
export function useUndoGoogleDoc(orgId: string, approvalId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => {
      const undo = api.approvals.undoGoogleDoc;
      if (!undo) throw new Error("google-doc undo unavailable");
      return undo(orgId, approvalId);
    },
    onSuccess: (view) => {
      qc.setQueryData(googleDocKey(orgId, { approvalId }), view);
      void qc.invalidateQueries({ queryKey: ["org", orgId, "approvals", "google-docs"] });
    },
  });
}

// Under the approvals, as the document is: a request asked, decided or run brings the list up to date at once.
const googleDocRequestsKey = (orgId: string, documentId: string, channelId: string, kind: Api.GoogleListedKind) =>
  ["org", orgId, "approvals", "google-doc-requests", documentId, channelId, kind] as const;

/** "Alterações" of a Google Doc beside a conversation, asked again while it shows: people write in it meanwhile. */
export function useGoogleDocRequests(
  orgId: string,
  documentId: string,
  channelId: string,
  kind: Api.GoogleListedKind = "document",
  enabled = true,
) {
  const api = useApi();
  return useQuery({
    enabled,
    queryKey: googleDocRequestsKey(orgId, documentId, channelId, kind),
    queryFn: () => {
      const read = api.approvals.googleDocRequests;
      if (!read) throw new Error("google-doc requests unavailable");
      return read(orgId, documentId, channelId, kind);
    },
    refetchInterval: 15_000,
    refetchOnWindowFocus: "always",
    retry: 1,
  });
}

/** "Retirar": the list comes back as it is after, and the document's reading with it. */
export function useWithdrawGoogleDocActions(
  orgId: string,
  documentId: string,
  channelId: string,
  kind: Api.GoogleListedKind = "document",
) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (withdrawn: { editId: string; actions: number[] }) => {
      const withdraw = api.approvals.withdrawGoogleDocActions;
      if (!withdraw) throw new Error("google-doc withdraw unavailable");
      return withdraw(orgId, documentId, channelId, { ...withdrawn, kind });
    },
    onSuccess: (list) => {
      qc.setQueryData(googleDocRequestsKey(orgId, documentId, channelId, kind), list);
      void qc.invalidateQueries({
        queryKey: ["org", orgId, "approvals"],
        predicate: ({ queryKey }) => queryKey.includes("google-doc") || queryKey.includes("google-docs"),
      });
    },
    // Someone changed it, or it was put back from another window: what the list says is old.
    onError: () => qc.invalidateQueries({ queryKey: googleDocRequestsKey(orgId, documentId, channelId, kind) }),
  });
}

/**
 * `always` ("Aprovar sempre"): approves this one and the agent's next calls of its kind. An approval goes with what was
 * edited of its message (`edits`, else what `approvalDrafts` keeps for it).
 */
export function useDecideApproval(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const via = useCardVia();
  const { id: session, check, onMutate } = mutationSession(qc);
  return useMutation({
    mutationKey: [...decidingKey(orgId), session],
    onMutate,
    mutationFn: ({
      id,
      decision,
      reason,
      always,
      edits,
    }: {
      id: string;
      decision: "approve" | "refuse";
      reason?: string;
      always?: boolean;
      edits?: Api.ApprovalDraftEdits;
    }) => {
      check();
      if (decision === "refuse") return api.approvals.refuse(orgId, id, reason, via);
      const changes = edits ?? pendingDraftEdits(id);
      return changes
        ? api.approvals.approve(orgId, id, reason, always, via, changes)
        : api.approvals.approve(orgId, id, reason, always, via);
    },
    onSuccess: (approval, { decision, always }, current) => {
      if (!current()) return;
      playSound(decision === "approve" ? "approved" : "error");
      decided(qc, orgId, [approval], current);
      if (always && current()) {
        invalidate(qc, keys.approvalRules(orgId, approval.agentId), keys.orgApprovalRules(orgId), [
          "google-file-rule",
          orgId,
        ]);
        if (approval.approveAlways?.routineId && !approval.routineId) invalidate(qc, keys.routines(orgId));
      }
    },
  });
}

/** Withdraws an action approved ahead before its time (its routine's page, its card). */
export function useCancelApproval(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const { id: session, check, onMutate } = mutationSession(qc);
  return useMutation({
    mutationKey: ["approval-cancel", orgId, session],
    onMutate,
    mutationFn: (id: string) => {
      check();
      return api.approvals.cancel(orgId, id);
    },
    onSuccess: (approval, _id, current) => {
      if (!current()) return;
      cacheApproval(qc, orgId, approval);
      if (current()) invalidate(qc, keys.approvals(orgId));
    },
  });
}

/**
 * A card's "Aprovar tudo" / "Agora não para todos": exactly the ids it listed at the click. `only: "routine"` leaves
 * to the server which of them one tap may decide: the others come back in `skipped`, still pending.
 */
export function useDecideApprovals(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const via = useCardVia();
  const { id: session, check, onMutate } = mutationSession(qc);
  return useMutation({
    mutationKey: [...decidingKey(orgId), session],
    onMutate,
    mutationFn: async (input: { ids: string[]; decision: "approve" | "refuse"; reason?: string; only?: "routine" }) => {
      const batch = (ids: string[]) => {
        check();
        return ids.length
          ? api.approvals.decideMany(orgId, via ? { ...input, ids, via } : { ...input, ids })
          : Promise.resolve({ approvals: [] as Api.Approval[], skipped: [] as string[] });
      };
      if (input.decision !== "approve") return batch(input.ids);
      const { edited, rest } = draftBatch(input.ids);
      if (!edited.size) return batch(rest);
      // A batch carries no edits. The routine's one tap never decides a message the person changed: it stays waiting.
      if (input.only) {
        const out = await batch(rest);
        return { approvals: out.approvals, skipped: [...out.skipped, ...edited.keys()] };
      }
      // Each edited one is approved on its own, in the card's order, and the rest only once every one of them went.
      const done: Api.Approval[] = [];
      for (const [id, edits] of edited) {
        check();
        const approval = await api.approvals.approve(orgId, id, input.reason, false, via, edits);
        check();
        approvalDrafts.discard(id);
        cacheApproval(qc, orgId, approval);
        done.push(approval);
      }
      const out = await batch(rest);
      return { approvals: [...done, ...out.approvals], skipped: out.skipped };
    },
    onError: (_error, _input, current) => {
      if (current?.()) invalidate(qc, keys.approvals(orgId));
    },
    onSuccess: (result, { decision }, current) => {
      if (!current()) return;
      playSound(decision === "approve" ? "approved" : "error");
      decided(qc, orgId, result.approvals, current);
    },
  });
}

/** What the agent runs without asking ("Aprovar sempre"), on its page. */
export const useApprovalRules = (orgId: string, agentId: string) =>
  useApiQuery(keys.approvalRules(orgId, agentId), (api) => api.approvals.rules(orgId, agentId), { staleTime: 30_000 });

export function useRemoveApprovalRule(orgId: string, agentId: string) {
  return useApiChange(
    (api, ruleId: string) => api.approvals.removeRule(orgId, agentId, ruleId),
    (qc) => {
      void qc.invalidateQueries({ queryKey: keys.orgApprovalRules(orgId) });
      return qc.invalidateQueries({ queryKey: keys.approvalRules(orgId, agentId) });
    },
  );
}

/** "Quem aprova por mim" (ADR 0139): who covers me, and whom I cover. */
export const useApprovalCovers = (orgId: string) =>
  useApiQuery(keys.approvalCovers(orgId), (api) => api.approvals.covers(orgId));

/** Chooses who covers me (`input`), or with null ends it. */
export function useSetApprovalCover(orgId: string, meId: string) {
  return useApiChange(
    async (api, input: Api.ApprovalCoverInput | null) => {
      if (input) return api.approvals.setCover(orgId, input);
      await api.approvals.endCover(orgId, meId);
      return null;
    },
    (qc, covers) =>
      covers
        ? qc.setQueryData(keys.approvalCovers(orgId), covers)
        : qc.invalidateQueries({ queryKey: keys.approvalCovers(orgId) }),
  );
}

/** "Não quero cobrir": I stop covering `userId`. */
export function useDeclineApprovalCover(orgId: string) {
  return useRefreshOnSuccess(keys.approvalCovers(orgId), (api, userId: string) =>
    api.approvals.endCover(orgId, userId),
  );
}

/** "O Gerente aprova por você" (ADR 0139 §2). */
export const useRightHandApprovals = (orgId: string) =>
  useApiQuery(keys.rightHandApprovals(orgId), (api) => api.approvals.rightHand(orgId));

/** Saves a change at once, shown before the answer (a switch, a box, the budget, the guidance). */
export function useSetRightHandApprovals(orgId: string) {
  return usePreference<Api.RightHandApprovalsInput, Api.RightHandApprovals>(
    keys.rightHandApprovals(orgId),
    (api, input) => api.approvals.setRightHand(orgId, input),
    (before, input) => before && { ...before, ...input },
  );
}

/** Desfazer on a card the right hand approved: the card says "Desfeito por …" when its event arrives. */
export function useUndoRightHand(orgId: string) {
  return useApiChange(
    (api, decisionId: string) => api.approvals.undoRightHand(orgId, decisionId),
    (qc) => invalidate(qc, keys.agents(orgId), keys.rightHandApprovals(orgId)),
  );
}

/** `card.delegate`: what the right hand did with a card, on the message in the cache. */
export function cacheCardDelegate(
  qc: ReturnType<typeof useQueryClient>,
  orgId: string,
  where: { channelId: string; messageId: string },
  delegate: Api.CardDelegate | null,
) {
  cacheMessageMeta(qc, orgId, where.channelId, where.messageId, (meta) => ({
    actionCard: { ...(meta.actionCard as Record<string, unknown> | undefined), delegate },
  }));
}

// ── Connectors and agent scopes ─────────────────────────────────────────────

export const useCatalog = () =>
  useApiQuery(keys.catalog, (api) => api.connectors.catalog(), { staleTime: 10 * 60_000 });

/** `others`: also everyone else's personal ones (who manages connectors gets them, as read-only rows). */
export const useConnections = (orgId: string, enabled = true, { others = false } = {}) =>
  useApiQuery(
    others ? [...keys.connections(orgId), "others"] : keys.connections(orgId),
    (api) => api.connectors.list(orgId, { others }),
    { staleTime: 30_000, enabled },
  );

export function useConnectWithKey(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: { connector: string; apiKey: string; label?: string; personal?: boolean }) =>
      api.connectors.connectWithKey(orgId, input),
    // A new connection is every agent's: their access trees change too, and so do the repositories GitHub reaches.
    onSuccess: () => refreshAll(qc, keys.connections(orgId), keys.access(orgId), keys.githubRepos(orgId)),
  }));
}

export function useStartOAuth(orgId: string) {
  return useApiWrite(
    (
      api,
      {
        connector,
        returnTo,
        personal,
        bundles,
      }: {
        connector: string;
        returnTo: string;
        personal?: boolean;
        bundles?: string[];
      },
    ) =>
      api.connectors.startOAuth(orgId, connector, {
        returnTo,
        ...(personal ? { personal } : {}),
        ...(bundles?.length ? { bundles } : {}),
      }),
  );
}

/**
 * Renames a connection (any kind). Its lists and every agent's access tree show the name. A 409 (`connector.label_taken`)
 * is the form's to say, not a toast.
 */
export function useRenameConnection(orgId: string) {
  return useFormChange(
    (api, { id, label }: { id: string; label: string }) => api.connectors.rename(orgId, id, label),
    (qc) => refreshAll(qc, keys.connections(orgId), keys.customServers(orgId), keys.access(orgId)),
  );
}

/** What the person can bring into this workspace from their others. For who manages connectors or creates agents. */
export function useCarrySources(orgId: string, enabled = true) {
  return useApiQuery(keys.carrySources(orgId), (api) => api.carry.sources(orgId), { enabled });
}

/** Brings connections and agents from the person's other workspaces: every list they show in is read again. */
export function useCarry(orgId: string) {
  return useFormChange(
    (api, input: { connectionIds?: string[]; agentIds?: string[]; credentialIds?: string[] }) =>
      api.carry.bring(orgId, input),
    (qc) =>
      refreshAll(
        qc,
        keys.carrySources(orgId),
        keys.connections(orgId),
        keys.customServers(orgId),
        keys.access(orgId),
        keys.agents(orgId),
        keys.skills(orgId),
        keys.credentials(orgId),
      ),
  );
}

/** The same agent in the person's other workspaces, trained as one with it (ADR doug-0013). */
export function useAgentTwins(orgId: string, agentId: string) {
  return useApiQuery(keys.agentTwins(orgId, agentId), (api) => api.carry.twins(orgId, agentId));
}

/** Whether this workspace is in instinct mode (docs/adr/doug-0080-instinct-mode.md). */
export function useInstinctMode(orgId: string, enabled = true) {
  return useApiQuery(keys.instinct(orgId), (api) => api.orgs.instinct(orgId), { enabled });
}

export function useSetInstinctMode(orgId: string) {
  return useApiChange(
    (api, input: { on?: boolean; purchaseLimitCents?: number | null }) => api.orgs.setInstinct(orgId, input),
    (qc, view) => qc.setQueryData(keys.instinct(orgId), view),
  );
}

/** Replies on X that call DougBot (docs/adr/doug-0148-x-replies.md): the workspace's X agent. */
export function useXReplies(orgId: string, enabled = true) {
  return useApiQuery(keys.xReplies(orgId), (api) => api.orgs.xReplies(orgId), { enabled });
}

/** Sets up (`on: true`, making the X agent) or turns off replies on X. */
export function useSetXReplies(orgId: string) {
  return useApiChange(
    (api, on: boolean) => (on ? api.orgs.setUpXReplies(orgId) : api.orgs.turnOffXReplies(orgId)),
    (qc, view) => {
      qc.setQueryData(keys.xReplies(orgId), view);
      invalidate(qc, keys.agents(orgId));
    },
  );
}

/** Workspace-wide common instructions inherited by all agents (docs/adr/doug-0086-common-agent-instructions.md). */
export function useCommonInstructions(orgId: string, enabled = true) {
  return useApiQuery(keys.commonInstructions(orgId), (api) => api.orgs.commonInstructions(orgId), { enabled });
}

export function useSetCommonInstructions(orgId: string) {
  return useApiChange(
    (api, instructions: string) => api.orgs.setCommonInstructions(orgId, instructions),
    (qc, view: Api.CommonInstructions) => qc.setQueryData(keys.commonInstructions(orgId), view),
  );
}

/** Workspace background memory reviewer & skill learning settings (docs/adr/doug-0096-memory-reviewer.md). */
export function useMemoryReview(orgId: string, enabled = true) {
  return useApiQuery(keys.memoryReview(orgId), (api) => api.orgs.memoryReview(orgId), { enabled });
}

export function useSetMemoryReview(orgId: string) {
  return useApiChange(
    (api, input: { interval?: 0 | 10 | 20 | 40; skillLearning?: "automatic" | "ask" | "off" }) =>
      api.orgs.setMemoryReview(orgId, input),
    (qc, view) => qc.setQueryData(keys.memoryReview(orgId), view),
  );
}

/** Saves an Ask-first skill suggestion from the background memory reviewer without starting a full turn. */
export function useSaveSkillSuggestion(orgId: string, channelId: string) {
  return useApiChange(
    (api, { agentId, messageId }: { agentId: string; messageId: string }) =>
      api.memory.saveSkillSuggestion(orgId, agentId, messageId),
    (qc) => invalidate(qc, keys.messages(orgId, channelId), keys.skills(orgId)),
  );
}

/** Dismisses a pending Ask-first skill suggestion. */
export function useDismissSkillSuggestion(orgId: string, channelId: string) {
  return useApiChange(
    (api, { agentId, messageId }: { agentId: string; messageId: string }) =>
      api.memory.dismissSkillSuggestion(orgId, agentId, messageId),
    (qc) => invalidate(qc, keys.messages(orgId, channelId)),
  );
}

/** Workspace channel lead rollout setting (docs/adr/doug-0097-channel-lead-and-context.md). */
export function useChannelLeadMode(orgId: string, enabled = true) {
  return useApiQuery(keys.channelLead(orgId), (api) => api.orgs.channelLead(orgId), { enabled });
}

export function useSetChannelLeadMode(orgId: string) {
  return useApiChange(
    (api, mode: Api.OrgChannelLeadMode) => api.orgs.setChannelLead(orgId, mode),
    (qc, view) => qc.setQueryData(keys.channelLead(orgId), view),
  );
}

/** Whether this workspace is a separate operation (ADR doug-0035): what its agents carry to the owner's others. */
export function useSeparateOperation(orgId: string, enabled = true) {
  return useApiQuery(keys.separateOperation(orgId), (api) => api.carry.separateOperation(orgId), { enabled });
}

export function useSetSeparateOperation(orgId: string) {
  return useApiChange(
    (api, input: { on?: boolean; names?: string[] }) => api.carry.setSeparateOperation(orgId, input),
    (qc, view) => {
      qc.setQueryData(keys.separateOperation(orgId), view);
      return qc.invalidateQueries({ queryKey: ["org", orgId, "agent-twins"] });
    },
  );
}

/** Joins the agent with its copy in another workspace, or takes it out (`otherAgentId` null). */
export function useSetAgentTwin(orgId: string, agentId: string) {
  return useApiChange(
    (api, otherAgentId: string | null) =>
      otherAgentId ? api.carry.joinTwin(orgId, agentId, otherAgentId) : api.carry.leaveTwin(orgId, agentId),
    (qc, view) => {
      qc.setQueryData(keys.agentTwins(orgId, agentId), view);
      return refreshAll(qc, keys.agents(orgId), keys.skills(orgId), keys.access(orgId));
    },
  );
}

/** "Tirar de um agente": the agent loses every grant on the connection; its access tree and the lists change. */
export function useTakeConnectionOffAgent(orgId: string) {
  return useApiChange(
    (api, { connectionId, agentId }: { connectionId: string; agentId: string }) =>
      api.connectors.takeOffAgent(orgId, connectionId, agentId),
    (qc) => refreshAll(qc, keys.access(orgId), keys.connections(orgId), keys.customServers(orgId)),
  );
}

/** Moves the person's own connection to the team: it leaves Pessoal for Equipe, and every member sees it. */
export function useMoveConnectionToTeam(orgId: string) {
  return useApiChange(
    (api, id: string) => api.connectors.moveToTeam(orgId, id),
    (qc) => refreshAll(qc, keys.connections(orgId), keys.customServers(orgId), keys.access(orgId)),
  );
}

/**
 * Where the phone app's OAuth lands: the callback hands `state` and `code` back to the app on `dougbot://`. Sent only
 * to a server that says `appScheme: "dougbot"` (docs/adr/doug-0207-dougbot-link-scheme.md).
 */
export const APP_OAUTH_RETURN = "app:dougbot";

/** The marker every server knows, answered on agentes.chat's `agenteschat://`: for a server from before doug-0207. */
export const LEGACY_APP_OAUTH_RETURN = "app:connectors";

/** The phone app (see `APP_OAUTH_RETURN`) or the desktop app's window finishes an authorization it started. */
export function useCompleteOAuth(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: { state: string; code: string }) => api.connectors.completeOAuth(orgId, input),
    // Its callers say why it failed in words of their own (oauthReturnText on the web), once.
    meta: { silent: true },
    // It may finish a catalog connection or a server connected by address (their own list), every agent's.
    onSuccess: () =>
      refreshAll(qc, keys.connections(orgId), keys.customServers(orgId), keys.access(orgId), keys.githubRepos(orgId)),
  }));
}

export const useGitHubApp = (orgId: string, enabled = true) =>
  useApiQuery(keys.githubApp(orgId), (api) => api.githubApp.info(orgId), { enabled, staleTime: 30_000 });

export function useInstallGitHubApp(orgId: string) {
  return useApiWrite((api, returnTo: string) => api.githubApp.install(orgId, returnTo));
}

/**
 * What changes with the organization's installations: the app's list, its GitHub connection (the app alone is one),
 * the repositories it reaches, and every agent's grants (a first installation gives them, the last one takes them).
 */
const githubAppChanged = (qc: QueryClient, orgId: string) =>
  refreshAll(qc, keys.githubApp(orgId), keys.connections(orgId), keys.githubRepos(orgId), keys.access(orgId));

/** The phone finishes an install it opened in the browser (`APP_OAUTH_RETURN`). */
export function useCompleteGitHubApp(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: { state: string; code: string; installationId: number }) =>
      api.githubApp.complete(orgId, input),
    // Its callers say why it failed in words of their own (oauthReturnText), once.
    meta: { silent: true },
    onSuccess: () => githubAppChanged(qc, orgId),
  }));
}

/** The server's owner starts making this server's GitHub App: the page to open, which sends the manifest to GitHub. */
export function useStartGitHubAppManifest() {
  return useApiWrite((api, returnTo: string) => api.githubApp.startManifest(returnTo));
}

/** The server's owner removes the app made from Settings: every workspace's view of it changes. */
export function useRemoveGitHubAppSettings() {
  return useApiChange(
    (api) => api.githubApp.removeSettings(),
    (qc) => qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "org" && q.queryKey[2] === "github-app" }),
  );
}

/** The repositories the organization's GitHub reaches (the picker of an agent's repositories). */
export const useGitHubRepos = (orgId: string, enabled = true) =>
  useApiQuery(keys.githubRepos(orgId), (api) => api.githubApp.repositories(orgId), {
    enabled,
    staleTime: 60_000,
    retry: false,
  });

/** The organizations GitHub lets us reach. Read again on every return to the tab: they're granted on GitHub's own page. */
export const useGithubAccess = (orgId: string, enabled = true) =>
  useApiQuery(keys.githubAccess(orgId), (api) => api.githubApp.access(orgId), {
    enabled,
    refetchOnWindowFocus: "always",
    retry: false,
  });

/** The GitHub repositories an agent may use, in order (empty = every repository). */
export const useAgentRepos = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.agentRepos(orgId, agentId), (api) => api.repositories.get(orgId, agentId), {
    enabled,
    retry: false,
  });

/** Where the agent merges with no approval card ("Pode fazer merge sem perguntar"). */
export const useAgentMergeRepos = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.agentMergeRepos(orgId, agentId), (api) => api.repositories.merge(orgId, agentId), {
    enabled,
    retry: false,
  });

export function useSetAgentMergeRepos(orgId: string, agentId: string) {
  return useApiChange(
    (api, repositories: string[]) => api.repositories.setMerge(orgId, agentId, repositories),
    (qc, repositories) => qc.setQueryData(keys.agentMergeRepos(orgId, agentId), repositories),
  );
}

export function useRemoveGitHubApp(orgId: string) {
  return useApiChange(
    (api, id: string) => api.githubApp.remove(orgId, id),
    (qc) => githubAppChanged(qc, orgId),
  );
}

export function useDisconnect(orgId: string) {
  return useApiChange(
    (api, connectionId: string) => api.connectors.disconnect(orgId, connectionId),
    (qc) => {
      invalidate(qc, keys.connections(orgId), keys.githubRepos(orgId));
      // GitHub through the app alone goes with its installations.
      invalidate(qc, keys.githubApp(orgId));
      // Agents lose the scopes of that connection.
      void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "org" && q.queryKey[4] === "scopes" });
    },
  );
}

export const useAgentScopes = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.scopes(orgId, agentId), (api) => api.scopes.get(orgId, agentId), { enabled });

// ── Mailboxes (ADR 0038) ────────────────────────────────────────────────────

/** Which ways in this server offers (Gmail/Outlook, IMAP) and the IMAP presets. */
export const useMailProviders = (orgId: string, enabled = true) =>
  useApiQuery(keys.mailProviders(orgId), (api) => api.mail.providers(orgId), {
    enabled,
    staleTime: 10 * 60_000,
    retry: false,
  });

/** The organization's mailboxes (no passwords), with the agents that use each. */
export const useMailAccounts = (orgId: string, enabled = true, { others = false } = {}) =>
  useApiQuery(
    others ? [...keys.mailAccounts(orgId), "others"] : keys.mailAccounts(orgId),
    (api) => api.mail.accounts(orgId, { others }),
    { enabled, staleTime: 30_000, retry: false },
  );

/** A mailbox's folders (the rules' and routines' folder pickers). */
export const useMailFolders = (orgId: string, accountId: string | null) =>
  useApiQuery(keys.mailFolders(orgId, accountId ?? ""), (api) => api.mail.folders(orgId, accountId ?? ""), {
    enabled: Boolean(accountId),
    staleTime: 5 * 60_000,
    retry: false,
  });

/** Addresses a mailbox has sent from: what the addresses screen offers. */
export const useMailSuggestedAddresses = (orgId: string, accountId: string | null) =>
  useApiQuery(
    keys.mailSuggested(orgId, accountId ?? ""),
    (api) => api.mail.suggestedAddresses(orgId, accountId ?? ""),
    { enabled: Boolean(accountId), staleTime: 5 * 60_000, retry: false },
  );

/** An agent's access and rules per mailbox. */
export const useAgentMail = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.agentMail(orgId, agentId), (api) => api.mail.agent(orgId, agentId), { enabled, retry: false });

/** The agent's own mailbox (docs/adr/doug-0134-agent-mailbox.md): its address, routine and unread count. */
export const useAgentInbox = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.agentInbox(orgId, agentId), (api) => api.mail.inbox(orgId, agentId), { enabled, retry: false });

/** What arrived in the agent's mailbox, newest first; read again every minute while shown. */
export const useAgentInboxMessages = (
  orgId: string,
  agentId: string,
  query: { folder?: Api.AgentInboxFolder; q?: string } = {},
  enabled = true,
) => {
  const api = useApi();
  return useQuery({
    queryKey: [...keys.agentInbox(orgId, agentId), "messages", query.folder ?? "inbox", query.q ?? ""],
    queryFn: () => api.mail.inboxMessages(orgId, agentId, query),
    enabled,
    refetchInterval: 60_000,
    placeholderData: keepWithin(keys.agentInbox(orgId, agentId)),
  });
};

/** One message of the agent's mailbox; opening it marks it read, so the mailbox reads again. */
export const useAgentInboxMessage = (orgId: string, agentId: string, messageId: string | null) => {
  const api = useApi();
  const qc = useQueryClient();
  return useQuery({
    queryKey: [...keys.agentInbox(orgId, agentId), "message", messageId ?? ""],
    queryFn: async () => {
      const message = await api.mail.inboxMessage(orgId, agentId, messageId ?? "");
      void qc.invalidateQueries({ queryKey: keys.agentInbox(orgId, agentId), exact: true });
      return message;
    },
    enabled: Boolean(messageId),
  });
};

/** Make, take away, or make again the routine of the agent's mailbox; the mailbox and Rotinas read again. */
export function useAgentInboxAction(orgId: string, agentId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const done = () => invalidate(qc, keys.agentInbox(orgId, agentId), keys.routines(orgId));
  return {
    create: useMutation({
      mutationFn: (input: { local?: string | null; routine?: Api.AgentInboxRoutineText }) =>
        api.mail.createInbox(orgId, agentId, input),
      onSuccess: (inbox) => qc.setQueryData(keys.agentInbox(orgId, agentId), inbox),
      onSettled: done,
      // The card says why (the address is taken, or not valid).
      meta: { silent: true },
    }),
    restoreRoutine: useMutation({
      mutationFn: (routine?: Api.AgentInboxRoutineText) => api.mail.restoreInboxRoutine(orgId, agentId, routine),
      onSuccess: (inbox) => qc.setQueryData(keys.agentInbox(orgId, agentId), inbox),
      onSettled: done,
    }),
    remove: useMutation({
      mutationFn: () => api.mail.removeInbox(orgId, agentId),
      onSettled: done,
    }),
  };
}

/** Connect, rename or reconnect, and disconnect a mailbox; each refreshes every mailbox read. */
export function useMailAction(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: keys.mail(orgId) });
  return {
    connectImap: useMutation({
      mutationFn: (input: Api.MailImapInput) => api.mail.connectImap(orgId, input),
      onSuccess: done,
      // The form says why (wrong password, server not found…).
      meta: { silent: true },
    }),
    connectComposio: useMutation({
      mutationFn: (input: { provider: "gmail" | "outlook"; label?: string; accountId?: string; desktop?: boolean }) =>
        api.mail.connectComposio(orgId, input),
    }),
    startGoogle: useMutation({
      mutationFn: (input: { personal?: boolean; returnTo?: string } = {}) =>
        api.mail.startGoogle ? api.mail.startGoogle(orgId, input) : Promise.reject(new Error("unavailable")),
    }),
    migrateGoogle: useMutation({
      mutationFn: ({ accountId, connectionId }: { accountId: string; connectionId: string }) =>
        api.mail.migrateGoogle
          ? api.mail.migrateGoogle(orgId, accountId, connectionId)
          : Promise.reject(new Error("unavailable")),
      onSuccess: () => {
        void done();
        invalidate(qc, keys.connections(orgId), keys.access(orgId), keys.routines(orgId));
      },
    }),
    update: useMutation({
      mutationFn: ({ accountId, ...input }: Api.MailAccountUpdate & { accountId: string }) =>
        api.mail.update(orgId, accountId, input),
      onSuccess: done,
      meta: { silent: true },
    }),
    disconnect: useMutation({
      mutationFn: (accountId: string) => api.mail.disconnect(orgId, accountId),
      onSuccess: () => {
        void done();
        // Routines watching it and agents' rules change with it.
        invalidate(qc, keys.routines(orgId));
      },
    }),
  };
}

/** Saves an agent's level and rules for one mailbox. */
export function useSetAgentMail(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: ({ agentId, accountId, input }: { agentId: string; accountId: string; input: Api.AgentMailboxInput }) =>
      api.mail.setAgent(orgId, agentId, accountId, input),
    // The rules panel shows the error next to the rules.
    meta: { silent: true },
    onSuccess: (saved, { agentId }) => {
      qc.setQueryData<Api.AgentMailbox[]>(keys.agentMail(orgId, agentId), (list) =>
        list ? list.map((m) => (m.accountId === saved.accountId ? saved : m)) : list,
      );
      invalidate(qc, keys.mailAccounts(orgId), keys.scopes(orgId, agentId));
    },
  }));
}

// ── Calendar ─────────────────────────────────────────────────────────────────

export const useCalendar = (orgId: string, from: string, to: string, enabled = true) => {
  const api = useApi();
  return useQuery({
    queryKey: keys.calendarRange(orgId, from, to),
    queryFn: () => api.calendar.range(orgId, from, to),
    enabled,
    placeholderData: keepWithin(keys.org(orgId)),
  });
};

export function useCalendarAction(orgId: string) {
  return useRefreshOnSettled(
    keys.calendar(orgId),
    (
      api,
      action:
        | { type: "create"; input: Api.CalendarEventInput }
        | { type: "confirm" | "dismiss"; id: string }
        | {
            type: "update";
            id: string;
            patch: Api.CalendarEventPatch;
            series?: { scope: Api.SeriesScope; occurrenceStart: string };
          }
        | { type: "remove"; id: string; series?: { scope: Api.SeriesScope; occurrenceStart: string } }
        | { type: "respond"; id: string; status: "accepted" | "declined" },
    ): Promise<unknown> => {
      if (action.type === "create") return api.calendar.create(orgId, action.input);
      if (action.type === "respond") return api.calendar.respond(orgId, action.id, action.status);
      if (action.type === "update") return api.calendar.update(orgId, action.id, action.patch, action.series);
      if (action.type === "remove") return api.calendar.remove(orgId, action.id, action.series);
      if (action.type === "confirm") return api.calendar.confirmProposal(orgId, action.id);
      return api.calendar.dismissProposal(orgId, action.id);
    },
  );
}

/**
 * An event proposal's card in its conversation: Confirmar creates the event, Dispensar drops it, and the card says so
 * at once (others see it through `calendar.proposal.updated`).
 */
export function useCalendarProposal(orgId: string, where: { channelId: string; messageId: string }) {
  return useApiChange(
    async (api, { proposal, decision }: { proposal: Api.CalendarProposal; decision: "confirm" | "dismiss" }) => {
      if (decision === "confirm") await api.calendar.confirmProposal(orgId, proposal.id);
      else await api.calendar.dismissProposal(orgId, proposal.id);
      return { ...proposal, status: decision === "confirm" ? ("confirmed" as const) : ("dismissed" as const) };
    },
    (qc, proposal) => {
      cacheMessageMeta(qc, orgId, where.channelId, where.messageId, () => ({ calendarProposal: proposal }));
      invalidate(qc, keys.calendar(orgId));
    },
  );
}

/**
 * A report about the app an agent offered under its reply (`meta.feedbackOffer`): Send queues it in my name, Not now
 * puts it away, and the row says so at once (my other devices see it through `feedback_offer.updated`).
 */
export function useFeedbackOffer(
  orgId: string,
  where: { channelId: string; threadId?: string | null; messageId: string },
) {
  return useApiChange(
    (api, decision: "send" | "dismiss") => api.system.decideFeedbackOffer(orgId, where.messageId, decision),
    (qc, offer) => {
      cacheMessageMeta(qc, orgId, where.channelId, where.messageId, () => ({ feedbackOffer: offer }));
      if (where.threadId) void qc.invalidateQueries({ queryKey: keys.thread(orgId, where.channelId, where.threadId) });
    },
  );
}

// ── Agent access (tool tree) ─────────────────────────────────────────────────

/**
 * Every agent's access tree, one query per agent (the same cache as the agent
 * page): the matrix, "Quem pode usar" and the "who uses it" of Conectores.
 */
export function useAgentsAccess(orgId: string, agents: Api.Agent[], enabled = true) {
  const api = useApi();
  const queries = useQueries({
    queries: agents.map((a) => ({
      queryKey: keys.agentAccess(orgId, a.id),
      queryFn: () => api.access.get(orgId, a.id),
      enabled,
      retry: false,
    })),
  });
  const byAgent = new Map<string, Api.AgentAccess>();
  queries.forEach((q, i) => {
    const a = agents[i];
    if (a && q.data) byAgent.set(a.id, q.data);
  });
  return {
    byAgent,
    loading: queries.some((q) => q.isLoading),
    /** Some tree is being read again (cached ones may be from before a change on the server). */
    fetching: queries.some((q) => q.isFetching),
    /** The server has no access API (404). */
    unavailable: queries.some((q) => (q.error as { status?: number } | null)?.status === 404),
  };
}

/** The agent's tool tree. `retry: false`: a 404 means the backend doesn't have it yet. */
/** `others`: someone else's personal connection the agent holds comes too, with no scopes (it can only go off). */
export const useAgentAccess = (orgId: string, agentId: string, enabled = true, { others = false } = {}) =>
  useApiQuery(
    others ? [...keys.agentAccess(orgId, agentId), "others"] : keys.agentAccess(orgId, agentId),
    (api) => api.access.get(orgId, agentId, { others }),
    { enabled, retry: false },
  );

// ── Skills ───────────────────────────────────────────────────────────────────

/** The org library. `retry: false`: a 404 means the server doesn't have skills. */
export const useSkills = (orgId: string, enabled = true) =>
  useApiQuery(keys.skills(orgId), (api) => api.skills.list(orgId), { enabled, retry: false });

/**
 * The skills the person's own computers have, read again each time it is asked for (`enabled`, the install dialog
 * opening): a skill added there since shows. Each look reaches the computers, so never on focus. Older servers: none.
 */
export const useComputerSkills = (orgId: string, personal: boolean, enabled = true) =>
  useApiQuery(
    keys.computerSkills(orgId, personal),
    (api) => api.skills.computer?.(orgId, personal) ?? Promise.resolve({ computers: [] }),
    { enabled, retry: false, refetchOnWindowFocus: false },
  );

/** "Agentes melhoram as skills sozinhos" for the workspace; on when the server doesn't say (older servers). */
export const useSkillSettings = (orgId: string, enabled = true) =>
  useApiQuery(
    keys.skillSettings(orgId),
    (api) => api.skills.settings?.(orgId) ?? Promise.resolve({ agentsImprove: true }),
    { enabled, retry: false },
  );

export const useSkill = (orgId: string, id: string | null) =>
  useApiQuery(keys.skill(orgId, id ?? ""), (api) => api.skills.get(orgId, id ?? ""), { enabled: Boolean(id) });

export const useAgentSkills = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.agentSkills(orgId, agentId), (api) => api.skills.forAgent(orgId, agentId), {
    enabled,
    retry: false,
  });

/** Skills the agent made from its own how-tos ("Aprendizados"); empty on a server without them. */
export const useLearnedSkills = (orgId: string, agentId: string) =>
  useApiQuery(
    keys.learnedSkills(orgId, agentId),
    (api) => api.skills.learned?.(orgId, agentId) ?? Promise.resolve([]),
    { retry: false },
  );

/** Preview a reusable skill drafted from a completed run's steps. */
export const useRunSkillDraft = (orgId: string, runId: string | null, enabled = true) => {
  const api = useApi();
  return useQuery<Api.RunSkillDraft>({
    queryKey: keys.runSkillDraft(orgId, runId ?? ""),
    queryFn: () => {
      if (!api.skills.draftFromRun || !runId) {
        return Promise.reject(new ApiError(404, "not_found", "Run skill draft unavailable"));
      }
      return api.skills.draftFromRun(orgId, runId);
    },
    enabled: enabled && Boolean(runId),
    retry: false,
  });
};

/** Save a completed run as a reusable skill (`silent`: caller handles dialog inline error). */
export function useSaveRunSkill(orgId: string) {
  return useFormChange(
    (api, { runId, input }: { runId: string; input?: Api.SaveRunSkillInput }) => {
      if (!api.skills.saveFromRun) {
        return Promise.reject(new ApiError(404, "not_found", "Saving run as skill unavailable"));
      }
      return api.skills.saveFromRun(orgId, runId, input);
    },
    (qc, _saved, vars) => {
      void qc.invalidateQueries({ queryKey: keys.skills(orgId) });
      void qc.invalidateQueries({ queryKey: keys.runSkillDraft(orgId, vars.runId) });
      void qc.invalidateQueries({ queryKey: keys.agents(orgId) });
    },
  );
}

/** Resolve names locally so directory order and visibility apply on both server versions. */
export function useSkillUsage(orgId: string, enabled: boolean) {
  const api = useApi();
  const agents = useAgents(orgId, enabled).data;
  const usage = useApiQuery(keys.skillUsage(orgId), (client) => client.skills.usage?.(orgId) ?? Promise.resolve(null), {
    enabled: enabled && !!api.skills.usage,
    retry: false,
  });
  const legacy = !api.skills.usage || (usage.isSuccess && usage.data === null);
  const per = useQueries({
    queries: (enabled && legacy ? (agents ?? []) : []).map((a) => ({
      queryKey: keys.agentSkills(orgId, a.id),
      queryFn: () => api.skills.forAgent(orgId, a.id),
      retry: false,
    })),
  });
  const current = useMemo(() => {
    const result = new Map<string, { id: string; name: string }[]>();
    if (enabled && usage.isSuccess && usage.data) {
      const byAgent = new Map(usage.data.map((row) => [row.agentId, row.skillIds]));
      for (const { id, name } of agents ?? []) {
        for (const skill of byAgent.get(id) ?? []) addToGroup(result, skill, { id, name });
      }
    }
    return result;
  }, [enabled, usage.isSuccess, usage.data, agents]);
  if (!legacy) return current;
  const result = new Map<string, { id: string; name: string }[]>();
  per.forEach((q, i) => {
    const agent = agents?.[i];
    if (agent)
      for (const s of q.data ?? []) if (s.enabled) addToGroup(result, s.id, { id: agent.id, name: agent.name });
  });
  return result;
}

/** `silent`: the screen says every refusal itself (Instalar skill), so the app's own error toast stays out. */
export function useSkillAction(orgId: string, { silent = false } = {}) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    ...(silent ? { meta: { silent: true } } : {}),
    mutationFn: (
      action:
        | {
            type: "import";
            input: (
              | { url: string; list?: boolean; forAgentId?: string }
              | { zipBase64: string }
              | { artifactId: string; forAgentId?: string }
            ) & {
              personal?: boolean;
            };
            upload?: UploadOptions;
          }
        | { type: "importPicked"; url: string; paths: string[]; forAgentId?: string; personal?: boolean }
        | { type: "importComputer"; machineId: string; folders: string[]; personal?: boolean }
        | { type: "create"; input: Api.SkillInput }
        | { type: "update"; id: string; patch: Api.SkillPatch }
        | { type: "reimport"; id: string }
        | { type: "remove"; id: string }
        | { type: "revert"; id: string }
        | { type: "restore"; id: string }
        | { type: "updateFromSource" | "approveUpdate" | "dismissUpdate" | "reopenUpdate" | "undoUpdate"; id: string }
        | { type: "settings"; settings: Api.SkillSettings }
        | { type: "assign"; agentId: string; skills: { skillId: string; enabled: boolean }[] },
    ): Promise<unknown> => {
      switch (action.type) {
        case "import":
          return api.skills.import(orgId, action.input, action.upload);
        case "importPicked":
          return api.skills.importPicked(orgId, action.url, action.paths, action.forAgentId, action.personal);
        case "importComputer":
          return (
            api.skills.importComputer?.(orgId, action.machineId, action.folders, action.personal) ?? Promise.resolve([])
          );
        case "create":
          return api.skills.create(orgId, action.input);
        case "update":
          return api.skills.update(orgId, action.id, action.patch);
        case "reimport":
          return api.skills.reimport(orgId, action.id);
        case "remove":
          return api.skills.remove(orgId, action.id);
        case "assign":
          return api.skills.setForAgent(orgId, action.agentId, action.skills);
        case "revert":
          return api.skills.revert?.(orgId, action.id) ?? Promise.resolve();
        case "restore":
          return api.skills.restore?.(orgId, action.id) ?? Promise.resolve();
        case "updateFromSource":
        case "approveUpdate":
        case "dismissUpdate":
        case "reopenUpdate":
        case "undoUpdate":
          return api.skills[action.type]?.(orgId, action.id) ?? Promise.resolve();
        case "settings":
          return api.skills.saveSettings?.(orgId, action.settings) ?? Promise.resolve();
      }
    },
    // The library and every agent's lists (`keys.skills` is their prefix).
    onSettled: () => qc.invalidateQueries({ queryKey: keys.skills(orgId) }),
  }));
}

// ── Agent computer and Run code settings ─────────────────────────────────────

/**
 * "Quem pensa" (its owner or an admin; members don't load it). `pollMs`: asked again this often where no event
 * keeps it current (the onboarding opens no socket).
 */
export const useAgentBrain = (
  orgId: string,
  agentId: string,
  enabled = true,
  pollMs: number | false = false,
  /** The team's right hand's workspace AI (admins), under the same key so every invalidation reaches it. */
  scope?: Api.BrainScope,
) =>
  useApiQuery(
    scope ? [...keys.agentBrain(orgId, agentId), scope] : keys.agentBrain(orgId, agentId),
    (api) => api.agents.brain(orgId, agentId, scope),
    { enabled, retry: false, refetchInterval: pollMs },
  );

/** "Quem pensa" for an agent still being created ("Criar agente"): the workspace's computers and what each offers. */
export const useBrainMachines = (orgId: string) =>
  useApiQuery(keys.brainMachines(orgId), (api) => api.agents.brainMachines(orgId), { retry: false });

/** "Criar agente": what a new agent starts thinking with (ADR 0094), for whoever creates agents. */
export const useNewAgentSetup = (orgId: string, enabled = true) =>
  useApiQuery(keys.newAgentSetup(orgId), (api) => api.agents.newAgentSetup(orgId), { enabled, retry: false });

/** "Usar em outros agentes": what the setup would do to each agent, nothing kept; asked again when either changes. */
export const useSetupPreview = (orgId: string, setup: Api.AgentSetup | null, agentIds: readonly string[]) => {
  const api = useApi();
  return useQuery({
    queryKey: keys.setupPreview(orgId, JSON.stringify([setup, agentIds])),
    queryFn: () =>
      api.agents.applySetup(orgId, { setup: setup as Api.AgentSetup, agentIds: [...agentIds], preview: true }),
    enabled: setup !== null && agentIds.length > 0,
    retry: false,
    // Each run walks every agent through its rules: once per opening is enough.
    refetchOnWindowFocus: false,
  });
};

/** "Contas de IA": the viewer's AI accounts on every computer, and where they can add one. */
export const useAiAccounts = (orgId: string, enabled = true, pollMs: number | false = false) =>
  useApiQuery(keys.aiAccounts(orgId), (api) => api.machines.aiAccounts(orgId), { enabled, refetchInterval: pollMs });

/** Surgical AI plans cockpit (`docs/adr/doug-0171-surgical-plan-control.md`). */
export const useAiCockpit = (orgId: string, enabled = true) =>
  useApiQuery(keys.aiCockpit(orgId), (api) => api.agents.aiCockpit(orgId), { enabled, retry: false });

/** Update slot role, primary slot, stand-in model/effort, or guardrails on one account. */
export function useSetAccountPolicy(orgId: string) {
  return useApiChange(
    (api, v: { accountId: string; input: Api.AccountPolicyInput }) =>
      api.machines.setAccountPolicy(orgId, v.accountId, v.input),
    (qc) => invalidate(qc, keys.aiAccounts(orgId), keys.agentPages(orgId), keys.agents(orgId)),
  );
}

/** Batch-update chat, routine, handoff, reserve chain, or context limits across agents. */
export function useBatchAiCockpit(orgId: string) {
  return useApiChange(
    (api, input: Api.AiCockpitBatchInput) => api.agents.batchAiCockpit(orgId, input),
    (qc) => invalidate(qc, keys.aiAccounts(orgId), keys.agentPages(orgId), keys.agents(orgId), keys.aiStatus(orgId)),
  );
}

/** Dry-run stand-in queue simulator (0 tokens, read-only). */
export function useSimulateAiCockpit(orgId: string) {
  return useApiWrite((api, input: Api.AiCockpitSimulateInput) => api.agents.simulateAiCockpit(orgId, input));
}

/**
 * The viewer's AI accounts at their plan's limit with agents stopped on them (ADR doug-0003, addendum 2026-11-27).
 * The user event `ai.limit` and every change to the accounts refetch it; while one shows it reads again each minute,
 * so it goes by itself at its reset.
 */
export const useAiLimits = (orgId: string, enabled = true) =>
  useApiQuery(keys.aiLimits(orgId), (api) => api.machines.aiLimits(orgId), {
    enabled,
    retry: false,
    refetchInterval: (q) => ((q.state.data?.alerts.length ?? 0) > 0 ? 60_000 : false),
    refetchOnWindowFocus: true,
    meta: { quiet: true },
  });

/** "Usar … como backup": in one click, then the alerts and the accounts read again. */
export function useChooseBackup(orgId: string) {
  return useApiChange(
    (api, v: { accountId: string; backupId: string }) => api.machines.chooseBackup(orgId, v.accountId, v.backupId),
    (qc) => void qc.invalidateQueries({ queryKey: keys.aiAccounts(orgId) }),
  );
}

/**
 * ADR 0041 §2: a sign-in on the computer, asked every 2 s until it ends (done, failed or expired), through failed
 * reads too (`loginRead` says how long they may last).
 */
export const useAccountLogin = (orgId: string, machineId: string, loginId: string | null) => {
  const api = useApi();
  return useQuery({
    queryKey: keys.accountLogin(orgId, machineId, loginId ?? ""),
    queryFn: async ({ client, queryKey }) => {
      try {
        return await api.machines.accountLogin(orgId, machineId, loginId ?? "");
      } catch (error) {
        if (!loginReadPasses(error)) throw error;
        // The read before this one failed too: the run goes on from its first.
        const before = client.getQueryState(queryKey)?.error;
        throw new LoginReadError(error, before instanceof LoginReadError ? before.since : Date.now());
      }
    },
    enabled: loginId !== null,
    // Waiting from its start. With data, a read keeps the last error until an answer clears it, so a run of failed
    // reads adds up, and the block never drops back to loading meanwhile.
    initialData: loginId === null ? undefined : { state: "waiting" },
    retry: false,
    refetchInterval: (q) => (q.state.data && q.state.data.state !== "waiting" ? false : 2000),
    // The person is on Claude's page in another tab meanwhile.
    refetchIntervalInBackground: true,
  });
};

export const useComputer = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.computer(orgId, agentId), (api) => api.sandbox.computer(orgId, agentId), {
    enabled,
    retry: false,
    meta: { quiet: true },
  });

async function refreshTargets(qc: QueryClient, orgId: string, agentIds: string[]) {
  await Promise.all(
    [
      keys.machines(orgId),
      keys.agents(orgId),
      keys.aiStatus(orgId),
      keys.aiAccounts(orgId),
      keys.newAgentSetup(orgId),
      ...agentIds.flatMap((agentId) => [
        keys.computer(orgId, agentId),
        keys.agentDetail(orgId, agentId),
        keys.agentBrain(orgId, agentId),
        keys.agentDesktop(orgId, agentId),
        keys.agentBrowser(orgId, agentId),
      ]),
    ].map((queryKey) => qc.invalidateQueries({ queryKey })),
  );
}

export function useAssignComputerBatch(orgId: string, batches: ComputerBatch[]) {
  const api = useApi();
  const qc = useQueryClient();
  const [completed, setCompleted] = useState(0);
  const mutation = useMutation({
    meta: { silent: true },
    retry: false,
    mutationFn: async ({ machine, agents }: ComputerBatch) => {
      setCompleted(0);
      const failed: string[] = [];
      for (const agent of agents) {
        try {
          await api.sandbox.setTarget(orgId, agent.id, machine.id);
        } catch {
          failed.push(agent.id);
        }
        setCompleted((count) => count + 1);
      }
      await refreshTargets(
        qc,
        orgId,
        agents.map((agent) => agent.id),
      );
      return failed;
    },
  });
  const last = batches.find((batch) => batch.machine.id === mutation.variables?.machine.id);
  const failed = last?.agents.filter((agent) => mutation.data?.includes(agent.id)) ?? [];
  const retryBatch = last && failed.length ? { ...last, agents: failed } : undefined;
  const progress = mutation.isPending ? `${completed} / ${mutation.variables.agents.length}` : null;
  return { ...mutation, retryBatch, progress };
}

/** A connected machine for the agent, or none; the computer view follows the answer. */
export function useSetComputerTarget(orgId: string) {
  return useFormChange(
    (api, { agentId, machineId }: { agentId: string; machineId: string | null }) =>
      api.sandbox.setTarget(orgId, agentId, machineId),
    (qc, target, { agentId }) => {
      qc.setQueryData<Api.AgentComputer>(keys.computer(orgId, agentId), (old) => (old ? { ...old, target } : old));
      void refreshTargets(qc, orgId, [agentId]);
    },
  );
}

/** One connected machine for many agents at once; each moved agent's computer view and the list follow. */
export function useSetComputerTargets(orgId: string) {
  return useFormChange(
    (api, { machineId, agentIds }: { machineId: string | null; agentIds?: string[] }) =>
      api.sandbox.setTargets(orgId, machineId, agentIds),
    (qc, { target, updated }) => {
      for (const agentId of updated) {
        qc.setQueryData<Api.AgentComputer>(keys.computer(orgId, agentId), (old) => (old ? { ...old, target } : old));
        invalidate(qc, keys.computer(orgId, agentId));
      }
      invalidate(qc, keys.machines(orgId));
    },
  );
}

// ── Connected computers ─────────────────────────────────────────────────────

/** `pollMs`: also refetch this often (while waiting for a new machine to pair); events keep it live otherwise. */
export const useMachines = (orgId: string, enabled = true, pollMs: number | false = false) =>
  useApiQuery(keys.machines(orgId), (api) => api.machines.list(orgId), {
    enabled,
    retry: false,
    refetchInterval: pollMs,
    meta: { quiet: true },
  });

/** Whether this person's Chrome extension side panel is currently connected (`GET …/tab-link`). */
export const useTabLinkStatus = (orgId: string, enabled = true) => {
  const api = useApi();
  return useQuery({
    queryKey: keys.tabLinkStatus(orgId),
    queryFn: async () => (api.machines.tabLinkStatus ? api.machines.tabLinkStatus(orgId) : null),
    enabled: enabled && Boolean(api.machines.tabLinkStatus),
    retry: false,
    meta: { quiet: true },
  });
};

/** The person's own computers across their workspaces, and whether each is in this one (doug-0160). */
export const useAccountMachines = (orgId: string, enabled = true, pollMs: number | false = false) =>
  useApiQuery(keys.accountMachines(orgId), (api) => api.machines.accountMachines(orgId), {
    enabled,
    refetchInterval: pollMs,
    retry: false,
    meta: { quiet: true },
  });

/** People's own computers from their other workspaces brought into this one. */
export const useMachineLinks = (orgId: string, enabled = true) =>
  useApiQuery(keys.machineLinks(orgId), (api) => api.machines.links(orgId), {
    enabled,
    retry: false,
    meta: { quiet: true },
  });

/** Brings (`link: true`) or takes out one of the person's own computers from another workspace. */
export function useLinkMachine(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: ({ machineId, link }: { machineId: string; link: boolean }) =>
      link ? api.machines.link(orgId, machineId).then(() => undefined) : api.machines.unlink(orgId, machineId),
    onSettled: () => invalidate(qc, keys.accountMachines(orgId), keys.machineLinks(orgId)),
  }));
}

/**
 * Offline computers that agents wait for, and where they could move. While any is shown it refetches
 * every 30 s (and on focus); `machine.status` / `machine.agents_moved` events refresh it too.
 */
export const useMachineOutages = (orgId: string, enabled = true) =>
  useApiQuery(keys.machineOutages(orgId), (api) => api.machines.outages(orgId), {
    enabled,
    retry: false,
    refetchInterval: (q) => ((q.state.data?.outages.length ?? 0) > 0 ? 30_000 : false),
    refetchOnMount: unlessBooting,
    refetchOnWindowFocus: true,
    meta: { quiet: true },
  });

/**
 * A computer's line (who works on it, who waits, estimates). `computer.queue` events refetch it; while anything
 * waits it also refetches every 30 s, so the estimates keep counting down.
 */
export const useMachineQueue = (orgId: string, machineId: string | null | undefined, enabled = true) =>
  useApiQuery(keys.machineQueue(orgId, machineId ?? ""), (api) => api.machines.queue(orgId, machineId ?? ""), {
    enabled: enabled && Boolean(machineId),
    retry: false,
    refetchInterval: (q) => ((q.state.data?.waiting.length ?? 0) > 0 ? 30_000 : false),
    meta: { quiet: true },
  });

/** "Trocar computador": moves waiting agents off an offline computer; outages, agents, computers and chats follow. */
export function useMoveAgents(orgId: string) {
  return useFormChange(
    (api, { machineId, ...input }: Api.MoveAgentsInput & { machineId: string }) =>
      api.machines.moveAgents(orgId, machineId, input),
    (qc) => {
      invalidate(qc, keys.machines(orgId), keys.agents(orgId), keys.computers(orgId));
      // Every conversation's messages (the waiting cards change).
      void qc.invalidateQueries({
        predicate: (q) =>
          q.queryKey[0] === "org" &&
          q.queryKey[1] === orgId &&
          q.queryKey[2] === "channel" &&
          q.queryKey[4] === "messages",
      });
    },
  );
}

/** `/conectar?code=`: the computer that made this code (ADR 0036 §5). */
export const useMachineDevice = (userCode: string, enabled = true) =>
  useApiQuery(keys.machineDevice(userCode), (api) => api.machines.device(userCode), {
    enabled: enabled && userCode.length > 0,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    meta: { quiet: true },
  });

/** "Conectar": the computer joins `orgId`; the list refreshes. */
export function useConfirmDevice() {
  return useFormChange(
    (api, input: { orgId: string; userCode: string; name?: string }) =>
      api.machines.confirmDevice(input.orgId, input.userCode, input.name ? { name: input.name } : {}),
    (qc, _m, input) => void qc.invalidateQueries({ queryKey: keys.machines(input.orgId) }),
  );
}

/** "Não fui eu". */
export function useDenyDevice() {
  return useApiWrite((api, userCode: string) => api.machines.denyDevice(userCode), { silent: true });
}

/** The newest desktop app build (`null`: none published, or the server can't read releases). */
export const useDesktopLatest = (target: string, arch: string, enabled = true) =>
  useApiQuery(keys.desktopLatest(target, arch), (api) => api.machines.desktopLatest(target, arch), {
    enabled,
    retry: false,
    staleTime: 5 * 60_000,
    meta: { quiet: true },
  });

/** Pauses a computer from the apps (`until` null: until resumed) or resumes it; the list follows at once. */
export function useMachinePause(orgId: string) {
  return useFormChange(
    (api, { machineId, input }: { machineId: string; input: { until: string | null } | "resume" }) =>
      api.machines.setPause(orgId, machineId, input),
    (qc, paused, { machineId }) => {
      qc.setQueryData<Api.Machine[]>(keys.machines(orgId), (list) =>
        list?.map((m) => (m.id === machineId ? { ...m, paused: paused ?? { paused: false } } : m)),
      );
      invalidate(qc, keys.devices(orgId), keys.aiAccounts(orgId));
      void qc.invalidateQueries({
        predicate: (q) =>
          q.queryKey[0] === "org" && q.queryKey[1] === orgId && q.queryKey[2] === "agent" && q.queryKey[4] === "brain",
      });
    },
  );
}

/** Removes a folder (for everyone or one agent) or turns a tool off; the machine follows. */
export function useReduceMachineAccess(orgId: string) {
  return useFormChange(
    (api, { machineId, ...input }: Api.MachineAccessReduce & { machineId: string }) =>
      api.machines.reduceAccess(orgId, machineId, input),
    (qc, access, { machineId }) => {
      qc.setQueryData<Api.Machine[]>(keys.machines(orgId), (list) =>
        list?.map((m) => (m.id === machineId ? { ...m, access } : m)),
      );
    },
  );
}

/**
 * One click where a tool is off on a computer: its owner turns it on (`allow`), anyone else asks them (`ask`). The
 * machines and devices lists refetch so every screen that waited on it moves on.
 */
export function useAllowMachineTool(orgId: string) {
  return useFormChange(
    async (api, { machineId, tool, ask }: { machineId: string; tool: Api.MachineTool; ask?: boolean }) => {
      if (!ask) return api.machines.allowTool(orgId, machineId, tool);
      await api.machines.askTool(orgId, machineId, tool);
      return null;
    },
    (qc, access, { machineId }) => {
      if (access)
        qc.setQueryData<Api.Machine[]>(keys.machines(orgId), (list) =>
          list?.map((m) => (m.id === machineId ? { ...m, access } : m)),
        );
      invalidate(qc, keys.machines(orgId), keys.devices(orgId));
    },
  );
}

/** What a computer's coding CLIs decide: its row, every agent's "Quem pensa" and the plans' panels. */
function invalidateClis(qc: ReturnType<typeof useQueryClient>, orgId: string) {
  invalidate(qc, keys.machines(orgId), keys.agentPages(orgId), keys.aiAccounts(orgId));
}

/** "Já instalei, verificar de novo": the computer reads its PATH again and looks for its coding CLIs now. */
export function useCheckMachineClis(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (machineId: string) => api.machines.checkClis(orgId, machineId),
    meta: { silent: true },
    onSettled: () => invalidateClis(qc, orgId),
  }));
}

/**
 * Installing a coding CLI on a computer, for the person who paired it (`on`): where it stands, asked every 1.5 s while
 * it runs; once it ends, what thinks for the agents is asked again (the computer has already looked again).
 */
export function useCliInstall(orgId: string, machineId: string | null, tool: Api.InstallableCli, on: boolean) {
  const api = useApi();
  const qc = useQueryClient();
  const key = keys.cliInstall(orgId, machineId ?? "", tool);
  const state = useQuery({
    queryKey: key,
    queryFn: () => api.machines.cliInstall(orgId, machineId ?? "", tool, "status"),
    enabled: on && machineId !== null,
    retry: false,
    refetchInterval: (q) => (q.state.data?.install?.state === "running" ? CLI_INSTALL_POLL_MS : false),
    meta: { quiet: true },
  });
  const ended = state.data?.install && state.data.install.state !== "running" ? state.data.install.state : null;
  useEffect(() => {
    if (ended) invalidateClis(qc, orgId);
  }, [ended, qc, orgId]);
  const start = useMutation({
    mutationFn: () => api.machines.cliInstall(orgId, machineId ?? "", tool, "start"),
    meta: { silent: true },
    onSuccess: (data) => qc.setQueryData(key, data),
  });
  const cancel = useMutation({
    mutationFn: () => api.machines.cliInstall(orgId, machineId ?? "", tool, "cancel"),
    meta: { silent: true },
    onSuccess: (data) => qc.setQueryData(key, data),
  });
  const ask = useMutation({
    mutationFn: () => api.machines.askCliInstall(orgId, machineId ?? "", tool),
    meta: { silent: true },
  });
  return { install: on ? (state.data?.install ?? null) : null, start, cancel, ask };
}

export function useMachineAction(orgId: string) {
  return useFormChange(
    (api, input: { machineId: string; action: "rename"; name: string } | { machineId: string; action: "remove" }) =>
      input.action === "rename"
        ? api.machines.rename(orgId, input.machineId, input.name).then(() => undefined)
        : api.machines.remove(orgId, input.machineId),
    (qc, _r, input) => {
      qc.setQueryData<Api.Machine[]>(keys.machines(orgId), (list) =>
        input.action === "remove"
          ? list?.filter((m) => m.id !== input.machineId)
          : list?.map((m) => (m.id === input.machineId ? { ...m, name: input.name } : m)),
      );
      invalidate(qc, keys.machines(orgId));
      // Agents on a removed machine are left with no computer; a renamed one shows its new name.
      invalidate(qc, keys.computers(orgId));
    },
  );
}

/** The server's own computer in this organization; null when the server has none or doesn't serve it. */
export const useHostComputer = (orgId: string, enabled = true) =>
  useApiQuery(keys.hostComputer(orgId), (api) => api.machines.host(orgId), {
    enabled,
    retry: false,
    meta: { quiet: true },
  });

/**
 * The workspace's own computer on its way (ADR 0056 §10): `machine.provisioning` events keep it live in the
 * org shell; `pollMs` where no socket is open (the onboarding), a time or one picked from the last answer.
 */
export const useComputerSetup = (
  orgId: string,
  enabled = true,
  pollMs: number | false | ((setup: Api.ComputerSetup | undefined) => number | false) = false,
) => {
  const api = useApi();
  const qc = useQueryClient();
  return useQuery({
    queryKey: keys.computerSetup(orgId),
    queryFn: async () =>
      newerSetup(qc.getQueryData(keys.computerSetup(orgId)), await api.machines.computerSetup(orgId)),
    enabled: enabled && orgId.length > 0,
    retry: false,
    refetchInterval: typeof pollMs === "function" ? (query) => pollMs(query.state.data) : pollMs,
    // Events keep it current; a reconnect asks again (what came while offline is gone).
    staleTime: 5 * 60_000,
    meta: { quiet: true },
  });
};

/** "Usar o computador deste servidor": it comes back in the list and connects at its next sync. */
export function useHostComputerOn(orgId: string) {
  return useFormChange(
    (api) => api.machines.hostOn(orgId),
    (qc, state) => {
      qc.setQueryData(keys.hostComputer(orgId), state);
      invalidate(qc, keys.machines(orgId));
    },
  );
}

// ── Wiki ─────────────────────────────────────────────────────────────────────

/** Every page (titles, folders, tags): the tree, `[[link]]` resolution, ⌘K. */
export const useWikiTree = (orgId: string, enabled = true) =>
  useApiQuery(keys.wikiTree(orgId), (api) => api.wiki.tree(orgId), { enabled, staleTime: 30_000 });

export const useWikiPage = (orgId: string, slug: string | null) =>
  useApiQuery(keys.wikiPage(orgId, slug ?? ""), (api) => api.wiki.get(orgId, slug ?? ""), {
    enabled: slug !== null && slug !== "",
    retry: false,
  });

export const useWikiHistory = (orgId: string, slug: string, enabled: boolean) =>
  useApiQuery(keys.wikiHistory(orgId, slug), (api) => api.wiki.history(orgId, slug), { enabled });

export const useWikiGraph = (orgId: string, enabled: boolean) =>
  useApiQuery(keys.wikiGraph(orgId), (api) => api.wiki.graph(orgId), { enabled });

/** What the agents read most in the last 7 days (the wiki's home). */
export const useWikiReads = (orgId: string, enabled = true) =>
  useApiQuery(keys.wikiReads(orgId), (api) => api.wiki.reads(orgId), { enabled, staleTime: 60_000 });

export function useWikiAction(orgId: string) {
  return useFormChange(
    (
      api,
      action:
        | { type: "create"; input: Api.WikiPageInput }
        | { type: "update"; slug: string; input: Api.WikiUpdateInput }
        | { type: "rename"; slug: string; title: string }
        | { type: "move"; slug: string; folder: string }
        | { type: "lock"; slug: string; locked: boolean }
        | { type: "pin"; slug: string; pinned: boolean }
        | { type: "context"; slug: string; on: boolean }
        | { type: "audience"; slug: string; access: WikiAccess }
        | { type: "who"; slug: string; audience: WikiAccess["audience"] }
        | {
            type: "append";
            slug: string;
            text: string;
            source: { kind: "message"; channelId: string; messageId: string };
          },
    ): Promise<Api.WikiPage> => {
      switch (action.type) {
        case "create":
          return api.wiki.create(orgId, action.input);
        case "update":
          return api.wiki.update(orgId, action.slug, action.input);
        case "rename":
          return api.wiki.rename(orgId, action.slug, action.title);
        case "move":
          return api.wiki.move(orgId, action.slug, action.folder);
        case "lock":
          return api.wiki.lock(orgId, action.slug, action.locked);
        case "pin":
          return api.wiki.pin(orgId, action.slug, action.pinned);
        case "context":
          return api.wiki.context(orgId, action.slug, action.on);
        case "audience":
          return api.wiki.audience(orgId, action.slug, action.access);
        case "who":
          return api.wiki.audience(orgId, action.slug, { audience: action.audience });
        case "append":
          return api.wiki.append(orgId, action.slug, { text: action.text, source: action.source });
      }
    },
    (qc, page) => {
      qc.setQueryData(keys.wikiPage(orgId, page.slug), page);
      invalidate(qc, keys.wiki(orgId));
    },
  );
}

/** The wiki's Lixeira: pages deleted in the last 30 days. */
export const useWikiTrash = (orgId: string, enabled = true) =>
  useApiQuery(keys.wikiTrash(orgId), (api) => api.wiki.trash(orgId), { enabled });

/** Delete, restore or purge many pages, or set their agents: the whole wiki is read again after. */
export function useWikiBulk(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    meta: { silent: true },
    mutationFn: async (
      action:
        | { type: "delete"; target: Api.WikiBulkTarget }
        | { type: "restore"; ids: string[] }
        | { type: "purge"; ids?: string[] }
        | { type: "agents"; ids: string[]; agentIds: string[] | null },
    ) => {
      // One shape for every action: how many changed, how many this person couldn't reach, and which failed.
      const none: Api.WikiBulkFailed = [];
      switch (action.type) {
        case "delete": {
          const r = await api.wiki.removeMany(orgId, action.target);
          return { count: r.deleted, kept: r.kept, failed: none };
        }
        case "restore": {
          const r = await api.wiki.restoreMany(orgId, action.ids);
          return { count: r.restored, kept: r.kept, failed: r.failed };
        }
        case "purge": {
          const r = await api.wiki.purge(orgId, action.ids);
          return { count: r.purged, kept: r.kept, failed: none };
        }
        case "agents": {
          const r = await api.wiki.setAgents(orgId, action.ids, action.agentIds);
          return { count: r.changed, kept: 0, failed: r.failed };
        }
      }
    },
    onSettled: () => invalidate(qc, keys.wiki(orgId)),
  });
}

/** A wiki folder's audience and the closest limited folder above it. */
export function useWikiFolderAudience(orgId: string, folder: string, enabled = true) {
  return useApiQuery(
    [...keys.wiki(orgId), "folder-audience", folder],
    (api) => api.wiki.folderAudience(orgId, folder),
    { enabled },
  );
}

/** Saves a folder's audience: it reaches its pages, so everything in the wiki is read again. */
export function useSetWikiFolderAudience(orgId: string) {
  return useApiChange(
    (api, input: { folder: string; access: WikiAccess }) =>
      api.wiki.setFolderAudience(orgId, input.folder, input.access),
    (qc) => invalidate(qc, keys.wiki(orgId)),
  );
}

// ── GIFs (ADR 0091) ─────────────────────────────────────────────────────────

/** What a search box holds, once it has been still for `ms` (at once when it is emptied). */
export function useSettled(value: string, ms: number) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (value === settled) return;
    const timer = setTimeout(() => setSettled(value), value.trim() ? ms : 0);
    return () => clearTimeout(timer);
  }, [value, settled, ms]);
  return settled;
}

/**
 * The picker's GIF search, a page at a time (`fetchNextPage` while `hasNextPage`): free text, a category, or
 * neither (what is trending), in the person's language (`lang`, two letters). Off while `enabled` is false or this
 * client has no GIF search. A search is kept a few minutes: going back to a chip shows it at once.
 */
export function useGifSearch(
  orgId: string,
  search: { q: string; category: Api.GifCategory | null; lang: string },
  enabled = true,
) {
  const api = useApi();
  const q = search.q.trim();
  // Free text wins: a chip only searches with an empty box.
  const category = q ? null : search.category;
  return useInfiniteQuery({
    queryKey: keys.gifSearch(orgId, q, category, search.lang),
    queryFn: ({ pageParam }) =>
      part(api, "gifs").search(orgId, {
        ...(q ? { q } : {}),
        ...(category ? { category } : {}),
        offset: pageParam,
        limit: GIF_PAGE,
        lang: search.lang,
      }),
    initialPageParam: 0,
    getNextPageParam: (page) => page.next ?? undefined,
    enabled: enabled && Boolean(api.gifs),
    staleTime: 5 * 60_000,
    // The words already on screen stay while the next search loads (no flash of the empty state).
    placeholderData: keepWithin(keys.org(orgId)),
  });
}

// ── Databases (ADR 0039) ────────────────────────────────────────────────────

/** The organization's databases (no passwords), with the agents that read each. */
export const useDatabases = (orgId: string, enabled = true) =>
  useApiQuery(keys.databaseList(orgId), (api) => api.databases.list(orgId), {
    enabled,
    staleTime: 30_000,
    retry: false,
  });

/** A database's tables (the rules' table picker); on a whole server, of `database` (default: the sample). */
export const useDatabaseTables = (orgId: string, connectionId: string | null, database?: string) =>
  useApiQuery(
    keys.databaseTables(orgId, connectionId ?? "", database),
    (api) => api.databases.tables(orgId, connectionId ?? "", database),
    { enabled: Boolean(connectionId), staleTime: 5 * 60_000, retry: false },
  );

/** A whole-server connection's databases; `refresh()` reads the list again on the server. */
export const useServerDatabases = (orgId: string, connectionId: string, enabled = true) => {
  const api = useApi();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: keys.serverDatabases(orgId, connectionId),
    queryFn: () => api.databases.serverDatabases(orgId, connectionId),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const refresh = useMutation({
    mutationFn: () => api.databases.serverDatabases(orgId, connectionId, true),
    onSuccess: (names) => qc.setQueryData(keys.serverDatabases(orgId, connectionId), names),
  });
  return { ...query, refresh };
};

/** An agent's access and rules per database. */
export const useAgentDatabases = (orgId: string, agentId: string, enabled = true) =>
  useApiQuery(keys.agentDatabases(orgId, agentId), (api) => api.databases.agent(orgId, agentId), {
    enabled,
    retry: false,
  });

/** Connect, rename or reconnect, and disconnect a database; each refreshes every database read. */
export function useDatabaseAction(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: keys.databases(orgId) });
  return {
    connect: useMutation({
      mutationFn: (input: Api.DatabaseConnectionInput) => api.databases.connect(orgId, input),
      onSuccess: done,
      // The form says why (wrong password, server not reachable…).
      meta: { silent: true },
    }),
    update: useMutation({
      mutationFn: ({
        connectionId,
        ...input
      }: Api.DatabaseConnectionInput & { connectionId: string; offActions?: Api.DatabaseActionName[] }) =>
        api.databases.update(orgId, connectionId, input),
      onSuccess: done,
      meta: { silent: true },
    }),
    disconnect: useMutation({
      mutationFn: (connectionId: string) => api.databases.disconnect(orgId, connectionId),
      onSuccess: done,
    }),
  };
}

/** Saves an agent's access and rules for one database. */
export function useSetAgentDatabase(orgId: string) {
  return useFormChange(
    (
      api,
      {
        agentId,
        connectionId,
        input,
      }: {
        agentId: string;
        connectionId: string;
        input: Api.AgentDatabaseInput;
      },
    ) => api.databases.setAgent(orgId, agentId, connectionId, input),
    (qc, saved, { agentId }) => {
      qc.setQueryData<Api.AgentDatabase[]>(keys.agentDatabases(orgId, agentId), (list) =>
        list ? list.map((d) => (d.connectionId === saved.connectionId ? saved : d)) : list,
      );
      invalidate(qc, keys.databaseList(orgId), keys.scopes(orgId, agentId));
    },
  );
}

/** `/autorizar?req=`: the app asking and the workspaces it could get (ADR 0119). Asked once: it answers once. */
export const useAppConsent = (requestId: string) =>
  useApiQuery(keys.appConsent(requestId), (api) => api.apps.consent(requestId), {
    enabled: requestId.length > 0,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    meta: { quiet: true },
  });

/** Permitir or Cancelar on the consent page; the page goes to `redirectTo` once. */
export function useDecideAppConsent(requestId: string) {
  return useFormChange(
    (api, input: Api.AppConsentDecision) => api.apps.decide(requestId, input),
    (qc, _r, input) => {
      if (input.orgId) void qc.invalidateQueries({ queryKey: ["org", input.orgId, "apps"] });
    },
  );
}

/** Settings → AI apps. `pollMs`: also refetch this often (while waiting for an app to connect). */
export const useApps = (orgId: string, all = false, pollMs: number | false = false) =>
  useApiQuery(keys.apps(orgId, all), (api) => api.apps.list(orgId, all), { refetchInterval: pollMs });

/** Desconectar an app, Revogar a token, Criar token: both lists refresh. */
export function useAppActions(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const done = () => void qc.invalidateQueries({ queryKey: ["org", orgId, "apps"] });
  return {
    disconnect: useMutation({ mutationFn: (grantId: string) => api.apps.disconnect(orgId, grantId), onSuccess: done }),
    revokeToken: useMutation({
      mutationFn: (grantId: string) => api.apps.revokeToken(orgId, grantId),
      onSuccess: done,
    }),
    createToken: useMutation({
      mutationFn: (input: Api.PersonalTokenInput) => api.apps.createToken(orgId, input),
      meta: { silent: true },
      onSuccess: done,
    }),
  };
}

/** Settings › Integrations (ADR 0251): the workspace's integration apps. */
export const useIntegrationApps = (orgId: string, enabled = true) =>
  useApiQuery(keys.integrationApps(orgId), (api) => api.integrationApps.list(orgId), { enabled });

/** Make, change, rotate and remove integration apps; what shows once comes back in each answer. */
export function useIntegrationAppActions(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const done = () => void qc.invalidateQueries({ queryKey: keys.integrationApps(orgId) });
  const silent = { meta: { silent: true }, onSuccess: done };
  return {
    create: useMutation({
      mutationFn: (input: Api.IntegrationAppInput) => api.integrationApps.create(orgId, input),
      ...silent,
    }),
    update: useMutation({
      mutationFn: (v: { appId: string; input: Partial<Api.IntegrationAppInput> }) =>
        api.integrationApps.update(orgId, v.appId, v.input),
      ...silent,
    }),
    newToken: useMutation({ mutationFn: (appId: string) => api.integrationApps.newToken(orgId, appId), ...silent }),
    revokeToken: useMutation({
      mutationFn: (appId: string) => api.integrationApps.revokeToken(orgId, appId),
      ...silent,
    }),
    newWebhookSecret: useMutation({
      mutationFn: (appId: string) => api.integrationApps.newWebhookSecret(orgId, appId),
      ...silent,
    }),
    remove: useMutation({ mutationFn: (appId: string) => api.integrationApps.remove(orgId, appId), ...silent }),
  };
}

/** Device events invalidate the machines key. Guides also poll while a phone is being connected. */
export const useDevices = (orgId: string, pollMs: number | false = false, enabled = true) =>
  useApiQuery(keys.devices(orgId), (api) => api.devices.list(orgId), {
    enabled: enabled && orgId !== "",
    retry: false,
    refetchInterval: pollMs,
    meta: { quiet: true },
  });

/** The web reports errors locally and refreshes in the background on success. */
export function useDeviceChange<I, O>(orgId: string, run: (devices: ApiClient["devices"], input: I) => Promise<O>) {
  return useSilentChange(keys.machines(orgId), (api, input: I) => run(api.devices, input));
}

/**
 * While a phone guide waits for a phone on `machineId` (`on`), asks that computer now and every 20 s to also look for
 * a plugged phone it has no driver for: adb never lists one, and the computer looks only while asked.
 */
export function useLookForPhones(orgId: string, machineId: string | null, on: boolean) {
  const api = useApi();
  useEffect(() => {
    if (!on || !machineId) return;
    const look = () => void api.devices.lookForPhones(orgId, machineId).catch(() => undefined);
    look();
    const id = setInterval(look, PHONE_LOOK_MS);
    return () => clearInterval(id);
  }, [api, orgId, machineId, on]);
}

/**
 * The iPhones `machineId` (a Mac) offers over Wi-Fi, asked while `on` (its page or the iPhone guide is open, for who
 * may manage it): one is picked with `pick`, and the devices refetch so it shows up among the Mac's phones.
 */
export function useWifiIphones(orgId: string, machineId: string | null, on: boolean) {
  const api = useApi();
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: keys.wifiIphones(orgId, machineId ?? ""),
    queryFn: () => api.devices.wifiIphones(orgId, machineId ?? ""),
    enabled: on && machineId !== null,
    retry: false,
    refetchInterval: WIFI_IPHONES_POLL_MS,
    meta: { quiet: true },
  });
  const pick = useMutation({
    mutationFn: (serial: string) => api.devices.pickIphoneOverWifi(orgId, machineId ?? "", serial),
    meta: { silent: true },
    onSuccess: (data) => {
      qc.setQueryData(keys.wifiIphones(orgId, machineId ?? ""), data);
      invalidate(qc, keys.devices(orgId));
    },
  });
  return { available: on ? (list.data?.available ?? []) : [], pick };
}

/**
 * The iPhone guide's Developer Mode step asks its Mac: `look` reads the iPhone again now (the devices refetch once it
 * answered), `openXcode` opens Xcode there, which shows the switch on a plugged iPhone that hides it.
 */
export function useIphoneDevMode(orgId: string, machineId: string | null) {
  const api = useApi();
  const qc = useQueryClient();
  const look = useMutation({
    mutationFn: () => api.devices.lookForPhones(orgId, machineId ?? ""),
    meta: { silent: true },
    onSettled: () => qc.invalidateQueries({ queryKey: keys.devices(orgId) }),
  });
  const openXcode = useMutation({
    mutationFn: () => api.devices.openXcode(orgId, machineId ?? ""),
    meta: { silent: true },
  });
  return { look, openXcode };
}

/**
 * A Mac fixing its own Xcode for the iPhone guide (`on`: the guide shows the Xcode step to who may manage the Mac):
 * where the last fix stands, asked every 1.5 s while macOS's password window is open or the commands run. Once done,
 * the devices refetch: the Mac has already looked at Xcode again.
 */
export function useXcodeFix(orgId: string, machineId: string | null, on: boolean) {
  const api = useApi();
  const qc = useQueryClient();
  const key = keys.xcodeFix(orgId, machineId ?? "");
  const state = useQuery({
    queryKey: key,
    queryFn: () => api.devices.xcodeFix(orgId, machineId ?? ""),
    enabled: on && machineId !== null,
    retry: false,
    refetchInterval: (q) => (xcodeFixLive(q.state.data?.fix) ? XCODE_FIX_POLL_MS : false),
    meta: { quiet: true },
  });
  const done = state.data?.fix?.state === "done";
  useEffect(() => {
    if (done) void qc.invalidateQueries({ queryKey: keys.devices(orgId) });
  }, [done, qc, orgId]);
  const start = useMutation({
    mutationFn: (kind: "select" | "update") => api.devices.startXcodeFix(orgId, machineId ?? "", kind),
    meta: { silent: true },
    onSuccess: (data) => qc.setQueryData(key, data),
  });
  const cancel = useMutation({
    mutationFn: () => api.devices.cancelXcodeFix(orgId, machineId ?? ""),
    meta: { silent: true },
    onSuccess: (data) => qc.setQueryData(key, data),
  });
  return { view: on ? state.data : undefined, start, cancel };
}

/**
 * Where a Wi-Fi pairing that `started` stands (bring your own devices), asked every 1.5 s while the computer looks
 * for the phone, pairs or connects it. Another try, another computer or leaving the screen stops it on the computer.
 * The QR comes only with the start, so it is kept from there.
 */
export function useWifiPairState(orgId: string, machineId: string | null, started: Api.WifiPairing | undefined) {
  const api = useApi();
  const id = started && wifiPairLive(started) ? started.id : null;
  const state = useQuery({
    queryKey: ["wifi-pair-state", orgId, machineId, id],
    queryFn: () => api.devices.wifiPairing(orgId, machineId ?? "", id ?? ""),
    enabled: id !== null && machineId !== null,
    gcTime: 0,
    retry: false,
    refetchInterval: (q) => (wifiPairLive(q.state.data ?? started) ? WIFI_PAIR_POLL_MS : false),
    meta: { quiet: true },
  });
  useEffect(() => {
    if (!id || !machineId) return;
    return () => void api.devices.cancelWifiPairing(orgId, machineId, id).catch(() => undefined);
  }, [api, orgId, machineId, id]);
  return started && state.data ? { ...state.data, qr: started.qr } : started;
}

/**
 * The agents I write to (the last 30 days), first the most and first the latest. Asked again after a message of mine
 * (`cacheSent` marks it stale), else at most every ten minutes; nothing from an older server, where the caller goes by
 * the latest conversations.
 */
export const useMostTalkedAgents = (orgId: string, enabled = true) =>
  useApiQuery(keys.mostTalkedAgents(orgId), (api) => api.dms.mostTalked(orgId), {
    enabled,
    staleTime: 10 * 60_000,
    retry: false,
  });
