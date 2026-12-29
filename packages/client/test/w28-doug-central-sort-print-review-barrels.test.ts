import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as liveDocument from "@dougbot/live/document";
import * as liveSlides from "@dougbot/live/slides";
import {
  compareDougCentralDecisions,
  DOUG_CENTRAL_RISKS,
  type DougCentralDecision,
  type DougCentralDecisionOrder,
  type DougCentralOverview,
  type DougCentralRisk,
  type DougCentralWorkspace,
  dougCentralUrgency,
} from "@dougbot/ui/doug-central";
import * as uiHomeWidgets from "@dougbot/ui/home-widgets";
import { type DougCentralSource, mergeDougCentralOverviews } from "../src/lib/doug-central";
import type { PrintMask } from "../src/lib/print-privacy";
import { filterActivePrintMasks } from "../src/lib/use-print-review";
import * as sendChecks from "../src/send-checks";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

function referenceTime(iso: string | null): number | null {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(t) ? t : null;
}

function referenceCompare(a: DougCentralDecisionOrder, b: DougCentralDecisionOrder): number {
  const da = referenceTime(a.dueAt);
  const db = referenceTime(b.dueAt);
  if (da !== db) {
    if (da === null) return 1;
    if (db === null) return -1;
    return da - db;
  }
  const ra = DOUG_CENTRAL_RISKS.indexOf(a.risk);
  const rb = DOUG_CENTRAL_RISKS.indexOf(b.risk);
  if (ra !== rb) return ra - rb;
  const ca = referenceTime(a.createdAt) ?? 0;
  const cb = referenceTime(b.createdAt) ?? 0;
  if (ca !== cb) return ca - cb;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function makeWorkspace(orgId: string, decisions: number): DougCentralWorkspace {
  return {
    orgId,
    name: `Workspace ${orgId}`,
    logo: null,
    color: "green",
    colorChosen: false,
    standing: "active",
    state: "ok",
    canTalk: true,
    doug: { agentId: `doug-${orgId}`, name: "Doug", handle: "doug", dmChannelId: null },
    activity: { working: 0, open: 0, dougWorking: false },
    decisions,
    unread: 0,
    waiting: 0,
    lastMessage: null,
  };
}

function makeDecision(orgId: string, id: string, over: Partial<DougCentralDecision> = {}): DougCentralDecision {
  return {
    key: `approval:${id}`,
    kind: "approval",
    targetId: id,
    orgId,
    title: id,
    detail: null,
    outside: false,
    agent: null,
    client: null,
    createdAt: "2026-12-18T10:00:00.000Z",
    dueAt: null,
    risk: "medium",
    actions: ["approve", "adjust", "refuse", "delegate"],
    review: false,
    open: { place: "conversation", channelId: null, threadId: null, messageId: null, link: null },
    ...over,
  };
}

function makeOverview(workspaces: DougCentralWorkspace[], decisions: DougCentralDecision[]): DougCentralOverview {
  return {
    workspaces,
    decisions,
    prefs: { enabled: true, offerDismissed: false, startHere: false, shouldOffer: false },
    generatedAt: "2026-12-18T12:00:00.000Z",
  };
}

describe("Doug Central decision comparator & overview merge parity", () => {
  test("pairwise and full sort parity across null/invalid/equivalent dates, ties, all risks and unknown risks", () => {
    const unknownRisk = "unexpected" as DougCentralRisk;
    const protoRisk = "toString" as DougCentralRisk;
    const cases: DougCentralDecisionOrder[] = [
      { key: "k-early-low", dueAt: "2026-12-18T08:00:00.000Z", risk: "low", createdAt: "2026-12-18T01:00:00.000Z" },
      { key: "k-early-z", dueAt: "2026-12-18T08:00:00Z", risk: "high", createdAt: "2026-12-18T02:00:00.000Z" },
      { key: "k-early-offset", dueAt: "2026-12-18T08:00:00+00:00", risk: "medium", createdAt: "2026-12-18T02:00:00Z" },
      { key: "k-tie-b", dueAt: "2026-12-18T12:00:00.000Z", risk: "medium", createdAt: "2026-12-18T05:00:00.000Z" },
      { key: "k-tie-a", dueAt: "2026-12-18T12:00:00.000Z", risk: "medium", createdAt: "2026-12-18T05:00:00.000Z" },
      { key: "k-null-high-old", dueAt: null, risk: "high", createdAt: "2026-12-18T01:00:00.000Z" },
      { key: "k-null-high-new", dueAt: null, risk: "high", createdAt: "2026-12-18T09:00:00.000Z" },
      { key: "k-empty-med", dueAt: "", risk: "medium", createdAt: "" },
      { key: "k-bad-low", dueAt: "not-a-date", risk: "low", createdAt: "garbage" },
      { key: "k-epoch-zero", dueAt: null, risk: "medium", createdAt: "1970-01-01T00:00:00.000Z" },
      { key: "k-pre-epoch", dueAt: null, risk: "medium", createdAt: "1969-12-31T23:59:59.000Z" },
      { key: "k-unknown-risk", dueAt: null, risk: unknownRisk, createdAt: "2026-12-18T03:00:00.000Z" },
      { key: "k-proto-risk", dueAt: null, risk: protoRisk, createdAt: "2026-12-18T04:00:00.000Z" },
      { key: "k-same-key", dueAt: "2026-12-18T12:00:00.000Z", risk: "high", createdAt: "2026-12-18T05:00:00.000Z" },
    ];

    for (const a of cases) {
      for (const b of cases) {
        expect(Math.sign(compareDougCentralDecisions(a, b))).toBe(Math.sign(referenceCompare(a, b)));
      }
    }

    const expectedOrder = [...cases].sort(referenceCompare).map((d) => d.key);
    const actualOrder = [...cases].sort(compareDougCentralDecisions).map((d) => d.key);
    expect(actualOrder).toEqual(expectedOrder);

    // Repeat to verify warm memoized cache yields identical results and urgency labels.
    expect(
      [...cases]
        .reverse()
        .sort(compareDougCentralDecisions)
        .map((d) => d.key),
    ).toEqual(expectedOrder);
    const now = new Date("2026-12-18T10:00:00.000Z");
    expect(dougCentralUrgency("2026-12-18T08:00:00.000Z", now)).toBe("overdue");
    expect(dougCentralUrgency("2026-12-18T12:00:00.000Z", now)).toBe("soon");
    expect(dougCentralUrgency("not-a-date", now)).toBe("none");
    expect(dougCentralUrgency(null, now)).toBe("none");
  });

  test("mergeDougCentralOverviews matches reference comparator across multi-workspace and cache-eviction scale", () => {
    const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    const risks: readonly DougCentralRisk[] = ["high", "medium", "low"];
    const sources: DougCentralSource[] = [];

    // 5 workspaces x 140 = 700 decisions (> 512) with mixed valid, null, invalid, equivalent and unique timestamps.
    for (let w = 0; w < 5; w++) {
      const orgId = `org-${w}`;
      const decisions: DougCentralDecision[] = [];
      for (let i = 0; i < 140; i++) {
        const seq = w * 140 + i;
        const mode = seq % 7;
        const dueAt =
          mode === 0
            ? null
            : mode === 1
              ? `bad-due-${seq}`
              : mode === 2
                ? new Date(baseMs + (seq % 12) * 3600_000).toISOString().replace(".000Z", "Z")
                : new Date(baseMs + (700 - seq) * 60_000).toISOString();
        const risk = seq === 13 ? ("other" as DougCentralRisk) : (risks[(seq * 5) % 3] ?? "medium");
        const createdAt =
          seq % 19 === 0 ? "invalid-created" : new Date(baseMs - ((seq * 17) % 500) * 1000).toISOString();
        decisions.push(makeDecision(orgId, `item-${String(700 - seq).padStart(4, "0")}`, { dueAt, risk, createdAt }));
      }
      sources.push({
        source: `acct-${w}`,
        overview: makeOverview([makeWorkspace(orgId, decisions.length)], decisions),
      });
    }

    const merged = mergeDougCentralOverviews(sources);
    const expectedWorkspaces = sources.flatMap(({ source, overview }) =>
      overview.workspaces.map((ws) => `${source}/${ws.orgId}`),
    );
    const expectedDecisions = sources
      .flatMap(({ source, overview }) => overview.decisions.map((d) => ({ ...d, source, key: `${source}|${d.key}` })))
      .sort(referenceCompare);

    expect(merged.workspaces.map((ws) => `${ws.source}/${ws.orgId}`)).toEqual(expectedWorkspaces);
    expect(merged.decisions.map((d) => d.key)).toEqual(expectedDecisions.map((d) => d.key));

    // Edge cases: empty sources and single decision.
    expect(mergeDougCentralOverviews([])).toEqual({ workspaces: [], decisions: [] });
    const single = mergeDougCentralOverviews([
      { source: "only", overview: makeOverview([makeWorkspace("a", 1)], [makeDecision("a", "one")]) },
    ]);
    expect(single.decisions.map((d) => d.key)).toEqual(["only|approval:one"]);
  });
});

describe("use-print-review mask exclusion parity", () => {
  const referenceFilter = (masks: readonly PrintMask[], excluded: readonly number[]): PrintMask[] =>
    masks.filter((_, index) => !excluded.includes(index));

  const makeMasks = (count: number): PrintMask[] =>
    Array.from({ length: count }, (_, i) => ({
      kind: i % 2 === 0 ? "address" : "manual",
      left: (i % 10) * 0.08,
      top: Math.floor(i / 10) * 0.015,
      right: (i % 10) * 0.08 + 0.05,
      bottom: Math.floor(i / 10) * 0.015 + 0.01,
    }));

  test("matches reference filter across empty, fast-path, duplicates, out-of-range, all-excluded and 500x250 scale", () => {
    const empty = makeMasks(0);
    expect(filterActivePrintMasks(empty, [])).toEqual([]);
    expect(filterActivePrintMasks(empty, [0, 1])).toEqual([]);

    const small = makeMasks(8);
    const fastPath = filterActivePrintMasks(small, []);
    expect(fastPath).toEqual(small);
    expect(fastPath).not.toBe(small);

    const edgeExclusions = [[0], [7], [1, 3, 5], [5, 1, 5, -1, 99, 3], [0, 1, 2, 3, 4, 5, 6, 7]];
    for (const excluded of edgeExclusions) {
      expect(filterActivePrintMasks(small, excluded)).toEqual(referenceFilter(small, excluded));
    }

    const large = makeMasks(500);
    const excluded250 = Array.from({ length: 250 }, (_, i) => (i * 2 + 1) % 500);
    expect(filterActivePrintMasks(large, excluded250)).toEqual(referenceFilter(large, excluded250));
  });
});

describe("explicit named re-exports across the 4 converted sub-barrels", () => {
  const BARRELS: { path: string; mod: Record<string, unknown>; expectedKeys: string[] }[] = [
    {
      path: "packages/live/src/document/index.ts",
      mod: liveDocument,
      expectedKeys: [
        "DOC_ALT_CHARS",
        "DOC_BLOCKS",
        "DOC_BODY",
        "DOC_MARKS",
        "DOC_MAX_DEPTH",
        "DOC_MAX_HEADING",
        "DOC_MIN_WIDTH",
        "DOC_SCHEMA_SPEC",
        "blockElement",
        "blockIndex",
        "blockText",
        "blocksLength",
        "blocksMarkdown",
        "blocksText",
        "clipBlocks",
        "deleteBlocks",
        "documentBody",
        "documentChars",
        "documentPreview",
        "documentSource",
        "documentText",
        "documentToMarkdown",
        "ensureBlockIds",
        "initDocument",
        "insertBlocks",
        "isAssetId",
        "isBlockId",
        "isDocBlockName",
        "markdownToBlocks",
        "normalizeBlock",
        "normalizeBlocks",
        "normalizeRuns",
        "parseInlineMarkdown",
        "readBlock",
        "readBlockNode",
        "readBlocks",
        "readDocument",
        "replaceBlocks",
        "replaceDocument",
        "replaceText",
        "rewriteDocument",
        "runsText",
        "runsToMarkdown",
        "setDocumentSource",
        "validateDocument",
        "withBlockIds",
        "writeBlocks",
        "writeDocument",
      ],
    },
    {
      path: "packages/live/src/slides/index.ts",
      mod: liveSlides,
      expectedKeys: [
        "DEFAULT_THEME",
        "ELEMENT_TYPES",
        "FALLBACK_SLOTS",
        "LAYOUTS",
        "SLIDE_CHART_LIMITS",
        "SLIDE_H",
        "SLIDE_LAYOUTS",
        "SLIDE_ROLES",
        "SLIDE_TABLE_LIMITS",
        "SLIDE_W",
        "THEMES",
        "THEME_IDS",
        "addElement",
        "addSlide",
        "arrange",
        "arrangeElements",
        "chartColors",
        "cleanChart",
        "cleanStyle",
        "cleanTable",
        "deckTheme",
        "defaultBox",
        "deleteElements",
        "deleteSlides",
        "duplicateSlide",
        "elementTextFragment",
        "initSlides",
        "isElementType",
        "isSlideLayout",
        "isSlideRole",
        "isThemeId",
        "moveSlide",
        "readDeck",
        "readElement",
        "readElements",
        "readSlide",
        "replaceSlides",
        "roleFamily",
        "setBackground",
        "setHidden",
        "setLayout",
        "setNotes",
        "setTheme",
        "shapeFill",
        "slideByNumber",
        "slideIdsOf",
        "slideNotes",
        "slidesFromData",
        "slidesPreview",
        "slidesText",
        "slidesToData",
        "slotFor",
        "textLook",
        "themeOf",
        "updateElement",
        "validateSlides",
      ],
    },
    {
      path: "packages/ui/src/home-widgets/index.ts",
      mod: uiHomeWidgets,
      expectedKeys: [
        "ALL_HOME_WIDGET_TEMPLATES",
        "BLANK_HOME_WIDGET_SPEC",
        "HOME_WIDGET_ACCENTS",
        "HOME_WIDGET_ACTION_KINDS",
        "HOME_WIDGET_EXTRA_TEMPLATES",
        "HOME_WIDGET_LIMITS",
        "HOME_WIDGET_PLATFORMS",
        "HOME_WIDGET_SCHEDULES",
        "HOME_WIDGET_SIZES",
        "HOME_WIDGET_STATE_TYPES",
        "HOME_WIDGET_TEMPLATES",
        "HOME_WIDGET_VERSION",
        "LAYOUT_TYPES",
        "applyHomeWidgetStateOps",
        "byteLength",
        "homeWidgetByteLength",
        "homeWidgetTemplate",
        "initialStateOf",
        "isHomeWidgetSchedule",
        "isHomeWidgetStateType",
        "isSafeKey",
        "manifestOfSpec",
        "manifestWidens",
        "maskPrivateState",
        "validStateValue",
        "validateHomeWidgetSpec",
      ],
    },
    {
      path: "packages/client/src/send-checks/index.ts",
      mod: sendChecks,
      expectedKeys: ["SEND_CHECK_REST_MS", "createSendChecksApi", "sendCheckKeys", "useLinkCheck", "usePromiseCheck"],
    },
  ];

  test.each(BARRELS)("$path has zero export * and 100% identical runtime exports", ({ path, mod, expectedKeys }) => {
    const source = readFileSync(join(REPO_ROOT, path), "utf8");
    expect(source).not.toMatch(/^\s*export\s+\*/m);
    expect(Object.keys(mod).sort()).toEqual(expectedKeys);
  });
});
