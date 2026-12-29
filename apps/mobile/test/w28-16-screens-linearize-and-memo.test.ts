import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  CentralCouncil,
  CouncilBoard,
  CouncilMember,
  ImportItemKind,
  ImportItemResult,
  ReviewScene,
  VideoReviewNote,
  VideoReviewVersion,
} from "@dougbot/client";
import { inScene } from "@dougbot/client/lib/film-review";
import { choosable, IMPORT_KINDS } from "@dougbot/client/lib/import/flow";
import { setupDom } from "@dougbot/ui/testing/dom";
import { act, createElement, memo, useMemo, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { linkCount, pagesMap, type StarMap } from "../src/features/constellation/logic";
import { orderWidgets } from "../src/features/dashboards/organize-logic";
import {
  activeCouncil,
  councilOptions,
  councilView,
  crossesWorkspaces,
  currentDraft,
  seatKey,
} from "../src/features/doug-central/council-view";
import { designPrefetchTargets, openOn } from "../src/features/review/design-logic";
import { fraction, notePins, RING_MS, ringsAt, unsentOf } from "../src/features/review/logic";
import { notesByScene } from "../src/features/review/scene-logic";

setupDom();

const APP = join(import.meta.dir, "..");
const readSrc = (rel: string) => readFileSync(join(APP, "src", rel), "utf8");

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});

// ── #3 council-view.ts ──────────────────────────────────────────────────────

describe("council-view linearized helpers maintain exact parity", () => {
  const member = (orgId: string, agentId: string, name: string, model = "Sonnet"): CouncilMember => ({
    orgId,
    agentId,
    name,
    model,
    role: "Analyst",
  });

  test("crossesWorkspaces matches Set-size reference across empty, single, same, and mixed seats", () => {
    const cases: CouncilMember[][] = [
      [],
      [member("o1", "a1", "A")],
      [member("o1", "a1", "A"), member("o1", "a2", "B"), member("o1", "a3", "C")],
      [member("o1", "a1", "A"), member("o2", "a2", "B")],
      [member("o1", "a1", "A"), member("o1", "a2", "B"), member("o2", "a3", "C")],
      [member("", "a1", "A"), member("", "a2", "B")],
      [member("", "a1", "A"), member("o1", "a2", "B")],
    ];
    for (const seats of cases) {
      const ref = new Set(seats.map((m) => m.orgId)).size > 1;
      expect(crossesWorkspaces(seats)).toBe(ref);
    }
  });

  test("councilView, currentDraft, and councilOptions match reference implementations at adverse scale (200 candidates)", () => {
    const workspaces = Array.from({ length: 20 }, (_, i) => ({
      orgId: `org-${i}`,
      name: `Workspace ${i}`,
      standing: (i % 4 === 0 ? "hold" : "active") as "active" | "hold",
    }));
    const candidates: CouncilMember[] = Array.from({ length: 200 }, (_, i) =>
      member(`org-${i % 22}`, `ag-${i}`, `Agent ${i}`, i % 2 === 0 ? "Sonnet" : "Gemini"),
    );
    // Include a duplicate seatKey with a different model to confirm collision parity with `.some()`.
    const dupSeatOld = member("org-1", "ag-1", "Agent 1", "OldModel");
    const dupSeatMatch = member("org-1", "ag-1", "Agent 1", "Gemini");
    const candidatesWithDup = [dupSeatOld, ...candidates, dupSeatMatch];

    const councils: CentralCouncil[] = Array.from({ length: 40 }, (_, i) => ({
      id: `c-${i}`,
      status: i === 17 ? "running" : i === 25 ? "queued" : "done",
      createdAt: "2026-12-01T00:00:00.000Z",
      question: "Q",
      members:
        i === 0
          ? []
          : [candidates[i] as CouncilMember, candidates[(i + 1) % candidates.length] as CouncilMember].map((m) => ({
              ...m,
              answer: null,
              revision: null,
            })),
      conclusion: null,
      agreement: null,
      disagreement: null,
    }));
    const board: CouncilBoard = { candidates, councils };

    const view = councilView(board, workspaces);
    const refNames = new Map(workspaces.map((w) => [w.orgId, w.name]));
    const refOpen = new Set(workspaces.filter((w) => w.standing === "active").map((w) => w.orgId));
    const refCandidates = board.candidates.filter((m) => refOpen.has(m.orgId));
    const refReports = board.councils.filter((c) => c.members.length && c.members.every((m) => refNames.has(m.orgId)));
    const refActive = refReports.find(activeCouncil);

    expect([...view.names]).toEqual([...refNames]);
    expect(view.candidates).toEqual(refCandidates);
    expect(view.reports).toEqual(refReports);
    expect(view.active).toBe(refActive);
    expect(councilView(undefined, workspaces)).toEqual({
      names: refNames,
      candidates: [],
      reports: [],
      active: undefined,
    });

    // currentDraft parity (including unchanged ref identity & duplicate seatKey)
    const emptyDraft = { question: "Q", members: [], shareOpinions: true };
    expect(currentDraft(emptyDraft, candidates)).toBe(emptyDraft);

    const matchingDraft = {
      question: "Q",
      members: [dupSeatMatch, candidates[5] as CouncilMember],
      shareOpinions: true,
    };
    expect(currentDraft(matchingDraft, candidatesWithDup)).toBe(matchingDraft);

    const staleDraft = {
      question: "Q",
      members: [
        candidates[2] as CouncilMember,
        { ...(candidates[3] as CouncilMember), model: "Changed" },
        { ...(candidates[4] as CouncilMember), name: "Renamed" },
        member("missing", "x", "Missing"),
      ],
      shareOpinions: true,
    };
    const refMembers = staleDraft.members.filter((m) =>
      candidates.some((c) => seatKey(c) === seatKey(m) && m.model === c.model && m.name === c.name),
    );
    const gotDraft = currentDraft(staleDraft, candidates);
    expect(gotDraft.members).toEqual(refMembers);
    expect(gotDraft.shareOpinions).toBe(false);

    // councilOptions parity
    const picked = candidates.slice(0, 40);
    for (const q of ["", "agent 1", "gemini", "workspace 3", "nomatch"]) {
      const got = councilOptions(view.candidates, picked, view.names, q);
      const ref = view.candidates.filter(
        (m) =>
          !picked.some((p) => seatKey(p) === seatKey(m)) &&
          `${m.name} ${m.model} ${view.names.get(m.orgId) ?? ""}`.toLowerCase().includes(q.toLowerCase()),
      );
      expect(got).toEqual(ref);
    }
  });
});

// ── #5 organize-logic.ts ────────────────────────────────────────────────────

describe("orderWidgets Set-based linearization matches O(W*I) reference", () => {
  const refOrderWidgets = <T extends { id: string; type: "widget" | "tile" }>(
    items: readonly T[],
    ids: readonly string[],
  ): T[] => {
    const widgets = items.filter((item) => item.type === "widget");
    const byId = new Map(widgets.map((w) => [w.id, w]));
    const queue = [...ids.flatMap((id) => byId.get(id) ?? []), ...widgets.filter((w) => !ids.includes(w.id))];
    let k = 0;
    return items.map((item) => (item.type === "widget" ? (queue[k++] ?? item) : item));
  };

  test("exact parity across empty, tiles-only, missing ids, duplicate ids, and 200-widget adverse board", () => {
    type Item = { id: string; type: "widget" | "tile" };
    const small: Item[] = [
      { id: "t1", type: "tile" },
      { id: "w1", type: "widget" },
      { id: "w2", type: "widget" },
      { id: "t2", type: "tile" },
      { id: "w3", type: "widget" },
    ];
    for (const ids of [[], ["w3", "w1"], ["w2", "unknown", "w2"], ["t1", "w3", "w2", "w1"]]) {
      expect(orderWidgets(small, ids)).toEqual(refOrderWidgets(small, ids));
    }
    expect(orderWidgets([], ["a"])).toEqual([]);
    const tilesOnly: Item[] = [
      { id: "t1", type: "tile" },
      { id: "t2", type: "tile" },
    ];
    expect(orderWidgets(tilesOnly, ["t2", "t1"])).toEqual(tilesOnly);

    const large: Item[] = Array.from({ length: 210 }, (_, i) =>
      i % 25 === 0 ? { id: `t-${i}`, type: "tile" } : { id: `w-${i}`, type: "widget" },
    );
    const partialIds = large
      .filter((x) => x.type === "widget")
      .map((x) => x.id)
      .reverse()
      .slice(0, 140);
    partialIds.splice(10, 0, "ghost-1", "ghost-2");
    expect(orderWidgets(large, partialIds)).toEqual(refOrderWidgets(large, partialIds));
  });
});

// ── #6 scene-logic.ts ───────────────────────────────────────────────────────

describe("notesByScene binary-search bucketing matches inScene on all boundary semantics", () => {
  const refNotesByScene = (scenes: ReviewScene[], notes: VideoReviewNote[]) =>
    scenes.map((scene, i) => notes.filter((note) => inScene(note, scene, i === scenes.length - 1)));

  const mkNote = (id: string, atMs: number | null, endMs: number | null = null): VideoReviewNote => ({
    id,
    version: 1,
    atMs,
    endMs,
    page: null,
    kind: null,
    x: null,
    y: null,
    body: "",
    attachments: [],
    voice: false,
    author: null,
    sent: false,
    createdAt: "",
  });

  test("exact boundary parity: cuts, last frame, zero-width scenes, ranges, inverted ranges, NaN, gaps, overlaps, unsorted", () => {
    const contiguous: ReviewScene[] = [
      { startMs: 0, endMs: 1000, label: "s0", approved: false },
      { startMs: 1000, endMs: 2500, label: "s1", approved: false },
      { startMs: 2500, endMs: 4000, label: "s2", approved: false },
    ];
    const edgeNotes = [
      mkNote("whole", null),
      mkNote("neg", -10),
      mkNote("zero", 0),
      mkNote("zero-range-0", 0, 0),
      mkNote("cut1-pt", 1000),
      mkNote("cut1-zero-range", 1000, 1000),
      mkNote("span-to-cut1", 0, 1000),
      mkNote("span-across-cut1", 999, 1001),
      mkNote("span-all", 0, 4000),
      mkNote("span-beyond", -50, 9999),
      mkNote("cut2-pt", 2500),
      mkNote("inverted", 3000, 500),
      mkNote("last-frame-pt", 4000),
      mkNote("last-frame-zero-range", 4000, 4000),
      mkNote("past-end", 4001),
      mkNote("nan-at", Number.NaN),
      mkNote("nan-end", 500, Number.NaN),
    ];
    expect(notesByScene(contiguous, edgeNotes)).toEqual(refNotesByScene(contiguous, edgeNotes));
    expect(notesByScene([], edgeNotes)).toEqual([]);
    expect(notesByScene(contiguous, [])).toEqual([[], [], []]);

    // Zero-width last scene
    const zeroLast: ReviewScene[] = [
      { startMs: 0, endMs: 1000, label: "s0", approved: false },
      { startMs: 1000, endMs: 1000, label: "s1", approved: false },
    ];
    expect(notesByScene(zeroLast, edgeNotes)).toEqual(refNotesByScene(zeroLast, edgeNotes));

    // Gapped scenes
    const gapped: ReviewScene[] = [
      { startMs: 100, endMs: 500, label: "g0", approved: false },
      { startMs: 1000, endMs: 1500, label: "g1", approved: false },
      { startMs: 2500, endMs: 3000, label: "g2", approved: false },
    ];
    expect(notesByScene(gapped, edgeNotes)).toEqual(refNotesByScene(gapped, edgeNotes));

    // Monotonic overlapping scenes
    const overlapping: ReviewScene[] = [
      { startMs: 0, endMs: 1500, label: "o0", approved: false },
      { startMs: 1000, endMs: 2500, label: "o1", approved: false },
      { startMs: 2000, endMs: 4000, label: "o2", approved: false },
    ];
    expect(notesByScene(overlapping, edgeNotes)).toEqual(refNotesByScene(overlapping, edgeNotes));

    // Non-monotonic fallback
    const unsorted: ReviewScene[] = [
      { startMs: 2000, endMs: 4000, label: "u0", approved: false },
      { startMs: 0, endMs: 2000, label: "u1", approved: false },
    ];
    expect(notesByScene(unsorted, edgeNotes)).toEqual(refNotesByScene(unsorted, edgeNotes));
  });

  test("100 scenes x 500 notes adverse workload matches reference 100%", () => {
    const scenes: ReviewScene[] = Array.from({ length: 100 }, (_, i) => ({
      startMs: i * 5000,
      endMs: (i + 1) * 5000,
      label: `Scene ${i}`,
      approved: false,
    }));
    const total = 100 * 5000;
    const notes: VideoReviewNote[] = Array.from({ length: 500 }, (_, i) => {
      if (i % 19 === 0) return mkNote(`n-${i}`, null);
      const at = (i * 7919) % (total + 1);
      const end = i % 5 === 0 ? Math.min(total, at + ((i * 313) % 15000)) : null;
      return mkNote(`n-${i}`, at, end);
    });
    expect(notesByScene(scenes, notes)).toEqual(refNotesByScene(scenes, notes));
  });
});

// ── #7 design-logic.ts ──────────────────────────────────────────────────────

describe("design-logic nearest-2 selection and openOn match references", () => {
  const mkVersion = (version: number, pages: string[], missingPages?: number[]): VideoReviewVersion => ({
    version,
    artifactId: `a-${version}`,
    note: "",
    light: false,
    pages,
    ...(missingPages ? { missingPages } : {}),
    source: false,
    editedBy: null,
    createdAt: "",
  });

  const refPrefetch = (review: { versions: VideoReviewVersion[] }, version: number, slide: number) => {
    const out: { version: number; page: number }[] = [];
    const cur = review.versions.find((v) => v.version === version);
    if (cur && slide < cur.pages.length && !(cur.missingPages ?? []).includes(slide + 1)) {
      out.push({ version, page: slide + 1 });
    }
    const others = review.versions
      .filter((v) => v.version !== version && v.pages.length > 0)
      .sort((a, b) => Math.abs(a.version - version) - Math.abs(b.version - version))
      .slice(0, 2);
    for (const v of others) {
      const page = Math.min(slide, v.pages.length);
      if (!(v.missingPages ?? []).includes(page)) out.push({ version: v.version, page });
    }
    return out;
  };

  test("designPrefetchTargets preserves exact stable tie-breaking across all distance patterns", () => {
    const cases: { versions: VideoReviewVersion[]; version: number; slide: number }[] = [
      // Ties: equal distances at 2
      {
        versions: [mkVersion(3, ["p1", "p2"]), mkVersion(7, ["p1"]), mkVersion(5, ["p1", "p2"]), mkVersion(3, ["p1"])],
        version: 5,
        slide: 1,
      },
      // [2, 1, 2]
      {
        versions: [mkVersion(3, ["p1"]), mkVersion(4, ["p1"]), mkVersion(7, ["p1"]), mkVersion(5, ["p1", "p2"])],
        version: 5,
        slide: 1,
      },
      // [3, 2, 2, 1]
      {
        versions: [mkVersion(2, ["p1"]), mkVersion(3, ["p1"]), mkVersion(7, ["p1"]), mkVersion(6, ["p1"])],
        version: 5,
        slide: 1,
      },
      // [3, 1, 1]
      { versions: [mkVersion(8, ["p1"]), mkVersion(4, ["p1"]), mkVersion(6, ["p1"])], version: 5, slide: 1 },
      // [1, 2, 1]
      { versions: [mkVersion(6, ["p1"]), mkVersion(7, ["p1"]), mkVersion(4, ["p1"])], version: 5, slide: 1 },
      // Empty pages & missing pages
      {
        versions: [
          mkVersion(1, []),
          mkVersion(2, ["a", "b"], [2]),
          mkVersion(3, ["a", "b"], [2]),
          mkVersion(4, ["a"], [1]),
          mkVersion(5, ["a", "b"]),
        ],
        version: 2,
        slide: 2,
      },
      // Adverse 100 versions
      {
        versions: Array.from({ length: 100 }, (_, i) =>
          mkVersion(((i * 37) % 100) + 1, i % 11 === 0 ? [] : ["p1", "p2", "p3"], i % 7 === 0 ? [2] : undefined),
        ),
        version: 50,
        slide: 2,
      },
    ];
    for (const c of cases) {
      expect(designPrefetchTargets({ versions: c.versions }, c.version, c.slide)).toEqual(
        refPrefetch({ versions: c.versions }, c.version, c.slide),
      );
    }
  });

  test("openOn matches filter-length reference", () => {
    const notes: VideoReviewNote[] = Array.from({ length: 200 }, (_, i) => ({
      id: `n-${i}`,
      version: 1,
      atMs: null,
      endMs: null,
      page: i % 10 === 0 ? null : (i % 5) + 1,
      kind: null,
      x: null,
      y: null,
      body: "",
      attachments: [],
      voice: false,
      author: null,
      sent: i % 3 === 0,
      createdAt: "",
    }));
    for (const page of [1, 2, 3, 4, 5, 99]) {
      expect(openOn(notes, page)).toBe(notes.filter((n) => n.page === page && !n.sent).length);
    }
    expect(openOn([], 1)).toBe(0);
  });
});

// ── #8 review/logic.ts ──────────────────────────────────────────────────────

describe("review/logic unsentOf, ringsAt, and notePins match references", () => {
  const mkNote = (over: Partial<VideoReviewNote>): VideoReviewNote => ({
    id: "n",
    version: 1,
    atMs: 0,
    endMs: null,
    page: null,
    kind: null,
    x: null,
    y: null,
    body: "",
    attachments: [],
    voice: false,
    author: null,
    sent: false,
    createdAt: "",
    ...over,
  });

  const refNotePins = (notes: readonly Pick<VideoReviewNote, "id" | "atMs" | "endMs" | "sent">[]) => {
    const timed = notes
      .filter((n): n is typeof n & { atMs: number } => n.atMs !== null)
      .sort((a, b) => a.atMs - b.atMs);
    const end = timed.reduce((x, n) => Math.max(x, n.endMs ?? n.atMs, n.atMs), 0);
    if (timed.length === 0) return [];
    const span = end > 0 ? end / 0.9 : 1;
    return timed.map((n) => ({ id: n.id, at: end > 0 ? fraction(n.atMs / span) : 0.5, sent: n.sent }));
  };

  test("unsentOf, ringsAt boundary values, and notePins (sorted, unsorted, ties, zero-span, endMs)", () => {
    const notes = [
      mkNote({ id: "a", version: 2, atMs: 5000, endMs: 7000, x: 0.2, y: 0.3, sent: false }),
      mkNote({ id: "b", version: 2, atMs: 1000, endMs: null, x: 0.5, y: 0.5, sent: true }),
      mkNote({ id: "c", version: 2, atMs: 1000, endMs: null, x: null, y: 0.5, sent: false }),
      mkNote({ id: "d", version: 1, atMs: 3000, endMs: null, x: 0.1, y: 0.1, sent: false }),
      mkNote({ id: "w", version: 2, atMs: null, endMs: null, x: 0.5, y: 0.5, sent: false }),
    ];

    expect(unsentOf({ version: 2, notes })).toBe(notes.filter((n) => n.version === 2 && !n.sent).length);
    expect(unsentOf({ version: 1, notes })).toBe(notes.filter((n) => n.version === 1 && !n.sent).length);
    expect(unsentOf({ version: 9, notes })).toBe(0);

    // Exact boundary tests for ringsAt
    for (const ms of [
      1000 - RING_MS / 2 - 1,
      1000 - RING_MS / 2,
      1000 + RING_MS,
      1000 + RING_MS + 1,
      5000 - RING_MS / 2 - 1,
      5000 - RING_MS / 2,
      6000,
      7000 + RING_MS,
      7000 + RING_MS + 1,
    ]) {
      const ref = notes.filter((n) => {
        if (n.atMs === null || n.x === null || n.y === null) return false;
        const end = n.endMs ?? n.atMs;
        return ms >= n.atMs - RING_MS / 2 && ms <= end + RING_MS;
      });
      expect(ringsAt(notes, ms)).toEqual(ref);
    }

    // notePins parity across unsorted, already-sorted, ties, zero, negative, empty
    expect(notePins(notes)).toEqual(refNotePins(notes));
    const alreadySorted = [
      mkNote({ id: "s1", atMs: 100 }),
      mkNote({ id: "s2", atMs: 100, sent: true }),
      mkNote({ id: "s3", atMs: 500, endMs: 2000 }),
    ];
    expect(notePins(alreadySorted)).toEqual(refNotePins(alreadySorted));
    expect(notePins([mkNote({ id: "z1", atMs: 0 }), mkNote({ id: "z2", atMs: 0, sent: true })])).toEqual(
      refNotePins([mkNote({ id: "z1", atMs: 0 }), mkNote({ id: "z2", atMs: 0, sent: true })]),
    );
    expect(notePins([mkNote({ id: "w", atMs: null })])).toEqual([]);
  });
});

// ── #9 StudioDelivery Intl.DateTimeFormat parity ────────────────────────────

describe("StudioDelivery cached Intl.DateTimeFormat matches Date.toLocaleString exactly", () => {
  const NEXT_AT_OPTIONS: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  };

  test("exact character-for-character equality across pt-BR and en for varied timestamps", () => {
    const timestamps = [
      "2026-01-01T00:00:00.000Z",
      "2026-01-05T03:04:05.000Z",
      "2026-03-08T08:09:07.000Z",
      "2026-06-15T12:00:00.000Z",
      "2026-06-15T14:30:45.000Z",
      "2026-12-31T23:59:59.000Z",
      "2028-02-29T18:05:09.000Z",
    ];
    for (const locale of ["pt-BR", "en"] as const) {
      const fmt = new Intl.DateTimeFormat(locale, NEXT_AT_OPTIONS);
      for (const iso of timestamps) {
        const d = new Date(iso);
        expect(fmt.format(d)).toBe(d.toLocaleString(locale));
      }
    }
    const invalid = new Date("not-a-date");
    expect(invalid.toString()).toBe(invalid.toLocaleString("pt-BR"));
  });
});

// ── #10 WikiMap linkCounts parity & #11 ImportScreen grouping parity ────────

describe("algorithmic parity for WikiMap linkCounts, ImportScreen grouping, and Set-based same()", () => {
  test("WikiMap single-pass linkCounts matches linkCount(map, id) including self-loops and 500n/2000e graph", () => {
    const graph = {
      nodes: Array.from({ length: 500 }, (_, i) => ({
        slug: `p-${i}`,
        title: `Page ${i}`,
        folder: `f-${i % 8}`,
      })),
      edges: Array.from({ length: 2000 }, (_, i) => ({
        from: `p-${i % 500}`,
        to: `p-${(i * 7 + 13) % 500}`,
      })),
    };
    const map: StarMap = pagesMap(graph as Parameters<typeof pagesMap>[0]);
    // Also add a synthetic self-loop to verify exact parity with `l.from === id || l.to === id`.
    map.links.push({ from: "p-0", to: "p-0", recent: false });

    const linkCounts = new Map<string, number>();
    for (const l of map.links) {
      linkCounts.set(l.from, (linkCounts.get(l.from) ?? 0) + 1);
      if (l.to !== l.from) linkCounts.set(l.to, (linkCounts.get(l.to) ?? 0) + 1);
    }
    for (const s of map.stars) {
      expect(linkCounts.get(s.id) ?? 0).toBe(linkCount(map, s.id));
    }
  });

  test("ImportScreen single-pass grouping matches IMPORT_KINDS filter, anyChoosable, and allUnchanged", () => {
    const groupOnce = (items: ImportItemResult[]) => {
      const byKind = new Map<ImportItemKind, ImportItemResult[]>();
      let anyChoosable = false;
      let allUnchanged = items.length > 0;
      for (const item of items) {
        if (!anyChoosable && choosable(item)) anyChoosable = true;
        if (allUnchanged && item.action !== "unchanged") allUnchanged = false;
        let bucket = byKind.get(item.kind);
        if (!bucket) {
          bucket = [];
          byKind.set(item.kind, bucket);
        }
        bucket.push(item);
      }
      const groups: { kind: ImportItemKind; items: ImportItemResult[] }[] = [];
      for (const kind of IMPORT_KINDS) {
        const list = byKind.get(kind);
        if (list && list.length > 0) groups.push({ kind, items: list });
      }
      return { groups, anyChoosable, allUnchanged };
    };

    const mk = (kind: ImportItemKind, i: number, action: ImportItemResult["action"]): ImportItemResult =>
      ({ kind, key: `k-${i}`, label: `Item ${i}`, action }) as ImportItemResult;

    const datasets: ImportItemResult[][] = [
      [],
      [mk("agent", 1, "unchanged"), mk("note", 2, "unchanged")],
      [mk("skill", 1, "skip"), mk("channel", 2, "unchanged")],
      Array.from({ length: 1000 }, (_, i) =>
        mk(
          IMPORT_KINDS[i % IMPORT_KINDS.length] as ImportItemKind,
          i,
          i % 4 === 0 ? "unchanged" : i % 3 === 0 ? "update" : "create",
        ),
      ),
    ];
    for (const items of datasets) {
      const got = groupOnce(items);
      const refGroups = IMPORT_KINDS.map((kind) => ({ kind, items: items.filter((i) => i.kind === kind) })).filter(
        (g) => g.items.length > 0,
      );
      expect(got.groups).toEqual(refGroups);
      expect(got.anyChoosable).toBe(items.some(choosable));
      expect(got.allUnchanged).toBe(items.length > 0 && items.every((i) => i.action === "unchanged"));
    }
  });

  test("Set-based same(a, b) matches a.every(id => b.includes(id)) including duplicates", () => {
    const sameSet = (a: readonly string[], b: readonly string[]) => {
      if (a.length !== b.length) return false;
      if (a.length === 0) return true;
      const set = new Set(b);
      for (let i = 0; i < a.length; i++) {
        if (!set.has(a[i] as string)) return false;
      }
      return true;
    };
    const sameRef = (a: readonly string[], b: readonly string[]) =>
      a.length === b.length && a.every((id) => b.includes(id));

    const pairs: [string[], string[]][] = [
      [[], []],
      [["a"], ["a"]],
      [
        ["a", "b"],
        ["b", "a"],
      ],
      [
        ["a", "b"],
        ["a", "c"],
      ],
      [["a"], ["a", "b"]],
      [
        ["a", "a"],
        ["a", "b"],
      ],
    ];
    for (const [a, b] of pairs) {
      expect(sameSet(a, b)).toBe(sameRef(a, b));
    }
  });
});

// ── React memoization & useSyncExternalStore boolean selector stability ─────

describe("React memo render counts and hoisted boolean store selector stability", () => {
  test("React.memo + useMemo skip child re-renders across 20 parent updates with stable props", async () => {
    let childRenders = 0;
    let computeCalls = 0;
    const Child = memo(function Child({ value }: { value: string }) {
      childRenders++;
      const computed = useMemo(() => {
        computeCalls++;
        return value.toUpperCase();
      }, [value]);
      return createElement("span", null, computed);
    });
    const Parent = ({ tick, value }: { tick: number; value: string }) =>
      createElement("div", { "data-tick": tick }, createElement(Child, { value }));

    root = createRoot(document.createElement("div"));
    for (let i = 0; i < 20; i++) {
      await act(async () => {
        root?.render(createElement(Parent, { tick: i, value: "stable" }));
      });
    }
    expect(childRenders).toBe(1);
    expect(computeCalls).toBe(1);

    await act(async () => {
      root?.render(createElement(Parent, { tick: 21, value: "updated" }));
    });
    expect(childRenders).toBe(2);
    expect(computeCalls).toBe(2);
  });

  test("hoisted boolean selector () => playingId() === SAMPLE prevents re-renders on unrelated audio", async () => {
    const SAMPLE = "whatsapp-voice-sample";
    let current: string | null = null;
    const listeners = new Set<() => void>();
    const subscribe = (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    };
    const setPlaying = (id: string | null) => {
      current = id;
      for (const l of listeners) l();
    };
    const isSamplePlaying = () => current === SAMPLE;

    let renders = 0;
    let lastPlaying = false;
    const Consumer = () => {
      renders++;
      lastPlaying = useSyncExternalStore(subscribe, isSamplePlaying);
      return createElement("span", null, lastPlaying ? "playing" : "idle");
    };

    root = createRoot(document.createElement("div"));
    await act(async () => {
      root?.render(createElement(Consumer));
    });
    expect(renders).toBe(1);
    expect(lastPlaying).toBe(false);

    // 50 unrelated audio playback transitions must trigger 0 re-renders
    for (let i = 0; i < 50; i++) {
      await act(async () => {
        setPlaying(`voice-msg-${i}`);
      });
    }
    await act(async () => {
      setPlaying(null);
    });
    expect(renders).toBe(1);
    expect(lastPlaying).toBe(false);

    // Transitioning to and from SAMPLE triggers exactly 2 re-renders
    await act(async () => {
      setPlaying(SAMPLE);
    });
    expect(renders).toBe(2);
    expect(lastPlaying).toBe(true);

    await act(async () => {
      setPlaying("other-msg");
    });
    expect(renders).toBe(3);
    expect(lastPlaying).toBe(false);
  });
});

// ── Structural invariants across all 11 TSX screens/components ──────────────

describe("structural linearization and memoization invariants on TSX screens", () => {
  test("AgentEditorsScreen uses Set lookups, memoized roleList/people/roleById, and O(N) same()", () => {
    const src = readSrc("features/agents/AgentEditorsScreen.tsx");
    expect(src).toContain("const roleById = useMemo(");
    expect(src).toContain("roleById.get(id)?.name");
    expect(src).not.toContain("roles?.find(");
    expect(src).toContain("const draftRoleIds = useMemo(() => new Set(draft.roleIds), [draft.roleIds]);");
    expect(src).toContain("const draftUserIds = useMemo(() => new Set(draft.userIds), [draft.userIds]);");
    expect(src).not.toContain("draft[list].includes(");
    expect(src).toContain("const roleList = useMemo(");
    expect(src).toContain("const people = useMemo(");
    expect(src).not.toContain("b.includes(id)");
  });

  test("VaultAccessScreen uses Set lookups, memoized roleList/people, and avoids double memberById.get()", () => {
    const src = readSrc("features/vault/VaultAccessScreen.tsx");
    expect(src).toContain("const draftRoleIds = useMemo(() => new Set(draft.roleIds), [draft.roleIds]);");
    expect(src).toContain("const draftUserIds = useMemo(() => new Set(draft.userIds), [draft.userIds]);");
    expect(src).not.toContain("draft[list].includes(");
    expect(src).toContain("const roleList = useMemo(");
    expect(src).toContain("const people = useMemo(");
    expect(src.match(/dir\.memberById\.get\(/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  test("InviteFields memoizes roleIdSet, channelById Map, general, right, picked, shownChannels, shownAgents", () => {
    const src = readSrc("features/members/InviteFields.tsx");
    expect(src).toContain("const roleIdSet = useMemo(() => new Set(d.roleIds), [d.roleIds]);");
    expect(src).toContain("const channelById = useMemo(");
    expect(src).toContain("const general = useMemo(");
    expect(src).toContain("const right = useMemo(");
    expect(src).toContain("const picked = useMemo(");
    expect(src).toContain("const shownChannels = useMemo(");
    expect(src).toContain("const shownAgents = useMemo(");
    expect(src).not.toContain("channels.find((x) => x.id === id)");
    expect(src).not.toContain("d.roleIds.includes(r.id)");
  });

  test("StudioDelivery caches Intl.DateTimeFormat at module level and memoizes nextAt before early return", () => {
    const src = readSrc("features/review/StudioDelivery.tsx");
    expect(src).toContain("new Intl.DateTimeFormat(locale, NEXT_AT_OPTIONS)");
    expect(src).not.toContain(".toLocaleString(");
    const memoIdx = src.indexOf("const nextAtLabel = useMemo(");
    const returnIdx = src.indexOf("if (!master && !schedule) return null;");
    expect(memoIdx).toBeGreaterThan(-1);
    expect(memoIdx).toBeLessThan(returnIdx);
  });

  test("WikiMap memoizes heart, starById, linkCounts, hasAgentStars, and items for O(1) star taps", () => {
    const src = readSrc("features/wiki/WikiMap.tsx");
    expect(src).toContain("const heart = useMemo(() => (map ? mostLinked(map) : null), [map]);");
    expect(src).toContain("const starById = useMemo(");
    expect(src).toContain("const linkCounts = useMemo(");
    expect(src).toContain("const hasAgentStars = useMemo(");
    expect(src).toContain("const items = useMemo(");
    expect(src).not.toContain("linkCount(map,");
    expect(src).not.toContain("map?.stars.find(");
  });

  test("ImportScreen memoizes single-pass groups, anyChoosable, and allUnchanged keyed solely on planned", () => {
    const src = readSrc("features/settings/ImportScreen.tsx");
    expect(src).toContain("const { groups, anyChoosable, allUnchanged } = useMemo(");
    expect(src).toContain("}, [planned]);");
    expect(src).not.toContain("planned.items.filter((i) => i.kind === kind)");
  });

  test("DatePill, ChannelPicker, and UpcomingRuns are wrapped in memo with memoized derived values", () => {
    const datePill = readSrc("features/chat/DatePill.tsx");
    expect(datePill).toContain("export const DatePill = memo(");
    expect(datePill).toContain("const label = useMemo(");

    const picker = readSrc("features/chat/ChannelPicker.tsx");
    expect(picker).toContain("export const ChannelPicker = memo(");
    expect(picker).toContain("const options = useMemo(() => channelOptions(query, channels, 6), [query, channels]);");

    const runs = readSrc("features/routines/UpcomingRuns.tsx");
    expect(runs).toContain("export const UpcomingRuns = memo(");
    expect(runs).toContain(
      "const clocks = useMemo(() => runClocks(lang, runs, zone, myZone), [lang, runs, zone, myZone]);",
    );
    expect(runs).toContain("const formatted = useMemo(");
  });

  test("right-hand/SettingsScreen memoizes hours and days keyed on locale before early return", () => {
    const src = readSrc("features/right-hand/SettingsScreen.tsx");
    const hoursIdx = src.indexOf("const hours = useMemo(");
    const daysIdx = src.indexOf("const days = useMemo(");
    const earlyReturnIdx = src.indexOf("if (!prefs) return null;");
    expect(hoursIdx).toBeGreaterThan(-1);
    expect(daysIdx).toBeGreaterThan(hoursIdx);
    expect(daysIdx).toBeLessThan(earlyReturnIdx);
    expect(src).toContain("options={days}");
  });

  test("WhatsAppNumberScreen hoists boolean playback selector and memoizes voiceById Map before early return", () => {
    const src = readSrc("features/whatsapp/WhatsAppNumberScreen.tsx");
    expect(src).toContain("const isSamplePlaying = () => playingId() === SAMPLE;");
    expect(src).toContain("useSyncExternalStore(subscribePlayback, isSamplePlaying)");
    expect(src).not.toContain("useSyncExternalStore(subscribePlayback, playingId)");
    const mapIdx = src.indexOf("const voiceById = useMemo(");
    const returnIdx = src.indexOf("if (!voices.data?.on || !list) return null;");
    expect(mapIdx).toBeGreaterThan(-1);
    expect(mapIdx).toBeLessThan(returnIdx);
    expect(src).not.toContain("list.find(");
  });
});
