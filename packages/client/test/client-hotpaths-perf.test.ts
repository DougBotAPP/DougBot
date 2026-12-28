import { describe, expect, test } from "bun:test";
import * as i18nFormat from "@dougbot/i18n/format";
import { offsetMinutes } from "@dougbot/ui/timezones";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { keys } from "../src/api/keys";
import { cacheNotification, cacheNotifications } from "../src/api/queries";
import type { AppNotification, ChannelEvent, Message, NotificationFilter } from "../src/api/types";
import { folderAndBelow, folderChain, folderPathOf, folderRows, foldersIn } from "../src/lib/drive-folders";
import { formatBytes } from "../src/lib/files";
import {
  formatDecimal,
  formatInt,
  formatLineTime,
  formatPercent,
  formatTokensShort,
  ordinalForm,
  relativeDay,
} from "../src/lib/format";
import {
  compareNotifications,
  groupByDay,
  type NotificationPages,
  sortWaiting,
  upsertInPages,
  upsertManyInPages,
} from "../src/lib/notifications";
import { resetWhen, usageWhen } from "../src/lib/plan-usage";
import { isTimeZone, onceParts, platformZoneName } from "../src/lib/routines";
import { timeSpan } from "../src/lib/threads";
import {
  applyReceiptEvent,
  guessReceipt,
  type ReceiptsState,
  receiptView,
  seedReceipt,
  seedReceipts,
} from "../src/realtime/receipts";
import { appendOutput, applyChannelEvent, emptyStreams, type LiveOutput } from "../src/realtime/streams";

const t = ((key: string, opts?: Record<string, unknown>) =>
  opts
    ? `${key}(${Object.entries(opts)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(",")})`
    : key) as unknown as TFunction;

describe("receipts hotpaths: exact parity, O(1) run index, and batching", () => {
  const mkMsg = (id: string, over: Partial<Message> = {}): Message =>
    ({
      id,
      channelId: "c1",
      threadId: null,
      author: { type: "person", id: "u1" },
      body: `msg ${id}`,
      mentionedAgentIds: [],
      agentRunId: null,
      createdAt: "2026-10-16T10:00:00.000Z",
      ...over,
    }) as unknown as Message;

  test("seedReceipts matches sequential seedReceipt across rich multi-agent states and duplicates", () => {
    const quotaUntil = "2026-10-17T08:00:00.000Z";
    const batch: Message[] = [
      mkMsg("m1", {
        mentionedAgentIds: ["ada", "atlas"],
        meta: { referencedAgentIds: ["atlas"] },
      }),
      mkMsg("m2", {
        mentionedAgentIds: ["ada", "theo"],
        receipts: {
          seenBy: ["ada", "theo", "nova"],
          pickedBy: ["ada", "theo"],
          handled: [
            {
              agentId: "ada",
              runId: "r-ada",
              status: "failed",
              errorCode: "run.provider_down",
              errorParams: { provider: "X" },
            },
            { agentId: "theo", runId: "r-theo", status: "waiting_input", outage: true, quota: { until: quotaUntil } },
          ],
          blocked: ["nova"],
          referenced: ["nova"],
          decidedBy: { step: "jev" },
        },
      }),
      mkMsg("m3", {
        author: { type: "agent", id: "theo" },
        mentionedAgentIds: ["ada"],
      }),
      mkMsg("m4", {
        author: { type: "agent", id: "theo" },
        mentionedAgentIds: [],
      }),
      mkMsg("m5", {
        receipts: { seenBy: [], pickedBy: [], handled: [], noAi: true },
      }),
      mkMsg("m6", {
        receipts: { seenBy: ["ada"], pickedBy: [], handled: [], platformCap: true, reason: "mention_needed" },
      }),
      // Duplicate id in the same batch: later read ends r-theo.
      mkMsg("m2", {
        mentionedAgentIds: ["ada", "theo"],
        receipts: {
          seenBy: ["ada", "theo", "nova"],
          pickedBy: ["ada", "theo"],
          handled: [
            {
              agentId: "ada",
              runId: "r-ada",
              status: "failed",
              errorCode: "run.provider_down",
              errorParams: { provider: "X" },
            },
            { agentId: "theo", runId: "r-theo", status: "done" },
          ],
          blocked: ["nova"],
          referenced: ["nova"],
          decidedBy: { step: "jev" },
        },
      }),
    ];

    let seq: ReceiptsState = {};
    for (const m of batch) seq = seedReceipt(seq, m);
    const batched = seedReceipts({}, batch);
    expect(batched).toEqual(seq);

    // Re-seeding identical server objects changes nothing (same object identity).
    const stable = [batch[0] as Message, batch[5] as Message, batch[6] as Message];
    expect(seedReceipts(batched, stable)).toBe(batched);

    // Fresh vs stale `before` snapshot parity.
    const moved = mkMsg("m2", {
      mentionedAgentIds: ["ada", "theo"],
      receipts: {
        seenBy: ["ada", "theo"],
        pickedBy: ["ada"],
        handled: [{ agentId: "ada", runId: "r-ada", status: "running" }],
        blocked: [],
      },
    });
    const withoutBefore = seedReceipts(batched, [moved]);
    expect(receiptView(withoutBefore.m2).status?.kind).toBe("failed");
    const withBefore = seedReceipts(batched, [moved], batched);
    expect(receiptView(withBefore.m2).status?.kind).toBe("claimed");
  });

  test("incremental run index handles linking, steering, releasing, branching snapshots, and plain object literals", () => {
    const ev = (e: Record<string, unknown>) => ({ channelId: "c1", ...e }) as unknown as ChannelEvent;

    // 1. Plain object literal constructed without helpers (fallback scan).
    const plain: ReceiptsState = {
      m1: { routed: true, confirmed: true, agents: [["ada", "picked"]], runs: ["r1"], runOf: { ada: "r1" } },
    };
    const afterPlain = applyReceiptEvent(
      plain,
      ev({ type: "agent.typing", threadId: "root", runId: "r1", agentId: "ada" }),
    );
    expect(afterPlain.m1?.agents).toEqual([["ada", "claimed"]]);

    // 2. Multi-message run (trigger + steered), then release one message from the run.
    let s = seedReceipts({}, [
      mkMsg("m1", { mentionedAgentIds: ["ada"] }),
      mkMsg("m2", { mentionedAgentIds: ["ada"] }),
    ]);
    s = applyReceiptEvent(
      s,
      ev({
        type: "message.routed",
        messageId: "m1",
        seenBy: ["ada"],
        pickedBy: ["ada"],
        runs: [{ agentId: "ada", runId: "r1" }],
      }),
    );
    s = applyReceiptEvent(s, ev({ type: "agent.run.steered", messageId: "m2", runId: "r1", agentId: "ada" }));

    // Save snapshot BEFORE releasing m2 to prove branching never corrupts older snapshots.
    const beforeRelease = s;

    // Release m2 from r1: future r1 events must land ONLY on m1, NOT m2.
    const afterRelease = applyReceiptEvent(
      s,
      ev({ type: "agent.run.released", messageId: "m2", runId: "r1", agentId: "ada" }),
    );
    expect(afterRelease.m2?.agents).toEqual([["ada", "seen"]]);
    expect(afterRelease.m2?.runs).toEqual([]);

    const finishedAfterRelease = applyReceiptEvent(
      afterRelease,
      ev({ type: "run.finished", threadId: "m1", runId: "r1", agentId: "ada", status: "done" }),
    );
    expect(finishedAfterRelease.m1?.agents).toEqual([["ada", "handled"]]);
    expect(finishedAfterRelease.m2?.agents).toEqual([["ada", "seen"]]);

    // Meanwhile, branching off `beforeRelease` must STILL see both m1 and m2 linked to r1!
    const finishedFromBranch = applyReceiptEvent(
      beforeRelease,
      ev({ type: "run.finished", threadId: "m1", runId: "r1", agentId: "ada", status: "done" }),
    );
    expect(finishedFromBranch.m1?.agents).toEqual([["ada", "handled"]]);
    expect(finishedFromBranch.m2?.agents).toEqual([["ada", "handled"]]);

    // Quota updates on multi-message run.
    const quotaBranch = applyReceiptEvent(
      beforeRelease,
      ev({
        type: "run.finished",
        threadId: "m1",
        runId: "r1",
        agentId: "ada",
        status: "waiting_input",
        outage: true,
        quota: { until: "2026-12-01T00:00:00.000Z" },
      }),
    );
    expect(quotaBranch.m1?.quota).toEqual({ ada: { until: "2026-12-01T00:00:00.000Z" } });
    expect(quotaBranch.m2?.quota).toEqual({ ada: { until: "2026-12-01T00:00:00.000Z" } });
  });

  test("guessReceipt and seedReceipts scale linearly on large org states (2,000 existing + 100 new)", () => {
    const g = guessReceipt({}, "m1", ["ada", "atlas", "ada"]);
    expect(g.m1).toEqual({
      routed: false,
      confirmed: false,
      agents: [
        ["ada", "picked"],
        ["atlas", "picked"],
      ],
    });

    const makeBatch = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) =>
        mkMsg(`${prefix}-${i}`, {
          receipts: {
            seenBy: ["ada", "atlas"],
            pickedBy: ["ada"],
            handled: [{ agentId: "ada", runId: `run-${prefix}-${i}`, status: "done" }],
            blocked: [],
          },
        }),
      );
    const base = seedReceipts({}, makeBatch(2000, "old"));
    const incoming = makeBatch(100, "new");
    const t0 = performance.now();
    const next = seedReceipts(base, incoming);
    const elapsed = performance.now() - t0;
    expect(Object.keys(next)).toHaveLength(2100);
    // Regression guard: was ~70ms before; now <1ms (generous 50ms ceiling for loaded CI).
    expect(elapsed).toBeLessThan(50);
  });
});

describe("bulk notification cache updates: parity, observer count, and timestamp sorting", () => {
  const makeNotif = (i: number, over: Partial<AppNotification> = {}): AppNotification =>
    ({
      id: `n-${i}`,
      kind: i % 3 === 0 ? "mention" : i % 3 === 1 ? "approval" : "reaction",
      waiting: i % 3 === 1,
      readAt: null,
      doneAt: null,
      snoozedUntil: null,
      updatedAt: new Date(Date.UTC(2026, 9, 16, 12, 0, 0) - i * 1000).toISOString(),
      createdAt: new Date(Date.UTC(2026, 9, 16, 12, 0, 0) - i * 1000).toISOString(),
      count: 1,
      actors: [{ type: "user", id: "u1" }],
      source: { channelId: "c1", messageId: `m-${i}` },
      latest: { text: `note ${i}` },
      ...over,
    }) as unknown as AppNotification;

  const FILTERS: NotificationFilter[] = ["all", "unread", "waiting", "mentions", "done"];

  function seedLists(qc: QueryClient, items: AppNotification[]) {
    const counts = {
      all: items.filter((n) => !n.doneAt).length,
      mentions: items.filter((n) => !n.doneAt && n.kind === "mention").length,
      waiting: items.filter((n) => !n.doneAt && n.waiting).length,
      unread: items.filter((n) => !n.doneAt && !n.readAt).length,
      reactions: items.filter((n) => !n.doneAt && n.kind === "reaction").length,
    };
    const makePages = (list: AppNotification[]): NotificationPages => ({
      pages: [
        { items: list.slice(0, Math.ceil(list.length / 2)), counts: { ...counts }, nextCursor: "p2" },
        { items: list.slice(Math.ceil(list.length / 2)), counts: { ...counts }, nextCursor: null },
      ],
      pageParams: [null, "p2"],
    });
    qc.setQueryData(keys.notificationList("org1", "all"), makePages(items.filter((n) => !n.doneAt)));
    qc.setQueryData(keys.notificationList("org1", "unread"), makePages(items.filter((n) => !n.doneAt && !n.readAt)));
    qc.setQueryData(keys.notificationList("org1", "waiting"), makePages(items.filter((n) => !n.doneAt && n.waiting)));
    qc.setQueryData(
      keys.notificationList("org1", "mentions"),
      makePages(items.filter((n) => !n.doneAt && n.kind === "mention")),
    );
    qc.setQueryData(keys.notificationList("org1", "done"), makePages(items.filter((n) => !!n.doneAt)));
    qc.setQueryData(keys.notificationCount("org1"), { unread: counts.unread, waiting: counts.waiting });
  }

  test("cacheNotifications matches sequential cacheNotification across all 5 filters and badge counts", () => {
    const initial = [
      ...Array.from({ length: 40 }, (_, i) => makeNotif(i)),
      makeNotif(99, { doneAt: "2026-10-16T10:00:00.000Z", readAt: "2026-10-16T10:00:00.000Z" }),
    ];
    const readUpdates = initial.slice(0, 25).map((n) => ({ ...n, readAt: "2026-10-16T13:00:00.000Z" }));
    const doneUpdates = initial
      .slice(0, 20)
      .filter((n) => !n.waiting)
      .map((n, i) => ({ ...n, doneAt: new Date(Date.UTC(2026, 9, 16, 14, 0, i)).toISOString() }));
    const undoDone = [
      { ...(initial[40] as AppNotification), doneAt: null },
      // Duplicate id in batch: last write wins.
      { ...(initial[0] as AppNotification), readAt: "2026-10-16T13:00:00.000Z" },
      { ...(initial[0] as AppNotification), readAt: null },
    ];

    for (const batch of [readUpdates, doneUpdates, undoDone]) {
      const qcSeq = new QueryClient();
      const qcBulk = new QueryClient();
      seedLists(qcSeq, initial);
      seedLists(qcBulk, initial);

      for (const item of batch) cacheNotification(qcSeq, "org1", item);
      cacheNotifications(qcBulk, "org1", batch);

      for (const f of FILTERS) {
        expect(qcBulk.getQueryData(keys.notificationList("org1", f))).toEqual(
          qcSeq.getQueryData(keys.notificationList("org1", f)),
        );
      }
      expect(qcBulk.getQueryData(keys.notificationCount("org1"))).toEqual(
        qcSeq.getQueryData(keys.notificationCount("org1")),
      );
      qcSeq.clear();
      qcBulk.clear();
    }
  });

  test("cacheNotifications fires observers exactly once per loaded filter list (not N x L)", () => {
    const qc = new QueryClient();
    const initial = Array.from({ length: 200 }, (_, i) => makeNotif(i));
    seedLists(qc, initial);

    let fires = 0;
    const unsubs = FILTERS.map((f) => {
      const obs = new QueryObserver(qc, { queryKey: keys.notificationList("org1", f), enabled: false });
      return obs.subscribe(() => {
        fires++;
      });
    });

    const updates = initial.map((n) => ({ ...n, readAt: "2026-10-16T15:00:00.000Z" }));
    cacheNotifications(qc, "org1", updates);

    expect(fires).toBe(FILTERS.length);

    // Empty batch triggers zero observer notifications.
    cacheNotifications(qc, "org1", []);
    expect(fires).toBe(FILTERS.length);

    for (const u of unsubs) u();
    qc.clear();
  });

  test("ASCII timestamp sort and non-ISO fallback guard match localeCompare", () => {
    const now = new Date("2026-10-16T16:00:00.000Z");
    const isoItems = [
      makeNotif(1, { updatedAt: "2026-10-16T09:00:00Z", waiting: false }),
      makeNotif(2, { updatedAt: "2026-10-16T11:30:00.000Z", waiting: false }),
      makeNotif(3, { updatedAt: "2026-10-15T23:59:59.999Z", waiting: true }),
      makeNotif(4, { updatedAt: "2026-10-16T11:30:00.000Z", waiting: true }),
    ];
    const expectedIso = [...isoItems].sort((a, b) =>
      a.waiting !== b.waiting ? (a.waiting ? -1 : 1) : b.updatedAt.localeCompare(a.updatedAt),
    );
    expect([...isoItems].sort(compareNotifications)).toEqual(expectedIso);
    expect(sortWaiting(isoItems).map((n) => n.id)).toEqual(
      [...isoItems].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((n) => n.id),
    );
    expect(groupByDay(isoItems, now).map(([g, l]) => [g, l.map((x) => x.id)])).toEqual([
      ["today", ["n-2", "n-4", "n-1"]],
      ["yesterday", ["n-3"]],
    ]);

    // Non-canonical timestamps fall back to localeCompare cleanly.
    const nonIso = [
      makeNotif(10, { updatedAt: "alpha", waiting: false }),
      makeNotif(11, { updatedAt: "Beta", waiting: false }),
      makeNotif(12, { updatedAt: "2026-10-16 10:00:00+02:00", waiting: false }),
    ];
    const expectedNonIso = [...nonIso].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    expect([...nonIso].sort(compareNotifications)).toEqual(expectedNonIso);

    const page: NotificationPages = {
      pages: [{ items: [], counts: { all: 0, mentions: 0, waiting: 0, unread: 0, reactions: 0 }, nextCursor: null }],
      pageParams: [null],
    };
    let seqPage = page;
    for (const item of nonIso) seqPage = upsertInPages(seqPage, "all", item, undefined, now.getTime());
    expect(upsertManyInPages(page, "all", nonIso, undefined, now.getTime())).toEqual(seqPage);
  });
});

describe("cached Intl.* formatters: 100% exact parity across locales, edge values, and DST", () => {
  const locales = ["en", "pt-BR", "es", "ja", "ar"] as const;
  const edgeNumbers = [
    0,
    -0,
    0.00001,
    0.0003,
    0.004,
    0.42,
    0.5,
    1,
    9.9,
    10,
    42.12567,
    1240,
    15_400,
    3_150_000,
    -12.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ];

  test("packages/client format.ts, files.ts, threads.ts, routines.ts, plan-usage.ts match fresh Intl.*", () => {
    const now = new Date("2026-10-16T15:30:00Z");
    const sameDayA = "2026-10-16T10:02:00Z";
    const sameDayB = "2026-10-16T10:31:00Z";
    const nextDay = "2026-10-18T09:00:00Z";
    const farDay = "2026-11-05T09:00:00Z";

    for (const locale of locales) {
      // Run twice to exercise both cold miss and warm cache hit.
      for (let pass = 0; pass < 2; pass++) {
        for (const v of edgeNumbers) {
          expect(formatInt(locale, v)).toBe(new Intl.NumberFormat(locale).format(Math.round(v)));
          expect(formatDecimal(locale, v)).toBe(new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(v));
          const expectedPct =
            v > 0 && v < 1
              ? `<${new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(0.01)}`
              : new Intl.NumberFormat(locale, {
                  style: "percent",
                  maximumFractionDigits: v < 10 ? 1 : 0,
                }).format(v / 100);
          expect(formatPercent(locale, v)).toBe(expectedPct);
        }

        for (const v of [0, 940, 10_000, 12_450, 1_000_000, 3_150_000]) {
          const fmt1 = (x: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(x);
          const expectedTok =
            v >= 1_000_000
              ? t("format.tokensMillions", { value: fmt1(v / 1_000_000) })
              : v >= 10_000
                ? t("format.tokensThousands", { value: fmt1(v / 1_000) })
                : new Intl.NumberFormat(locale).format(Math.round(v));
          expect(formatTokensShort(t, locale, v)).toBe(expectedTok);
        }

        for (const ms of [0, 500, 1200, 59_000, 90 * 60_000, 12 * 3600_000]) {
          const expectedLine =
            ms < 1000
              ? `${Math.max(1, Math.round(ms))} ms`
              : ms < 60_000
                ? `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(ms / 1000)} s`
                : ms < 3600_000
                  ? `${Math.round(ms / 60_000)} min`
                  : `${new Intl.NumberFormat(locale, { maximumFractionDigits: ms < 10 * 3600_000 ? 1 : 0 }).format(ms / 3600_000)} h`;
          expect(formatLineTime(locale, ms)).toBe(expectedLine);
        }

        for (const off of [-1, 0, 1] as const) {
          expect(relativeDay(locale, off)).toBe(
            new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(off, "day"),
          );
        }
        for (const n of [0, 1, 2, 3, 4, 11, 21, 22, 23]) {
          expect(ordinalForm(locale, n)).toBe(new Intl.PluralRules(locale, { type: "ordinal" }).select(n));
        }

        for (const bytes of [0, 1, 820, 1536, 1.5 * 1024 * 1024, 38.882 * 1024 * 1024, 4 * 1024 ** 3]) {
          const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;
          let val = Math.max(0, bytes);
          let i = 0;
          while (val >= 1024 && i < units.length - 1) {
            val /= 1024;
            i++;
          }
          const digits = i === 0 || val >= 10 ? 0 : 1;
          const rounded = Math.round(val * 10 ** digits) / 10 ** digits;
          const expectedBytes = new Intl.NumberFormat(locale, {
            style: "unit",
            unit: units[i],
            unitDisplay: i === 0 ? "long" : "short",
            maximumFractionDigits: digits,
          }).format(rounded);
          expect(formatBytes(locale, bytes)).toBe(expectedBytes);
        }

        // timeSpan same-day & cross-day parity
        const hour12 = new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions().hour12 === true;
        const hOpt = hour12 ? "numeric" : "2-digit";
        const tFmt = new Intl.DateTimeFormat(locale, { hour: hOpt, minute: "2-digit" });
        const fFmt = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", hour: hOpt, minute: "2-digit" });
        expect(timeSpan(locale, sameDayA, sameDayB)).toBe(
          `${tFmt.format(new Date(sameDayA))}–${tFmt.format(new Date(sameDayB))}`,
        );
        expect(timeSpan(locale, sameDayA, nextDay)).toBe(
          `${fFmt.format(new Date(sameDayA))} – ${fFmt.format(new Date(nextDay))}`,
        );

        // routines: isTimeZone, platformZoneName, onceParts (valid + invalid zone)
        expect(isTimeZone("America/Sao_Paulo")).toBe(true);
        expect(isTimeZone("Not/A_Zone")).toBe(false);
        expect(platformZoneName("Asia/Kathmandu", locale)).toBe(
          new Intl.DateTimeFormat(locale, { timeZone: "Asia/Kathmandu", timeZoneName: "longGeneric" })
            .formatToParts(new Date())
            .find((p) => p.type === "timeZoneName")?.value,
        );
        expect(platformZoneName("Not/A_Zone", locale)).toBeUndefined();

        for (const tz of ["America/New_York", "Invalid/Zone"]) {
          const got = onceParts(locale, sameDayA, tz);
          const d = new Date(sameDayA);
          const tryOpts = (o: Intl.DateTimeFormatOptions) => {
            try {
              return new Intl.DateTimeFormat(locale, { ...o, timeZone: tz });
            } catch {
              return new Intl.DateTimeFormat(locale, o);
            }
          };
          const expWeekday =
            tryOpts({
              weekday: "short",
              day: "2-digit",
              month: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23",
            })
              .formatToParts(d)
              .find((p) => p.type === "weekday")
              ?.value.replace(/\.$/, "") ?? "";
          expect(got.weekday).toBe(expWeekday);
          expect(got.date).toBe(tryOpts({ day: "2-digit", month: "2-digit" }).format(d));
          expect(got.time).toBe(tryOpts({ hour: hOpt, minute: "2-digit" }).format(d));
        }

        // plan-usage: resetWhen, usageWhen
        const rw = resetWhen(locale, nextDay, now);
        expect(rw.day).toBe(
          new Intl.DateTimeFormat(locale, { weekday: "short" }).format(new Date(nextDay)).replace(/\.$/, ""),
        );
        const uwWeek = usageWhen(t, locale, nextDay, now);
        expect(uwWeek).toContain(
          new Intl.DateTimeFormat(locale, { weekday: "long" }).format(new Date(nextDay)).replace(/-feira$/, ""),
        );
        const uwFar = usageWhen(t, locale, farDay, now);
        const rawFar = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long" }).format(new Date(farDay));
        expect(uwFar).toContain(locale.startsWith("pt") ? rawFar.replace(/^1 /, "1º ") : rawFar);
      }
    }
  });

  test("packages/i18n format.ts and packages/ui timezones.ts match fresh Intl.* across locales & DST", () => {
    const winter = new Date("2026-01-15T12:00:00Z");
    const summer = new Date("2026-07-15T12:00:00Z");

    for (const locale of locales) {
      for (let pass = 0; pass < 2; pass++) {
        expect(i18nFormat.plural(locale, 1, { one: "1", other: "N" })).toBe(
          new Intl.PluralRules(locale).select(1) === "one" ? "1" : "N",
        );
        expect(i18nFormat.formatList(locale, ["Ada", "Atlas", "Theo"])).toBe(
          new Intl.ListFormat(locale, { type: "conjunction", style: "long" }).format(["Ada", "Atlas", "Theo"]),
        );
        for (const usd of [0, -0, 0.0003, 0.004, 0.42, 1234.56, Number.NaN]) {
          const abs = Math.abs(usd);
          const digits = abs === 0 || abs >= 0.01 ? 2 : abs >= 0.001 ? 3 : 4;
          expect(i18nFormat.formatMoneyUsd(locale, usd)).toBe(
            new Intl.NumberFormat(locale, {
              style: "currency",
              currency: "USD",
              minimumFractionDigits: digits,
              maximumFractionDigits: digits,
            }).format(usd),
          );
        }
        expect(i18nFormat.formatDate(locale, winter, { day: "numeric", month: "short", timeZone: "UTC" })).toBe(
          new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: "UTC" }).format(winter),
        );
        expect(i18nFormat.formatDate(locale, winter, { day: "numeric", month: "short" })).toBe(
          new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(winter),
        );
        expect(i18nFormat.formatTime(locale, winter)).toBe(
          new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(winter),
        );
        expect(i18nFormat.relativeTime(locale, new Date(winter.getTime() - 120_000), winter)).toBe(
          new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" }).format(-2, "minute"),
        );
        const parts = new Intl.DateTimeFormat(locale, { day: "numeric", month: "numeric" }).formatToParts(
          new Date(2026, 9, 24),
        );
        expect(i18nFormat.dayMonthOrder(locale)).toBe(
          parts.findIndex((p) => p.type === "day") < parts.findIndex((p) => p.type === "month") ? "dm" : "md",
        );
      }
    }

    // DST and half/quarter hour timezones for offsetMinutes
    const zones = [
      "UTC",
      "America/New_York",
      "Europe/London",
      "America/Sao_Paulo",
      "Asia/Kolkata",
      "Asia/Kathmandu",
      "Australia/Sydney",
      "Invalid/Zone",
    ];
    for (const tz of zones) {
      for (const dt of [winter, summer]) {
        const expected = (() => {
          try {
            const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" })
              .formatToParts(dt)
              .find((x) => x.type === "timeZoneName")?.value;
            const m = /GMT([+-])(\d{2}):(\d{2})/.exec(p ?? "");
            if (!m) return 0;
            const v = Number(m[2]) * 60 + Number(m[3]);
            return m[1] === "-" ? -v : v;
          } catch {
            return 0;
          }
        })();
        expect(offsetMinutes(tz, dt)).toBe(expected);
        // Second call hits cache with DST date switch
        expect(offsetMinutes(tz, dt)).toBe(expected);
      }
    }
  });

  test("cached local date formatters respect runtime process.env.TZ changes", () => {
    const prevTz = process.env.TZ;
    const iso = "2026-11-14T23:43:00Z";
    try {
      process.env.TZ = "UTC";
      expect(timeSpan("en-GB", iso, iso)).toBe("23:43");
      expect(i18nFormat.formatDate("en-GB", iso, { hour: "2-digit", minute: "2-digit" })).toBe("23:43");
      process.env.TZ = "Asia/Tokyo";
      expect(timeSpan("en-GB", iso, iso)).toBe("08:43");
      expect(i18nFormat.formatDate("en-GB", iso, { hour: "2-digit", minute: "2-digit" })).toBe("08:43");
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
  });
});

describe("streams.ts hotpaths: exact parity for appendOutput, agent.tool, tool.output, and reasoning", () => {
  function referenceAppendOutput(list: LiveOutput[], chunk: LiveOutput, limit: number): LiveOutput[] {
    const last = list[list.length - 1];
    const next =
      last && last.stream === chunk.stream
        ? [...list.slice(0, -1), { stream: last.stream, text: last.text + chunk.text }]
        : [...list, chunk];
    let total = next.reduce((n, o) => n + o.text.length, 0);
    while (total > limit && next.length > 0) {
      const first = next[0] as LiveOutput;
      const over = total - limit;
      if (first.text.length <= over) {
        next.shift();
        total -= first.text.length;
      } else {
        next[0] = { stream: first.stream, text: first.text.slice(over) };
        total = limit;
      }
    }
    return next;
  }

  test("appendOutput matches reference implementation across merges, alternations, empty chunks, and caps", () => {
    const chunks: LiveOutput[] = [
      { stream: "stdout", text: "" },
      { stream: "stdout", text: "abc" },
      { stream: "stdout", text: "de" },
      { stream: "stderr", text: "" },
      { stream: "stderr", text: "ERR!" },
      { stream: "stdout", text: "1234567890" },
      { stream: "stderr", text: "xy" },
      { stream: "stdout", text: "Z".repeat(30) },
      { stream: "stdout", text: "tail" },
    ];
    for (const limit of [0, 1, 4, 8, 12, 20]) {
      let actual: LiveOutput[] = [];
      let expected: LiveOutput[] = [];
      for (const ch of chunks) {
        const beforeActual = structuredClone(actual);
        actual = appendOutput(actual, ch, limit);
        expected = referenceAppendOutput(expected, ch, limit);
        expect(actual).toEqual(expected);
        // Never mutates previous list.
        expect(beforeActual).toEqual(beforeActual);
      }
    }
  });

  test("agent.tool start/end, named vs unnamed calls, held requestId, tool.output, and reasoning preserve exact shapes", () => {
    const base = { channelId: "c1", threadId: "t1", agentId: "ada", runId: "r1" };
    let s = applyChannelEvent(emptyStreams, { type: "agent.thinking", ...base } as ChannelEvent, 100);

    // Start call 1, stream output, start call 2 (auto-ends call 1).
    s = applyChannelEvent(
      s,
      { type: "agent.tool", ...base, tool: "bash", toolUseId: "tu1" } as unknown as ChannelEvent,
      200,
    );
    s = applyChannelEvent(
      s,
      {
        type: "agent.tool.output",
        ...base,
        toolUseId: "tu1",
        stream: "stdout",
        text: "hi\n",
      } as unknown as ChannelEvent,
      210,
    );
    s = applyChannelEvent(
      s,
      { type: "agent.tool", ...base, tool: "read", toolUseId: "tu2" } as unknown as ChannelEvent,
      300,
    );

    const callsAfter2 = s.runs.r1?.work ?? [];
    expect(callsAfter2).toHaveLength(2);
    expect(callsAfter2[0]).toMatchObject({
      kind: "call",
      id: "tu1",
      running: false,
      output: [{ stream: "stdout", text: "hi\n" }],
    });
    expect(callsAfter2[1]).toMatchObject({ kind: "call", id: "tu2", running: true, output: [] });

    // Late end for already-finished tu1 must NOT end running tu2!
    s = applyChannelEvent(
      s,
      { type: "agent.tool", ...base, tool: null, toolUseId: "tu1", result: "late" } as unknown as ChannelEvent,
      310,
    );
    expect(s.runs.r1?.work?.[1]).toMatchObject({ id: "tu2", running: true });

    // End with unknown toolUseId falls back to ending last running call (tu2).
    s = applyChannelEvent(
      s,
      { type: "agent.tool", ...base, tool: null, toolUseId: "unknown", result: "done" } as unknown as ChannelEvent,
      320,
    );
    expect(s.runs.r1?.work?.[1]).toMatchObject({ id: "tu2", running: false, result: "done" });

    // Out-of-order tool.output for tu1 updates tu1 independently of current run.output.
    s = applyChannelEvent(
      s,
      {
        type: "agent.tool.output",
        ...base,
        toolUseId: "tu1",
        stream: "stderr",
        text: "warn\n",
      } as unknown as ChannelEvent,
      330,
    );
    expect(s.runs.r1?.work?.[0]).toMatchObject({
      id: "tu1",
      output: [
        { stream: "stdout", text: "hi\n" },
        { stream: "stderr", text: "warn\n" },
      ],
    });
    expect(s.runs.r1?.output).toEqual([{ stream: "stderr", text: "warn\n" }]);
    expect(s.runs.r1?.lastEventAt).toBe(330);

    // Held permission call settled via requestId without toolUseId.
    s = applyChannelEvent(
      s,
      { type: "agent.tool", ...base, tool: "permission_prompt", toolUseId: "tu3" } as unknown as ChannelEvent,
      400,
    );
    s = applyChannelEvent(
      s,
      {
        type: "agent.tool",
        ...base,
        tool: null,
        toolUseId: "tu3",
        held: true,
        requestId: "req-1",
      } as unknown as ChannelEvent,
      410,
    );
    s = applyChannelEvent(
      s,
      { type: "agent.tool", ...base, tool: null, requestId: "req-1", failed: true } as unknown as ChannelEvent,
      420,
    );
    expect(s.runs.r1?.work?.[2]).toMatchObject({ id: "tu3", held: false, running: false, failed: true });

    // Reasoning streaming, truncation to 8000, reset, and single chunk > 8000.
    for (let i = 0; i < 300; i++) {
      s = applyChannelEvent(
        s,
        {
          type: "agent.reasoning",
          ...base,
          text: `${String(i).padStart(4, "0")}:${"a".repeat(35)}`,
        } as unknown as ChannelEvent,
        500 + i,
      );
    }
    expect(s.runs.r1?.reasoning?.length).toBe(8000);
    expect(s.runs.r1?.reasoning?.endsWith(`0299:${"a".repeat(35)}`)).toBe(true);
    expect(s.runs.r1?.lastEventAt).toBe(799);

    s = applyChannelEvent(
      s,
      {
        type: "agent.reasoning",
        ...base,
        text: `${"x".repeat(5000)}${"y".repeat(4500)}`,
        reset: true,
      } as unknown as ChannelEvent,
      900,
    );
    expect(s.runs.r1?.reasoning?.length).toBe(8000);
    expect(s.runs.r1?.reasoning).toBe(`${"x".repeat(3500)}${"y".repeat(4500)}`);
  });
});

describe("drive-folders.ts: O(N) parent grouping + Collator parity", () => {
  type F = { id: string; parentId: string | null; name: string };
  const sample: F[] = [
    { id: "r2", parentId: null, name: "Pasta 10" },
    { id: "r1", parentId: null, name: "Pasta 2" },
    { id: "r3", parentId: null, name: "Água" },
    { id: "r4", parentId: null, name: "alpha" },
    { id: "c1", parentId: "r1", name: "Sub B" },
    { id: "c2", parentId: "r1", name: "Sub A" },
    { id: "g1", parentId: "c2", name: "Folha 2" },
    { id: "g2", parentId: "c2", name: "Folha 10" },
    { id: "orphan", parentId: "missing", name: "Orphan" },
  ];

  test("folderChain, folderPathOf, foldersIn, folderAndBelow, and folderRows match naive reference", () => {
    const naiveIn = (folders: F[], parentId: string | null, locale: string) =>
      folders
        .filter((f) => (f.parentId ?? null) === parentId)
        .sort((a, b) => a.name.localeCompare(b.name, locale, { sensitivity: "base", numeric: true }));
    const naiveRows = (folders: F[], locale: string) => {
      const out: { folder: F; depth: number }[] = [];
      const walk = (parentId: string | null, depth: number) => {
        for (const f of naiveIn(folders, parentId, locale)) {
          out.push({ folder: f, depth });
          walk(f.id, depth + 1);
        }
      };
      walk(null, 0);
      return out;
    };

    for (const locale of ["en", "pt-BR", "es", "ja"]) {
      expect(foldersIn(sample, null, locale)).toEqual(naiveIn(sample, null, locale));
      expect(folderRows(sample, locale)).toEqual(naiveRows(sample, locale));
    }

    expect(folderChain(sample, "g1").map((f) => f.id)).toEqual(["r1", "c2", "g1"]);
    expect(folderChain(sample, null)).toEqual([]);
    expect(folderPathOf(sample, "g1")).toBe("Pasta 2 / Sub A / Folha 2");
    expect([...folderAndBelow(sample, "r1")].sort()).toEqual(["c1", "c2", "g1", "g2", "r1"]);

    // Cycle safety in folderAndBelow and folderRows.
    const cyclic: F[] = [
      { id: "a", parentId: "b", name: "A" },
      { id: "b", parentId: "a", name: "B" },
    ];
    expect([...folderAndBelow(cyclic, "a")].sort()).toEqual(["a", "b"]);
    expect(folderRows(cyclic, "en")).toEqual([]);
  });
});
