import { describe, expect, test } from "bun:test";
import { type InfiniteData, MutationObserver, notifyManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import type { ApiClient } from "../src/api/client";
import {
  ASSIGN_BATCH_CONCURRENCY,
  approvalStaleTime,
  assignComputerBatch,
  cardApprovalsStaleTime,
  googleDocRequestsHasPending,
  googleDocRequestsPollMs,
  googleDocRequestsSignature,
  invalidateApprovalMutation,
  invalidateWikiAction,
  isApprovalTerminal,
  type WikiAction,
} from "../src/api/feature-queries";
import { keys } from "../src/api/keys";
import {
  conversationUsageQuery,
  LOCAL_TZ,
  sectionUsageQuery,
  sidebarUsageQuery,
  sidebarUsageSignature,
} from "../src/api/queries";
import type { Approval, ComputerSetup, Machine, WikiPage } from "../src/api/types";
import type { ComputerBatch } from "../src/lib/computer";
import { applyConversationEvent, applyMachineEvent, applyWorkspaceEvent } from "../src/realtime/machines";
import {
  invalidateWhatsAppAccountSettings,
  invalidateWhatsAppForward,
  invalidateWhatsAppMessageAction,
  invalidateWhatsAppQuickReplies,
  invalidateWhatsAppShares,
  sendWhatsAppMutation,
} from "../src/whatsapp/hooks";
import type { WhatsAppChat, WhatsAppMessage, WhatsAppMessagePage } from "../src/whatsapp/types";

const ORG = "org-w26";
const ACC = "acc-1";
const OTHER_ACC = "acc-2";
const CHAT_A = "chat-a";
const CHAT_B = "chat-b";

function makeApproval(id: string, over: Partial<Approval> = {}): Approval {
  return {
    id,
    runId: "run-1",
    agentId: "agent-1",
    channelId: "ch-1",
    threadId: null,
    messageId: `msg-${id}`,
    tool: "notes_create_page",
    scope: "notes:write",
    title: "Create page",
    detail: "",
    params: {},
    status: "pending",
    expiresAt: "2026-12-30T12:00:00Z",
    createdAt: "2026-12-29T12:00:00Z",
    decidedByUserId: null,
    decidedAt: null,
    reason: null,
    canDecide: true,
    canCancel: false,
    ...over,
  };
}

function makeWikiPage(slug: string, over: Partial<WikiPage> = {}): WikiPage {
  return {
    id: `id-${slug}`,
    slug,
    title: slug,
    folder: "",
    tags: [],
    pinned: false,
    locked: false,
    context: false,
    audience: "everyone",
    updatedAt: "2026-12-29T12:00:00Z",
    body: "# Hello",
    version: 1,
    createdAt: "2026-12-29T12:00:00Z",
    createdBy: { type: "person", id: "u1", name: "Ana" },
    authors: [],
    backlinks: [],
    ...over,
  } as WikiPage;
}

function makeWhatsAppChat(id: string): WhatsAppChat {
  return {
    id,
    phone: "5511999990000",
    name: id,
    group: false,
    lastAt: "2026-12-29T10:00:00Z",
    lastText: "oi",
    lastKind: "text",
    lastFromMe: false,
    unread: 0,
    agent: null,
    agentQuietUntil: null,
    agentNote: "",
  };
}

function makeWhatsAppMessage(id: string, chatId: string, over: Partial<WhatsAppMessage> = {}): WhatsAppMessage {
  return {
    id,
    chatId,
    fromMe: true,
    senderName: "Ana",
    senderPhone: null,
    kind: "text",
    body: "olá",
    replyToId: null,
    media: null,
    file: false,
    status: "sent",
    sentByUserId: "u1",
    sentByAgentId: null,
    at: "2026-12-29T10:00:00Z",
    ...over,
  };
}

function seedWhatsAppQueries(qc: QueryClient) {
  const all = {
    overview: keys.whatsappOverview(ORG),
    otherOrgOverview: keys.whatsappOverview("org-other"),
    funnel: keys.whatsappFunnel(ORG, ACC),
    chatsPlain: keys.whatsappChats(ORG, ACC),
    chatsFiltered: keys.whatsappChats(ORG, ACC, { q: "ana", filter: "unread" }),
    otherAccountChats: keys.whatsappChats(ORG, OTHER_ACC),
    messagesA: keys.whatsappMessages(ORG, ACC, CHAT_A),
    messagesB: keys.whatsappMessages(ORG, ACC, CHAT_B),
    detailsA: keys.whatsappChatDetails(ORG, ACC, CHAT_A),
    detailsB: keys.whatsappChatDetails(ORG, ACC, CHAT_B),
    mediaA: keys.whatsappChatMedia(ORG, ACC, CHAT_A, "media"),
    docsA: keys.whatsappChatMedia(ORG, ACC, CHAT_A, "docs"),
    accountFiles: keys.whatsappAccountFiles(ORG, ACC),
    stickers: keys.whatsappStickers(ORG, ACC),
    quickRepliesAll: keys.whatsappQuickReplies(ORG),
    quickRepliesAcc: keys.whatsappQuickReplies(ORG, ACC),
    groupConfig: keys.whatsappGroupConfig(ORG, CHAT_A),
    groupInfo: keys.whatsappGroupInfo(ORG, CHAT_A),
    voices: keys.whatsappVoices(ORG),
    clients: keys.whatsappClients(ORG),
    brain: keys.whatsappBrain(ORG, ACC),
    shares: keys.whatsappShares(ORG, ACC),
  };
  for (const key of Object.values(all)) qc.setQueryData(key, {});
  const pageA: InfiniteData<WhatsAppMessagePage, string | undefined> = {
    pages: [
      {
        chat: makeWhatsAppChat(CHAT_A),
        messages: [
          makeWhatsAppMessage("m-text", CHAT_A),
          makeWhatsAppMessage("m-media", CHAT_A, {
            kind: "image",
            file: true,
            media: { mimeType: "image/png", fileName: "pic.png", seconds: null },
          }),
        ],
        next: null,
      },
    ],
    pageParams: [undefined],
  };
  qc.setQueryData(all.messagesA, pageA);
  const countInvalidated = (subset: readonly (readonly unknown[])[]) =>
    subset.filter((k) => qc.getQueryState(k)?.isInvalidated === true).length;
  const stale = (key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated === true;
  return { all, stale, countInvalidated };
}

describe("settled approval queries and targeted invalidation", () => {
  test("settled approvals get infinite staleTime while pending and in-flight approved stay reactive", async () => {
    const pending = makeApproval("p1", { status: "pending" });
    const approvedRunning = makeApproval("a1", { status: "approved", decidedAt: "2026-12-29T12:01:00Z" });
    const approvedDone = makeApproval("a2", {
      status: "approved",
      decidedAt: "2026-12-29T12:01:00Z",
      result: { ok: true, text: "done" },
    });
    const refused = makeApproval("r1", { status: "refused", decidedAt: "2026-12-29T12:01:00Z" });
    const expired = makeApproval("e1", { status: "expired" });
    const canceled = makeApproval("c1", { status: "canceled" });

    expect(isApprovalTerminal(undefined)).toBe(false);
    expect(isApprovalTerminal(pending)).toBe(false);
    expect(isApprovalTerminal(approvedRunning)).toBe(false);
    expect(isApprovalTerminal(approvedDone)).toBe(true);
    expect(isApprovalTerminal(refused)).toBe(true);
    expect(isApprovalTerminal(expired)).toBe(true);
    expect(isApprovalTerminal(canceled)).toBe(true);

    expect(approvalStaleTime({ state: { data: pending } })).toBe(0);
    expect(approvalStaleTime({ state: { data: approvedRunning } })).toBe(0);
    expect(approvalStaleTime({ state: { data: approvedDone } })).toBe(Number.POSITIVE_INFINITY);
    expect(approvalStaleTime({ state: { data: refused } })).toBe(Number.POSITIVE_INFINITY);
    expect(approvalStaleTime({ state: { data: expired } })).toBe(Number.POSITIVE_INFINITY);

    expect(cardApprovalsStaleTime({ state: { data: [] } })).toBe(0);
    expect(cardApprovalsStaleTime({ state: { data: [approvedDone, pending] } })).toBe(0);
    expect(cardApprovalsStaleTime({ state: { data: [approvedDone, refused] } })).toBe(Number.POSITIVE_INFINITY);

    // End-to-end QueryObserver check: remounting a settled approval performs 0 extra fetches; pending refetches.
    const qc = new QueryClient();
    let settledFetches = 0;
    let pendingFetches = 0;

    const settledObs1 = new QueryObserver(qc, {
      queryKey: keys.approval(ORG, approvedDone.id),
      queryFn: async () => {
        settledFetches += 1;
        return approvedDone;
      },
      staleTime: approvalStaleTime,
    });
    const off1 = settledObs1.subscribe(() => {});
    await Bun.sleep(10);
    off1();
    const settledObs2 = new QueryObserver(qc, {
      queryKey: keys.approval(ORG, approvedDone.id),
      queryFn: async () => {
        settledFetches += 1;
        return approvedDone;
      },
      staleTime: approvalStaleTime,
    });
    const off2 = settledObs2.subscribe(() => {});
    await Bun.sleep(10);
    off2();
    expect(settledFetches).toBe(1);

    const pendingObs1 = new QueryObserver(qc, {
      queryKey: keys.approval(ORG, pending.id),
      queryFn: async () => {
        pendingFetches += 1;
        return pending;
      },
      staleTime: approvalStaleTime,
    });
    const offP1 = pendingObs1.subscribe(() => {});
    await Bun.sleep(10);
    offP1();
    const pendingObs2 = new QueryObserver(qc, {
      queryKey: keys.approval(ORG, pending.id),
      queryFn: async () => {
        pendingFetches += 1;
        return pending;
      },
      staleTime: approvalStaleTime,
    });
    const offP2 = pendingObs2.subscribe(() => {});
    await Bun.sleep(10);
    offP2();
    expect(pendingFetches).toBe(2);
    qc.clear();
  });

  test("invalidateApprovalMutation targets org list, affected card, and matching Google Doc views only", () => {
    const qc = new QueryClient();
    const allKeys: (readonly unknown[])[] = [
      keys.approvals(ORG),
      keys.approval(ORG, "active"),
      [...keys.approvals(ORG), "card", "msg-active"],
      ["org", ORG, "approvals", "active", "google-doc"],
      ["org", ORG, "approvals", "other-1", "google-doc"],
      ["org", ORG, "approvals", "google-docs", "doc-1", "", "ch-1"],
      ["org", ORG, "approvals", "google-doc-requests", "doc-1", "ch-1"],
    ];
    for (let i = 0; i < 20; i++) {
      allKeys.push(keys.approval(ORG, `settled-${i}`));
      allKeys.push([...keys.approvals(ORG), "card", `msg-settled-${i}`]);
    }
    for (const key of allKeys) qc.setQueryData(key, {});

    invalidateApprovalMutation(qc, ORG, [{ id: "active", messageId: "msg-active" }]);

    const invalidatedCount = allKeys.filter((k) => qc.getQueryState(k)?.isInvalidated === true).length;
    // Before: prefix invalidation invalidated all 47 queries; after: only 5 targeted queries.
    expect(allKeys).toHaveLength(47);
    expect(invalidatedCount).toBe(5);
    expect(qc.getQueryState(keys.approvals(ORG))?.isInvalidated).toBe(true);
    expect(qc.getQueryState([...keys.approvals(ORG), "card", "msg-active"])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(["org", ORG, "approvals", "active", "google-doc"])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(["org", ORG, "approvals", "google-docs", "doc-1", "", "ch-1"])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(["org", ORG, "approvals", "google-doc-requests", "doc-1", "ch-1"])?.isInvalidated).toBe(
      true,
    );
    // Unrelated settled approvals, cards, and another approval's google-doc stay fresh.
    expect(qc.getQueryState(["org", ORG, "approvals", "other-1", "google-doc"])?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.approval(ORG, "settled-0"))?.isInvalidated).toBe(false);
    expect(qc.getQueryState([...keys.approvals(ORG), "card", "msg-settled-0"])?.isInvalidated).toBe(false);
    qc.clear();
  });
});

describe("Google Doc requests adaptive backoff and idle stop", () => {
  const waitingDoc = {
    unread: false,
    requests: [{ id: "r1", actions: [{ state: "waiting" }, { state: "done" }] }],
  };
  const settledDoc = {
    unread: false,
    requests: [{ id: "r1", actions: [{ state: "done" }, { state: "withdrawn" }] }],
  };
  const emptyDoc = { unread: false, requests: [] };

  test("stops polling completely when no requests are pending or when tab is hidden", () => {
    expect(googleDocRequestsHasPending(undefined)).toBe(false);
    expect(googleDocRequestsHasPending(emptyDoc)).toBe(false);
    expect(googleDocRequestsHasPending(settledDoc)).toBe(false);
    expect(googleDocRequestsHasPending(waitingDoc)).toBe(true);

    expect(googleDocRequestsPollMs(undefined, 0, false)).toBe(false);
    expect(googleDocRequestsPollMs(emptyDoc, 0, false)).toBe(false);
    expect(googleDocRequestsPollMs(settledDoc, 0, false)).toBe(false);
    expect(googleDocRequestsPollMs(waitingDoc, 0, true)).toBe(false);
  });

  test("backs off while waiting state stays unchanged and signature detects status transitions immediately", () => {
    expect(googleDocRequestsPollMs(waitingDoc, 0, false)).toBe(15_000);
    expect(googleDocRequestsPollMs(waitingDoc, 59_999, false)).toBe(15_000);
    expect(googleDocRequestsPollMs(waitingDoc, 60_000, false)).toBe(30_000);
    expect(googleDocRequestsPollMs(waitingDoc, 4 * 60_000, false)).toBe(30_000);
    expect(googleDocRequestsPollMs(waitingDoc, 5 * 60_000, false)).toBe(60_000);

    const sig1 = googleDocRequestsSignature(waitingDoc);
    const sig2 = googleDocRequestsSignature(settledDoc);
    expect(sig1).not.toBe(sig2);
    expect(googleDocRequestsSignature({ ...waitingDoc, unread: true })).not.toBe(sig1);
  });
});

describe("assignComputerBatch bounded parallelism and batched invalidations", () => {
  test("runs bounded parallel assignments faster than sequential and flushes invalidations in one batch", async () => {
    const qc = new QueryClient();
    const agents = Array.from({ length: 12 }, (_, i) => ({
      id: `agent-${i}`,
      name: `Agent ${i}`,
      from: null,
    }));
    const batch = {
      machine: { id: "m-target", name: "Studio Mac", os: "darwin", online: true },
      agents,
    } as unknown as ComputerBatch;

    // Seed caches that refreshTargets invalidates.
    qc.setQueryData(keys.machines(ORG), []);
    qc.setQueryData(keys.agents(ORG), []);
    for (const a of agents) {
      qc.setQueryData(keys.computer(ORG, a.id), {});
      qc.setQueryData(keys.agentDetail(ORG, a.id), {});
      qc.setQueryData(keys.agentBrain(ORG, a.id), {});
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const progress: number[] = [];
    const api = {
      sandbox: {
        setTarget: async (_orgId: string, agentId: string) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Bun.sleep(15);
          inFlight -= 1;
          if (agentId === "agent-5") throw new Error("offline");
          return { kind: "machine", machineId: "m-target", name: "Studio Mac", online: true };
        },
      },
    } as unknown as Pick<ApiClient, "sandbox">;

    // Mount QueryObservers the exact way React `useQuery` does (`notifyManager.batchCalls`) so notifyManager batches them.
    const observedKeys = [
      keys.machines(ORG),
      keys.agents(ORG),
      ...agents.map((a) => keys.computer(ORG, a.id)),
      ...agents.map((a) => keys.agentDetail(ORG, a.id)),
    ];
    let observerUpdates = 0;
    let notifyFlushes = 0;
    let flushesAfterInvalidationBurst = -1;
    let refetchedCount = 0;
    const unsubs = observedKeys.map((queryKey) =>
      new QueryObserver(qc, {
        queryKey,
        queryFn: async () => {
          refetchedCount += 1;
          // Yield one microtask so we observe notifyFlushes right after `notifyManager.batch` exits,
          // before refetch completion callbacks run.
          await Promise.resolve();
          if (flushesAfterInvalidationBurst === -1) flushesAfterInvalidationBurst = notifyFlushes;
          return {};
        },
        staleTime: Number.POSITIVE_INFINITY,
      }).subscribe(
        notifyManager.batchCalls(() => {
          observerUpdates += 1;
        }),
      ),
    );
    notifyManager.setScheduler((cb) => cb());
    notifyManager.setBatchNotifyFunction((cb) => {
      notifyFlushes += 1;
      cb();
    });

    try {
      const startParallel = performance.now();
      const failed = await assignComputerBatch(api, qc, ORG, batch, {
        concurrency: ASSIGN_BATCH_CONCURRENCY,
        onProgress: (n) => progress.push(n),
      });
      const parallelMs = performance.now() - startParallel;

      expect(failed).toEqual(["agent-5"]);
      expect(maxInFlight).toBe(ASSIGN_BATCH_CONCURRENCY);
      expect(progress).toHaveLength(12);
      expect(progress.at(-1)).toBe(12);
      // 12 agents * 15 ms = 180 ms sequential; concurrency 4 runs in ~45-80 ms.
      expect(parallelMs).toBeLessThan(130);
      // All 26 mounted observers received their invalidation burst in 1 single notifyManager flush (vs 26 unbatched).
      expect(observerUpdates).toBeGreaterThanOrEqual(observedKeys.length);
      expect(flushesAfterInvalidationBurst).toBe(1);
      // All 26 active observed queries refetched; unobserved cached queries (like agentBrain) were marked invalidated.
      expect(refetchedCount).toBe(observedKeys.length);
      expect(qc.getQueryState(keys.agentBrain(ORG, "agent-0"))?.isInvalidated).toBe(true);
      expect(qc.getQueryState(keys.agentBrain(ORG, "agent-11"))?.isInvalidated).toBe(true);
    } finally {
      for (const off of unsubs) off();
      notifyManager.setScheduler((cb) => setTimeout(cb, 0));
      notifyManager.setBatchNotifyFunction((cb) => cb());
      qc.clear();
    }
  });
});

describe("invalidateWikiAction narrow invalidation", () => {
  test("updates saved page in place and avoids invalidating unrelated pages, histories, trash, or reads", () => {
    const qc = new QueryClient();
    const otherSlugs = Array.from({ length: 10 }, (_, i) => `page-${i}`);
    const seeded: (readonly unknown[])[] = [
      keys.wikiTree(ORG),
      keys.wikiGraph(ORG),
      keys.wikiTrash(ORG),
      keys.wikiReads(ORG),
      [...keys.wiki(ORG), "folder-audience", "eng"],
      keys.wikiPage(ORG, "deploy"),
      keys.wikiHistory(ORG, "deploy"),
      ...otherSlugs.flatMap((s) => [keys.wikiPage(ORG, s), keys.wikiHistory(ORG, s)]),
    ];
    for (const k of seeded) qc.setQueryData(k, {});

    // Metadata toggle (pin): only wikiTree invalidates (1 vs 27 previously); saved page stays fresh.
    const pinned = makeWikiPage("deploy", { pinned: true });
    invalidateWikiAction(qc, ORG, { type: "pin", slug: "deploy", pinned: true }, pinned);
    expect(qc.getQueryData(keys.wikiPage(ORG, "deploy"))).toEqual(pinned);
    expect(qc.getQueryState(keys.wikiPage(ORG, "deploy"))?.isInvalidated).toBe(false);
    expect(seeded.filter((k) => qc.getQueryState(k)?.isInvalidated === true)).toEqual([keys.wikiTree(ORG)]);

    // Content update: only tree, graph, and deploy's own history invalidate (3 vs 27).
    for (const k of seeded) qc.setQueryData(k, {});
    const updated = makeWikiPage("deploy", { body: "# Updated", version: 2 });
    invalidateWikiAction(
      qc,
      ORG,
      { type: "update", slug: "deploy", input: { body: "# Updated", baseVersion: 1 } },
      updated,
    );
    const invalidatedAfterUpdate = seeded.filter((k) => qc.getQueryState(k)?.isInvalidated === true);
    expect(invalidatedAfterUpdate).toEqual([keys.wikiTree(ORG), keys.wikiGraph(ORG), keys.wikiHistory(ORG, "deploy")]);
    expect(qc.getQueryState(keys.wikiPage(ORG, "deploy"))?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.wikiPage(ORG, "page-0"))?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.wikiTrash(ORG))?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.wikiReads(ORG))?.isInvalidated).toBe(false);

    // Rename with changed slug removes old slug page/history and caches the new slug.
    const renamed = makeWikiPage("deploy-v2", { title: "Deploy v2" });
    invalidateWikiAction(qc, ORG, { type: "rename", slug: "deploy", title: "Deploy v2" } satisfies WikiAction, renamed);
    expect(qc.getQueryData(keys.wikiPage(ORG, "deploy"))).toBeUndefined();
    expect(qc.getQueryData(keys.wikiHistory(ORG, "deploy"))).toBeUndefined();
    expect(qc.getQueryData(keys.wikiPage(ORG, "deploy-v2"))).toEqual(renamed);
    qc.clear();
  });
});

describe("WhatsApp scoped mutation invalidations (replaces nuclear org-wide refresh)", () => {
  test("quick reply mutations invalidate only quick-replies (2 vs 21 org-wide)", () => {
    const qc = new QueryClient();
    const { all, stale, countInvalidated } = seedWhatsAppQueries(qc);
    const orgKeys = Object.values(all).filter((k) => k[1] === ORG);

    invalidateWhatsAppQuickReplies(qc, ORG);
    expect(countInvalidated(orgKeys)).toBe(2);
    expect(stale(all.quickRepliesAll)).toBe(true);
    expect(stale(all.quickRepliesAcc)).toBe(true);
    expect(stale(all.overview)).toBe(false);
    expect(stale(all.messagesA)).toBe(false);
    expect(stale(all.detailsA)).toBe(false);
    expect(stale(all.voices)).toBe(false);
    qc.clear();
  });

  test("react and transcribe invalidate only the owning chat's messages (1 vs 21)", () => {
    for (const kind of ["react", "transcribe"] as const) {
      const qc = new QueryClient();
      const { all, stale, countInvalidated } = seedWhatsAppQueries(qc);
      const orgKeys = Object.values(all).filter((k) => k[1] === ORG);

      invalidateWhatsAppMessageAction(qc, ORG, ACC, "m-text", kind);
      expect(countInvalidated(orgKeys)).toBe(1);
      expect(stale(all.messagesA)).toBe(true);
      expect(stale(all.messagesB)).toBe(false);
      expect(stale(all.detailsA)).toBe(false);
      expect(stale(all.overview)).toBe(false);
      expect(stale(all.quickRepliesAll)).toBe(false);
      qc.clear();
    }
  });

  test("delete invalidates message scope for text and media scope for media, keeping unrelated caches fresh", () => {
    const qcText = new QueryClient();
    const textSeed = seedWhatsAppQueries(qcText);
    invalidateWhatsAppMessageAction(qcText, ORG, ACC, "m-text", "delete");
    expect(textSeed.stale(textSeed.all.messagesA)).toBe(true);
    expect(textSeed.stale(textSeed.all.chatsPlain)).toBe(true);
    expect(textSeed.stale(textSeed.all.detailsA)).toBe(false);
    expect(textSeed.stale(textSeed.all.mediaA)).toBe(false);
    expect(textSeed.stale(textSeed.all.otherAccountChats)).toBe(false);
    expect(textSeed.stale(textSeed.all.voices)).toBe(false);
    qcText.clear();

    const qcMedia = new QueryClient();
    const mediaSeed = seedWhatsAppQueries(qcMedia);
    invalidateWhatsAppMessageAction(qcMedia, ORG, ACC, "m-media", "delete");
    expect(mediaSeed.stale(mediaSeed.all.messagesA)).toBe(true);
    expect(mediaSeed.stale(mediaSeed.all.detailsA)).toBe(true);
    expect(mediaSeed.stale(mediaSeed.all.mediaA)).toBe(true);
    expect(mediaSeed.stale(mediaSeed.all.accountFiles)).toBe(true);
    expect(mediaSeed.stale(mediaSeed.all.otherAccountChats)).toBe(false);
    expect(mediaSeed.stale(mediaSeed.all.quickRepliesAll)).toBe(false);
    expect(mediaSeed.stale(mediaSeed.all.voices)).toBe(false);
    qcMedia.clear();
  });

  test("account settings, shares, forward, and new-phone send invalidate strictly their affected queries", async () => {
    const qc1 = new QueryClient();
    const s1 = seedWhatsAppQueries(qc1);
    const orgKeys1 = Object.values(s1.all).filter((k) => k[1] === ORG);
    invalidateWhatsAppAccountSettings(qc1, ORG, ACC);
    expect(s1.countInvalidated(orgKeys1)).toBe(4);
    expect(s1.stale(s1.all.overview)).toBe(true);
    expect(s1.stale(s1.all.brain)).toBe(true);
    expect(s1.stale(s1.all.chatsPlain)).toBe(true);
    expect(s1.stale(s1.all.chatsFiltered)).toBe(true);
    expect(s1.stale(s1.all.messagesA)).toBe(false);
    expect(s1.stale(s1.all.detailsA)).toBe(false);
    expect(s1.stale(s1.all.otherAccountChats)).toBe(false);
    qc1.clear();

    const qc2 = new QueryClient();
    const s2 = seedWhatsAppQueries(qc2);
    invalidateWhatsAppShares(qc2, ORG, ACC, "org-other");
    expect(s2.stale(s2.all.shares)).toBe(true);
    expect(s2.stale(s2.all.overview)).toBe(true);
    expect(s2.stale(s2.all.otherOrgOverview)).toBe(true);
    expect(s2.stale(s2.all.messagesA)).toBe(false);
    expect(s2.stale(s2.all.chatsPlain)).toBe(false);
    qc2.clear();

    const qc3 = new QueryClient();
    const s3 = seedWhatsAppQueries(qc3);
    invalidateWhatsAppForward(qc3, ORG, ACC, [CHAT_B]);
    expect(s3.stale(s3.all.messagesB)).toBe(true);
    expect(s3.stale(s3.all.chatsPlain)).toBe(true);
    expect(s3.stale(s3.all.messagesA)).toBe(false);
    expect(s3.stale(s3.all.detailsB)).toBe(false);
    expect(s3.stale(s3.all.quickRepliesAll)).toBe(false);
    qc3.clear();

    // New-phone send via sendWhatsAppMutation: scoped to new chatId, never nukes unrelated chats/voices/quickReplies.
    const qc4 = new QueryClient();
    const s4 = seedWhatsAppQueries(qc4);
    const api = {
      whatsapp: { send: async () => ({ chatId: "chat-new", messageId: "m-new" }) },
    } as unknown as ApiClient;
    const obs = new MutationObserver(qc4, sendWhatsAppMutation(api, qc4, ORG, ACC));
    await obs.mutate({ phone: "5511988887777", text: "oi" });
    expect(s4.stale(s4.all.overview)).toBe(true);
    expect(s4.stale(s4.all.chatsPlain)).toBe(true);
    expect(s4.stale(s4.all.messagesA)).toBe(false);
    expect(s4.stale(s4.all.detailsA)).toBe(false);
    expect(s4.stale(s4.all.voices)).toBe(false);
    expect(s4.stale(s4.all.quickRepliesAll)).toBe(false);
    qc4.clear();
  });
});

describe("usage polling defaults, LOCAL_TZ hoisting, and realtime usage invalidation", () => {
  const dummyApi = {
    orgs: {
      usageConversation: async () => ({ tokens: 100 }),
      usageSections: async () => ({ sections: [] }),
      usageSidebar: async () => ({ sections: [] }),
    },
  } as unknown as ApiClient;

  test("usage hooks disable idle polling by default while allowing explicit opt-in", () => {
    const convDefault = conversationUsageQuery(dummyApi, ORG, "ch-1");
    const sectionDefault = sectionUsageQuery(dummyApi, ORG);
    const sidebarDefault = sidebarUsageQuery(
      dummyApi,
      ORG,
      [{ key: "f1", channelIds: ["c2", "c1"] }],
      sidebarUsageSignature([{ key: "f1", channelIds: ["c2", "c1"] }]),
    );
    expect(convDefault.refetchInterval).toBe(false);
    expect(sectionDefault.refetchInterval).toBe(false);
    expect(sidebarDefault.refetchInterval).toBe(false);

    // Explicit opt-in still works.
    expect(conversationUsageQuery(dummyApi, ORG, "ch-1", null, { pollMs: 10_000 }).refetchInterval).toBe(10_000);
    expect(sectionUsageQuery(dummyApi, ORG, { pollMs: 15_000 }).refetchInterval).toBe(15_000);
    expect(sidebarUsageQuery(dummyApi, ORG, [], "", { pollMs: 20_000 }).refetchInterval).toBe(20_000);
  });

  test("sidebarUsageSignature is order-independent and does not mutate input arrays", () => {
    const ids = ["c3", "c1", "c2"];
    const sigA = sidebarUsageSignature([
      { key: "s1", channelIds: ids },
      { key: "s2", channelIds: ["only"] },
    ]);
    const sigB = sidebarUsageSignature([
      { key: "s1", channelIds: ["c1", "c2", "c3"] },
      { key: "s2", channelIds: ["only"] },
    ]);
    expect(sigA).toBe("s1:c1,c2,c3|s2:only");
    expect(sigA).toBe(sigB);
    expect(ids).toEqual(["c3", "c1", "c2"]);
    expect(sidebarUsageSignature([])).toBe("");
  });

  test("LOCAL_TZ is hoisted to module scope as a non-empty time zone string", () => {
    expect(typeof LOCAL_TZ).toBe("string");
    expect(LOCAL_TZ.length).toBeGreaterThan(0);
    expect(LOCAL_TZ).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  });

  test("run.finished and agent.status realtime events invalidate usage queries without idle polling", () => {
    const qc = new QueryClient();
    const convCh1 = keys.conversationUsage(ORG, "ch-1");
    const convCh2 = keys.conversationUsage(ORG, "ch-2");
    const sections = keys.sectionUsage(ORG);
    const sidebar = keys.sidebarUsage(ORG, "s1:ch-1");
    const otherOrgSections = keys.sectionUsage("org-other");

    for (const k of [convCh1, convCh2, sections, sidebar, otherOrgSections]) qc.setQueryData(k, {});

    expect(
      applyConversationEvent(qc, ORG, {
        type: "run.finished",
        channelId: "ch-1",
        runId: "r1",
        agentId: "a1",
        status: "done",
      } as never),
    ).toBe(true);

    expect(qc.getQueryState(convCh1)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(convCh2)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(sections)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(sidebar)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(otherOrgSections)?.isInvalidated).toBe(false);

    // Org-wide agent.status also keeps sidebar/section usage fresh across non-open channels.
    const qc2 = new QueryClient();
    qc2.setQueryData(sections, {});
    qc2.setQueryData(sidebar, {});
    expect(applyWorkspaceEvent(qc2, ORG, { type: "agent.status" })).toBe(true);
    expect(qc2.getQueryState(sections)?.isInvalidated).toBe(true);
    expect(qc2.getQueryState(sidebar)?.isInvalidated).toBe(true);

    qc.clear();
    qc2.clear();
  });
});

describe("realtime/machines deduplication and batching", () => {
  test("computer.queue invalidates only the machine queue and never touches devices", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.devices(ORG), []);
    qc.setQueryData(keys.machineQueue(ORG, "m1"), { waiting: [] });
    qc.setQueryData(keys.machineQueue(ORG, "m2"), { waiting: [] });

    expect(applyMachineEvent(qc, ORG, { type: "computer.queue", machineId: "m1" } as never)).toBe(true);
    expect(qc.getQueryState(keys.machineQueue(ORG, "m1"))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.machineQueue(ORG, "m2"))?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.devices(ORG))?.isInvalidated).toBe(false);
    qc.clear();
  });

  test("machine.status offline coalesces invalidations into one batch without redundant prefix calls", () => {
    const qc = new QueryClient();
    const list: Machine[] = [{ id: "m1", online: true, lastSeenAt: "2026-12-29T10:00:00Z" } as unknown as Machine];
    qc.setQueryData(keys.machines(ORG), list);
    qc.setQueryData(keys.devices(ORG), []);
    qc.setQueryData(keys.machineOutages(ORG), { outages: [] });
    qc.setQueryData(keys.browser(ORG), {});
    qc.setQueryData(keys.agentDesktop(ORG, "a1"), {});
    qc.setQueryData(keys.agentBrain(ORG, "a1"), {});
    qc.setQueryData(keys.aiAccounts(ORG), {});
    qc.setQueryData(keys.planUsage(ORG), {});

    const calls: string[] = [];
    const origInvalidate = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = ((filters?: { queryKey?: readonly unknown[] }) => {
      calls.push(JSON.stringify(filters?.queryKey ?? "predicate"));
      return origInvalidate(filters);
    }) as typeof qc.invalidateQueries;

    const observedKeys = [
      keys.machines(ORG),
      keys.devices(ORG),
      keys.machineOutages(ORG),
      keys.browser(ORG),
      keys.agentDesktop(ORG, "a1"),
      keys.agentBrain(ORG, "a1"),
      keys.aiAccounts(ORG),
      keys.planUsage(ORG),
    ];
    const unsubs = observedKeys.map((queryKey) =>
      new QueryObserver(qc, { queryKey, queryFn: async () => ({}), staleTime: Number.POSITIVE_INFINITY }).subscribe(
        notifyManager.batchCalls(() => {}),
      ),
    );
    let flushes = 0;
    notifyManager.setScheduler((cb) => cb());
    notifyManager.setBatchNotifyFunction((cb) => {
      flushes += 1;
      cb();
    });

    try {
      applyMachineEvent(qc, ORG, { type: "machine.status", machineId: "m1", online: false } as never);
      expect(flushes).toBe(1);
      // `devices` and `machineOutages` sit under `machines` prefix — neither is redundantly invalidated separately.
      expect(calls).not.toContain(JSON.stringify(keys.devices(ORG)));
      expect(calls).not.toContain(JSON.stringify(keys.machineOutages(ORG)));
      expect(calls).toContain(JSON.stringify(keys.machines(ORG)));
      expect(qc.getQueryState(keys.devices(ORG))?.isInvalidated).toBe(true);
      expect(qc.getQueryState(keys.machineOutages(ORG))?.isInvalidated).toBe(true);
    } finally {
      for (const off of unsubs) off();
      notifyManager.setScheduler((cb) => setTimeout(cb, 0));
      notifyManager.setBatchNotifyFunction((cb) => cb());
      qc.clear();
    }
  });

  test("duplicate machine.provisioning and unknown machine updates preserve references (no spurious clones)", () => {
    const qc = new QueryClient();
    const machinesList = [{ id: "m1", name: "Mac", online: true } as unknown as Machine];
    qc.setQueryData(keys.machines(ORG), machinesList);
    applyMachineEvent(qc, ORG, { type: "machine.updated", machineId: "unknown", name: "Other" } as never);
    expect(qc.getQueryData(keys.machines(ORG))).toBe(machinesList);

    applyWorkspaceEvent(qc, ORG, {
      type: "machine.provisioning",
      state: "preparing",
      step: "boot",
      notifyByEmail: true,
    } as never);
    const firstSetup = qc.getQueryData<ComputerSetup>(keys.computerSetup(ORG));
    applyWorkspaceEvent(qc, ORG, {
      type: "machine.provisioning",
      state: "preparing",
      step: "boot",
      notifyByEmail: true,
    } as never);
    expect(qc.getQueryData<ComputerSetup>(keys.computerSetup(ORG))).toBe(firstSetup);
    qc.clear();
  });
});
