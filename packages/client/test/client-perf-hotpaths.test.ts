import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import { trimMessages } from "../src/api/snapshot";
import type { AgentStatus, AiStatus, ManagedTask, Message, TaskManagerView, TeamAgent } from "../src/api/types";
import { sortRows } from "../src/lib/artifacts";
import { deskTitle, matchesDesk, officeDesks, officeList } from "../src/lib/team-office";
import { filterReviews, firstTab, mixedIn, reviewTabsByWho, teamPeople } from "../src/video-reviews/tabs";

const t = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction;

const makeMsg = (id: string, local?: "pending" | "failed"): Message => ({
  id,
  channelId: "c1",
  threadId: null,
  author: { type: "person", id: "u1" },
  body: id,
  mentionedAgentIds: [],
  agentRunId: null,
  meta: {},
  createdAt: "2026-10-21T10:00:00.000Z",
  ...(local ? { local } : {}),
});

describe("trimMessages reverse-scan semantics", () => {
  const refTrim = (list: Message[], max: number) => list.filter((m) => !m.local).slice(-max);

  test("matches filter().slice(-max) across empty, small, large, local-interleaved, and boundary max values", () => {
    const mixed: Message[] = [
      makeMsg("m0"),
      makeMsg("l1", "pending"),
      makeMsg("m1"),
      makeMsg("m2"),
      makeMsg("l2", "failed"),
      makeMsg("m3"),
      makeMsg("m4"),
      makeMsg("l3", "pending"),
    ];
    for (const max of [0, -1, -2, -10, 1, 2, 3, 5, 10, 2.9, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(trimMessages(mixed, max).map((m) => m.id)).toEqual(refTrim(mixed, max).map((m) => m.id));
    }
    expect(trimMessages([], 50)).toEqual([]);
    expect(trimMessages([makeMsg("l1", "pending"), makeMsg("l2", "failed")], 5)).toEqual([]);
  });

  test("preserves newest ordering on large history with trailing local messages", () => {
    const list = Array.from({ length: 2000 }, (_, i) => makeMsg(`m${i}`, i >= 1995 ? "pending" : undefined));
    const trimmed = trimMessages(list, 50);
    expect(trimmed).toHaveLength(50);
    expect(trimmed[0]?.id).toBe("m1945");
    expect(trimmed.at(-1)?.id).toBe("m1994");
  });
});

describe("sortRows Schwartzian transform + cached Intl.Collator", () => {
  const refSortRows = (rows: string[][], col: number, dir: "asc" | "desc", locale: string) => {
    const num = (v: string) => {
      const s = v.trim().replace(/\s/g, "");
      if (!/^[-+]?[\d.,]+%?$/.test(s)) return null;
      const normalized = s.includes(",") ? s.replace(/\./g, "").replace(",", ".") : s;
      const n = Number.parseFloat(normalized);
      return Number.isNaN(n) ? null : n;
    };
    return [...rows].sort((a, b) => {
      const x = a[col] ?? "";
      const y = b[col] ?? "";
      const nx = num(x);
      const ny = num(y);
      const c = nx !== null && ny !== null ? nx - ny : x.localeCompare(y, locale, { sensitivity: "base" });
      return dir === "asc" ? c : -c;
    });
  };

  test("matches reference sort on numeric, formatted Brazilian numbers, percentages, accents, and mixed cells", () => {
    const rows = [
      ["a", "São Paulo", "1.234,5", "10%"],
      ["b", "santos", "31", "2%"],
      ["c", "Água Branca", "2,6", "100%"],
      ["d", "Curitiba", "-15,2", "N/A"],
      ["e", "belém", " 42 ", "5,5%"],
      ["f", "Belo Horizonte", "+100", ""],
    ];
    for (const col of [0, 1, 2, 3]) {
      for (const dir of ["asc", "desc"] as const) {
        for (const locale of ["pt-BR", "en-US"]) {
          expect(sortRows(rows, col, dir, locale)).toEqual(refSortRows(rows, col, dir, locale));
        }
      }
    }
    expect(sortRows([], 0, "asc", "pt-BR")).toEqual([]);
    const single = [["only"]];
    const singleSorted = sortRows(single, 0, "desc", "pt-BR");
    expect(singleSorted).toEqual(single);
    expect(singleSorted).not.toBe(single);
  });

  test("bounded collator cache handles >32 distinct locales cleanly without error", () => {
    const locales = [
      "pt-BR",
      "pt-PT",
      "en-US",
      "en-GB",
      "en-AU",
      "en-CA",
      "es-ES",
      "es-MX",
      "es-AR",
      "fr-FR",
      "fr-CA",
      "de-DE",
      "de-AT",
      "it-IT",
      "nl-NL",
      "nl-BE",
      "pl-PL",
      "ru-RU",
      "tr-TR",
      "ja-JP",
      "ko-KR",
      "zh-CN",
      "zh-TW",
      "sv-SE",
      "nb-NO",
      "da-DK",
      "fi-FI",
      "cs-CZ",
      "hu-HU",
      "ro-RO",
      "el-GR",
      "uk-UA",
      "vi-VN",
      "th-TH",
      "id-ID",
      "ms-MY",
    ];
    const sample = [["Águia"], ["aguia"], ["Zebra"], ["Bola"]];
    for (const loc of locales) {
      expect(sortRows(sample, 0, "asc", loc)).toEqual(refSortRows(sample, 0, "asc", loc));
    }
  });
});

describe("team-office indexed officeDesks and single-pass officeList", () => {
  const agent = (id: string, name: string, over: Partial<TeamAgent> = {}): TeamAgent =>
    ({
      id,
      name,
      handle: id,
      role: "Operações",
      ownerUserId: null,
      capabilities: [],
      busy: false,
      canTalk: true,
      channelIds: [],
      ...over,
    }) as TeamAgent;

  const task = (over: Partial<ManagedTask> & { runId: string; agentId: string }): ManagedTask =>
    ({
      channelId: "ch1",
      channelKind: "channel",
      channelName: "geral",
      status: "running",
      label: "Relatório",
      background: false,
      createdAt: "2026-10-20T10:00:00.000Z",
      startedAt: "2026-10-20T10:00:00.000Z",
      canStop: true,
      held: null,
      wait: null,
      line: null,
      now: null,
      machine: null,
      brain: "claude_code",
      work: null,
      betweenAgents: false,
      routine: null,
      delegation: null,
      estimateAt: null,
      plan: null,
      helpers: 0,
      ...over,
    }) as ManagedTask;

  test("groups tasks by agent (non-background oldest first), matches ended runs, and filters with cached haystack", () => {
    const agents = [
      agent("zoe", "Zoe"),
      agent("ada", "Ada", { role: "Análise de Dados" }),
      agent("ops", "Ops"),
      agent("idle", "Bento"),
    ];
    const view: TaskManagerView = {
      tasks: [
        task({
          runId: "r-bg",
          agentId: "ada",
          background: true,
          startedAt: "2026-10-20T09:00:00.000Z",
          label: "Rotina",
        }),
        task({
          runId: "r-late",
          agentId: "ada",
          background: false,
          startedAt: "2026-10-20T10:30:00.000Z",
          label: "Segundo",
        }),
        task({
          runId: "r-first",
          agentId: "ada",
          background: false,
          startedAt: "2026-10-20T10:00:00.000Z",
          label: "Primeiro Vídeo",
        }),
        task({
          runId: "r-wait",
          agentId: "zoe",
          status: "waiting_approval",
          work: { state: "you", card: "c1", since: "2026-10-20T10:05:00.000Z" },
        }),
      ],
      ended: [
        {
          runId: "r-done-1",
          agentId: "idle",
          channelId: "ch1",
          channelKind: "channel",
          channelName: "geral",
          status: "done",
          label: "Fechou mês",
          endedAt: "2026-10-20T08:00:00.000Z",
          stoppedBy: null,
        } as unknown as TaskManagerView["ended"][number],
      ],
      activity: {},
      hidden: { total: 1, working: 1, byAgent: { ops: 1 } },
    };
    const statuses: AgentStatus[] = [
      { agentId: "idle", presence: "working", work: { state: "working", runId: "r-done-1" } } as unknown as AgentStatus,
    ];
    const ai: AiStatus = {
      ready: true,
      agents: [{ agentId: "ada", state: "ready" }],
    } as unknown as AiStatus;

    const desks = officeDesks(agents, view, statuses, ai);
    expect(desks.map((d) => [d.agent.id, d.state])).toEqual([
      ["ada", "running"],
      ["zoe", "waiting"],
      ["ops", "private"],
      ["idle", "free"],
    ]);
    // Non-background tasks precede background tasks and sort by taskSince ascending.
    expect(desks[0]?.tasks.map((tk) => tk.runId)).toEqual(["r-first", "r-late", "r-bg"]);
    // Finished status runId treats idle as free with its last ended task title.
    const idleDesk = desks.find((d) => d.agent.id === "idle");
    expect(idleDesk && deskTitle(t, idleDesk)).toBe("Fechou mês");

    // Accent-insensitive multi-word query & cached repeated search.
    expect(matchesDesk(t, desks[0] as (typeof desks)[number], "analise video")).toBe(true);
    expect(matchesDesk(t, desks[0] as (typeof desks)[number], "analise video")).toBe(true);
    expect(matchesDesk(t, desks[0] as (typeof desks)[number], "inexistente")).toBe(false);

    const listed = officeList(t, desks, "video", "all");
    expect(listed.shown.map((d) => d.agent.id)).toEqual(["ada"]);
    expect(listed.options.find((o) => o.key === "all")?.count).toBe(1);
    expect(listed.options.find((o) => o.key === "running")?.count).toBe(1);
    expect(listed.options.find((o) => o.key === "other")?.count).toBe(0);
    // "other" option stays present because desks contains a private desk.
    expect(listed.options.some((o) => o.key === "other")).toBe(true);
  });
});

describe("video-reviews/tabs single-pass equivalence", () => {
  test("reviewTabsByWho, firstTab, teamPeople, filterReviews, and mixedIn preserve exact behavior", () => {
    const me = "u-me";
    const rows = [
      { id: "1", status: "in_review", medium: "video" as const, sender: null },
      { id: "2", status: "approved", medium: "design" as const, sender: null },
      { id: "3", status: "in_review", medium: "video" as const, sender: { id: "u1", name: "Ana" } },
      { id: "4", status: "in_review", medium: "video" as const, sender: { id: "u1", name: "Ana" } },
      { id: "5", status: "changes", medium: "design" as const, sender: { id: "u2", name: "Bia" } },
      { id: "6", status: "changes", medium: "video" as const, sender: { id: me, name: "Eu" } },
      { id: "7", status: "in_review", medium: "design" as const, sender: { id: me, name: "Eu" } },
    ];
    const tabs = reviewTabsByWho(rows, me);
    expect(tabs).toEqual([
      { key: "mine", waiting: 1 },
      { key: "agents", waiting: 1 },
      { key: "team", waiting: 3 },
    ]);
    expect(firstTab(tabs)).toBe("mine");
    expect(teamPeople(rows, me)).toEqual([
      { id: "u1", name: "Ana", waiting: 2 },
      { id: "u2", name: "Bia", waiting: 0 },
    ]);
    expect(mixedIn(rows, "agents", me)).toBe(true);
    expect(mixedIn(rows, "mine", me)).toBe(true);
    expect(mixedIn([rows[0] as (typeof rows)[number]], "agents", me)).toBe(false);
    expect(
      filterReviews(rows, { who: "team", person: "u1", medium: "video", status: "open" }, me).map((r) => r.id),
    ).toEqual(["3", "4"]);
    expect(
      filterReviews(rows, { who: "mine", person: null, medium: "all", status: "open" }, me).map((r) => r.id),
    ).toEqual(["6"]);
  });
});
