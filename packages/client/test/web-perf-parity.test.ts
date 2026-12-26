import { describe, expect, spyOn, test } from "bun:test";
import { dayMonthOrder, formatDate, formatList, formatMoneyUsd, plural, relativeTime } from "@dougbot/i18n/format";
import { compileBlock, formatBlockValue, parseBlockSpec, viewBlock } from "@dougbot/ui/blocks/spec";
import { QueryClient } from "@tanstack/react-query";
import { keys } from "../src/api/keys";
import {
  cacheMessage,
  cacheMessageActions,
  cacheMessageComment,
  cacheMessageMeta,
  cacheMessageWork,
  cachePinned,
  dropLocalVoice,
  voiceLocalUrl,
} from "../src/api/queries";
import type { Message, ThreadInfo, WorkView } from "../src/api/types";
import { conversationWaits } from "../src/lib/computer-queue";
import {
  formatDateWith,
  formatDecimal,
  formatInt,
  formatLineTime,
  formatPercent,
  ordinalForm,
  relativeDay,
} from "../src/lib/format";
import { clientRoomMatcher, clientRoomOf, groupsAreClients } from "../src/lib/portal";
import { contextMarks } from "../src/lib/threads";
import type { ReceiptsState } from "../src/realtime/receipts";

function makeMessage(id: string, overrides: Partial<Message> = {}): Message {
  return {
    id,
    channelId: "ch-1",
    threadId: null,
    author: { type: "person", id: "u-1" },
    body: `message ${id}`,
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: "2026-10-24T12:00:00.000Z",
    ...overrides,
  };
}

describe("clientRoomMatcher parity", () => {
  test("preserves exact clients.find precedence including earlier substring vs later exact match", () => {
    const clients = [
      { client: "ab", name: "Short" }, // client key < 3 chars, name >= 5 chars
      { client: "aurora", name: "Aurora" },
      { client: "cafe-aurora", name: "Café Aurora" },
      { client: "beta-studio", name: "Beta Studio" },
    ];
    const match = clientRoomMatcher(clients);
    const channels = [
      { name: "cafe-aurora", displayName: "Café Aurora" },
      { name: "projeto-beta-studio-2026", displayName: null },
      { name: "short-room", displayName: null },
      { name: "general", displayName: "Geral" },
      { name: "ab", displayName: "" },
      { name: "empty", displayName: "Café Aurora VIP" },
    ];
    for (const ch of channels) {
      expect(match(ch)).toBe(clientRoomOf(ch, clients));
    }
    // Earlier substring ("aurora") must win over later exact match ("cafe-aurora"), matching clients.find().
    expect(match({ name: "cafe-aurora", displayName: null })?.client).toBe("aurora");
    expect(groupsAreClients(channels, { team: true, portalOn: true, clients, failed: false })).toBe(true);
    expect(groupsAreClients([{ name: "general" }], { team: true, portalOn: true, clients, failed: false })).toBe(false);
  });
});

describe("contextMarks index parity", () => {
  test("marks included ranges while skipping exclusions, moved, archived, local and threadStart rows", () => {
    const list: Message[] = [
      makeMessage("m0"),
      makeMessage("m1"),
      makeMessage("m2"),
      makeMessage("m3", { local: "pending" }),
      makeMessage("m4"),
      makeMessage("m5", {
        meta: {
          threadStart: {
            title: "t",
            contextChannelId: "ch-1",
            firstMessageId: "m0",
            lastMessageId: "m1",
            count: 2,
            moved: false,
            movedCount: 0,
          },
        },
      }),
      makeMessage("m6"),
      makeMessage("m7"),
    ];
    const threads = [
      {
        id: "t-open",
        channelId: "ch-1",
        state: "open",
        context: {
          channelId: "ch-1",
          firstMessageId: "m1",
          lastMessageId: "m6",
          excludedMessageIds: ["m2", "m0", "missing"],
          moved: false,
        },
      },
      {
        id: "t-archived",
        channelId: "ch-1",
        state: "archived",
        context: {
          channelId: "ch-1",
          firstMessageId: "m0",
          lastMessageId: "m0",
          excludedMessageIds: [],
          moved: false,
        },
      },
      {
        id: "t-moved",
        channelId: "ch-1",
        state: "open",
        context: {
          channelId: "ch-1",
          firstMessageId: "m7",
          lastMessageId: "m7",
          excludedMessageIds: [],
          moved: true,
        },
      },
      {
        id: "t-other-ch",
        channelId: "ch-2",
        state: "open",
        context: {
          channelId: "ch-2",
          firstMessageId: "m0",
          lastMessageId: "m7",
          excludedMessageIds: [],
          moved: false,
        },
      },
    ] as unknown as ThreadInfo[];

    const marks = contextMarks(threads, list, "ch-1");
    expect([...marks].sort()).toEqual(["m1", "m4", "m6"]);
  });
});

describe("conversationWaits index parity", () => {
  test("preserves message chronological order, deduplicates by runId, and respects hasRow", () => {
    const messages = [makeMessage("m1"), makeMessage("m2"), makeMessage("m3"), makeMessage("m4")];
    const receipts: ReceiptsState = {
      m4: { agents: [["a2", "queued"]], runOf: { a2: "r2" }, routed: true },
      m2: {
        agents: [
          ["a1", "queued"],
          ["a3", "queued"],
        ],
        runOf: { a1: "r1", a3: "r3" },
        routed: true,
      },
      m3: { agents: [["a1", "queued"]], runOf: { a1: "r1" }, routed: true },
      orphan: { agents: [["a9", "queued"]], runOf: { a9: "r9" }, routed: true },
    };
    const waits = conversationWaits(messages, receipts, (runId) => runId === "r3");
    expect(waits).toEqual([
      { agentId: "a1", runId: "r1" },
      { agentId: "a2", runId: "r2" },
    ]);
    expect(conversationWaits(messages, {}, () => false)).toEqual([]);
  });
});

describe("narrowed setQueriesData helpers", () => {
  test("only touch message/thread lists and preserve untouched references", () => {
    const qc = new QueryClient();
    const m1 = makeMessage("m1", { pinned: false });
    const m2 = makeMessage("m2", { pinned: false });
    const list = [m1, m2];
    const nonMessageKey = ["org", "o1", "channel", "ch-1", "pins"] as const;
    const nonMessageData = [{ id: "m1", kind: "pin-row" }];
    qc.setQueryData(keys.messages("o1", "ch-1"), list);
    qc.setQueryData(nonMessageKey, nonMessageData);

    cachePinned(qc, "o1", "ch-1", "m2", true);
    const afterPin = qc.getQueryData<Message[]>(keys.messages("o1", "ch-1"))!;
    expect(afterPin[0]).toBe(m1);
    expect(afterPin[1]?.pinned).toBe(true);
    expect(qc.getQueryData(nonMessageKey)).toBe(nonMessageData);

    // No-op when already pinned with same boolean preserves exact list reference.
    cachePinned(qc, "o1", "ch-1", "m2", true);
    expect(qc.getQueryData<Message[]>(keys.messages("o1", "ch-1"))).toBe(afterPin);

    cacheMessageMeta(qc, "o1", "ch-1", "m1", (meta) => ({ ...meta, edited: true }));
    expect(qc.getQueryData<Message[]>(keys.messages("o1", "ch-1"))?.[0]?.meta?.edited).toBe(true);
    expect(qc.getQueryData(nonMessageKey)).toBe(nonMessageData);

    cacheMessageActions(qc, "o1", "ch-1", "m1", []);
    expect(qc.getQueryData<Message[]>(keys.messages("o1", "ch-1"))?.[0]?.actions).toEqual([]);

    cacheMessageComment(qc, "o1", "ch-1", "m1", { state: "done" });
    expect(qc.getQueryData<Message[]>(keys.messages("o1", "ch-1"))?.[0]?.meta?.comment).toEqual({
      state: "done",
    });

    const work = {
      anchorMessageId: "m2",
      runId: "r-1",
      state: "working",
      startedAt: "2026-10-24T12:00:00.000Z",
    } as unknown as WorkView;
    cacheMessageWork(qc, "o1", "ch-1", work);
    expect(qc.getQueryData<Message[]>(keys.messages("o1", "ch-1"))?.[1]?.longWork).toEqual(work);
    expect(qc.getQueryData(nonMessageKey)).toBe(nonMessageData);
  });

  test("cacheMessage and dropLocalVoice safely handle unknown clientIds without throwing", () => {
    const qc = new QueryClient();
    const revokeSpy = spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      qc.setQueryData(keys.messages("o1", "ch-1"), [
        makeMessage("local-cid-1", { clientId: "cid-1", local: "pending" }),
      ]);
      cacheMessage(qc, "o1", makeMessage("srv-1", { clientId: "cid-1" }));
      expect(voiceLocalUrl("cid-1")).toBeUndefined();
      dropLocalVoice(qc, "o1", "ch-1", "cid-2");
      expect(voiceLocalUrl("cid-2")).toBeUndefined();
    } finally {
      revokeSpy.mockRestore();
    }
  });
});

describe("cached Intl formatters parity", () => {
  test("i18n, client, and spec.ts formatters match native Intl outputs across locales", () => {
    const locales = ["pt-BR", "en-US", "de-DE", "ja-JP"];
    const d = new Date(2026, 9, 24, 15, 30);
    for (const locale of locales) {
      expect(formatInt(locale, 1240)).toBe(new Intl.NumberFormat(locale).format(1240));
      expect(formatPercent(locale, 37.5)).toBe(
        new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(0.375),
      );
      expect(formatDecimal(locale, 0.042)).toBe(
        new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(0.042),
      );
      expect(formatLineTime(locale, 1500)).toBe(
        `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(1.5)} s`,
      );
      expect(relativeDay(locale, -1)).toBe(new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-1, "day"));
      expect(ordinalForm(locale, 3)).toBe(new Intl.PluralRules(locale, { type: "ordinal" }).select(3));
      expect(formatDateWith(locale, d, { month: "long", year: "numeric" })).toBe(
        new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(d),
      );
      expect(formatDateWith(locale, d, { weekday: "narrow" })).toBe(
        new Intl.DateTimeFormat(locale, { weekday: "narrow" }).format(d),
      );
      expect(formatDateWith(locale, d, { dateStyle: "full" })).toBe(
        new Intl.DateTimeFormat(locale, { dateStyle: "full" }).format(d),
      );
      expect(formatMoneyUsd(locale, 0.004)).toBe(
        new Intl.NumberFormat(locale, {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 3,
          maximumFractionDigits: 3,
        }).format(0.004),
      );
      expect(formatList(locale, ["Ada", "Atlas"])).toBe(
        new Intl.ListFormat(locale, { type: "conjunction", style: "long" }).format(["Ada", "Atlas"]),
      );
      expect(plural(locale, 2, { one: "1", other: "N" })).toBe(
        ({ one: "1", other: "N" } as Record<string, string>)[new Intl.PluralRules(locale).select(2)] ?? "N",
      );
      expect(relativeTime(locale, d.getTime() - 120_000, d)).toBe(
        new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" }).format(-2, "minute"),
      );
      expect(formatDate(locale, d, { month: "short", day: "numeric" })).toBe(
        new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(d),
      );
      expect(dayMonthOrder(locale)).toBe(dayMonthOrder(locale));
    }

    // spec.ts formatBlockValue + scope_builder parity
    expect(formatBlockValue(12500, "brl", undefined, { locale: "pt-BR", thousand: "mil" })).toBe(
      `R$ ${new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 }).format(12500)}`,
    );
    const compiled = compileBlock(
      parseBlockSpec({
        parts: [
          {
            type: "scope_builder",
            name: "scope",
            currency: "usd",
            items: [{ id: "a", title: "A", price: 2500 }],
          },
        ],
      }),
    );
    const viewed = viewBlock(compiled, {}, { locale: "en-US", thousand: "k" });
    const part = viewed.parts[0];
    expect(part?.kind).toBe("scope_builder");
    if (part?.kind === "scope_builder") {
      expect(part.items[0]?.shownPrice).toBe("US$ 2,500");
    }
  });
});
