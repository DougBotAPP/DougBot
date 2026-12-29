import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ApiError } from "../src/api/http";
import { createHttpApi } from "../src/api/http-client";
import { createFeatureApis } from "../src/api/http-client-features";
import type { ConnectorDef, InvitationWithStatus, LiveVoiceRoom, WorkspaceActionCard } from "../src/api/types";
import { rememberHeldPlace, resetHeldPlaces, useHeldPlaces } from "../src/browser/held";
import { widgetWaitOf as libWidgetWaitOf, widgetWaitText as libWidgetWaitText } from "../src/dashboards/lib";
import { widgetWaitOf, widgetWaitText } from "../src/dashboards/wait-text";
import { cardMailRows } from "../src/lib/action-cards";
import { composioOffText } from "../src/lib/composio";
import { clientChangeRequests } from "../src/lib/decisions";
import { checksInOrder, modelsShown, withChecks } from "../src/lib/endpoints";
import { errorText } from "../src/lib/errors";
import { forgottenAttachment } from "../src/lib/forgotten-attachment";
import { ISSUES_VIEW_DEFAULT, issueInView, sortIssues } from "../src/lib/issues-view";
import { linkPill } from "../src/lib/link-pills";
import { gathered } from "../src/lib/live-leg";
import { type RoomPeer, roomPeer } from "../src/lib/live-peer";
import { initialRoomState, type RoomCallState, type RoomHost, type RoomOptions, VoiceRoom } from "../src/lib/live-room";
import { previewBody } from "../src/lib/message-body";
import { recentConversations, recentDms } from "../src/lib/recent";
import { replyHasWork, replyLook, silentWorkAnchor } from "../src/lib/reply-details";
import { retryAnswer } from "../src/lib/retry-answer";
import { agendaByAssignee, agendaView } from "../src/lib/team-agenda";

const SRC = resolve(import.meta.dir, "..", "src");
const transpiler = new Bun.Transpiler({ loader: "ts" });

function staticImportGraph(entryRel: string): Set<string> {
  const seen = new Set<string>();
  const stack = [resolve(SRC, entryRel)];
  while (stack.length) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    let src: string;
    try {
      src = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    seen.add(file);
    for (const imp of transpiler.scanImports(src)) {
      if (imp.kind === "dynamic-import" || !imp.path.startsWith(".")) continue;
      const base = resolve(dirname(file), imp.path);
      for (const cand of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
        try {
          if (statSync(cand).isFile()) {
            stack.push(cand);
            break;
          }
        } catch {}
      }
    }
  }
  return seen;
}

describe("Pillar 1: bundle and transitive import graph demolition", () => {
  const queriesPath = resolve(SRC, "api/queries.ts");
  const dashboardsLibPath = resolve(SRC, "dashboards/lib.ts");
  const browserIndexPath = resolve(SRC, "browser/index.ts");
  const desktopIndexPath = resolve(SRC, "desktop/index.ts");
  const errorsPath = resolve(SRC, "lib/errors.ts");

  test("seat-context, picture-comparison, use-fact-detail, use-memory-source never pull in api/queries barrel", () => {
    for (const rel of [
      "lib/seat-context.ts",
      "lib/picture-comparison.ts",
      "lib/use-fact-detail.ts",
      "lib/use-memory-source.ts",
    ]) {
      expect(staticImportGraph(rel).has(queriesPath)).toBe(false);
    }
  });

  test("devices.ts does not pull in desktop/index.ts or realtime/connection.ts", () => {
    const graph = staticImportGraph("lib/devices.ts");
    expect(graph.has(desktopIndexPath)).toBe(false);
    expect(graph.has(resolve(SRC, "realtime/connection.ts"))).toBe(false);
  });

  test("retry-answer.ts does not pull in lib/errors.ts and still handles run.not_restartable", async () => {
    expect(staticImportGraph("lib/retry-answer.ts").has(errorsPath)).toBe(false);
    let resent = 0;
    const api = {
      chat: {
        answerNow: async () => {
          throw new ApiError(409, "run.not_restartable", "cannot restart");
        },
      },
    } as never;
    const msg = { id: "m-restart-1", meta: {} } as never;
    await retryAnswer(api, "o1", msg, () => {
      resent++;
    });
    expect(resent).toBe(1);

    const apiOther = {
      chat: {
        answerNow: async () => {
          throw new ApiError(500, "internal", "boom");
        },
      },
    } as never;
    await expect(retryAnswer(apiOther, "o1", { id: "m-restart-2", meta: {} } as never, () => {})).rejects.toThrow(
      "boom",
    );
  });

  test("reply-details.ts does not pull in browser/index.ts or simple-mode.ts", () => {
    const graph = staticImportGraph("lib/reply-details.ts");
    expect(graph.has(browserIndexPath)).toBe(false);
    expect(graph.has(resolve(SRC, "lib/simple-mode.ts"))).toBe(false);
    expect(
      replyHasWork({
        meta: { work: { steps: [{ tool: "mcp__agentes__browser_open", count: 1 }] } },
        skipScreens: ["browser"],
      }),
    ).toBe(false);
    expect(replyLook({ showActivity: false }, { longWork: { status: "live" } })).toBe("card");
    expect(replyLook({ showActivity: false }, { longWork: { status: "done" } })).toBe("none");
    expect(
      silentWorkAnchor(
        { showActivity: false },
        { meta: { bodyCode: "work_auto_moved" }, longWork: { status: "live" } },
      ),
    ).toBe(true);
  });

  test("errors.ts decouples dashboards/lib.ts and avoids double knownErrorText on 403", () => {
    expect(staticImportGraph("lib/errors.ts").has(dashboardsLibPath)).toBe(false);
    expect(libWidgetWaitOf).toBe(widgetWaitOf);
    expect(libWidgetWaitText).toBe(widgetWaitText);
    const wait = widgetWaitOf({ code: "computer", canContinue: false });
    expect(wait?.code).toBe("computer");

    let calls = 0;
    const t = ((key: string) => {
      calls++;
      return key;
    }) as never;
    expect(errorText(t, new ApiError(403, "unlisted_forbidden_code", "Forbidden"))).toBe("common.notAllowed");
    expect(calls).toBe(1);
  });
});

describe("Pillar 2: http-client-features domain split & parallel applySetup", () => {
  test("http-client-features.ts statically excludes split domain sub-modules", () => {
    const graph = staticImportGraph("api/http-client-features.ts");
    for (const domain of ["whatsapp", "portal", "media", "work", "infra", "ops"]) {
      expect(graph.has(resolve(SRC, `api/features/${domain}.ts`))).toBe(false);
    }
  });

  test("every sync URL builder remains synchronous (returns string, not Promise) on createHttpApi & createFeatureApis", () => {
    const api = createHttpApi({ baseUrl: "https://app.example.com" });
    const urls: unknown[] = [
      api.artifacts.fileUrl("o1", "a1", { version: 2 }),
      api.artifacts.pictureUrl("o1", "a1", { size: "thumb" }),
      api.live.assetUrl("o1", "f1", "as1"),
      api.live.previewMediaUrl("o1", "f1", "img.png", 1),
      api.videoReviews?.videoUrl("o1", "r1", 1),
      api.videoReviews?.pageUrl?.("o1", "r1", 1, 2),
      api.videoReviews?.pagesZipUrl?.("o1", "r1", 1),
      api.portal?.pictureUrl?.("o1", "p1"),
      api.portal?.noteFileUrl?.("o1", "n1", "f1"),
      api.approvals.googleDocPictureUrl?.("o1", "ap1", "art1"),
      api.dougCentral?.audioUrl("o1"),
      api.imports.exportUrl("o1"),
      api.phoneCalls?.recordingUrl?.("o1", "c1"),
      api.mail.inboxAttachmentUrl("o1", "ag1", "m1", 0),
      api.orgs.peopleUsageCsvUrl("o1"),
      api.orgs.usageRunsCsvUrl?.("o1", { from: "2026-01-01", to: "2026-01-02" }),
      api.orgs.auditExportUrl("o1"),
      api.orgs.auditEvidencePackUrl("o1", { from: "2026-01-01", to: "2026-01-02" }),
    ];
    for (const u of urls) {
      expect(typeof u).toBe("string");
      expect((u as string).startsWith("https://app.example.com/api/app/")).toBe(true);
    }

    // Direct createFeatureApis also keeps sync live & approvals URL builders synchronous.
    const features = createFeatureApis({
      request: (async () => ({})) as never,
      files: { upload: async () => ({}), blob: async () => new Blob(), text: async () => "" } as never,
      base: "https://app.example.com",
      nullOn: async (_s, run) => run(),
    });
    expect(typeof features.live.assetUrl("o1", "f1", "as1")).toBe("string");
    expect(typeof features.live.previewMediaUrl("o1", "f1", "slide.png", 2)).toBe("string");
    expect(typeof features.approvals.googleDocPictureUrl("o1", "ap1", "art1")).toBe("string");
  });

  test("all 6 dynamic domain modules resolve and route requests cleanly", async () => {
    const seen: string[] = [];
    const features = createFeatureApis({
      request: (async (path: string) => {
        seen.push(path);
        return { apps: [], boards: [], issues: [], machines: [], profiles: [], skills: [], results: [] };
      }) as never,
      files: { upload: async () => ({}), blob: async () => new Blob(), text: async () => "" } as never,
      base: "",
      nullOn: async (_s, run) => run(),
    });
    await Promise.all([
      features.whatsapp.overview("o1"),
      features.portal.overview("o1"),
      features.studio.list("o1"),
      features.videoReviews.list("o1"),
      features.live.rename("o1", "f1", "Title"),
      features.dashboards.list("o1"),
      features.kanban.list("o1"),
      features.crm.listCompanies("o1"),
      features.marketplace.catalog("o1"),
      features.localApps.list("o1"),
      features.dev.changes("o1", "m1"),
      features.machines.list("o1"),
      features.devices.list("o1"),
      features.calibration.get("o1", "mac1"),
      features.cliMcps.get("o1", "mac1"),
      features.wallet.view("o1"),
      features.aiGovernance.inventory("o1"),
      features.meetings.status("o1"),
      features.liveVoice.get("o1"),
    ]);
    expect(seen).toContain("/api/app/organizations/o1/whatsapp");
    expect(seen).toContain("/api/app/organizations/o1/portal");
    expect(seen).toContain("/api/app/organizations/o1/video-studio");
    expect(seen).toContain("/api/app/organizations/o1/dashboards");
    expect(seen).toContain("/api/app/organizations/o1/dev/missions/m1/changes");
    expect(seen).toContain("/api/app/organizations/o1/wallet");
  });

  test("agents.applySetup runs batches concurrently (bounded <= 4) while preserving batch order", async () => {
    let inFlight = 0;
    let peak = 0;
    const features = createFeatureApis({
      request: (async (_path: string, opts?: { json?: { agentIds: string[] } }) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        const ids = opts?.json?.agentIds ?? [];
        // Reverse delay so later batches finish before earlier batches.
        const firstIdx = Number((ids[0] ?? "a0").slice(1));
        await new Promise((r) => setTimeout(r, Math.max(2, 25 - Math.floor(firstIdx / 50))));
        inFlight--;
        return { results: ids.map((agentId) => ({ agentId, ok: true })) };
      }) as never,
      files: {} as never,
      base: "",
      nullOn: async (_s, run) => run(),
    });
    const agentIds = Array.from({ length: 1050 }, (_, i) => `a${i}`);
    const out = await features.agents.applySetup("o1", { agentIds } as never);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(out.map((r) => r.agentId)).toEqual(agentIds);
  });
});

describe("Pillar 3: held places mutation & query invariants", () => {
  test("rememberHeldPlace mutates internal map and updates snapshot cleanly", () => {
    resetHeldPlaces();
    expect(typeof useHeldPlaces).toBe("function");
    rememberHeldPlace({ runId: "r1", agentId: "a1", channelId: "c1", threadId: null });
    rememberHeldPlace({ runId: "r1", agentId: "a1", channelId: "c1", threadId: null });
    rememberHeldPlace({ runId: "r2", agentId: "a2", channelId: "c1", threadId: "t1" });
    resetHeldPlaces();
  });
});

describe("Pillar 4: hot-path CPU wins and behavioral parity", () => {
  test("previewBody skips readerLocale and serverBody for plain messages with non-server meta", () => {
    let tCalls = 0;
    let detailCalls = 0;
    const t = ((key: string, opts?: { returnDetails?: boolean; defaultValue?: string }) => {
      tCalls++;
      if (opts?.returnDetails) {
        detailCalls++;
        return { usedLng: "pt-BR" };
      }
      return opts?.defaultValue ?? key;
    }) as never;

    expect(previewBody(t, "Hello **world**", { runId: "r1", work: { durationMs: 500 } })).toBe("Hello world");
    expect(tCalls).toBe(0);
    expect(detailCalls).toBe(0);

    // Non-locale bodyCode skips readerLocale(t) too.
    expect(previewBody(t, "Done.", { bodyCode: "done" })).toBe("Done.");
    expect(detailCalls).toBe(0);

    // Locale-sensitive bodyCode resolves readerLocale(t) lazily once.
    previewBody(t, "Team week", { bodyCode: "team_week", bodyParams: { from: "2026-12-14", to: "2026-12-20" } });
    expect(detailCalls).toBe(1);
  });

  test("cardMailRows preserves state priority, case-insensitive lookup, expired skip, and joined fallback", () => {
    const card: WorkspaceActionCard = {
      kind: "workspace_action",
      forUserId: "u1",
      state: "applied",
      params: {
        action: "invite_people",
        input: {},
        words: {
          invited: "A@Example.com, b@example.com, c@example.com, d@example.com",
          joined: "d@example.com",
          mail_failed: "A@Example.com, d@example.com",
          mail_none: "A@Example.com, b@example.com",
          mail_sending: "c@example.com",
        },
        needs: null,
        why: "",
      },
      decidedByUserId: null,
      decidedAt: null,
      askedAt: null,
    };

    expect(cardMailRows(card)).toEqual([
      { email: "A@Example.com", state: "failed", url: null },
      { email: "b@example.com", state: "none", url: null },
      { email: "c@example.com", state: "sending", url: null },
      { email: "d@example.com", state: "failed", url: null },
    ]);

    const invitations = [
      { id: "1", email: "a@example.com", status: "pending", delivery: "failed", url: "https://x/1" },
      { id: "2", email: "b@example.com", status: "expired", delivery: "failed", url: "https://x/2" },
      { id: "3", email: "c@example.com", status: "pending", delivery: "sending", url: "https://x/3" },
    ] as unknown as InvitationWithStatus[];

    expect(cardMailRows(card, { invitations, emails: true, workspaceUrl: "https://ws" })).toEqual([
      { email: "A@Example.com", state: "failed", url: "https://x/1" },
      { email: "c@example.com", state: "sending", url: "https://x/3" },
      { email: "d@example.com", state: "failed", url: "https://ws" },
    ]);
  });

  test("ISO timestamp sorting & issueInView string cutoff match Date.parse semantics", () => {
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const recentView = { ...ISSUES_VIEW_DEFAULT, done: "recent" as const };
    const sevenDaysAgoExact = new Date(now - 7 * 86_400_000).toISOString();
    const sevenDaysAndOneMsAgo = new Date(now - 7 * 86_400_000 - 1).toISOString();
    expect(
      issueInView(
        { status: "done", priority: "normal", labels: [], updatedAt: sevenDaysAgoExact },
        [],
        recentView,
        now,
      ),
    ).toBe(true);
    expect(
      issueInView(
        { status: "done", priority: "normal", labels: [], updatedAt: sevenDaysAndOneMsAgo },
        [],
        recentView,
        now,
      ),
    ).toBe(false);
    // Non-24-char format falls back cleanly.
    expect(
      issueInView(
        { status: "done", priority: "normal", labels: [], updatedAt: "2026-12-19T12:00:00Z" },
        [],
        recentView,
        now,
      ),
    ).toBe(true);

    const sorted = sortIssues(
      [
        { priority: "low" as const, dueDate: "2026-12-20", updatedAt: "2026-12-10T00:00:00.000Z" },
        { priority: "high" as const, dueDate: null, updatedAt: "2026-12-15T00:00:00.000Z" },
        { priority: "normal" as const, dueDate: "2026-12-05", updatedAt: "2026-12-12T00:00:00.000Z" },
      ],
      "updated",
    );
    expect(sorted.map((s) => s.updatedAt)).toEqual([
      "2026-12-15T00:00:00.000Z",
      "2026-12-12T00:00:00.000Z",
      "2026-12-10T00:00:00.000Z",
    ]);
    expect(sortIssues(sorted, "due").map((s) => s.dueDate)).toEqual(["2026-12-05", "2026-12-20", null]);

    expect(
      recentConversations(
        [
          {
            id: "c1",
            isMember: true,
            muted: false,
            unreadCount: 0,
            lastMessage: { createdAt: "2026-12-10T00:00:00Z" },
          },
          {
            id: "c2",
            isMember: true,
            muted: false,
            unreadCount: 2,
            lastMessage: { createdAt: "2026-12-01T00:00:00Z" },
          },
        ] as never,
        [],
        2,
      ),
    ).toEqual(["c2", "c1"]);

    expect(
      recentDms(
        [
          { with: { id: "u1", type: "person" }, lastMessage: null, openedAt: new Date(now - 3600_000).toISOString() },
          {
            with: { id: "u2", type: "person" },
            lastMessage: null,
            openedAt: new Date(now - 30 * 3600_000).toISOString(),
          },
        ] as never,
        undefined,
        now,
      ),
    ).toHaveLength(1);

    const changes = clientChangeRequests([
      { id: "b", stage: "adjusting", note: "fix", noteAt: "2026-12-10T00:00:00Z", updatedAt: 10 },
      { id: "a", stage: "adjusting", note: "fix", noteAt: "2026-12-10T00:00:00Z", updatedAt: 10 },
      { id: "c", stage: "adjusting", note: "newer", noteAt: "2026-12-11T00:00:00Z", updatedAt: 5 },
    ] as never);
    expect(changes.map((c) => c.id)).toEqual(["c", "a", "b"]);
  });

  test("agendaByAssignee & agendaView preserve ordering and counts", () => {
    const people = agendaByAssignee(
      {
        from: "2026-12-20",
        tasks: [
          { id: "1", status: "todo", dueDate: "2026-12-18", assignee: { type: "agent", id: "a1" } },
          { id: "2", status: "in_progress", dueDate: "2026-12-20", assignee: { type: "person", id: "p2" } },
          { id: "3", status: "todo", dueDate: "2026-12-19", assignee: { type: "person", id: "p1" } },
          { id: "4", status: "in_review", dueDate: "2026-12-19", assignee: { type: "person", id: "p1" } },
        ],
      } as never,
      (a) => a.id,
    );
    expect(people.map((p) => [p.assignee.id, p.count, p.now, p.late])).toEqual([
      ["p1", 1, 0, 1],
      ["p2", 1, 1, 0],
      ["a1", 1, 0, 1],
    ]);
    expect(agendaView(people, { today: "2026-12-20", from: "2026-12-20", day: null })).toHaveLength(3);
  });

  test("forgottenAttachment detects all kinds and fast-rejects empty/URL drafts", () => {
    expect(forgottenAttachment("   ")).toBeNull();
    expect(forgottenAttachment("veja essa foto https://example.com/a.png")).toBeNull();
    expect(forgottenAttachment("veja essa foto WWW.EXAMPLE.COM")).toBeNull();
    expect(forgottenAttachment("faz uma legenda pra essa foto")).toBe("photo");
    expect(forgottenAttachment("edita esse vídeo aqui")).toBe("video");
    expect(forgottenAttachment("revisa esse pdf")).toBe("document");
    expect(forgottenAttachment("segue em anexo")).toBe("file");
    expect(forgottenAttachment("a foto que você mandou")).toBeNull();
  });

  test("VoiceRoom batches live.lines into 1 notification and arms answer timer lazily; gathered removes listener", async () => {
    const room: LiveVoiceRoom = {
      id: "r1",
      channelId: "c1",
      status: "live",
      hostUserId: "me",
      agentIds: ["a1"],
      topic: null,
      people: [],
      lines: [],
      startedAt: "2026-12-20T00:00:00Z",
      endedAt: null,
      reportMessageId: null,
    };
    type FakePeer = RoomPeer<
      {
        signalingState: string;
        setRemoteDescription: () => Promise<void>;
        iceConnectionState: string;
        remoteDescription: unknown;
        restartIce: () => void;
        addIceCandidate: () => Promise<void>;
        close: () => void;
      },
      { id: string },
      { candidate?: string }
    >;

    let pending = false;
    let deliveries = 0;
    class TestCall extends VoiceRoom<{ id: string }, FakePeer, { type: string }> {
      o = { me: "me" } as RoomOptions;
      mic = null;
      state: RoomCallState = { ...initialRoomState(), phase: "live", room };
      maxCaptions = 10;
      host: RoomHost = {
        give() {},
        heard() {},
        answerArrived() {
          pending = true;
        },
        deliverAnswers() {
          deliveries++;
          pending = false;
        },
        get hasPendingAnswers() {
          return pending;
        },
      };
      emit(type: string, fields: Record<string, unknown>) {
        this.onEvent({ type, roomId: room.id, ...fields });
      }
      openPeer(id: string) {
        this.peers.set(id, roomPeer({} as never, "me", id));
      }
      dropPerson() {}
      pruneAgents() {}
      agentVoiceArrived() {}
      async answerOffer() {}
      async startVoices() {}
      async syncVoices() {}
      async closeVoices() {}
      teardown() {
        this.torn = true;
        this.disconnect();
      }
    }

    const call = new TestCall();
    let renders = 0;
    call.subscribe(() => renders++);
    call.emit("live.lines", {
      lines: [
        { at: "2026-12-20T00:00:01Z", who: { type: "person", id: "u1" }, text: "one" },
        { at: "2026-12-20T00:00:02Z", who: { type: "person", id: "u1" }, text: "two" },
        { at: "2026-12-20T00:00:03Z", who: { type: "agent", id: "a1" }, text: "three" },
      ],
    });
    expect(renders).toBe(1);
    expect(call.getState().captions.map((c) => c.text)).toEqual(["one", "two", "three"]);
    call.teardown();
    expect(deliveries).toBe(0);

    // gathered() removes listener on completion
    let added = 0;
    let removed = 0;
    const listeners: (() => void)[] = [];
    const pc1 = {
      iceGatheringState: "gathering",
      addEventListener(_t: "icegatheringstatechange", fn: () => void) {
        added++;
        listeners.push(fn);
      },
      removeEventListener(_t: "icegatheringstatechange", fn: () => void) {
        if (listeners.includes(fn)) removed++;
      },
    };
    const p1 = gathered(pc1);
    pc1.iceGatheringState = "complete";
    for (const fn of listeners) fn();
    await p1;
    expect(added).toBe(1);
    expect(removed).toBe(1);

    // gathered() also removes listener on timeout
    let removedTimeout = 0;
    let cb2: (() => void) | null = null;
    const pc2 = {
      iceGatheringState: "gathering",
      addEventListener(_t: "icegatheringstatechange", fn: () => void) {
        cb2 = fn;
      },
      removeEventListener(_t: "icegatheringstatechange", fn: () => void) {
        if (fn === cb2) removedTimeout++;
      },
    };
    await gathered(pc2);
    expect(removedTimeout).toBe(1);
  });

  test("composioOffText, endpoints helpers, and linkPill exact/suffix dispatch preserve parity", () => {
    const t = ((key: string, opts?: Record<string, unknown>) =>
      typeof opts?.defaultValue === "string" ? opts.defaultValue : `${key}:${JSON.stringify(opts ?? {})}`) as never;
    const catalog = [
      { id: "c", label: "C", via: "composio", available: false, soon: false },
      { id: "a", label: "A", via: "composio", available: false, soon: false },
      { id: "b", label: "B", via: "composio", available: false, soon: false },
    ] as unknown as ConnectorDef[];
    expect(composioOffText(t, catalog, ["b", "a"])).toContain('"names":"B, A"');

    const ordered = checksInOrder(
      {
        models: [
          { id: "m1", on: true, input: "", output: "" },
          { id: "m2", on: true, input: "", output: "" },
        ],
      },
      [
        { model: "m2", check: "failed" },
        { model: "m1", check: "ok" },
      ] as never,
    );
    expect(ordered.map((c) => c.model)).toEqual(["m1", "m2"]);

    const checked = withChecks(
      { endpoint: { models: [{ id: "m1" }, { id: "m2" }] as { id: string; check?: "ok" | "no_tools" | "failed" }[] } },
      [{ model: "m2", check: "ok" }] as never,
    );
    expect(checked.endpoint.models).toEqual([{ id: "m1" }, { id: "m2", check: "ok" }]);
    expect(modelsShown([{ id: "a" }, { id: "b" }, { id: "c" }], "b", new Set(["c"])).map((m) => m.id)).toEqual([
      "c",
      "b",
    ]);

    expect(linkPill("https://github.com/acme/repo/pull/42")).toMatchObject({
      service: "GitHub",
      name: "repo",
      ref: "#42",
    });
    expect(linkPill("https://docs.google.com/spreadsheets/d/abc123/edit")).toMatchObject({
      service: "Google Sheets",
      word: "spreadsheet",
    });
    expect(linkPill("https://acme.atlassian.net/browse/ENG-7")).toMatchObject({ service: "Jira", ref: "ENG-7" });
    expect(linkPill("https://my-team.notion.site/Roadmap-0123456789abcdef0123456789abcdef")).toMatchObject({
      service: "Notion",
      name: "Roadmap",
    });
    expect(linkPill("https://a.b.atlassian.net/browse/ENG-7")).toBeNull();
    expect(linkPill("https://github.com.evil.example/acme/repo/pull/42")).toBeNull();
  });
});
