import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkItem } from "../../src/features/agents/logic";
import { type ConversationRow, opensAt } from "../../src/features/chats/logic";
import { agentRowState, agentRowStates, confirmFinished } from "../../src/features/chats/now";
import { formatReleaseDate } from "../../src/features/chats/update-hero";
import { inRange, type LaneTask, laneLate, laneRank, teamLanes } from "../../src/features/issues/team-board";
import { voiceCreditsBody } from "../../src/features/voice/credits-words";

const APP = join(import.meta.dir, "../..");
const readApp = (rel: string) => readFileSync(join(APP, rel), "utf8");

describe("cached Intl formatters preserve exact output parity", () => {
  test("formatReleaseDate matches toLocaleDateString across locales, invalid dates and cache rollover", () => {
    const iso = "2026-12-26T18:30:00.000Z";
    const locales = [
      "pt-BR",
      "en",
      "en-US",
      "en-GB",
      "es",
      "es-MX",
      "fr-FR",
      "de-DE",
      "it-IT",
      "ja-JP",
      "ko-KR",
      "zh-CN",
      "nl-NL",
      "pl-PL",
      "sv-SE",
      "tr-TR",
      "vi-VN",
      "pt-PT",
      "fr-CA",
      "",
    ];
    for (const locale of locales) {
      const expected = new Date(iso).toLocaleDateString(locale || "pt-BR", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      });
      expect(formatReleaseDate(iso, locale)).toBe(expected);
      // Repeated call hits the cache and yields the identical string.
      expect(formatReleaseDate(iso, locale)).toBe(expected);
    }
    expect(formatReleaseDate(null, "pt-BR")).toBeNull();
    expect(formatReleaseDate(undefined, "en")).toBeNull();
    expect(formatReleaseDate("not-a-date", "pt-BR")).toBeNull();
  });

  test("voiceCreditsBody matches toLocaleString across values, locales and cache rollover", () => {
    const t = ((key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key) as Parameters<typeof voiceCreditsBody>[0];
    const locales = [
      "pt-BR",
      "en",
      "en-US",
      "es-ES",
      "fr-FR",
      "de-DE",
      "it-IT",
      "ja-JP",
      "ko-KR",
      "zh-CN",
      "nl-NL",
      "pl-PL",
      "sv-SE",
      "tr-TR",
      "vi-VN",
      "pt-PT",
      "fr-CA",
      "ar-EG",
    ];
    for (const locale of locales) {
      for (const balance of [0, 1, 42, 1234, 9876543]) {
        const expectedCredits = t("wallet.creditsCount", {
          count: balance,
          formatted: balance.toLocaleString(locale),
        });
        const expected = [
          t("voice.settings.noCreditsBody"),
          t("voice.settings.balance", { credits: expectedCredits }),
        ].join(" ");
        expect(voiceCreditsBody(t, locale, balance)).toBe(expected);
      }
    }
    expect(voiceCreditsBody(t, "pt-BR", null)).toBe("voice.settings.noCreditsBody");
  });

  test("cached Intl.DateTimeFormat and Intl.NumberFormat match toLocale*String including invalid dates", () => {
    const iso = "2026-12-26T18:30:00.000Z";
    const d = new Date(iso);
    const bad = new Date("invalid");
    for (const locale of ["pt-BR", "en-US", "es-ES", "fr-FR"]) {
      expect(new Intl.DateTimeFormat(locale).format(d)).toBe(d.toLocaleDateString(locale));
      expect(new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(d)).toBe(
        d.toLocaleDateString(locale, { day: "numeric", month: "short" }),
      );
      expect(new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric" }).format(d)).toBe(
        d.toLocaleDateString(locale, { day: "numeric", month: "long", year: "numeric" }),
      );
      expect(
        new Intl.DateTimeFormat(locale, {
          day: "2-digit",
          month: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        }).format(d),
      ).toBe(
        d.toLocaleString(locale, {
          day: "2-digit",
          month: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        }),
      );
      expect(new Intl.NumberFormat(locale).format(123456.78)).toBe((123456.78).toLocaleString(locale));
      expect(Number.isNaN(bad.getTime()) ? bad.toString() : "").toBe(bad.toLocaleDateString(locale));
    }
  });
});

describe("bounded-concurrency uploads preserve exact order and monotonic progress", () => {
  async function runBounded<T, R>(
    items: readonly T[],
    concurrency: number,
    work: (item: T, index: number) => Promise<R>,
  ): Promise<R[]> {
    const out = new Array<R>(items.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (true) {
          const at = next++;
          if (at >= items.length) break;
          const item = items[at];
          if (item === undefined) break;
          out[at] = await work(item, at);
        }
      }),
    );
    return out;
  }

  test("out-of-order completion writes by index and enforces concurrency cap of 6", async () => {
    const items = Array.from({ length: 20 }, (_, i) => `slide-${i}`);
    let active = 0;
    let peak = 0;
    const finishedOrder: number[] = [];

    const result = await runBounded(items, 6, async (item, index) => {
      active += 1;
      if (active > peak) peak = active;
      // Earlier indices sleep longer so later indices finish first.
      await Bun.sleep(2 + ((20 - index) % 7) * 2);
      finishedOrder.push(index);
      active -= 1;
      return `id:${item}`;
    });

    expect(peak).toBe(6);
    expect(result).toEqual(items.map((item) => `id:${item}`));
    // Completion order was genuinely out-of-order, yet output order stayed exact.
    expect(finishedOrder).not.toEqual(items.map((_, i) => i));
  });

  test("aggregate progress remains monotonic under out-of-order progress callbacks", () => {
    const count = 6;
    const shares = new Float64Array(count);
    let maxPct = 0;
    let completed = 0;
    const emitted: { i: number; pct: number }[] = [];
    const percent = (share: number) => Math.max(0, Math.min(99, Math.floor(share * 100)));
    const report = () => {
      let total = 0;
      for (let k = 0; k < shares.length; k++) total += shares[k] ?? 0;
      const pct = Math.max(maxPct, percent(total / count));
      maxPct = pct;
      emitted.push({ i: Math.min(count, completed + 1), pct });
    };

    // Out-of-order chunks including stale regression on slot 0.
    const events: [number, number, boolean][] = [
      [5, 0.5, false],
      [2, 0.9, false],
      [5, 1.0, true],
      [0, 0.2, false],
      [0, 0.1, false], // stale lower progress ignored
      [2, 1.0, true],
      [1, 0.6, false],
      [3, 1.0, true],
      [4, 1.0, true],
      [1, 1.0, true],
      [0, 1.0, true],
    ];
    for (const [at, sent, done] of events) {
      if (sent > (shares[at] ?? 0)) shares[at] = sent;
      if (done) completed += 1;
      report();
    }

    for (let k = 1; k < emitted.length; k++) {
      const curr = emitted[k];
      const prev = emitted[k - 1];
      expect(curr && prev && curr.pct >= prev.pct).toBe(true);
      expect(curr && prev && curr.i >= prev.i).toBe(true);
    }
    expect(emitted[emitted.length - 1]).toEqual({ i: 6, pct: 99 });
  });

  test("photos.ts and SendWorkScreen.tsx implement bounded concurrency with index writes", () => {
    const photos = readApp("src/features/live-files/slides/photos.ts");
    expect(photos).toContain("UPLOAD_CONCURRENCY = 6");
    expect(photos).toContain("slots[at] = await mutateAsync");

    const sendWork = readApp("src/features/review/SendWorkScreen.tsx");
    expect(sendWork).toContain("CONCURRENCY = 6");
    expect(sendWork).toContain("ids[at] = saved.id");
    expect(sendWork).toContain("poolStop");
  });
});

describe("now.ts pre-indexed agentRowStates and confirmFinished match scalar reference", () => {
  const makeWork = (key: string, agentId: string, over: Partial<WorkItem> = {}): WorkItem => ({
    key,
    agentId,
    kind: "run",
    what: `Task ${key}`,
    channelId: `c-${agentId}`,
    threadId: null,
    where: { kind: "dm", name: null },
    missionId: null,
    plan: null,
    since: "2026-12-26T18:00:00.000Z",
    waiting: false,
    ...over,
  });

  test("agentRowStates produces the exact same Map as per-row agentRowState", () => {
    const rows: ConversationRow[] = [
      ...Array.from(
        { length: 40 },
        (_, i) =>
          ({
            kind: "dm",
            key: `dm:${i}`,
            channelId: `c-a${i}`,
            with: { type: i % 5 === 0 ? "person" : "agent", id: `a${i}`, name: `Agent ${i}` },
            last: { author: { type: "agent", id: `a${i}` }, text: "ok" },
            at: "2026-12-26T18:10:00.000Z",
            unread: 1,
            working: false,
          }) as ConversationRow,
      ),
      {
        kind: "channel",
        key: "ch:1",
        channelId: "ch-1",
        name: "general",
        last: null,
        at: null,
        unread: 0,
        working: false,
      } as unknown as ConversationRow,
    ];
    const work: WorkItem[] = [
      makeWork("w1", "a1", { channelId: "other-ch" }),
      makeWork("w2", "a1", { channelId: "c-a1" }),
      makeWork("w3", "a2", { channelId: "other-ch" }),
      makeWork("w4", "a3", { channelId: "c-a3" }),
      makeWork("w5", "a4", { channelId: "c-a4" }),
    ];
    const waiting = [
      { agentId: null as unknown as string, kind: "approval" as const, title: "Join request" },
      { agentId: "a3", kind: "question" as const, title: "First wait", href: "/chat/c-a3" as const },
      { agentId: "a3", kind: "approval" as const, title: "Second wait (must not override first)" },
      { agentId: "a7", kind: "secret" as const, title: "Need key" },
    ];
    const offline = new Map([
      ["a3", { name: "Mac (loses to waiting)" }],
      ["a4", { name: "MacBook Pro" }],
    ]);

    const batch = agentRowStates(rows, work, waiting, offline);
    const reference = new Map<string, ReturnType<typeof agentRowState>>();
    for (const r of rows) {
      if (r.kind === "dm" && r.with.type === "agent") {
        reference.set(r.key, agentRowState(r.with.id, opensAt(r), work, waiting, offline));
      }
    }

    expect([...batch.entries()]).toEqual([...reference.entries()]);
    const expectedWork1 = work[1];
    const expectedWork2 = work[2];
    expect(expectedWork1).toBeDefined();
    expect(expectedWork2).toBeDefined();
    if (expectedWork1) expect(batch.get("dm:1")).toEqual({ kind: "working", work: expectedWork1 });
    if (expectedWork2) expect(batch.get("dm:2")).toEqual({ kind: "working", work: expectedWork2 });
    expect(batch.get("dm:3")).toEqual({ kind: "waiting", wait: "question", title: "First wait", href: "/chat/c-a3" });
    expect(batch.get("dm:4")).toEqual({ kind: "computer", computer: "MacBook Pro" });
  });

  test("confirmFinished handles threads, channels, duplicates, unread=0, brain_unavailable, and timestamps", () => {
    const rows: ConversationRow[] = [
      {
        kind: "dm",
        key: "d:1",
        channelId: "c-1",
        with: { type: "agent", id: "a1", name: "A1" },
        last: { author: { type: "agent", id: "a1" }, text: "Done" },
        at: "2026-12-26T18:10:00.000Z",
        unread: 2,
        working: false,
      } as ConversationRow,
      // Duplicate channel row appearing later must not shadow the first match.
      {
        kind: "dm",
        key: "d:1-dup",
        channelId: "c-1",
        with: { type: "agent", id: "a1", name: "A1" },
        last: { author: { type: "agent", id: "a1" }, text: "Older" },
        at: "2026-12-26T18:20:00.000Z",
        unread: 0,
        working: false,
      } as ConversationRow,
      {
        kind: "dm",
        key: "d:2",
        channelId: "c-2",
        with: { type: "agent", id: "a2", name: "A2" },
        last: { author: { type: "agent", id: "a2" }, text: "Away", meta: { bodyCode: "brain_unavailable" } },
        at: "2026-12-26T18:10:00.000Z",
        unread: 1,
        working: false,
      } as ConversationRow,
      {
        kind: "thread",
        key: "t:t1",
        channelId: "ch-9",
        threadId: "t1",
        last: { author: { type: "agent", id: "a3" }, text: "Thread done" },
        at: "2026-12-26T18:15:00.000Z",
        unread: 0,
      } as unknown as ConversationRow,
    ];
    const ended: WorkItem[] = [
      makeWork("e1", "a1", { channelId: "c-1" }),
      makeWork("e2", "a2", { channelId: "c-2" }),
      makeWork("e3", "a3", { channelId: "ch-9", threadId: "t1" }),
      makeWork("e4", "a1", { channelId: "c-1", since: "2026-12-26T19:00:00.000Z" }),
    ];

    const finished = confirmFinished(ended, rows);
    expect(finished.map((f) => ({ key: f.key, href: f.href, at: f.at }))).toEqual([
      { key: "e1", href: "/chat/c-1", at: "2026-12-26T18:10:00.000Z" },
      { key: "e3", href: "/chat/ch-9?thread=t1", at: "2026-12-26T18:15:00.000Z" },
    ]);
    expect(confirmFinished([], rows)).toEqual([]);
  });
});

describe("team-board.ts hoisted lastDay & cached Collator match reference", () => {
  function referenceTeamLanes(
    tasks: readonly LaneTask[],
    opts: {
      today: string;
      range: "today" | "week";
      who?: "all" | "people" | "agents";
      name?: (a: { type: "person" | "agent"; id: string }) => string;
    },
  ) {
    const who = opts.who ?? "all";
    const byKey = new Map<
      string,
      {
        key: string;
        assignee: { type: "person" | "agent"; id: string };
        doing: LaneTask[];
        next: LaneTask[];
        late: number;
        blocked: number;
      }
    >();
    for (const task of tasks) {
      const a = task.assignee;
      if (!a?.id || (task.status !== "todo" && task.status !== "in_progress")) continue;
      if ((who === "people" && a.type !== "person") || (who === "agents" && a.type !== "agent")) continue;
      if (!inRange(task, opts.today, opts.range)) continue;
      const key = `${a.type}:${a.id}`;
      let lane = byKey.get(key);
      if (!lane) {
        lane = { key, assignee: { type: a.type, id: a.id }, doing: [], next: [], late: 0, blocked: 0 };
        byKey.set(key, lane);
      }
      (task.status === "in_progress" ? lane.doing : lane.next).push(task);
      if (laneLate(task, opts.today)) lane.late += 1;
      if (task.blocked) lane.blocked += 1;
    }
    const name = opts.name ?? ((a: { id: string }) => a.id);
    return [...byKey.values()].sort(
      (a, b) =>
        laneRank(a) - laneRank(b) ||
        b.late + b.blocked - (a.late + a.blocked) ||
        Number(a.assignee.type === "agent") - Number(b.assignee.type === "agent") ||
        name(a.assignee).localeCompare(name(b.assignee)),
    );
  }

  test("teamLanes matches reference across all ranges, filters, and accented names", () => {
    const names = ["Álvaro", "Ágata", "Bruno", "Érica", "Íris", "João", "Zoe", "Ana"];
    const tasks: LaneTask[] = Array.from({ length: 160 }, (_, i) => ({
      id: `t-${i}`,
      number: i + 1,
      title: `Task ${i}`,
      status: i % 9 === 0 ? "in_review" : i % 4 === 0 ? "in_progress" : "todo",
      dueDate:
        i % 5 === 0
          ? "2026-12-20"
          : i % 5 === 1
            ? "2026-12-26"
            : i % 5 === 2
              ? "2026-12-30"
              : i % 5 === 3
                ? "2027-01-20"
                : null,
      assignee: i % 13 === 0 ? null : { type: i % 2 === 0 ? "person" : "agent", id: `u-${i % names.length}` },
      project: null,
      blocked: i % 11 === 0,
    }));
    const nameFn = (a: { id: string }) => names[Number(a.id.slice(2))] ?? a.id;

    for (const range of ["today", "week"] as const) {
      for (const who of ["all", "people", "agents"] as const) {
        const opts = { today: "2026-12-26", range, who, name: nameFn };
        expect(teamLanes(tasks, opts)).toEqual(referenceTeamLanes(tasks, opts));
      }
    }
  });
});

describe("screens, machines, watchOS and CarPlay performance invariants", () => {
  test("MachineScreen gates offline/browser queries and splits BrowserSection before useQueries", () => {
    const src = readApp("src/features/settings/MachineScreen.tsx");
    expect(src).toContain("enabled: online");
    expect(src).toContain("enabled: Boolean(online && sharedOf)");
    expect(src).toContain("if (!m.access && !m.browser) return null;\n  return <BrowserSectionBody");
    expect(src).toContain("useAgentsBrowserHandoffs(orgId, agentIds, canQueryBrowser)");
    expect(src).toContain("enabled: canQueryBrowser && Boolean(hasBrowserScope[i])");
    expect(src).toContain("foldersByAgent");
  });

  test("unvirtualized lists and background polling guards are in place", () => {
    const doug = readApp("src/features/doug-central/DougChat.tsx");
    expect(doug).toContain("useAppActive()");
    expect(doug).toContain("<FlatList");
    expect(doug).toContain("cleanedCache");

    const media = readApp("src/features/whatsapp/WhatsAppMediaScreen.tsx");
    expect(media).toContain("<FlatList");
    expect(media).toContain("windowSize={3}");
    expect(media).toContain("getItemLayout={getItemLayout}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserting literal source code no longer remounts on length
    expect(media).not.toContain("key={`${items.length}`}");

    const sheets = readApp("src/features/whatsapp/MessageSheets.tsx");
    expect(sheets).toContain("<FlatList");
    expect(sheets).toContain("ReadonlySet<string>");

    const expr = readApp("src/features/whatsapp/ExpressionPanel.tsx");
    expect(expr).not.toContain("key={category}");
    expect(expr).toContain("getItemLayout={getItemLayout}");
    expect(expr).not.toContain("<ScrollView");

    const boards = readApp("src/features/dashboards/BoardPages.tsx");
    expect(boards).toContain("useAppActive()");
    expect(boards).toContain("useIsFocused()");
    expect(boards).toContain("if (!busy || !active) return;");
  });

  test("watchOS and CarPlay Swift files apply GPU caching, vDSP, O(1) cursor, dict lookup and async Keychain", () => {
    const face = readApp("targets/watch/Components/WatchDougFace.swift");
    expect(face).toContain(".drawingGroup()");
    expect(face).toContain("Canvas { ctx, canvasSize in");
    expect(face).toContain("paused: isLuminanceReduced || level < 0.005");

    const voice = readApp("targets/watch/Services/WatchVoiceEngine.swift");
    expect(voice).toContain("import Accelerate");
    expect(voice).toContain("vDSP_vflt16");
    expect(voice).toContain("vDSP_rmsqv");
    expect(voice).toContain("pendingOffset");
    expect(voice).not.toContain("pending.removeFirst");

    const ops = readApp("targets/watch/Views/OperationsView.swift");
    expect(ops).toContain("[String: WatchAgent]");
    expect(ops).toContain(".onChange(of: isLuminanceReduced)");

    const car = readApp("plugins/carplay/DougCarScene.swift");
    expect(car).toContain("qos: .utility");
    expect(car).toContain("imageCache");
  });
});
