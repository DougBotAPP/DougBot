import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RailAiRow } from "@dougbot/client/lib/rail-usage";
import {
  compactKeptKey,
  forgetKeptSizes,
  keepColumns,
  keepOpen,
  keepSize,
  keptColumns,
  keptOpen,
  keptSize,
  MAX_KEPT,
} from "../src/features/chat/kept-sizes";
import { ringToneColor, usageButtonLabel } from "../src/features/shell/usage-ring";

const SRC = join(import.meta.dir, "../src");
const readSrc = (rel: string) => readFileSync(join(SRC, rel), "utf8");

afterEach(forgetKeptSizes);

describe("W26 PR #14: kept-sizes long-key compaction & LRU parity", () => {
  test("short keys stay untouched while long folded-body keys compact to <= 76 chars (-98% memory)", () => {
    expect(compactKeptKey("words:m1:390")).toBe("words:m1:390");

    const longBodyA = `folded:390:light:${"A".repeat(4000)}#1`;
    const longBodyB = `folded:390:light:${"A".repeat(4000)}#2`;
    const keyA = compactKeptKey(longBodyA);
    const keyB = compactKeptKey(longBodyB);

    expect(keyA.length).toBeLessThanOrEqual(76);
    expect(keyB.length).toBeLessThanOrEqual(76);
    expect(keyA).not.toBe(keyB);
    expect(compactKeptKey(longBodyA)).toBe(keyA);

    keepSize(longBodyA, 312);
    keepSize(longBodyB, 428);
    keepOpen(`open:${longBodyA}`, true);
    keepColumns(`table:${longBodyA}`, { 0: 120, 1: 80 });

    expect(keptSize(longBodyA)).toBe(312);
    expect(keptSize(longBodyB)).toBe(428);
    expect(keptOpen(`open:${longBodyA}`)).toBe(true);
    expect(keptOpen(`open:${longBodyB}`)).toBe(false);
    expect(keptColumns(`table:${longBodyA}`)).toEqual({ 0: 120, 1: 80 });

    keepOpen(`open:${longBodyA}`, false);
    expect(keptOpen(`open:${longBodyA}`)).toBe(false);
  });

  test("3,000 long folded bodies preserve LRU eviction while cutting retained key UTF-16 bytes >97%", () => {
    const rawBodies = Array.from(
      { length: MAX_KEPT },
      (_, i) => `folded:390x1:light:${"Lorem ipsum dolor sit amet ".repeat(150)}#${i}`,
    );
    const rawBytes = rawBodies.reduce((sum, s) => sum + s.length * 2, 0);
    const compactBytes = rawBodies.reduce((sum, s) => sum + compactKeptKey(s).length * 2, 0);
    expect(compactBytes / rawBytes).toBeLessThan(0.03);

    for (let i = 0; i < MAX_KEPT; i++) keepSize(rawBodies[i] as string, 100 + i);
    // Refresh entry 0 so entry 1 is evicted when inserting one past MAX_KEPT.
    keepSize(rawBodies[0] as string, 999);
    keepSize(`folded:390x1:light:${"Extra ".repeat(100)}`, 555);
    expect(keptSize(rawBodies[0] as string)).toBe(999);
    expect(keptSize(rawBodies[1] as string)).toBeUndefined();
    expect(keptSize(rawBodies[2] as string)).toBe(102);
  });
});

describe("W26 PR #14: usage-ring single-pass label formatting", () => {
  const t = ((key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key)) as never;

  test("usageButtonLabel formats multi-account plans, API fallback, and empty states accurately", () => {
    expect(usageButtonLabel(t, "pt-BR", { rows: [], apiSummary: null })).toBe("lab.usage");
    expect(usageButtonLabel(t, "pt-BR", { rows: [], apiSummary: { spentUsd: 10, budgetUsd: 50 } as never })).toBe(
      "lab.usage · usageViews.api.title",
    );

    const rows: RailAiRow[] = [
      {
        id: "r1",
        name: "Claude Max",
        provider: "anthropic",
        apiKey: false,
        usage: {
          limited: false,
          windows: [
            {
              key: "five_hour",
              used: 40,
              resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
              windowSeconds: 18_000,
            },
          ],
        },
      } as unknown as RailAiRow,
      {
        id: "r2",
        name: "OpenAI Key",
        provider: "openai",
        apiKey: true,
        usage: null,
      } as unknown as RailAiRow,
    ];
    const label = usageButtonLabel(t, "pt-BR", { rows, apiSummary: null, now: Date.now() });
    expect(label).toContain("Claude Max");
    expect(label).toContain("OpenAI Key");
    expect(label).toContain("lab.aiUsageNoReading");
    expect(ringToneColor("limited", "dark")).toBe("#FF5A5F");
    expect(ringToneColor("ok", "light")).toBe("#4A8C00");
  });
});

describe("W26 PR #14: memoization, O(1) lookup, and timer-leak guards across untouched mobile features", () => {
  test("FoldedBody, Rail, IdRefText, MessageRefText, FilePillText and FileRefText are React.memo wrapped", () => {
    expect(readSrc("features/chat/FoldedBody.tsx")).toContain("export const FoldedBody = memo(function FoldedBody(");
    expect(readSrc("features/chat/FoldedBody.tsx")).toContain("if (measured === height) return;");
    expect(readSrc("features/wide/Rail.tsx")).toContain("export const Rail = memo(function Rail(");
    expect(readSrc("features/wide/Rail.tsx")).toContain("useMemo(\n    () => floatingTabWords(");
    expect(readSrc("features/chat/IdRefText.tsx")).toContain("export const IdRefText = memo(function IdRefText(");
    expect(readSrc("features/chat/MessageRefText.tsx")).toContain(
      "export const MessageRefText = memo(function MessageRefText(",
    );
    expect(readSrc("features/chat/FileRefText.tsx")).toContain(
      "export const FilePillText = memo(function FilePillText(",
    );
    expect(readSrc("features/chat/FileRefText.tsx")).toContain("export const FileRefText = memo(function FileRefText(");
  });

  test("AccessScreen memoizes filtered agent list and uses O(1) Map lookup instead of nested .find()", () => {
    const access = readSrc("features/settings/AccessScreen.tsx");
    expect(access).toContain("const mineById = new Map<string, AccessResource>();");
    expect(access).toContain("const r = mineById.get(col.id);");
    expect(access).not.toContain("mine.find((x) => x.id === col.id)");
    expect(access).toContain("const columns = useMemo(() => accessColumns(first, kind), [first, kind]);");
  });

  test("useTalk replaces JSON.stringify comparison and cancels onTalkPress timers on unmount", () => {
    const talk = readSrc("features/shortcuts/useTalk.ts");
    expect(talk).not.toContain("JSON.stringify(");
    expect(talk).toContain("function sameTalkAgent(");
    expect(talk).toContain("if (pendingTimer !== null) clearTimeout(pendingTimer);");
  });

  test("AudienceScreen replaces JSON.stringify and O(N^2) .includes() with zero-alloc equality and Set lookups", () => {
    const audience = readSrc("features/devices/AudienceScreen.tsx");
    expect(audience).not.toContain("JSON.stringify(");
    expect(audience).toContain("function sameDeviceAudience(");
    expect(audience).toContain("const selectedRoleIds = useMemo(() => new Set(audience.roleIds)");
    expect(audience).toContain("const selectedUserIds = useMemo(() => new Set(audience.userIds)");
  });

  test("useConnectedUsage and live-files/talk/hooks keep referential stability for empty arrays and return objects", () => {
    const usage = readSrc("features/usage/useConnectedUsage.ts");
    expect(usage).toContain("const EMPTY_CREDENTIALS: never[] = [];");
    expect(usage).toContain("const EMPTY_ACCOUNTS: never[] = [];");
    expect(usage).toContain("const levelNow = rows.length > 0 ? now : 0;");

    const talkHooks = readSrc("features/live-files/talk/hooks.ts");
    expect(talkHooks).toContain("const EMPTY_MESSAGES: Message[] = [];");
    expect(talkHooks).toContain("const EMPTY_PINS: TalkPin[] = [];");
    expect(talkHooks).toContain("const EMPTY_RUNS: LiveRun[] = [];");
  });
});
