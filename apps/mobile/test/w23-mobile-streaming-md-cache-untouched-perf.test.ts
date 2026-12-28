import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MachineTask, Memory, MessagePin, MissionDecision } from "@dougbot/client";
import { codePreview, highlightCode } from "@dougbot/client/lib/code";
import { knownAboutMe } from "../src/features/agents/logic";
import {
  BLOCKS_KEPT,
  blocksOf,
  CODE_WINDOW_THRESHOLD,
  codePreviewSlice,
  codeWindowRange,
  openPickOf,
  orderPins,
  parseBlocks,
} from "../src/features/chat/logic";
import { liveSessions, takenDecisions } from "../src/features/missions/logic";

const MOBILE = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(MOBILE, rel), "utf8");

function buildRichMarkdown(sections: number): string {
  return Array.from(
    { length: sections },
    (_, i) =>
      `## Seção ${i} — Relatório\n\n` +
      `Atualizamos **api-${i}** com @doug em #engenharia e https://docs.dougbot.app/r/${i} (\`const v = ${i}\`).\n\n` +
      `- Ponto *A* com [link](https://app.dougbot.app/runs/${i})\n` +
      `- Ponto **B** com \`inline\`\n` +
      `144. Frase iniciada com número grande.\n\n` +
      `> Nota ${i}: latência caiu.\n> Segunda linha da citação.\n\n` +
      `---\n\n` +
      `\`\`\`ts\nexport function step${i}(n: number) {\n\n  return n + ${i};\n}\n\`\`\`\n\n` +
      `| Etapa | Valor | Status |\n| --- | ---: | :---: |\n| Build ${i} | ${10 + i}ms | OK |\n| Test ${i} | ${40 + i}ms | OK |\n\n` +
      `<details><summary>Detalhes ${i}</summary>\nCorpo interno ${i}.\n</details>\n\n` +
      `::card[c${i}]\n\n`,
  ).join("");
}

describe("incremental streaming markdown prefix cache", () => {
  test("matches uncached parseBlocks byte-for-byte across 200 streaming chunks and preserves completed block references", () => {
    const doc = buildRichMarkdown(8);
    const steps = 200;
    let prev = blocksOf("");
    let prefixChecks = 0;
    let reusedRefs = 0;

    for (let s = 1; s <= steps; s++) {
      const end = Math.min(doc.length, Math.ceil((doc.length * s) / steps));
      const chunk = doc.slice(0, end);
      const cached = blocksOf(chunk);
      const reference = parseBlocks(chunk);
      expect(cached).toEqual(reference);

      const safePrefixLen = Math.max(0, Math.min(prev.length, cached.length) - 2);
      for (let i = 0; i < safePrefixLen; i++) {
        prefixChecks++;
        if (prev[i] === cached[i]) reusedRefs++;
      }
      prev = cached;
    }

    expect(prefixChecks).toBeGreaterThan(1_000);
    // Once blocks are past the trailing blank line, their object references stay stable for React.memo.
    expect(reusedRefs / prefixChecks).toBeGreaterThan(0.9);
  });

  test("handles edge cases: unclosed code fences with blank lines, inline fences, unclosed <details>, big-number lists, and mid-block edits", () => {
    const cases = [
      // Blank line inside an open fenced code block must never split the fence.
      "Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;",
      "Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nFim",
      // Inline triple backticks without closing, then closed.
      "Veja ```inline\n\nainda aberto",
      "Veja ```inline\n\nfechou``` pronto\n\nDepois",
      // Unclosed <details> with blank lines inside, then closed.
      "Antes\n\n<details><summary>Mais</summary>\n\nlinha 1\n\nlinha 2",
      "Antes\n\n<details><summary>Mais</summary>\n\nlinha 1\n\nlinha 2\n</details>\n\nDepois",
      // Ordered list transitioning into >=100 (opensWithBigNumber looks backward across adjacent lines).
      "1. Um\n100. Cem\n\n144. Sozinho.",
      // Table growing row by row right after a paragraph.
      "Resumo:\n| A | B |\n| --- | --- |\n| 1 | 2 |",
      "Resumo:\n| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n\nFim",
      // CRLF blank lines.
      "Um\r\n\r\nDois\r\n\r\nTrês",
      // Streaming partial opening fence.
      "Aqui:\n```cha",
    ];

    for (const sample of cases) {
      for (let len = 1; len <= sample.length; len += Math.max(1, Math.floor(sample.length / 25))) {
        const prefix = sample.slice(0, len);
        expect(blocksOf(prefix)).toEqual(parseBlocks(prefix));
      }
      expect(blocksOf(sample)).toEqual(parseBlocks(sample));
    }

    // Mid-prefix edit after streaming must produce exact reference blocks.
    const original = "Parágrafo 1\n\nParágrafo 2\n\nParágrafo 3";
    expect(blocksOf(original)).toEqual(parseBlocks(original));
    const edited = "Parágrafo 1 EDITADO\n\nParágrafo 2\n\nParágrafo 3";
    expect(blocksOf(edited)).toEqual(parseBlocks(edited));
    const merged = "Parágrafo 1\nParágrafo 2\n\nParágrafo 3";
    expect(blocksOf(merged)).toEqual(parseBlocks(merged));
  });

  test("streaming appends replace their own LRU slot instead of evicting historical cached messages", () => {
    const historicalKey = `historico-estavel-${Date.now()}`;
    const historical = blocksOf(historicalKey);
    const streamDoc = buildRichMarkdown(4);
    const totalSteps = BLOCKS_KEPT + 50;
    for (let s = 1; s <= totalSteps; s++) {
      const end = Math.min(streamDoc.length, Math.ceil((streamDoc.length * s) / totalSteps));
      blocksOf(`stream-id\n\n${streamDoc.slice(0, end)}`);
    }
    // Historical message was not evicted by 450 streaming chunks from a single active reply.
    expect(blocksOf(historicalKey)).toBe(historical);
  });
});

describe("CodeCard streaming preview short-circuit and CodeSheet windowing", () => {
  test("codePreviewSlice matches codePreview and keeps head identical after limit + 2 lines", () => {
    const shortCode = Array.from({ length: 16 }, (_, i) => `const x${i} = ${i};`).join("\n");
    const shortSlice = codePreviewSlice(shortCode, 14);
    expect(shortSlice.count).toBe(16);
    expect(highlightCode(shortSlice.head, "ts")).toEqual(codePreview(shortCode, "ts", 14).shown);

    const long1 = Array.from({ length: 17 }, (_, i) => `const x${i} = ${i};`).join("\n");
    const long2 = `${long1}\nconst extra1 = 1;\nconst extra2 = 2;`;
    const slice1 = codePreviewSlice(long1, 14);
    const slice2 = codePreviewSlice(long2, 14);
    expect(slice1.count).toBe(17);
    expect(slice2.count).toBe(19);
    // Exact string identity lets CodeCard skip re-highlighting on streaming appends past line 16.
    expect(slice2.head).toBe(slice1.head);
    expect(highlightCode(slice2.head, "ts")).toEqual(codePreview(long2, "ts", 14).shown);
  });

  test("codeWindowRange returns full range for short files and bounds mounted lines for large files", () => {
    expect(codeWindowRange(80, 0, 800, 20)).toEqual({ start: 0, end: 80 });
    expect(codeWindowRange(CODE_WINDOW_THRESHOLD, 0, 800, 20)).toEqual({ start: 0, end: CODE_WINDOW_THRESHOLD });

    const top = codeWindowRange(2_000, 0, 800, 20);
    expect(top.start).toBe(0);
    expect(top.end).toBeLessThan(150);

    const mid = codeWindowRange(2_000, 20_000, 800, 20);
    expect(mid.start).toBeGreaterThan(900);
    expect(mid.end).toBeLessThan(1_150);
    expect(mid.end - mid.start).toBeLessThan(150);

    const bottom = codeWindowRange(2_000, 40_000, 800, 20);
    expect(bottom.end).toBe(2_000);
    expect(bottom.start).toBeGreaterThan(1_850);
  });
});

describe("fast lexicographical ISO-8601 timestamp sorting", () => {
  test("knownAboutMe, takenDecisions, liveSessions, orderPins, and openPickOf match localeCompare order", () => {
    const timestamps = [
      "2026-01-01T00:00:00.000Z",
      "2026-05-10T12:30:00.123Z",
      "2025-12-31T23:59:59.999Z",
      "2026-05-10T12:30:00.123Z",
      "2026-03-15T08:15:42.000Z",
    ];

    const memories = timestamps.map(
      (updatedAt, i) =>
        ({
          id: `mem-${i}`,
          pinned: i === 2,
          archived: false,
          updatedAt,
        }) as unknown as Memory,
    );
    const sortedMemories = knownAboutMe(memories);
    const expectedMemories = [...memories].sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt),
    );
    expect(sortedMemories.map((m) => m.id)).toEqual(expectedMemories.map((m) => m.id));

    const decisions = timestamps.map(
      (t, i) =>
        ({
          id: `dec-${i}`,
          status: "taken",
          chosen: "sim",
          chosenAt: i % 2 === 0 ? t : null,
          createdAt: timestamps[(i + 1) % timestamps.length] as string,
        }) as unknown as MissionDecision,
    );
    const sortedDecisions = takenDecisions(decisions);
    const expectedDecisions = [...decisions].sort((a, b) =>
      (b.chosenAt ?? b.createdAt).localeCompare(a.chosenAt ?? a.createdAt),
    );
    expect(sortedDecisions.map((d) => d.id)).toEqual(expectedDecisions.map((d) => d.id));

    const tasks = timestamps.map(
      (t, i) =>
        ({
          id: `task-${i}`,
          missionId: "m1",
          status: i % 2 === 0 ? "running" : "queued",
          startedAt: i % 2 === 0 ? t : null,
          createdAt: timestamps[(i + 2) % timestamps.length] as string,
        }) as unknown as MachineTask,
    );
    const sortedTasks = liveSessions(tasks, "m1");
    const expectedTasks = [...tasks].sort((a, b) =>
      (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt),
    );
    expect(sortedTasks.map((t) => t.id)).toEqual(expectedTasks.map((t) => t.id));

    const pins = timestamps.map(
      (t, i) =>
        ({
          messageId: `msg-${i}`,
          pinnedAt: i < 2 ? "2026-04-01T10:00:00.000Z" : t,
          message: { createdAt: t },
        }) as unknown as MessagePin,
    );
    const sortedPins = orderPins(pins);
    const expectedPins = [...pins].sort((a, b) =>
      a.pinnedAt === b.pinnedAt
        ? b.message.createdAt.localeCompare(a.message.createdAt)
        : b.pinnedAt.localeCompare(a.pinnedAt),
    );
    expect(sortedPins.map((p) => p.messageId)).toEqual(expectedPins.map((p) => p.messageId));

    const offerMessages = [
      {
        id: "older",
        author: { type: "agent" as const, id: "a1" },
        meta: { artifacts: [{ id: "f1" }, { id: "f2" }], pick: { artifactId: "f1" } },
        createdAt: "2026-01-01T10:00:00.000Z",
      },
      {
        id: "newer",
        author: { type: "agent" as const, id: "a1" },
        meta: { artifacts: [{ id: "f3" }, { id: "f4" }], pick: { artifactId: "f3" } },
        createdAt: "2026-02-01T10:00:00.000Z",
      },
    ];
    expect(openPickOf(offerMessages)).toBe("newer");
  });

  test("removes Hermes ICU localeCompare on ISO timestamps in logic & list screens", () => {
    for (const rel of [
      "src/features/agents/logic.ts",
      "src/features/missions/logic.ts",
      "src/features/agents/ProposalsScreen.tsx",
      "src/features/kanban/BoardsScreen.tsx",
    ]) {
      expect(read(rel)).not.toContain(".localeCompare(");
    }
    const chatLogic = read("src/features/chat/logic.ts");
    expect(chatLogic).not.toContain("pinnedAt.localeCompare");
    expect(chatLogic).not.toContain("createdAt.localeCompare");
  });
});

describe("mobile rendering, boot, cache, bridge, CarPlay, and audio bounds invariants", () => {
  test("MessageText wraps blocks, Fenced, and Details in React.memo", () => {
    const src = read("src/features/chat/MessageText.tsx");
    expect(src).toContain("const MemoBlock = memo(function MemoBlock(");
    expect(src).toContain("const Fenced = memo(function Fenced(");
    expect(src).toContain("const Details = memo(function Details(");
    expect(src).toContain("<MemoBlock");
  });

  test("MessageSpans settles and unmounts the hidden duplicate Table measurement tree", () => {
    const src = read("src/features/chat/MessageSpans.tsx");
    expect(src).toContain("const LATE_TABLE_SETTLE_MS = 1_500;");
    expect(src).toContain("const settledTables = new Set<string>();");
    expect(src).toContain("const late = hasLate && !settledTables.has(columnsKey) && settledKey !== columnsKey;");
    expect(src).toContain("markTableSettled(columnsKey);");
  });

  test("CodeCard memoizes CodeSheet highlighting and windows long code files", () => {
    const src = read("src/features/chat/CodeCard.tsx");
    expect(src).toContain("useMemo(() => codePreviewSlice(code, SHOWN), [code])");
    expect(src).toContain("useMemo(() => highlightCode(head, lang), [head, lang])");
    expect(src).toContain("useMemo(() => (code ? highlightCode(code.text, code.lang) : []), [code])");
    expect(src).toContain("export const CodeText = memo(function CodeText(");
    expect(src).toContain("codeWindowRange(");
    expect(src).toContain("<FlatList");
  });

  test("app/_layout.tsx defers non-critical pre-Frame-0 boot work and memoizes FoldSession.Provider", () => {
    const src = read("app/_layout.tsx");
    expect(src).toContain("requestAnimationFrame(runDeferredBootWork)");
    expect(src).toContain("const foldSession = useMemo(() => ({ choice, choose }), [choice]);");
    expect(src).toContain("<FoldSession.Provider value={foldSession}>");
    // Pre-Frame-0 top-level calls stay limited to SplashScreen + UI thread guard.
    const beforeRoot = src.slice(0, src.indexOf("function runDeferredBootWork"));
    expect(beforeRoot).not.toContain("orientation.rest()");
    expect(beforeRoot).not.toContain("keepLastCrash()");
    expect(beforeRoot).not.toContain("startPushButtons()");
  });

  test("AppProviders configures bounded expo-image SDImageCache on iOS", () => {
    const src = read("src/providers/AppProviders.tsx");
    expect(src).toContain("maxMemoryCost: 80 * 1024 * 1024");
    expect(src).toContain("maxMemoryCount: 150");
    expect(src).toContain("maxDiskSize: 250 * 1024 * 1024");
    expect(src).toContain("ExpoImage.configureCache(IOS_IMAGE_CACHE_CONFIG)");
  });

  test("untouched screens virtualize/memoize lists and avoid sync storage/Intl churn", () => {
    const whoSees = read("src/features/shared/WhoSees.tsx");
    expect(whoSees).toContain("<LegendList");
    expect(whoSees).toContain("recycleItems");
    expect(whoSees).toContain("const WhoSeesMemberRow = memo(");

    const wikiBulk = read("src/features/wiki/WikiBulk.tsx");
    expect(wikiBulk).toContain("<LegendList");
    expect(wikiBulk).toContain("recycleItems");
    expect(wikiBulk).toContain("const TrashPageRow = memo(");
    expect(wikiBulk).toContain("const WikiAgentRow = memo(");

    expect(read("src/features/agents/ProposalsScreen.tsx")).toContain("const ProposalRow = memo(");
    expect(read("src/features/chats/ArchivedChannelsScreen.tsx")).toContain("const ArchivedChannelRow = memo(");
    expect(read("src/features/kanban/BoardsScreen.tsx")).toContain("const BoardRow = memo(");

    const vaultLook = read("src/features/vault/look.tsx");
    expect(vaultLook).not.toContain("readValueSync");
    expect(vaultLook).not.toContain("writeValueSync");
    expect(vaultLook).toContain("readValue(STORED.vaultFavorites)");
    expect(vaultLook).toContain("writeValue(STORED.vaultFavorites");

    const scheduleZone = read("src/features/portal/ScheduleZone.tsx");
    expect(scheduleZone).not.toContain("writeValueSync");
    expect(scheduleZone).toContain("timezoneName(z, i18n.language)");
    expect(scheduleZone).toContain("useMemo(");
  });

  test("OptionTile and iOS @expo/ui wrappers memoize bridge arrays and styles", () => {
    const optionTile = read("src/ui/OptionTile.tsx");
    expect(optionTile).toContain("export const OptionTile = memo(");
    expect(optionTile).toContain("StyleSheet.flatten(style)");

    const nativeField = read("src/ui/NativeField.ios.tsx");
    expect(nativeField).toContain("const MATCH_CONTENTS = { vertical: true } as const;");
    expect(nativeField).toContain("const modifiers = useMemo(");
    expect(nativeField).toContain("export const NativeField = memo(");

    const segmented = read("src/ui/SegmentedNative.ios.tsx");
    expect(segmented).toContain("export const SegmentedNative = memo(");
    expect(segmented).toContain("sameLabels(");

    const menu = read("src/ui/SystemMenu.ios.tsx");
    expect(menu).toContain("export const SystemMenu = memo(");
    expect(menu).toContain("useMemo(() => menuActions(groups, true), [groups])");
  });

  test("CarPlay native bridge cleans up listeners and sounds.ts caps & releases native players", () => {
    const carNative = read("src/features/carplay/native.ts");
    expect(carNative).toContain("activeSubs.get(native)?.remove()");
    expect(carNative).toContain("sub.remove()");
    expect(carNative).toContain("emitters = new WeakMap");

    const sounds = read("src/lib/sounds.ts");
    expect(sounds).toContain("export const MAX_SOUND_PLAYERS = 7;");
    expect(sounds).toContain("player.remove()");
    expect(sounds).toContain("releasePlayers(");
    expect(sounds).toContain("while (players.size >= MAX_SOUND_PLAYERS)");
  });
});
