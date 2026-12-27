import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Approval, Proposal, VideoReviewNote } from "@dougbot/client";
import { type TeamWeekCard, type TeamWeekRow, teamWeekRowState } from "@dougbot/client/lib/team-week";
import { resolveWikiLink } from "@dougbot/client/lib/wiki";
import { ICON_COLORS, ICON_FACES, ICON_GROUNDS, ICON_HEX, ICON_POSES, iconSvg } from "../src/brand/doug-icons.js";
import DougBot from "../src/brand/dougbot-avatar.js";
import { parseInline } from "../src/features/chat/logic";
import { cachedIconSvg, cachedSwatchOf, madeIconKey } from "../src/features/me/app-icon-cache";
import { openOn, pinsOn } from "../src/features/review/design-logic";
import { buildDesignSlideIndex, DESIGN_SLIDE_WINDOW, isDesignSlideMounted } from "../src/features/review/design-window";
import { buildTeamWeekIndex, teamWeekRowStateIndexed } from "../src/features/right-hand/team-week-index";
import { buildWikiLinkIndex, parseDocBlocks, resolveWikiLinkIndexed } from "../src/features/wiki/doc-index";
import { fadesOf } from "../src/ui/filters-edges";
import { INITIAL_FILTER_FADES, nextFilterFades } from "../src/ui/filters-state";

const MOBILE = join(import.meta.dir, "..");
const readMobile = (rel: string) => readFileSync(join(MOBILE, rel), "utf8");

describe("WikiDoc indexed link resolution and pre-parsed inline blocks", () => {
  const pages = [
    { slug: "guia-de-operacao-1", title: "Guia de Operação 1", folder: "Processos/Operação" },
    { slug: "guia-de-operacao-2", title: "Guia de Operação 1", folder: "Arquivo" },
    { slug: "manual-de-deploy", title: "Manual de Deploy", folder: "" },
    { slug: "clientes-alpha", title: "Alpha", folder: "Clientes/Áreas" },
    { slug: "slug-only-page", title: "Título Diferente", folder: "Docs" },
  ];

  test("resolveWikiLinkIndexed matches resolveWikiLink across title, path, slug, section, duplicates, and misses", () => {
    const index = buildWikiLinkIndex(pages);
    const queries = [
      "Guia de Operação 1",
      "guia de operacao 1",
      "Guia de Operação 1#resumo",
      "Processos/Operação/Guia de Operação 1",
      "Arquivo/Guia de Operação 1",
      "Clientes/Áreas/Alpha",
      "clientes/areas/alpha#detalhes",
      "manual-de-deploy",
      "slug-only-page",
      "Título Diferente",
      "Inexistente",
      "",
    ];
    for (const q of queries) {
      expect(resolveWikiLinkIndexed(index, q)).toBe(resolveWikiLink(pages, q));
    }
    // Duplicate title resolves to the first entry, matching Array.prototype.find.
    expect(resolveWikiLinkIndexed(index, "Guia de Operação 1")?.slug).toBe("guia-de-operacao-1");
    expect(resolveWikiLinkIndexed(index, "Arquivo/Guia de Operação 1")?.slug).toBe("guia-de-operacao-2");
  });

  test("parseDocBlocks pre-parses inline runs and table cells identically to parseInline", () => {
    const body = [
      "# Título **forte** e [[Manual de Deploy]]",
      "",
      "- [ ] Revisar `cfg` em https://dougbot.app com *atenção* [[Alpha]]",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| **valor** | `ok` |",
    ].join("\n");
    const blocks = parseDocBlocks(body);
    const heading = blocks.find((b) => b.kind === "heading");
    expect(heading?.kind).toBe("heading");
    if (heading?.kind === "heading") {
      const textRun = heading.runs.find((r) => r.kind === "text");
      expect(textRun?.kind).toBe("text");
      if (textRun?.kind === "text") {
        expect(textRun.inline).toEqual(parseInline(textRun.text));
      }
    }
    const table = blocks.find((b) => b.kind === "table");
    expect(table?.kind).toBe("table");
    if (table?.kind === "table") {
      expect(table.header).toEqual([parseInline("Col A"), parseInline("Col B")]);
      expect(table.rows).toEqual([[parseInline("**valor**"), parseInline("`ok`")]]);
    }
  });

  test("WikiDoc.tsx uses memoized Block/Runs with pre-parsed blocks and indexed link lookup", () => {
    const src = readMobile("src/features/wiki/WikiDoc.tsx");
    expect(src).toContain("parseDocBlocks(body)");
    expect(src).toContain("buildWikiLinkIndex(pages)");
    expect(src).toContain("resolveWikiLinkIndexed(pageIndex, r.title)");
    expect(src).toContain("const Block = memo(");
    expect(src).toContain("const Runs = memo(");
  });
});

describe("DesignReview slide windowing and single-pass note indexing", () => {
  test("isDesignSlideMounted keeps at most 2 slides at deck edges and 3 in the interior", () => {
    expect(DESIGN_SLIDE_WINDOW).toBe(1);
    const pages = Array.from({ length: 60 }, (_, i) => i + 1);
    expect(pages.filter((n) => isDesignSlideMounted(n, 1))).toEqual([1, 2]);
    expect(pages.filter((n) => isDesignSlideMounted(n, 15))).toEqual([14, 15, 16]);
    expect(pages.filter((n) => isDesignSlideMounted(n, 60))).toEqual([59, 60]);
  });

  test("buildDesignSlideIndex matches pinsOn, openOn, and missingPages.includes for every slide", () => {
    const missingPages = [2, 5, 11];
    const notes: VideoReviewNote[] = [
      { id: "n1", version: 1, page: 1, x: 0.2, y: 0.3, sent: false } as VideoReviewNote,
      { id: "n2", version: 1, page: 1, x: 0.5, y: 0.6, sent: true } as VideoReviewNote,
      { id: "n3", version: 1, page: 1, x: null, y: null, sent: false } as VideoReviewNote,
      { id: "n4", version: 1, page: 3, x: 0.4, y: 0.4, sent: false } as VideoReviewNote,
      { id: "n5", version: 1, page: null, x: null, y: null, sent: false } as VideoReviewNote,
    ];
    const index = buildDesignSlideIndex(missingPages, notes);
    for (let page = 1; page <= 12; page++) {
      expect(index.missingSet.has(page)).toBe(missingPages.includes(page));
      expect(index.pinsByPage.get(page) ?? []).toEqual(pinsOn(notes, page));
      expect(index.openByPage.get(page) ?? 0).toBe(openOn(notes, page));
    }
  });

  test("DesignReview.tsx windows pager slides, virtualizes thumbnails with FlatList, and keeps disk prefetch", () => {
    const src = readMobile("src/features/review/DesignReview.tsx");
    expect(src).toContain("isDesignSlideMounted(n, slide)");
    expect(src).toContain("buildDesignSlideIndex(missingPages, notes)");
    expect(src).toContain("<FlatList");
    expect(src).toContain("const DesignThumb = memo(");
    expect(src).toMatch(/Image\.prefetch\([^)]*cachePolicy:\s*"disk"/);
  });
});

describe("Kanban CardScreen comments and TeamWeekCard indexed lookups", () => {
  test("teamWeekRowStateIndexed matches teamWeekRowState across all row kinds and live states", () => {
    const channels = [
      { id: "ch-1", name: "Geral" },
      { id: "ch-1", name: "Duplicado" },
      { id: "ch-2", name: "Design" },
    ];
    const approvals = [
      { id: "ap-1", status: "approved" },
      { id: "ap-2", status: "pending" },
      { id: "ap-3", status: "rejected" },
    ] as Approval[];
    const proposals = [
      { id: "pr-open", status: "pending", stale: false },
      { id: "pr-stale", status: "pending", stale: true },
      { id: "pr-done", status: "accepted", stale: false },
      { id: "pr-rej", status: "rejected", stale: false },
    ] as Proposal[];
    const rows: TeamWeekRow[] = [
      { id: "r-skip", kind: "unanswered", channelId: "ch-1", count: 2 },
      { id: "r-done", kind: "unanswered", channelId: "ch-2", count: 1 },
      {
        id: "r-wait-open",
        kind: "waiting",
        count: 2,
        ids: ["w-1", "w-2"],
        agentId: null,
        since: "2026-12-26T10:00:00Z",
      },
      { id: "r-wait-done", kind: "waiting", count: 1, ids: ["w-9"], agentId: null, since: "2026-12-26T10:00:00Z" },
      {
        id: "r-app-open",
        kind: "approvals",
        agentId: "a1",
        approvalIds: ["ap-1", "ap-2"],
        since: "2026-12-26T10:00:00Z",
      },
      {
        id: "r-app-done",
        kind: "approvals",
        agentId: "a1",
        approvalIds: ["ap-1", "ap-3"],
        since: "2026-12-26T10:00:00Z",
      },
      { id: "r-pr-open", kind: "channel", agentId: "a1", proposalId: "pr-open", channelId: "ch-1" },
      { id: "r-pr-stale", kind: "channel", agentId: "a1", proposalId: "pr-stale", channelId: "ch-1" },
      { id: "r-pr-done", kind: "retire", agentId: "a1", proposalId: "pr-done" },
      { id: "r-pr-rej", kind: "model", agentId: "a1", proposalId: "pr-rej", from: "a", to: "b" },
      { id: "r-pr-missing", kind: "retire", agentId: "a1", proposalId: "pr-missing" },
    ];
    const card: TeamWeekCard = {
      kind: "team_week",
      forUserId: "u1",
      period: "week",
      from: "2026-12-20",
      to: "2026-12-27",
      timezone: "UTC",
      stats: { done: 5, stuck: 0, waiting: 1, spentNanoUsd: 0, budgetNanoUsd: 0 },
      worked: [],
      rows,
      proposalIds: proposals.map((p) => p.id),
      done: { "r-done": { byUserId: "u1", at: "2026-12-26T12:00:00Z" } },
      skipped: { "r-skip": { byUserId: "u1", at: "2026-12-26T12:00:00Z" } },
      dismissedAt: null,
    };

    for (const live of [
      { proposals, approvals, waiting: ["w-2"] },
      { proposals, approvals: undefined, waiting: undefined },
    ]) {
      const idx = buildTeamWeekIndex({ channels, ...live });
      expect(idx.channelById.get("ch-1")?.name).toBe("Geral");
      for (const row of rows) {
        expect(teamWeekRowStateIndexed(card, row, idx)).toBe(teamWeekRowState(card, row, live));
      }
    }
  });

  test("CardScreen isolates CommentComposer and TeamWeekCard uses indexed lookup + memoized Fix", () => {
    const cardScreen = readMobile("src/features/kanban/CardScreen.tsx");
    expect(cardScreen).toContain("const CommentComposer = memo(");
    expect(cardScreen).toContain("const CommentRow = memo(");
    expect(cardScreen).toContain("useMemo(() => newestFirst(card.comments), [card.comments])");

    const teamWeek = readMobile("src/features/right-hand/TeamWeekCard.tsx");
    expect(teamWeek).toContain("buildTeamWeekIndex(");
    expect(teamWeek).toContain("teamWeekRowStateIndexed(card, row, liveIndex)");
    expect(teamWeek).toContain("const Fix = memo(");
  });
});

describe("Filters fade-edge ref state guard", () => {
  test("nextFilterFades flips at most twice across a full scroll sweep and matches fadesOf", () => {
    const width = 360;
    const content = 2880;
    let state = INITIAL_FILTER_FADES;
    let transitions = 0;

    state = nextFilterFades(state, { width, content, x: 0 });
    expect(state).toEqual(fadesOf(width, content, 0));
    expect(state).toEqual({ left: false, right: true });

    for (let t = 1; t <= 120; t++) {
      const x = Math.round(((content - width) * t) / 120);
      const next = nextFilterFades(state, { width, content, x });
      expect(next).toEqual(fadesOf(width, content, x));
      if (next !== state) {
        transitions++;
        state = next;
      }
    }
    expect(transitions).toBe(2);
    expect(state).toEqual({ left: true, right: false });
  });

  test("Filters.tsx tracks scroll metrics in a ref and memoizes chips", () => {
    const src = readMobile("src/ui/Filters.tsx");
    expect(src).toContain("metricsRef = useRef<FilterMetrics>");
    expect(src).toContain("nextFilterFades(");
    expect(src).toContain("const FilterChip = memo(");
    expect(src).not.toContain("setEdges(");
  });
});

describe("Closed Modal guards, GPU LiveWave, TodayStrip/HomeWidgets boot, AppIconPage, iOS Tabs, Swift defaults", () => {
  test("PieceViewer, MediaPreview, and GuidedCamera guard closed subtrees before mounting hooks or Modals", () => {
    const pv = readMobile("src/features/blocks/PieceViewer.tsx");
    expect(pv).toMatch(/export function PieceViewer\([^)]*\)\s*\{\s*if \(!props\.visible\) return null;/);

    const mp = readMobile("src/features/whatsapp/MediaPreview.tsx");
    expect(mp).toMatch(/export function MediaPreview\([\s\S]*?\)\s*\{\s*if \(!files\) return null;/);

    const gc = readMobile("src/features/camera/GuidedCamera.tsx");
    expect(gc).toMatch(/export function GuidedCamera\([^)]*\)\s*\{[\s\S]*?if \(!props\.open\) return null;/);
  });

  test("LiveWave animates GPU scaleY instead of Yoga height and hoists static BAR_SLOTS", () => {
    const src = readMobile("src/features/voice/LiveWave.tsx");
    expect(src).toContain("const BAR_SLOTS = Array.from({ length: LIVE_BARS }");
    expect(src).toContain("const LiveBar = memo(");
    expect(src).toContain("transform: [{ scaleY }]");
    const animatedBlock = src.slice(
      src.indexOf("const style = useAnimatedStyle("),
      src.indexOf("return <Animated.View"),
    );
    expect(animatedBlock).not.toMatch(/\bheight\s*:/);
  });

  test("TodayStrip and HomeWidgets avoid cold-start query, memo breaks, and mount-time animations", () => {
    const strip = readMobile("src/features/chats/TodayStrip.tsx");
    expect(strip).toContain("usePortalOverview(orgId, portalOn && open)");
    expect(strip).toContain("EMPTY_CLIENTS");
    expect(strip).toContain("turnMounted");
    expect(strip).toMatch(/\{choosing \?\s*\(\s*<AddWidgetSheet/);

    const widgets = readMobile("src/features/home/HomeWidgets.tsx");
    expect(widgets).toContain("EMPTY_CLIENTS");
    expect(widgets).toContain("useMemo(() => widgetPages(shown), [shown])");
    expect(widgets).toContain("tiltMounted");
    expect(widgets).toMatch(/const drag = useMemo\(\s*\(\) =>\s*Gesture\.Pan\(\)/);
    expect(widgets).toMatch(/\{adding \?\s*\(\s*<AddWidgetSheet/);
  });

  test("AppIconPage caches SVG and swatch outputs and memoizes icon choices", () => {
    const sample = {
      ground: ICON_GROUNDS[0],
      color: ICON_COLORS[0],
      face: ICON_FACES[0],
      pose: ICON_POSES[0],
    } as const;
    expect(madeIconKey(sample)).toBe(`${sample.ground}:${sample.color}:${sample.face}:${sample.pose}`);
    const first = cachedIconSvg({ ...sample });
    const second = cachedIconSvg({ ...sample });
    expect(first).toBe(iconSvg(sample));
    expect(second).toBe(first);

    for (const color of ICON_COLORS) {
      const a = cachedSwatchOf(color);
      const b = cachedSwatchOf(color);
      expect(b).toBe(a);
      const hex = ICON_HEX[color];
      expect(a).toEqual([DougBot.mix(hex, "#ffffff", 0.35), hex, DougBot.mix(hex, "#000000", 0.18)]);
    }

    const page = readMobile("src/features/me/AppIconPage.tsx");
    expect(page).toContain("cachedIconSvg(");
    expect(page).toContain("cachedSwatchOf(");
    expect(page).toContain("const MadeIconPicture = memo(");
    expect(page).toContain("const Face = memo(");
    expect(page).toContain("const Choice = memo(");
  });

  test("iOS native tabs lazy-load Skia tabIcons and skip VectorIcon on iOS, and DougLiveIntents caches UserDefaults", () => {
    const layout = readMobile("app/(app)/(tabs)/_layout.tsx");
    expect(layout).not.toMatch(/^import\s+\{[^}]*\btabGlyphFamily\b[^}]*\}\s+from\s+"@\/ui\/tabIcons"/m);
    expect(layout).toContain('Platform.OS === "ios" ? null : getTabGlyphFamily()');

    const swift = readMobile("targets/live-activity/DougLiveIntents.swift");
    expect(swift).toContain("static let defaults: UserDefaults = {");
    expect(swift).not.toContain("static var defaults: UserDefaults");
  });
});
