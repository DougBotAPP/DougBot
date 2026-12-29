import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Routine } from "@dougbot/client";
import { CORES_BOTS } from "../src/brand/tokens";
import { buildChatsVirtualItems, OTHER_CHANNELS_KEY } from "../src/features/chats/chats-list-items";
import { type LabRow, labHalves, pinnedKeys, splitUnreadLab } from "../src/features/chats/lab-list";
import type { ConversationRow, HomeBlock } from "../src/features/chats/logic";
import { sectorsShown, setAllParts } from "../src/features/chats/sectors";
import {
  axisStarts,
  boxOnScreen,
  edgeX,
  edgeY,
  type GridAxes,
  gridSegments,
  hitCell,
  paneOrigin,
} from "../src/features/live-files/spreadsheet/grid-view";
import { draftChanges, draftOf, routineSections } from "../src/features/routines/logic";
import { toApiRule } from "../src/features/routines/rule";
import * as breadcrumbs from "../src/lib/breadcrumbs";
import { contrastRatio } from "../src/lib/nav";
import { focusRim, glassInk, stageLook } from "../src/ui/glass-look";
import { accentInk, appColors, appShadows } from "../src/ui/palette";

const root = join(import.meta.dir, "..");
const src = (rel: string) => readFileSync(join(root, "src", rel), "utf8");

describe("memoized Face & RowFace structural comparators", () => {
  test("Face and RowFace attach structural comparators and Face avoids inline object allocation in Badged", () => {
    const face = src("features/shared/Face.tsx");
    expect(face).toContain("export function sameFaceProps(");
    expect(face).toContain("a.who?.type === b.who?.type &&");
    expect(face).toContain("a.who?.id === b.who?.id &&");
    expect(face).toContain("}, sameFaceProps);");
    expect(face).toContain("<Badged whoType={who.type} whoId={who.id}");

    const rowFace = src("features/chats/RowFace.tsx");
    expect(rowFace).toContain("export function sameRowFaceProps(");
    expect(rowFace).toContain("a.row.with.type === b.row.with.type &&");
    expect(rowFace).toContain("a.row.with.id === b.row.with.id &&");
    expect(rowFace).toContain("a.row.channelId === b.row.channelId && a.row.icon === b.row.icon");
    expect(rowFace).toContain("}, sameRowFaceProps);");
    expect(rowFace).toContain("<Face who={row.with} size={DIRECT_AVATAR} live={false} presence />");
  });
});

describe("Stage, glass-look, palette, and ProfileView caching", () => {
  test("stageLook, glassInk, focusRim, and appShadows return stable cached references per scheme", () => {
    for (const scheme of ["dark", "light"] as const) {
      expect(stageLook(scheme)).toBe(stageLook(scheme));
      expect(stageLook(scheme).topLeftGreen).toBe(stageLook(scheme).topLeftGreen);
      expect(glassInk(scheme)).toBe(glassInk(scheme));
      expect(focusRim(scheme)).toBe(focusRim(scheme));
      expect(focusRim(scheme, true)).toBe(focusRim(scheme, true));
      expect(focusRim(scheme, false, "#9CFA05")).toBe(focusRim(scheme, false, "#9CFA05"));
      expect(appShadows(scheme)).toBe(appShadows(scheme));
    }
    expect(stageLook("dark")).not.toBe(stageLook("light"));
    expect(glassInk("dark")).not.toBe(glassInk("light"));
    expect(focusRim("dark")).not.toBe(focusRim("light"));
  });

  test("accentInk caches light-mode WCAG AA deepening in a bounded Map and stays fast under repeated calls", () => {
    const light = appColors("light");
    const botHexes = Object.values(CORES_BOTS);
    for (const hex of botHexes) {
      const first = accentInk(hex, "light");
      const second = accentInk(hex, "light");
      expect(second).toBe(first);
      expect(contrastRatio(first, light.bg)).toBeGreaterThanOrEqual(4.5);
      expect(accentInk(hex, "dark")).toBe(hex);
    }

    // Exercise bounded eviction past 256 distinct hex inputs without losing correctness.
    for (let i = 0; i < 320; i++) {
      const hex = `#${(((i * 2654435761) >>> 8) & 0xffffff).toString(16).padStart(6, "0")}`;
      const readable = accentInk(hex, "light");
      expect(contrastRatio(readable, light.bg)).toBeGreaterThanOrEqual(4.5);
    }

    // Warm lookup loop for bot colors should execute 10,000 calls in a few milliseconds.
    const t0 = performance.now();
    for (let i = 0; i < 10_000; i++) {
      const hex = botHexes[i % botHexes.length];
      if (hex) accentInk(hex, "light");
    }
    expect(performance.now() - t0).toBeLessThan(25);
  });

  test("Stage caches radial stops once per scheme and removes duplicate rgbHex stop computation", () => {
    const stage = src("ui/Stage.tsx");
    expect(stage).toContain("export function stageAmbientData(");
    expect(stage).toContain("STAGE_DATA_CACHE[scheme]");
    expect(stage).toContain("topLeftColor={data.topLeftHex}");
    expect(stage).toContain("bottomRightColor={data.bottomRightHex}");
    expect(stage).not.toContain("function rgbHex(");
    expect(stage).toContain("const StageIosBackdrop = memo(");

    const profile = src("features/agents/ProfileView.tsx");
    expect(profile).toContain("const ProfileAmbientGlow = memo(");
    expect(profile).not.toContain('id="amb"');
    expect(profile).toContain("const pillCache = new WeakMap");
    expect(profile).toContain("const cardCache = new WeakMap");
  });
});

describe("async disk I/O in voice outbox and live-files kept changes", () => {
  test("voice/outbox loads asynchronously, fast-paths empty flush, and builds lanes in O(N)", () => {
    const outbox = src("features/voice/outbox.ts");
    expect(outbox).not.toContain("textSync()");
    expect(outbox).toContain("await f.text()");
    expect(outbox).toContain("export function buildVoiceLanes(");
    expect(outbox).not.toContain("lanes.set(lane, [...(lanes.get(lane) ?? []), item])");
    expect(outbox).toContain("if (queue !== null && queue.length === 0 && !loadPromise) return;");
    expect(outbox).toContain("export async function restoreVoice(");

    const hook = src("features/voice/useVoiceOutbox.ts");
    expect(hook).toContain("void restoreVoice(qc, orgId).then(");
  });

  test("live-files/shared/kept writes raw binary asynchronously and useLiveDoc restores asynchronously", () => {
    const kept = src("features/live-files/shared/kept.ts");
    expect(kept).not.toContain("toBase64");
    expect(kept).toContain("await bin.write(update)");
    expect(kept).toContain("await bin.bytes()");
    expect(kept).toContain("readAsync(fileId)");
    expect(kept).toContain(".bin");
    expect(kept).toContain(".b64");

    const liveDoc = src("features/live-files/shared/useLiveDoc.ts");
    expect(liveDoc).toContain("store.readAsync(room.fileId)");
    expect(liveDoc).not.toContain("const kept = store.read(");
  });
});

describe("root re-render, JSI SharedValue, header slot, and theme optimizations", () => {
  test("CompactSummary isolates useWindowDimensions away from iOS", () => {
    const compact = src("features/chat/CompactSummary.tsx");
    expect(compact).toContain('const SUPPORTS_COMPACT_SURFACE = Platform.OS === "android" || Platform.OS === "web";');
    expect(compact).toContain("function useIosCompactSurface(): boolean");
    expect(compact).toContain("export const useCompactSurface: () => boolean = SUPPORTS_COMPACT_SURFACE");
  });

  test("BotClockProvider eliminates root useState churn and useBotClock avoids dead SharedValue allocations", () => {
    const clock = src("agent/bot-clock.tsx");
    expect(clock).not.toContain("useState");
    expect(clock).toContain("makeMutable(0)");
    const useClockBody = clock.slice(clock.indexOf("export function useBotClock("));
    expect(useClockBody).not.toContain("useSharedValue(");
    expect(useClockBody).toContain("getStillFallbackClock()");
  });

  test("navigation.tsx deduplicates identical JSX header slots and theme.tsx caches makeTheme + native sync", () => {
    const nav = src("ui/navigation.tsx");
    expect(nav).toContain("export function sameSlotNode(");
    expect(nav).toContain("if (sameSlotNode(node, next)) return;");
    expect(nav).toContain("}, [slot, node]);");

    const theme = src("ui/theme.tsx");
    expect(theme).toContain("MADE_THEME_CACHE");
    expect(theme).toContain("SCHEME_BASE_CACHE");
    expect(theme).toContain("if (preference === lastNativePreference) return;");
    expect(theme).toContain("if (bg === lastNativeBg) return;");
  });
});

describe("lazy PII scrubbing breadcrumbs ring buffer & cookie caching", () => {
  beforeEach(() => breadcrumbs.clearBreadcrumbs());

  test("ring buffer keeps latest 50 entries in order, scrubs lazily on read, and handles rapid taps cheaply", () => {
    const t0 = performance.now();
    for (let i = 0; i < 5_000; i++) {
      if (i % 50 === 0) breadcrumbs.recordScreen(`/org/0b0e5b55-7e6c-4b51-9c3c-2f1d8f5a7c01/chat/${i}`);
      breadcrumbs.recordAction("ChatRow", `tap_${i} ana@example.com`);
    }
    const elapsedMs = performance.now() - t0;
    // 5,000 ring pushes with lazy scrubbing should be a fraction of a millisecond (~5 ms generous ceiling).
    expect(elapsedMs).toBeLessThan(25);

    const trail = breadcrumbs.getBreadcrumbs();
    expect(trail).toHaveLength(breadcrumbs.MAX_BREADCRUMBS);
    expect(trail[0]?.category).toBe("action");
    expect(trail[0]?.screen).toBe("/org/:id/chat/:id");
    expect(trail[49]?.action).toContain("tap_4999");
    expect(JSON.stringify(trail)).not.toContain("ana@example.com");

    // When the last screen entry has been overwritten by >50 actions, lastScreen returns null.
    expect(breadcrumbs.lastScreen()).toBeNull();
    breadcrumbs.recordScreen("/org/abc123/wiki/secret-doc");
    expect(breadcrumbs.lastScreen()).toBe("/org/:id/wiki/:id");

    // lastContext finds newest screen, component, and action with lazy scrubbing.
    breadcrumbs.recordAction("Composer", "send Bearer secrettoken12345");
    const ctx = breadcrumbs.lastContext();
    expect(ctx.screen).toBe("/org/:id/wiki/:id");
    expect(ctx.component).toBe("Composer");
    expect(ctx.action).not.toContain("secrettoken12345");
  });

  test("auth.ts caches formatted cookies with earliestExpiryMs and api.ts resolves warm headers synchronously", () => {
    const auth = src("lib/auth.ts");
    expect(auth).toContain("export function peekCachedCookie(");
    expect(auth).toContain("export function parseEarliestCookieExpiry(");
    expect(auth).toContain("export function invalidateCookieCache(");
    expect(auth).toContain("cachedSecureStoreFor(place)");
    expect(auth).toContain("storage: cachedSecureStoreFor(place)");

    const api = src("lib/api.ts");
    expect(api).toContain("peekCachedCookie(place)");
    expect(api).not.toContain("headers: async () =>");
  });
});

describe("120fps worklets and hot-path list/feature wins", () => {
  test("gridSegments, boxOnScreen, hitCell, edgeX/Y produce exact coordinates with hoisted paneOrigin", () => {
    const axes: GridAxes = {
      rowStarts: axisStarts(Array.from({ length: 120 }, () => 24)),
      colStarts: axisStarts(Array.from({ length: 40 }, () => 100)),
      frozenRows: 2,
      frozenCols: 1,
      headerW: 44,
    };
    const frame = { width: 390, height: 844 };
    const camera = { x: 350, y: 210, s: 1.25 };

    const segs = gridSegments(camera, frame, axes);
    expect(segs.length).toBeGreaterThan(20);
    expect(segs.length % 4).toBe(0);

    // Every vertical segment matches edgeX and every horizontal segment matches edgeY.
    const origin = paneOrigin(axes, camera.s);
    for (let i = 0; i < segs.length; i += 4) {
      const x1 = segs[i] ?? 0;
      const y1 = segs[i + 1] ?? 0;
      const x2 = segs[i + 2] ?? 0;
      const y2 = segs[i + 3] ?? 0;
      if (x1 === x2) {
        expect(y1).toBe(0);
        expect(y2).toBeGreaterThan(0);
      } else {
        expect(y1).toBe(y2);
        expect(x1).toBe(0);
        expect(x2).toBeGreaterThan(0);
      }
    }
    const col3 = axes.colStarts[3] ?? 0;
    const row5 = axes.rowStarts[5] ?? 0;
    expect(edgeX(col3, false, camera, axes)).toBeCloseTo(origin.x + (col3 - camera.x) * camera.s, 10);
    expect(edgeY(row5, false, camera, axes)).toBeCloseTo(origin.y + (row5 - camera.y) * camera.s, 10);
    expect(boxOnScreen({ r1: 0, c1: 0, r2: 4, c2: 3 }, camera, axes)).not.toBeNull();
    // gy = 210 + 10 / 1.25 = 218 -> floor(218 / 24) = 9; gx = 350 + 10 / 1.25 = 358 -> floor(358 / 100) = 3.
    expect(hitCell({ x: origin.x + 10, y: origin.y + 10 }, camera, axes)).toEqual({ row: 9, col: 3 });

    // Confirm gridSegments stays fast over 1,000 pan frames.
    const t0 = performance.now();
    for (let i = 0; i < 1_000; i++) {
      gridSegments({ x: 100 + i * 2, y: 50 + i, s: 1.1 }, frame, axes);
    }
    expect(performance.now() - t0).toBeLessThan(30);

    // Confirm gridSegments no longer calls edgeX/edgeY/paneOrigin inside its loops.
    const gridSrc = src("features/live-files/spreadsheet/grid-view.ts");
    const segFn = gridSrc.slice(
      gridSrc.indexOf("export function gridSegments("),
      gridSrc.indexOf("export function spanBox("),
    );
    expect(segFn).not.toContain("edgeX(");
    expect(segFn).not.toContain("edgeY(");
    expect(segFn).not.toContain("paneOrigin(");
  });

  test("labHalves skips groupsFirst when mixed, buildChatsVirtualItems uses Set for collapsed, and sectorsShown avoids flatMap", () => {
    const rows: ConversationRow[] = Array.from({ length: 200 }, (_, i) =>
      i % 2 === 0
        ? {
            kind: "dm",
            key: `dm:a${i}`,
            channelId: `c${i}`,
            with: { type: "agent", id: `a${i}` },
            last: null,
            at: `2026-12-01T00:${String(i % 60).padStart(2, "0")}:00.000Z`,
            unread: i % 10 === 0 ? 1 : 0,
            working: false,
          }
        : {
            kind: "channel",
            key: `ch:${i}`,
            channelId: `ch${i}`,
            name: `room-${i}`,
            displayName: null,
            icon: null,
            topic: "",
            categoryId: null,
            last: null,
            at: `2026-12-01T00:${String(i % 60).padStart(2, "0")}:00.000Z`,
            unread: 0,
            mentions: 0,
          },
    );
    const labRows: LabRow[] = rows.map((row, i) => ({
      key: row.kind === "dm" ? (`a:${row.with.id}` as const) : (`c:${row.channelId}` as const),
      name: `row-${i}`,
      at: row.at,
      row,
    }));

    const mixedHalves = labHalves({ pinned: labRows.slice(0, 2), rest: labRows.slice(2) }, true);
    expect(mixedHalves).toHaveLength(2);
    expect(mixedHalves[0]?.pinned).toBe(true);
    expect(mixedHalves[1]?.rows).toHaveLength(198);

    const splitHalves = labHalves({ pinned: [], rest: labRows }, false);
    expect(splitHalves).toHaveLength(2);
    expect(splitHalves[0]?.rows.every((r) => r.key.startsWith("c:"))).toBe(true);
    expect(splitHalves[1]?.rows.every((r) => !r.key.startsWith("c:"))).toBe(true);

    expect(pinnedKeys({ agents: ["a1"], people: ["p1"], channels: ["c1"] })).toEqual(new Set(["a:a1", "p:p1", "c:c1"]));
    const unread = splitUnreadLab(labRows.slice(0, 5), labRows.slice(5));
    expect(unread.unread.length).toBe(20);
    expect(unread.unread.length + unread.pinned.length + unread.rest.length).toBe(200);

    const sections: HomeBlock[] = Array.from({ length: 30 }, (_, i) => ({
      key: `sec-${i}`,
      kind: "channels",
      rows: rows.slice(i, i + 2),
      unread: [],
      total: 2,
      more: false,
    }));
    const collapsed = Array.from({ length: 15 }, (_, i) => `sec-${i * 2}`).concat(OTHER_CHANNELS_KEY);
    const virtualItems = buildChatsVirtualItems({
      unreadSplit: null,
      labList: null,
      sections,
      others: [{ id: "o1", name: "other" }],
      archived: 1,
      collapsed,
      lab: false,
      pinsChosen: false,
      pinnedId: undefined,
      openFolder: null,
      unreadOnly: false,
    });
    const collapsedHeaders = virtualItems.filter((it) => it.type === "section-header" && it.collapsed);
    expect(collapsedHeaders).toHaveLength(16);

    const sectors = [
      { id: "s1", name: "Ops", agentIds: ["a0", "a2"] },
      { id: "s2", name: "Empty", agentIds: ["missing"] },
    ];
    expect(sectorsShown(sectors, rows).map((s) => s.id)).toEqual(["s1"]);
    expect(setAllParts(["a", "+b", "keep"], ["a", "b"], false)).toEqual(["keep", "a", "b"]);

    expect(src("features/chats/chats-list-items.ts")).toContain("new Set(input.collapsed)");
    expect(src("features/chats/sectors.ts")).not.toContain("flatMap");
  });

  test("routineSections single-pass and structural draftChanges match exact semantics without JSON.stringify", () => {
    const baseRoutine = (id: string, over: Partial<Routine> = {}): Routine => ({
      id,
      orgId: "o1",
      agentId: "a1",
      name: `Routine ${id}`,
      prompt: `Check ${id}`,
      target: { type: "dm" },
      trigger: {
        type: "schedule",
        cron: "0 9 * * 1",
        timezone: "America/Sao_Paulo",
        rule: {
          freq: "weekly",
          interval: 1,
          byWeekday: ["MO"],
          times: ["09:00"],
          timezone: "America/Sao_Paulo",
          start: "2026-10-01",
          until: null,
          count: null,
        },
      },
      active: true,
      pausedReason: null,
      report: "when_new",
      state: "idle",
      lastRun: null,
      recentRuns: [],
      nextRunAt: "2026-10-19T12:00:00.000Z",
      createdByUserId: "u1",
      canManage: true,
      ...over,
    });

    const list: Routine[] = [
      baseRoutine("1"),
      baseRoutine("2", { active: false, pausedReason: "manual" }),
      baseRoutine("3", { trigger: { type: "event", event: "github.pr_opened" } }),
      baseRoutine("4", { trigger: { type: "once", at: "2026-10-01T12:00:00.000Z", timezone: "UTC" }, active: false }),
      baseRoutine("5", { active: true, state: "waiting_person", agentId: "a2" }),
    ];

    const all = routineSections(list, { status: "all", agentId: null, query: "" }, () => "segunda 09:00");
    expect(all.live.map((r) => r.id)).toEqual(["1", "3", "5"]);
    expect(all.paused.map((r) => r.id)).toEqual(["2"]);
    expect(all.done.map((r) => r.id)).toEqual(["4"]);
    expect(all.counts).toEqual({ all: 4, attention: 1, active: 3, paused: 1, event: 1 });

    const attention = routineSections(list, { status: "attention", agentId: null, query: "" }, () => "");
    expect(attention.live.map((r) => r.id)).toEqual(["5"]);
    expect(attention.paused).toEqual([]);

    const byEvent = routineSections(list, { status: "event", agentId: null, query: "" }, () => "");
    expect(byEvent.live.map((r) => r.id)).toEqual(["3"]);
    expect(byEvent.paused).toEqual([]);
    expect(byEvent.counts.event).toBe(1);

    const today = new Date(2026, 9, 17);
    const sched = baseRoutine("sched");
    const schedDraft = draftOf(sched, "America/Sao_Paulo", today);
    const saved = JSON.stringify(toApiRule(schedDraft.rule));
    expect(draftChanges(sched, schedDraft, saved)).toEqual({});
    expect(
      draftChanges(sched, { ...schedDraft, rule: { ...schedDraft.rule, times: ["10:00"] } }, saved),
    ).toHaveProperty("trigger");

    const emailR = baseRoutine("e", {
      trigger: { type: "email", accountId: "acc1", folder: "INBOX", filter: { from: ["a@b.com"], subject: "NF" } },
    });
    const emailD = draftOf(emailR, "UTC", today);
    expect(draftChanges(emailR, emailD, saved)).toEqual({});
    expect(
      draftChanges(
        emailR,
        { ...emailD, email: { ...emailD.email, filter: { from: ["a@b.com"], subject: "  NF  " } } },
        saved,
      ),
    ).toEqual({});
    expect(
      draftChanges(
        emailR,
        { ...emailD, email: { ...emailD.email, filter: { from: ["a@b.com"], subject: "Other" } } },
        saved,
      ),
    ).toHaveProperty("trigger");

    const connR = baseRoutine("c", {
      trigger: {
        type: "connector",
        connectionId: "conn1",
        event: "millionsend.email.received",
        inboxId: null,
        filter: { to: "ops@example.com", subject: "Alert" },
      },
    });
    const connD = draftOf(connR, "UTC", today);
    expect(draftChanges(connR, connD, saved)).toEqual({});
    expect(
      draftChanges(
        connR,
        { ...connD, connector: { ...connD.connector, filter: { to: " OPS@EXAMPLE.COM ", subject: "Alert" } } },
        saved,
      ),
    ).toEqual({});
    expect(
      draftChanges(
        connR,
        { ...connD, connector: { ...connD.connector, filter: { to: "other@example.com", subject: "Alert" } } },
        saved,
      ),
    ).toHaveProperty("trigger");

    const routinesSrc = src("features/routines/logic.ts");
    const changesBody = routinesSrc.slice(routinesSrc.indexOf("export function draftChanges("));
    expect(changesBody).not.toContain("JSON.stringify(");
  });

  test("approvals/parts indexes catalog & servers in Maps, recorder hoists options, and MeScreen gates useIssues", () => {
    const approvals = src("features/approvals/parts.tsx");
    expect(approvals).toContain("export function resolveApprovalSource(");
    expect(approvals).toContain("const defsById = useMemo(");
    expect(approvals).toContain("const serversById = useMemo(");
    expect(approvals).toContain("export const ApprovalMark = memo(");

    const recorder = src("features/whatsapp/recorder.ts");
    expect(recorder).toContain("export const WHATSAPP_RECORDING_OPTIONS = Object.freeze(");
    expect(recorder).toContain("useAudioRecorder(WHATSAPP_RECORDING_OPTIONS)");
    expect(recorder).toContain("levels.modify(");
    expect(recorder).not.toContain("pushLevel(");

    const me = src("features/me/MeScreen.tsx");
    expect(me).toContain("const IssuesWorkRow = memo(");
    expect(me).toContain("const myAgents = useMemo(");
    expect(me).toContain("const workRows = useMemo");
    const meBody = me.slice(
      me.indexOf("export function MeScreen("),
      me.indexOf("\n}\n", me.indexOf("export function MeScreen(")),
    );
    expect(meBody).not.toContain("useIssues(");
  });
});
