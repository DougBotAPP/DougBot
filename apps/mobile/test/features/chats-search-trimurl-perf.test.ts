import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Agent, Channel, DirectMessage, SearchHit, ThreadInfo } from "@dougbot/client";
import { dmOfChannel } from "@dougbot/client/lib/dm-tabs";
import { parseInline } from "../../src/features/chat/logic";
import { buildConversations } from "../../src/features/chats/logic";
import { fold, matches, type SearchAction, searchResults } from "../../src/features/search/logic";

/** Original O(L^2) trimUrl for exact parity & BEFORE/AFTER timing comparison. */
function trimUrlBefore(url: string) {
  let end = url.length;
  const count = (ch: string) => url.slice(0, end).split(ch).length - 1;
  while (end > 0) {
    const ch = url[end - 1] ?? "";
    if (/[.,;:!?'"]/.test(ch) || (ch === ")" && count("(") < count(")"))) end--;
    else break;
  }
  return url.slice(0, end);
}

/** Original searchResults for exact parity & BEFORE/AFTER timing comparison. */
function searchResultsBefore(
  q: string,
  input: {
    actionLabels: Record<SearchAction, string>;
    agents: Agent[];
    channels: Channel[];
    dms: DirectMessage[];
    hits: SearchHit[];
  },
) {
  const words = Boolean(fold(q));
  return {
    actions: (["newConversation", "newTask", "newAgent"] as SearchAction[]).filter((a) =>
      matches(q, input.actionLabels[a]),
    ),
    agents: input.agents.filter((a) => matches(q, a.name, a.role, a.handle)).slice(0, 8),
    channels: input.channels.filter((c) => matches(q, c.name, c.topic)).slice(0, 8),
    dms: input.dms.filter((d) => matches(q, d.with.name, d.with.handle)).slice(0, 8),
    team: words ? input.hits.filter((h) => h.kind === "action" && h.channelIds.length > 0).slice(0, 20) : [],
    messages: words ? input.hits.filter((h) => h.kind === "message" && h.channelIds.length > 0).slice(0, 20) : [],
    files: words ? input.hits.filter((h) => h.kind === "file").slice(0, 20) : [],
  };
}

function makeDm(i: number, withTab = false): DirectMessage {
  return {
    channelId: `dm-ch-${i}`,
    with: { type: i % 2 === 0 ? "agent" : "person", id: `who-${i}`, name: `Pessoa ${i}`, handle: `who_${i}` },
    unread: i % 5 === 0 ? 2 : 0,
    lastMessage: {
      id: `m-${i}`,
      body: `Last message ${i}`,
      authorType: "agent",
      createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    },
    ...(withTab
      ? {
          tabs: [
            {
              channelId: `dm-tab-${i}`,
              unread: 0,
              lastMessage: null,
            },
          ],
        }
      : {}),
  } as unknown as DirectMessage;
}

function makeThread(i: number, channelId: string, channelKind: "dm" | "channel"): ThreadInfo {
  return {
    id: `thr-${i}`,
    channelId,
    channelName: channelKind === "dm" ? `dm-${i}` : `chan-${i}`,
    channelKind,
    title: `Thread ${i}`,
    rootText: `Root ${i}`,
    rootAuthor: { type: "person", id: "u1" },
    participants: [{ type: "person", id: "u1" }],
    state: "open",
    working: false,
    needsYou: false,
    unread: 0,
    lastActivityAt: new Date(1_700_000_000_000 + i * 500).toISOString(),
    lastMessage: null,
    mission: null,
  } as unknown as ThreadInfo;
}

describe("buildConversations dmByChannel O(1) lookup", () => {
  test("matches dmOfChannel exactly including DM tabs and duplicate channelIds", () => {
    const dmA = makeDm(1, true);
    const dmDup = { ...makeDm(99, false), channelId: "dm-tab-1" };
    const dms = [dmA, dmDup, makeDm(2, false)];
    const threads = [
      makeThread(1, "dm-ch-1", "dm"),
      makeThread(2, "dm-tab-1", "dm"),
      makeThread(3, "dm-ch-2", "dm"),
      makeThread(4, "dm-missing", "dm"),
      makeThread(5, "ch-1", "channel"),
    ];
    const rows = buildConversations({ channels: [], dms, threads });
    const threadRows = rows.filter((r) => r.kind === "thread");
    for (const r of threadRows) {
      if (r.kind !== "thread") continue;
      const expected = r.channelKind === "dm" ? (dmOfChannel(dms, r.channelId)?.with ?? null) : null;
      expect(r.dmWith).toEqual(expected);
    }
    // dm-tab-1 resolves to dmA (first match in dms), matching Array.find semantics.
    expect(threadRows.find((r) => r.key === "t:thr-2")?.dmWith?.id).toBe("who-1");
  });
});

describe("ChatsScreen and category menus memoization & O(1) lookup", () => {
  test("categories/menus uses channelById Map instead of channels.find per row", () => {
    const menusSrc = readFileSync(resolve(import.meta.dir, "../../src/features/categories/menus.tsx"), "utf8");
    expect(menusSrc).toContain("channelById = useMemo");
    expect(menusSrc).not.toContain("channels.find(");
  });

  test("ChatsScreen memoizes derived conversation arrays and helpers", () => {
    const screenSrc = readFileSync(resolve(import.meta.dir, "../../src/features/chats/ChatsScreen.tsx"), "utf8");
    for (const memoized of [
      "const others = useMemo(",
      "const allRows = useMemo(",
      "const rows = useMemo(",
      "const unreadCount = useMemo(",
      "const everyLab = useMemo(",
      "const labList = useMemo(",
      "const laid = useMemo(",
      "const sections = useMemo(",
      "const parts = useMemo(",
      "const listParts = useMemo(",
    ]) {
      expect(screenSrc).toContain(memoized);
    }
  });
});

describe("searchResults folded cache & early exit", () => {
  const actionLabels: Record<SearchAction, string> = {
    newConversation: "Nova conversa",
    newTask: "Nova tarefa",
    newAgent: "Novo agente",
  };
  const agents = Array.from({ length: 400 }, (_, i) => ({
    id: `a-${i}`,
    name: i % 10 === 0 ? `Criação ${i}` : `Agente ${i}`,
    role: i % 7 === 0 ? "Revisão técnica" : "Assistente",
    handle: `bot_${i}`,
  })) as unknown as Agent[];
  const channels = Array.from({ length: 400 }, (_, i) => ({
    id: `c-${i}`,
    name: i % 12 === 0 ? `producao-${i}` : `canal-${i}`,
    topic: i % 15 === 0 ? "Operação diária" : `Tópico ${i}`,
  })) as unknown as Channel[];
  const dms = Array.from({ length: 400 }, (_, i) => makeDm(i));
  const hits: SearchHit[] = Array.from({ length: 150 }, (_, i) => ({
    kind: i % 3 === 0 ? "action" : i % 3 === 1 ? "message" : "file",
    id: `h-${i}`,
    channelIds: i % 4 === 0 ? [] : [`c-${i}`],
  })) as unknown as SearchHit[];

  test("matches reference searchResults across empty, accented, capped, and unmatched queries", () => {
    for (const q of ["", "   ", "criacao", "Ação", "revisao", "pessoa 1", "producao", "nova", "zzzz-none"]) {
      const got = searchResults(q, { actionLabels, agents, channels, dms, hits });
      const expected = searchResultsBefore(q, { actionLabels, agents, channels, dms, hits });
      expect(got).toEqual(expected);
    }
  });

  test("WeakMap cache stays consistent if an item field is mutated in place", () => {
    const mutableAgent = { id: "m-1", name: "Alfa", role: "Dev", handle: "bot_1" } as unknown as Agent;
    const input = { actionLabels, agents: [mutableAgent], channels: [], dms: [], hits: [] };
    expect(searchResults("alfa", input).agents).toHaveLength(1);
    expect(searchResults("beta", input).agents).toHaveLength(0);
    mutableAgent.name = "Beta";
    expect(searchResults("alfa", input).agents).toHaveLength(0);
    expect(searchResults("beta", input).agents).toHaveLength(1);
  });
});

describe("trimUrl O(L) parity and DoS immunity", () => {
  test("parseInline matches reference trimUrl across punctuation and nested parenthesis edge cases", () => {
    const urls = [
      "https://example.com",
      "https://example.com.",
      "https://example.com/path?a=1&b=2.,;:!?'\"",
      "https://en.wikipedia.org/wiki/Rust_(programming_language)",
      "https://en.wikipedia.org/wiki/Rust_(programming_language))",
      "https://en.wikipedia.org/wiki/Rust_(programming_language)).",
      "https://example.com/a).).)",
      "https://example.com/((nested))).",
      "https://example.com/((unclosed)",
      "https://example.com/a(b(c))d)",
      "https://example.com/)))",
    ];
    for (const raw of urls) {
      const expectedUrl = trimUrlBefore(raw);
      const parsed = parseInline(`Check ${raw} now`);
      const link = parsed.find((tok) => tok.kind === "link");
      expect(link?.kind === "link" ? link.href : null).toBe(expectedUrl);
    }
  });

  test("handles 20,000 trailing closing parentheses in linear time without freezing", () => {
    const evil = `https://example.com/${")".repeat(20_000)}`;
    const t0 = performance.now();
    const parsed = parseInline(evil);
    const elapsedMs = performance.now() - t0;
    const link = parsed.find((tok) => tok.kind === "link");
    expect(link?.kind === "link" ? link.href : null).toBe("https://example.com/");
    expect(elapsedMs).toBeLessThan(50);
  });
});
