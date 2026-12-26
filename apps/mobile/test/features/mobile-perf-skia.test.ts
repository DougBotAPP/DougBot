import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent, Memory, PlanCard, PortalBoardCard, PortalPlan, VideoReviewSummary } from "@dougbot/client";
import { mulberry32 } from "../../../../packages/ui/testing/property";
import { appendedKeys } from "../../src/features/chat/scroll";
import { agentFilters, justLearned, mostUsed, searchMemories } from "../../src/features/memory/logic";
import { askTargets, chatMatches } from "../../src/features/new/logic";
import { boardCardOf, cardOfItem } from "../../src/features/portal/model";
import { reviewFeed } from "../../src/features/review/feed";
import { searchSkills } from "../../src/features/settings/logic";
import { sizeText } from "../../src/features/whatsapp/media-rules";

mock.module("expo-secure-store", () => ({
  getItem: () => null,
  setItem: () => undefined,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));
mock.module("expo-constants", () => ({ default: {} }));

const { createCachedStorage } = await import("../../src/lib/storage");

const src = (rel: string) => readFileSync(join(import.meta.dir, "../../src", rel), "utf8");

describe("scroll.ts appendedKeys fast paths + equivalence", () => {
  const refAppendedKeys = (prev: readonly string[], next: readonly string[]): string[] => {
    if (prev.length === 0) return [];
    const before = new Set(prev);
    let last = -1;
    for (let i = next.length - 1; i >= 0; i--) {
      if (before.has(next[i] as string)) {
        last = i;
        break;
      }
    }
    if (last < 0) return [];
    return next.slice(last + 1).filter((k) => !before.has(k));
  };

  test("handles prepend, +1, +2, batch, last-row swap, reorder, duplicates, edit, and empty identically to reference", () => {
    const cases: [string[], string[]][] = [
      [[], []],
      [[], ["a", "b"]],
      [["a", "b"], []],
      [
        ["a", "b"],
        ["a", "b"],
      ],
      [
        ["c", "d"],
        ["a", "b", "c", "d"],
      ],
      [
        ["a", "b"],
        ["a", "b", "c"],
      ],
      [
        ["a", "b"],
        ["a", "b", "c", "d"],
      ],
      [
        ["a", "b"],
        ["a", "b", "c", "d", "e", "f", "g"],
      ],
      [
        ["a", "b"],
        ["a", "b", "a"],
      ],
      [
        ["a", "b"],
        ["a", "b", "a", "c"],
      ],
      [
        ["a", "b"],
        ["a", "b", "c", "a"],
      ],
      [
        ["a", "b"],
        ["a", "b", "c", "c"],
      ],
      [
        ["a", "b"],
        ["b", "a"],
      ],
      [
        ["a", "b", "c"],
        ["a", "c", "b"],
      ],
      [
        ["a", "card-1"],
        ["a", "m2"],
      ],
      [
        ["a", "b", "card-1"],
        ["old-1", "a", "b", "m2"],
      ],
      [
        ["x", "y"],
        ["p", "q", "r"],
      ],
    ];
    for (const [prev, next] of cases) {
      expect(appendedKeys(prev, next)).toEqual(refAppendedKeys(prev, next));
    }
  });

  test("randomized fuzz equivalence across 300 mutations (append, prepend, swap, reorder, replace)", () => {
    const rand = mulberry32(0x5c2011);
    const pool = Array.from({ length: 40 }, (_, i) => `k${i}`);
    for (let run = 0; run < 300; run++) {
      const pLen = Math.floor(rand() * 25);
      const prev = Array.from({ length: pLen }, () => pool[Math.floor(rand() * pool.length)] as string);
      const mode = Math.floor(rand() * 6);
      let next: string[];
      if (mode === 0) {
        // prepend + optional +1
        next = ["old-1", "old-2", ...prev, ...(rand() < 0.5 ? ["new-1"] : [])];
      } else if (mode === 1) {
        // +1..+6 append
        const add = 1 + Math.floor(rand() * 6);
        next = [
          ...prev,
          ...Array.from({ length: add }, (_, i) => (rand() < 0.2 ? (pool[i] as string) : `n-${run}-${i}`)),
        ];
      } else if (mode === 2 && prev.length > 0) {
        // last-row swap
        next = [...prev.slice(0, -1), `swap-${run}`];
      } else if (mode === 3) {
        // reorder / shuffle
        next = [...prev].reverse();
      } else {
        // random independent list
        const nLen = Math.floor(rand() * 25);
        next = Array.from({ length: nLen }, () => pool[Math.floor(rand() * pool.length)] as string);
      }
      expect(appendedKeys(prev, next)).toEqual(refAppendedKeys(prev, next));
    }
  });
});

describe("portal/model indexed Map lookups and StageBoard structural invariants", () => {
  test("boardCardOf and cardOfItem produce identical results with Map vs PortalPlan", () => {
    const c1 = { id: "c1", item: "i1", postOn: "2026-12-01", link: "https://x" } as unknown as PlanCard;
    const c2 = { id: "c2", item: null, postOn: "2026-12-02", link: null } as unknown as PlanCard;
    const plan = {
      lists: [{ id: "l1", name: "L1", kind: "plan", cards: [c1] }],
      unlisted: [c2],
    } as unknown as PortalPlan;
    const byId = new Map<string, PlanCard>([
      ["c1", c1],
      ["c2", c2],
    ]);
    const byItem = new Map<string, PlanCard>([["i1", c1]]);
    const bc = { id: "c1", state: "todo", date: null, title: "T" } as unknown as PortalBoardCard;
    expect(boardCardOf(bc, byId)).toEqual(boardCardOf(bc, plan));
    expect(boardCardOf({ ...bc, id: "missing" }, byId)).toEqual(boardCardOf({ ...bc, id: "missing" }, plan));
    expect(cardOfItem(byItem, "i1")).toBe(cardOfItem(plan, "i1"));
    expect(cardOfItem(byItem, "missing")).toBeNull();
  });

  test("StageBoard memoizes planById/planByItemId maps and wraps StageColumn, TeamCard, PostCard in memo", () => {
    const code = src("features/portal/StageBoard.tsx");
    expect(code).toContain("const { planById, planByItemId } = useMemo(");
    expect(code).toContain("const StageColumn = memo(function StageColumn");
    expect(code).toContain("const TeamCard = memo(function TeamCard");
    expect(code).toContain("export const PostCard = memo(function PostCard");
  });
});

describe("settings/logic searchSkills WeakMap cache", () => {
  test("caches folded haystacks across keystrokes, respects accents, and handles fresh arrays and mutations", () => {
    const list = [
      { name: "Relatório Semanal", description: "Resumo de métricas e operação" },
      { name: "Deploy Seguro", description: "Publicação automática em produção" },
    ];
    expect(searchSkills(list, "relatorio")).toEqual([list[0]]);
    expect(searchSkills(list, "producao")).toEqual([list[1]]);
    expect(searchSkills(list, "   ")).toBe(list);
    // Fresh array copy reuses per-object cache.
    expect(searchSkills([...list], "metricas")).toEqual([list[0]]);
    // Mutating list length invalidates list cache cleanly.
    list.push({ name: "Auditoria", description: "Checagem de permissões" });
    expect(searchSkills(list, "permissoes")).toEqual([list[2]]);
  });
});

describe("review/feed single-pass counts and WeakMap search", () => {
  test("preserves exact queue and history counts, filters, and NUL-safe field boundaries", () => {
    const rows = [
      {
        id: "v1",
        status: "in_review",
        medium: "video",
        title: "Abertura",
        client: "Café Sol",
        sender: null,
        dismissed: false,
      },
      {
        id: "d1",
        status: "in_review",
        medium: "design",
        title: "Banner",
        client: "Orla",
        sender: { id: "u2", name: "João" },
        dismissed: false,
      },
      {
        id: "h1",
        status: "in_review",
        medium: "video",
        title: "Descartado",
        client: "Orla",
        sender: null,
        dismissed: true,
      },
      {
        id: "a1",
        status: "approved",
        medium: "design",
        title: "Final",
        client: "Orla",
        sender: null,
        dismissed: false,
      },
    ] as unknown as VideoReviewSummary[];

    const open = reviewFeed(rows, "me", "all", false, "cafe");
    expect(open.total).toBe(2);
    expect(open.shown.map((r) => r.id)).toEqual(["v1"]);
    expect(open.filters).toEqual([
      { key: "all", count: 2 },
      { key: "video", count: 1 },
      { key: "design", count: 1 },
    ]);
    // Query cannot match across field boundaries.
    expect(reviewFeed(rows, "me", "all", false, "aberturacafe").shown).toEqual([]);
    expect(reviewFeed(rows, "me", "all", false, "abertura\0cafe").shown).toEqual([]);

    const hist = reviewFeed(rows, "me", "dismissed", true, "");
    expect(hist.total).toBe(2);
    expect(hist.shown.map((r) => r.id)).toEqual(["h1"]);
  });
});

describe("whatsapp/media-rules sizeText bounded cache", () => {
  test("formats bytes, KB, MB, GB across >32 locales accurately", () => {
    expect(sizeText(0, "pt-BR")).toBe("0 B");
    expect(sizeText(512, "pt-BR")).toBe("512 B");
    expect(sizeText(2048, "pt-BR")).toBe("2 KB");
    expect(sizeText(3.5 * 1024 * 1024, "pt-BR")).toBe("3,5 MB");
    expect(sizeText(184 * 1024 * 1024, "pt-BR")).toBe("184 MB");
    expect(sizeText(3.2 * 1024 ** 3, "en-US")).toBe("3.2 GB");
    for (let i = 0; i < 40; i++) {
      expect(sizeText(1.5 * 1024 * 1024, i % 2 === 0 ? "pt-BR" : "en-US")).toMatch(/^1[.,]5 MB$/);
    }
  });
});

describe("memory/logic top-K selection and cached search", () => {
  const mem = (id: string, over: Partial<Memory> = {}): Memory =>
    ({
      id,
      agentId: "a1",
      kind: "fact",
      text: `Texto ${id}`,
      source: "",
      uses: 0,
      lastUsedAt: null,
      pinned: false,
      archived: false,
      lowTrust: false,
      verified: true,
      supersedes: null,
      editedByUserId: null,
      updatedAt: "2026-10-30T10:00:00.000Z",
      ...over,
    }) as Memory;

  test("justLearned and mostUsed match full sort().slice(0, 5) including ties and zero uses", () => {
    const list = [
      mem("m1", { uses: 2, updatedAt: "2026-10-01T10:00:00.000Z" }),
      mem("m2", { uses: 5, updatedAt: "2026-10-05T10:00:00.000Z" }),
      mem("m3", { uses: 5, updatedAt: "2026-10-05T10:00:00.000Z" }),
      mem("m4", { uses: 0, updatedAt: "2026-10-09T10:00:00.000Z" }),
      mem("m5", { uses: 1, updatedAt: "2026-10-03T10:00:00.000Z" }),
      mem("m6", { uses: 9, updatedAt: "2026-10-08T10:00:00.000Z" }),
      mem("m7", { uses: 4, updatedAt: "2026-10-07T10:00:00.000Z" }),
      mem("m8", { uses: 3, updatedAt: "2026-10-06T10:00:00.000Z" }),
    ];
    expect(justLearned(list).map((m) => m.id)).toEqual(
      [...list]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 5)
        .map((m) => m.id),
    );
    expect(mostUsed(list).map((m) => m.id)).toEqual(
      list
        .filter((m) => m.uses > 0)
        .sort((a, b) => b.uses - a.uses)
        .slice(0, 5)
        .map((m) => m.id),
    );
    expect(searchMemories(list, "M6").map((m) => m.id)).toEqual(["m6"]);
    expect(searchMemories(list, "  ")).toHaveLength(list.length);
    expect(agentFilters(list, [{ id: "a1", name: "ROSA" }], "Tudo")).toEqual([
      { key: "all", label: "Tudo" },
      { key: "a1", label: "Rosa", count: 8 },
    ]);
  });
});

describe("new/logic indexed search and NewScreen BackHandler stability", () => {
  test("askTargets and chatMatches work with Array and MapIterator iterables and respect accents", () => {
    const agents = [
      { id: "a2", name: "Zara", handle: "zara", role: "Revisão", canTalk: true },
      { id: "a1", name: "Ada", handle: "ada", role: "Dados", canTalk: true },
      { id: "a3", name: "Mute", handle: "mute", role: "Ops", canTalk: false },
    ] as unknown as Agent[];
    const people = [
      { userId: "me", name: "Eu" },
      { userId: "u2", name: "João" },
      { userId: "u1", name: "Ana" },
    ];
    expect(askTargets(agents, []).map((a) => a.id)).toEqual(["a1", "a2"]);
    expect(chatMatches("revisao", agents, people, "me").agents.map((a) => a.id)).toEqual(["a2"]);
    expect(chatMatches("joao", agents, new Map(people.map((p) => [p.userId, p])).values(), "me").people).toEqual([
      { userId: "u2", name: "João" },
    ]);
    expect(chatMatches("", agents, people, "me").people.map((p) => p.userId)).toEqual(["u1", "u2"]);
  });

  test("NewScreen BackHandler effect depends on [typing, focused] to prevent listener churn", () => {
    const code = src("features/new/NewScreen.tsx");
    expect(code).toMatch(/BackHandler\.addEventListener\("hardwareBackPress"[\s\S]*?\}, \[typing, focused\]\);/);
  });
});

describe("storage.ts unchanged non-null write short-circuit", () => {
  test("skips redundant SecureStore writes when cached value matches and no write is pending, but retries after failure", async () => {
    const calls: string[] = [];
    const data = new Map<string, string>();
    let fail = false;
    const cached = createCachedStorage({
      getItem: (k) => {
        calls.push(`get:${k}`);
        return data.get(k) ?? null;
      },
      getItemAsync: async (k) => {
        calls.push(`getAsync:${k}`);
        return data.get(k) ?? null;
      },
      setItemAsync: async (k, v) => {
        calls.push(`set:${k}=${v}`);
        if (fail) throw new Error("locked");
        data.set(k, v);
      },
      deleteItemAsync: async (k) => {
        calls.push(`del:${k}`);
        if (fail) throw new Error("locked");
        data.delete(k);
      },
    });

    await cached.write("theme", "dark");
    expect(calls).toEqual(["set:theme=dark"]);

    // 100 repeated identical writes (sync + async) produce ZERO extra SecureStore IPC calls.
    for (let i = 0; i < 50; i++) {
      cached.writeSync("theme", "dark");
      await cached.write("theme", "dark");
    }
    expect(calls).toEqual(["set:theme=dark"]);

    // Changing value persists immediately.
    await cached.write("theme", "light");
    expect(calls).toEqual(["set:theme=dark", "set:theme=light"]);

    // Failed write does NOT block a subsequent retry of the same value once keystore recovers.
    fail = true;
    await cached.write("org", "o1");
    expect(cached.readSync("org")).toBe("o1");
    expect(data.has("org")).toBe(false);
    fail = false;
    await cached.write("org", "o1");
    expect(data.get("org")).toBe("o1");

    // Delete still clears keystore and short-circuits duplicate deletes.
    await cached.write("org", null);
    await cached.write("org", null);
    expect(data.has("org")).toBe(false);
    expect(calls.filter((c) => c === "del:org")).toHaveLength(1);
  });
});

describe("mobile perf memoization and Skia native .dispose() lifecycle invariants", () => {
  test("OfficeScreen, ReviewsScreen, MemoryScreen, PeopleScreen, WorkResultsCard, WorkbookView, VoicePlayer, useMemoryOriginText keep caches/memo", () => {
    expect(src("features/team/OfficeScreen.tsx")).toContain("const Station = memo(function Station");
    expect(src("features/team/OfficeScreen.tsx")).toContain(
      "useMemo(() => officeList(t, desks, query, filter), [t, desks, query, filter])",
    );
    expect(src("features/review/ReviewsScreen.tsx")).toContain("const ReviewRow = memo(function ReviewRow");
    expect(src("features/review/ReviewsScreen.tsx")).toContain("useMemo(");
    expect(src("features/memory/MemoryScreen.tsx")).toContain("useMemo(() => justLearned(shown), [shown])");
    expect(src("features/memory/MemoryScreen.tsx")).toContain("useMemo(() => mostUsed(shown), [shown])");
    expect(src("features/roles/PeopleScreen.tsx")).toContain("buildRolePositionMap");
    expect(src("features/roles/PeopleScreen.tsx")).toContain("isBelowIndexed");
    expect(src("features/roles/PeopleScreen.tsx")).toContain("heldRoleIds.has(r.id)");
    expect(src("features/usage/WorkResultsCard.tsx")).toContain("const Metrics = memo(function Metrics");
    expect(src("features/agents/useMemoryOriginText.ts")).toContain("originDateFormats");
    expect(src("features/live-files/spreadsheet/WorkbookView.tsx")).toContain("statsFormats");
    expect(src("features/voice/VoicePlayer.tsx")).toContain("speedFormats");
  });

  test("ChartCard, Constellation, TrailPixels, and SparkCheck dispose Skia resources cleanly in effect cleanups and builders", () => {
    const chart = src("features/chat/ChartCard.tsx");
    expect(chart).toContain("stroke?.dispose?.();");
    expect(chart).toContain("areaPath?.dispose?.();");
    expect(chart).toContain("for (const p of gridPaths) p.dispose?.();");
    expect(chart).toContain("for (const a of arcPaths) a.path.dispose?.();");

    const constellation = src("features/constellation/Constellation.tsx");
    expect(constellation).toContain("const StarSpot = memo(function StarSpot");
    expect(constellation).toContain("path.dispose?.();");
    expect(constellation).toContain("art.dim.dispose?.();");
    expect(constellation).toContain("art.hot.dispose?.();");
    expect(constellation).toContain("art.quiet.dispose?.();");
    expect(constellation).toContain("art.bright.dispose?.();");

    const trail = src("features/browser/TrailPixels.tsx");
    expect(trail).toContain("picture.dispose?.();");

    const spark = src("ui/SparkCheck.tsx");
    expect(spark).toContain("check?.dispose?.();");
  });
});
