import { type QueryClient, type QueryKey, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import {
  movedInPlan,
  PORTAL_COLUMNS,
  type PortalMove,
  portalBoardCards,
  portalListAcross,
  portalOrderAt,
  rememberPortalClientNames,
  renumberedInPlan,
} from "../lib/portal";
import { firstRow, orderedRows, revise } from "../lib/row-lookup";
import {
  previewEdits,
  refreshAfterEdits as refresh,
  useApiMutation,
  useApiQuery,
  useApiWrite,
  useFormChange,
  useRefreshOnSettled,
} from "./api-hooks";
import type { ApiClient } from "./client";
import { useApi } from "./context";
import { ApiError } from "./http";
import { keys } from "./keys";
import type {
  PortalApprovalChannel,
  PortalBoard,
  PortalBoardCard,
  PortalBoardMode,
  PortalCard,
  PortalCardInput,
  PortalClientColor,
  PortalColumn,
  PortalItemEdit,
  PortalJob,
  PortalLabelColor,
  PortalListKind,
  PortalMadeAs,
  PortalOverview,
  PortalPlan,
  PortalPolicy,
  PortalSendInput,
  PortalWeek,
} from "./types";

/** The portal changes when clients act there, with no event to this server: an open page reads it again this often. */
export const PORTAL_REFRESH_MS = 60_000;
/** How often a send still going is asked about. */
export const PORTAL_JOB_POLL_MS = 2000;

/** Whether an error is the server saying it has no approval portal (404 `portal.off`): nothing to retry. */
export const isPortalOff = (error: unknown) => error instanceof ApiError && error.code === "portal.off";

function required<T>(value: T | undefined, message = "This server has no approval portal"): T {
  if (!value) throw new ApiError(404, "portal.off", message);
  return value;
}

const portalOf = (api: ApiClient) => required(api.portal);
const refreshPortal = (qc: QueryClient, orgId: string) => refresh(qc, keys.portal(orgId));

// Background reads stop polling when this server has no portal.
const periodic = {
  refetchInterval: (q: { state: { error: unknown } }) => (isPortalOff(q.state.error) ? false : PORTAL_REFRESH_MS),
  retry: false,
  meta: { quiet: true },
} as const;

// A refusal may mean the board changed elsewhere. Wait for the refresh either way.
function usePortalChange<Input, Result>(
  orgId: string,
  change: (portal: NonNullable<ApiClient["portal"]>, input: Input) => Promise<Result>,
) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: Input) => change(portalOf(api), input),
    meta: { silent: true },
    onSettled: () => refreshPortal(qc, orgId),
  }));
}

type Finish = (ok: boolean) => void;

function previews<Value extends object>() {
  const start = previewEdits<Value>();
  function options<Input>(
    qc: QueryClient,
    key: QueryKey,
    refreshKey: QueryKey,
    edit: (before: Value, input: Input, at: number) => Value,
    remember?: (value: Value) => void,
  ) {
    return {
      meta: { silent: true },
      onMutate: async (input: Input) => {
        await qc.cancelQueries({ queryKey: key });
        const at = Date.now();
        return { finish: start(qc, key, (value) => edit(value, input, at), remember) };
      },
      onSettled: (
        _reply: unknown,
        error: Error | null,
        _input: Input,
        context: { finish: Finish | undefined } | undefined,
      ) => {
        context?.finish?.(error === null);
        return refresh(qc, refreshKey);
      },
    };
  }
  return { start, options };
}

const previewPlan = previews<PortalPlan>();
const previewBoard = previews<PortalBoard>();
const previewOverview = previews<PortalOverview>();

/** What an approved design piece does for each client (doug-0010 §8): `portal` unless the team set `direct`. */
export const usePortalAfterApprove = (orgId: string, enabled = true) =>
  useApiQuery(
    [...keys.portal(orgId), "after-approve"] as const,
    async (api) => {
      const read = portalOf(api).clientSettings;
      const rows = read ? (await read(orgId)).settings : [];
      return new Map(rows.map((r) => [r.client, r.afterApprove] as const));
    },
    { enabled: enabled && Boolean(orgId), retry: false, meta: { quiet: true } },
  );

export function useSetPortalAfterApprove(orgId: string) {
  return useRefreshOnSettled(
    [...keys.portal(orgId), "after-approve"],
    (api, { client, afterApprove }: { client: string; afterApprove: "portal" | "direct" }) =>
      required(portalOf(api).setAfterApprove)(orgId, client, afterApprove),
  );
}

/** Every screen names a client through `portalClientName`: the team's names come with the overview on screen. */
const withClientNames = (overview: PortalOverview) => {
  rememberPortalClientNames(overview);
  return overview;
};

/** The approval portal's clients with their counts per column (ADR 9001): any member. */
export const usePortalOverview = (orgId: string, enabled = true) =>
  useApiQuery(keys.portalOverview(orgId), (api) => portalOf(api).overview(orgId), {
    ...periodic,
    enabled,
    staleTime: 30_000,
    retryOnMount: false,
    // Returning to a cached workspace must restore its names at once.
    select: withClientNames,
  });

/** One client's board, read again every minute while it is open; null: no client picked. */
export const usePortalBoard = (orgId: string, client: string | null) =>
  useApiQuery(keys.portalBoard(orgId, client ?? ""), (api) => portalOf(api).board(orgId, client ?? ""), {
    ...periodic,
    enabled: client !== null,
  });

/**
 * Creates a card (`client` and `title`) or changes one (`cardId`), a move between To do and In production included.
 * The screens say what went wrong themselves (the portal's own words), so nothing is toasted here.
 */
export const useSavePortalCard = (orgId: string) =>
  usePortalChange(
    orgId,
    (
      portal,
      input:
        | ({ cardId?: undefined; client: string; title: string } & PortalCardInput)
        | ({ cardId: string } & PortalCardInput),
    ): Promise<PortalCard> => {
      if (input.cardId === undefined) return portal.createCard(orgId, input);
      const { cardId, ...fields } = input;
      return portal.updateCard(orgId, cardId, fields);
    },
  );

export const useDeletePortalCard = (orgId: string) =>
  usePortalChange(orgId, (portal, cardId: string) => portal.deleteCard(orgId, cardId));

/** Starts a send for a client's approval: the job it answers is followed with `usePortalJob`. */
export function useSendForApproval(orgId: string) {
  return useFormChange(
    (api, input: PortalSendInput) => portalOf(api).send(orgId, input),
    (qc, job) => {
      qc.setQueryData(keys.portalJob(orgId, job.id), job);
      // A send the portal took at once is already on the board.
      if (job.state !== "sending") void refreshPortal(qc, orgId);
    },
  );
}

/** How a send is going, asked every 2 s while it is `sending`; the overview and the boards are read again as it ends. */
export function usePortalJob(orgId: string, jobId: string | null) {
  const api = useApi();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: keys.portalJob(orgId, jobId ?? ""),
    queryFn: () => portalOf(api).job(orgId, jobId ?? ""),
    enabled: jobId !== null,
    refetchInterval: (q) => (q.state.data?.state === "sending" ? PORTAL_JOB_POLL_MS : false),
    refetchIntervalInBackground: true,
    meta: { quiet: true },
  });
  const state = query.data?.state;
  const last = useRef<{ jobId: string | null; state: PortalJob["state"] | undefined }>({ jobId, state });
  useEffect(() => {
    const was = last.current;
    last.current = { jobId, state };
    if (was.jobId === jobId && was.state === "sending" && state && state !== "sending") void refreshPortal(qc, orgId);
  }, [qc, orgId, jobId, state]);
  return query;
}

/** A client's posts taken off the portal, the latest first. */
export function usePortalArchived(orgId: string, client: string | null) {
  return useApiQuery(
    [...keys.portal(orgId), "archived", client ?? ""] as const,
    async (api) => {
      const read = portalOf(api).archived;
      return read ? (await read(orgId, client ?? "")).items : [];
    },
    { enabled: client !== null && Boolean(orgId), retry: false, meta: { quiet: true } },
  );
}

/** Takes a post off the portal without deleting it, refreshing the board on settle. */
export const useArchivePortalItem = (orgId: string) =>
  usePortalChange(orgId, (portal, input: { client: string; itemId: string; reason?: string }) =>
    required(portal.archiveItem, "This server can't take posts off the portal")(
      orgId,
      input.client,
      input.itemId,
      input.reason,
    ),
  );

/** Brings back a post taken off the portal, as it was. */
export const useRestorePortalItem = (orgId: string) =>
  usePortalChange(orgId, (portal, input: { client: string; itemId: string }) =>
    required(portal.restoreItem, "This server can't bring posts back to the portal")(orgId, input.client, input.itemId),
  );

/** Completes or changes a post at the portal (title, caption, date, status, editor). */
export const useEditPortalItem = (orgId: string) =>
  usePortalChange(orgId, (portal, input: { client: string; itemId: string; edit: PortalItemEdit }) =>
    portal.editItem(orgId, input.client, input.itemId, input.edit),
  );

/**
 * Schedules an approved post: the board and the overview are read again, where it shows in Approved with its date
 * until the publishing service has it (then Scheduled, on a later read).
 */
export const useSchedulePortalItem = (orgId: string) =>
  usePortalChange(orgId, (portal, input: { client: string; itemId: string; scheduledFor: string }) =>
    portal.schedule(orgId, input.client, input.itemId, input.scheduledFor),
  );

/** An administrator approves a post in the client's place (ADR 9001 §19): the board is read again, where it shows in Approved. */
export const useApproveForClient = (orgId: string) =>
  usePortalChange(
    orgId,
    (portal, input: { client: string; itemId: string; note?: string; channel?: PortalApprovalChannel }) =>
      input.channel
        ? portal.approveForClient(orgId, input.client, input.itemId, input.note, input.channel)
        : portal.approveForClient(orgId, input.client, input.itemId, input.note),
  );

/** A person's own work is asked about again this often while Home is open, and when the window comes back. */
export const PORTAL_MINE_REFRESH_MS = 5 * 60_000;

/** A client's strategic schedule (ADR 9001 §8), read again every minute while it is open; null: no client picked. */
export const usePortalPlan = (orgId: string, client: string | null) =>
  useApiQuery(keys.portalPlan(orgId, client ?? ""), (api) => portalOf(api).plan(orgId, client ?? ""), {
    enabled: client !== null,
    ...periodic,
  });

/** The caller's own open work by production day, for Home: every 5 minutes and when the window comes back. */
export const usePortalMine = (orgId: string, enabled = true) =>
  useApiQuery(keys.portalMine(orgId), (api) => portalOf(api).mine(orgId), {
    enabled,
    refetchInterval: (q) => (q.state.error ? false : PORTAL_MINE_REFRESH_MS),
    refetchOnWindowFocus: "always",
    retry: false,
    meta: { quiet: true },
  });

/**
 * Moves a card to a list and a place in it. The schedule shows it there at once and goes back to what it had when the
 * portal refuses; either way it is read again after.
 */
export function useMovePortalCard(orgId: string, client: string) {
  const api = useApi();
  const qc = useQueryClient();
  const key = keys.portalPlan(orgId, client);
  return useMutation({
    mutationFn: async (input: PortalMove) => {
      // The list's other cards first, a few at a time (`portalPlaceAt` numbers a list again only when a drop has no
      // room between two orders), then the card itself.
      const rest = input.renumber ?? [];
      for (let i = 0; i < rest.length; i += 4) {
        await Promise.all(
          rest.slice(i, i + 4).map((r) => portalOf(api).updateCard(orgId, r.cardId, { order: r.order })),
        );
      }
      return portalOf(api).updateCard(orgId, input.cardId, {
        list: input.list,
        order: input.order,
        ...(input.date !== undefined ? { date: input.date } : {}),
      });
    },
    ...previewPlan.options(qc, key, keys.portal(orgId), (before, { cardId, list, order, date, renumber }: PortalMove) =>
      movedInPlan(renumberedInPlan(before, renumber ?? []), cardId, list, order, date),
    ),
  });
}

/**
 * Moves a card to the other part of the client's page (ADR 9001 §20), dropped on that part's tab: to the end of the
 * list there named as the one it left, else of the first list there. With no list there yet, the schedule takes it in
 * no list, and the materials in a new list named `newList` (the portal answers a list of a name it has with that
 * one, so a new one can't take the name of the list the card left). The schedule is read first, since the board that
 * drops it may not show the other part. Answers the list it went to, null for none.
 */
export function useMovePortalCardAcross(orgId: string, client: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: async (input: { cardId: string; kind: PortalListKind; newList: string }) => {
      const portal = portalOf(api);
      const plan = await qc.fetchQuery({
        queryKey: keys.portalPlan(orgId, client),
        queryFn: () => portal.plan(orgId, client),
        staleTime: 5_000,
      });
      const found = portalListAcross(plan, input.kind, planListOf(plan, input.cardId));
      const list =
        found ?? (input.kind === "plan" ? null : await portal.createList(orgId, client, input.newList, input.kind));
      const cards = (found ? found.cards : list ? [] : plan.unlisted).filter((c) => c.id !== input.cardId);
      await portal.updateCard(orgId, input.cardId, {
        list: list?.id ?? null,
        order: portalOrderAt(cards, cards.length),
      });
      return list;
    },
    meta: { silent: true },
    onSettled: () => refreshPortal(qc, orgId),
  }));
}

const planListOf = (plan: PortalPlan, cardId: string) =>
  plan.lists.find((l) => l.cards.some((c) => c.id === cardId))?.id ?? null;

/** Creates, renames, reorders or deletes a list of a client's schedule. */
export function usePortalLists(orgId: string, client: string) {
  const api = useApi();
  const qc = useQueryClient();
  const key = keys.portalPlan(orgId, client);
  const done = { meta: { silent: true }, onSettled: () => refreshPortal(qc, orgId) } as const;
  return {
    create: useMutation({
      mutationFn: (input: string | { name: string; kind: PortalListKind; week?: PortalWeek | null }) =>
        typeof input === "string"
          ? portalOf(api).createList(orgId, client, input)
          : portalOf(api).createList(orgId, client, input.name, input.kind, input.week),
      ...done,
    }),
    /**
     * A list made at the head of the schedule, before every other ("New list" on the page): the portal adds it at the
     * end, so the order is set right after, from the schedule as it is now. The team moves it from there.
     */
    createFirst: useMutation({
      mutationFn: async (input: string | { name: string; kind: PortalListKind; week?: PortalWeek | null }) => {
        const portal = portalOf(api);
        const { name, kind, week } =
          typeof input === "string" ? { name: input, kind: "plan" as const, week: null } : input;
        const list = await portal.createList(orgId, client, name, kind, week);
        const plan = await portal.plan(orgId, client);
        const ids = [list.id, ...plan.lists.map((l) => l.id).filter((id) => id !== list.id)];
        if (ids.length > 1) await portal.orderLists(orgId, client, ids);
        return list;
      },
      ...done,
    }),
    /** A schedule list's own week (null clears it). */
    week: useMutation({
      mutationFn: (input: { listId: string; week: PortalWeek | null }) =>
        portalOf(api).setListWeek(orgId, input.listId, input.week),
      ...done,
    }),
    rename: useMutation({
      mutationFn: (input: { listId: string; name: string }) =>
        portalOf(api).renameList(orgId, input.listId, input.name),
      ...done,
    }),
    /** Between the schedule and the client's materials, with its cards. */
    kind: useMutation({
      mutationFn: (input: { listId: string; kind: PortalListKind }) =>
        portalOf(api).setListKind(orgId, input.listId, input.kind),
      ...done,
    }),
    remove: useMutation({ mutationFn: (listId: string) => portalOf(api).deleteList(orgId, listId), ...done }),
    /** The new order shows at once, and the old one comes back when the portal refuses it. */
    order: useMutation({
      // A board shows one kind of list at a time: the lists it doesn't show keep their place after the ones it moved.
      mutationFn: (ids: string[]) => {
        const order = new Set(ids);
        for (const list of qc.getQueryData<PortalPlan>(key)?.lists ?? []) order.add(list.id);
        return portalOf(api).orderLists(orgId, client, [...order]);
      },
      ...previewPlan.options(qc, key, keys.portal(orgId), (before, ids: string[]) => ({
        ...before,
        lists: orderedRows(before.lists, ids),
      })),
    }),
  };
}

/** Creates, changes or deletes a label: every schedule is read again, since the labels are the team's. */
export function usePortalLabels(orgId: string) {
  return {
    create: usePortalChange(orgId, (p, input: { name: string; color: PortalLabelColor }) =>
      p.createLabel(orgId, input),
    ),
    update: usePortalChange(
      orgId,
      (p, { labelId, ...change }: { labelId: string; name?: string; color?: PortalLabelColor }) =>
        p.updateLabel(orgId, labelId, change),
    ),
    remove: usePortalChange(orgId, (p, labelId: string) => p.deleteLabel(orgId, labelId)),
  };
}

function useClientChange<Input extends { client: string }, Result>(
  orgId: string,
  save: (portal: NonNullable<ApiClient["portal"]>, input: Input) => Promise<Result>,
  patch: (input: Input) => Partial<Pick<PortalOverview["clients"][number], "name" | "color" | "mode">>,
  rename = false,
) {
  const key = keys.portalOverview(orgId);
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: Input) => save(portalOf(api), input),
    ...previewOverview.options(
      qc,
      key,
      rename ? keys.portal(orgId) : key,
      (before, input: Input) => ({
        ...before,
        clients: before.clients.map((c) => (c.client === input.client ? { ...c, ...patch(input) } : c)),
      }),
      rename ? rememberPortalClientNames : undefined,
    ),
  }));
}

/** A client's colour (null clears it). */
export const useSetPortalClientColor = (orgId: string) =>
  useClientChange(
    orgId,
    (portal, { client, color }: { client: string; color: PortalClientColor | null }) =>
      portal.setClientColor(orgId, client, color),
    ({ color }) => ({ color }),
  );

/** A rename affects labels throughout the portal, including the names cached outside the overview. */
export const useSetPortalClientName = (orgId: string) =>
  useClientChange(
    orgId,
    (portal, { client, name }: { client: string; name: string | null }) =>
      required(portal.setClientName)(orgId, client, name),
    ({ name }) => ({ name: name?.replace(/\s+/g, " ").trim() || null }),
    true,
  );

/** A weekly schedule or production states without dates (ADR 9001 §21). */
export const useSetPortalClientMode = (orgId: string) =>
  useClientChange(
    orgId,
    (portal, { client, mode }: { client: string; mode: PortalBoardMode }) =>
      required(portal.setClientMode)(orgId, client, mode),
    ({ mode }) => ({ mode }),
  );

/** Makes a client or a project in Gestão de projetos (docs/adr/doug-0111-project-management-name.md). */
export function useMakePortalClient(orgId: string) {
  return useFormChange(
    (api, input: { name: string; as: PortalMadeAs }) => required(portalOf(api).makeClient)(orgId, input),
    (qc) =>
      Promise.all([
        refresh(qc, keys.portalOverview(orgId)),
        qc.invalidateQueries({ queryKey: ["portal-clients", orgId] }),
      ]),
  );
}

/**
 * Hides a client from every list and count, or shows it again (ADR 9001, addendum 2026-11-18). Nothing changes at
 * the portal; every portal read is asked again, since each one leaves the hidden clients out.
 */
export const useSetPortalClientHidden = (orgId: string) =>
  usePortalChange(orgId, (portal, { client, hidden }: { client: string; hidden: boolean }) =>
    required(portal.setClientHidden)(orgId, client, hidden),
  );

/** Sets a client's logo (`null`: none); the overview is read again, where every page takes it from. */
export function useSetPortalClientLogo(orgId: string, client: string) {
  return useFormChange(
    (api, image: { imageBase64: string; contentType: string } | null) =>
      portalOf(api).setClientLogo(orgId, client, image),
    (qc) => refresh(qc, keys.portalOverview(orgId)),
  );
}

/** Posts a comment on a card, or deletes one. */
export function usePortalComments(orgId: string) {
  return {
    add: usePortalChange(orgId, (p, { cardId, text }: { cardId: string; text: string }) =>
      p.addComment(orgId, cardId, text),
    ),
    remove: usePortalChange(orgId, (p, { cardId, commentId }: { cardId: string; commentId: string }) =>
      p.deleteComment(orgId, cardId, commentId),
    ),
  };
}

/** Opens a card's conversation in its client's group (made on first use); null: the client has no group here. */
export function usePortalCardThread(orgId: string) {
  return useApiWrite((api, cardId: string) => portalOf(api).cardThread(orgId, cardId), { silent: true });
}

type StageMove = {
  cardId: string;
  stage: PortalColumn;
  approvalChannel?: PortalApprovalChannel | null;
  note?: string | null;
};

function movedOnBoard(before: PortalBoard, input: StageMove, at: number): PortalBoard {
  const cards = { ...before.cards };
  let card: PortalBoardCard | undefined;
  for (const column of PORTAL_COLUMNS) {
    const rows = portalBoardCards(before, column);
    card ??= rows[firstRow(rows, input.cardId)];
    cards[column] = revise(rows, (c) => (c.id === input.cardId ? undefined : c), input.cardId);
  }
  if (!card) return before;
  const { stage, approvalChannel = card.approvalChannel ?? null, note = card.approvalNote ?? null } = input;
  const approved = stage === "approved" || stage === "scheduled" || stage === "posted";
  const now = new Date(at).toISOString();
  const next = {
    ...card,
    state: stage === "todo" ? "todo" : "doing",
    done: stage === "posted",
    stage,
    manualStage: true,
    approvalChannel: approved ? approvalChannel : null,
    approvalNote: approved ? note : null,
    approvedAt: !approved ? null : stage === "approved" || input.approvalChannel ? now : (card.approvedAt ?? null),
    deliveredAt: stage === "posted" ? now : null,
  } satisfies PortalBoardCard;
  cards[stage] = [...(cards[stage] ?? []), next];
  return { ...before, cards };
}

/**
 * Moves a card across any of the 7 stages (`todo`..`posted`), optionally recording an external approval channel +
 * note or manual delivery. Optimistically updates the client board cache and rolls back if the server refuses
 * (for example, `400 portal.portal_required`).
 */
export function useMovePortalCardStage(orgId: string, client: string) {
  const api = useApi();
  const qc = useQueryClient();
  const key = keys.portalBoard(orgId, client);
  return useMutation({
    mutationFn: async (input: StageMove) => {
      const portal = portalOf(api);
      if (portal.moveCardStage) {
        return portal.moveCardStage(orgId, input.cardId, {
          client,
          stage: input.stage,
          approvalChannel: input.approvalChannel,
          note: input.note,
        });
      }
      if (input.stage === "todo" || input.stage === "doing") {
        const card = await portal.updateCard(orgId, input.cardId, { state: input.stage });
        return { card, stage: input.stage, workflow: null };
      }
      throw new ApiError(404, "portal.off", "This server does not support manual workflow stages");
    },
    ...previewBoard.options(qc, key, keys.portal(orgId), movedOnBoard),
  });
}

/** Movement, external approval, delivery, and portal-send history for one card. */
export const usePortalCardHistory = (orgId: string, cardId: string | null, enabled = true) =>
  useApiQuery(
    keys.portalCardHistory(orgId, cardId ?? ""),
    async (api) => {
      const read = portalOf(api).cardHistory;
      return read ? (await read(orgId, cardId ?? "")).events : [];
    },
    { enabled: enabled && Boolean(orgId) && Boolean(cardId), retry: false, meta: { quiet: true } },
  );

/** Sets whether sending to the client portal is optional or required for a client. */
export function useSetPortalClientPolicy(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({ client, portalPolicy }: { client: string; portalPolicy: PortalPolicy }) =>
      required(portalOf(api).setClientPortalPolicy)(orgId, client, portalPolicy),
    onMutate: async ({ client, portalPolicy }) => {
      const overviewKey = keys.portalOverview(orgId);
      const boardKey = keys.portalBoard(orgId, client);
      const planKey = keys.portalPlan(orgId, client);
      await Promise.all([
        qc.cancelQueries({ queryKey: overviewKey }),
        qc.cancelQueries({ queryKey: boardKey }),
        qc.cancelQueries({ queryKey: planKey }),
      ]);
      return [
        previewOverview.start(qc, overviewKey, (before) => ({
          ...before,
          clients: before.clients.map((c) => (c.client === client ? { ...c, portalPolicy } : c)),
        })),
        previewBoard.start(qc, boardKey, (before) => ({ ...before, portalPolicy })),
        previewPlan.start(qc, planKey, (before) => ({ ...before, portalPolicy })),
      ];
    },
    onSettled: (_reply, error, _input, context) => {
      for (const finish of context ?? []) finish?.(error === null);
      return Promise.all([refreshPortal(qc, orgId), qc.invalidateQueries({ queryKey: ["portal-clients", orgId] })]);
    },
  }));
}

/**
 * Every piece of work not posted yet, across all clients (ADR 9001 §10), read again every minute while the overview
 * is open and after any change to a board or a schedule (it sits under the portal's key).
 */
export const usePortalPipeline = (orgId: string, enabled = true) =>
  useApiQuery(keys.portalPipeline(orgId), (api) => portalOf(api).pipeline(orgId), {
    enabled,
    staleTime: 30_000,
    ...periodic,
  });

/**
 * What the client said on a post and its history (docs/adr/doug-0105-client-portal-loop.md §4), read when the team
 * opens it. Under the portal's key, so a new request or version reads it again.
 */
export const usePortalHistory = (orgId: string, client: string, itemId: string, enabled = true) =>
  useApiQuery(
    keys.portalHistory(orgId, client, itemId),
    (api) => {
      const portal = portalOf(api);
      return portal.history ? portal.history(orgId, client, itemId) : { notes: [], events: [] };
    },
    { enabled, retry: false, meta: { quiet: true } },
  );

/**
 * Approved posts nobody scheduled yet (ADR 9001, addendum 2026-11-17): Home's "Waiting on you" lists them with
 * "Schedule". Under the portal's key, so a schedule from anywhere reads it again.
 */
export const usePortalToSchedule = (orgId: string, enabled = true) =>
  useApiQuery(keys.portalToSchedule(orgId), (api) => portalOf(api).toSchedule(orgId), {
    enabled,
    staleTime: 30_000,
    ...periodic,
  });

/**
 * Each card's task (ADR 9001): every card of the board is also a task of the workspace, and this says its number.
 * Under the portal's key, so it is read again after any change to a board (a new card has a task at once).
 */
export const usePortalTasks = (orgId: string, enabled = true) =>
  useApiQuery(keys.portalTasks(orgId), (api) => portalOf(api).tasks(orgId), {
    enabled,
    staleTime: 30_000,
    ...periodic,
  });
