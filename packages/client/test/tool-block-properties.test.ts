import { expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { RunStep, ScreenKind } from "../src/api/types";
import { toolActivity } from "../src/lib/activity";
import { formatBytes } from "../src/lib/files";
import { replyHasWork, savedToolBlock } from "../src/lib/reply-details";
import {
  callLogo,
  firstLine,
  taskToolItems,
  toolApps,
  toolCalls,
  toolHead,
  toolIcons,
  toolItemsLive,
  toolLineLabel,
  toolNow,
  toolWhy,
} from "../src/lib/work";

const time = (ms: number) => new Date(ms).toISOString();
const run = { createdAt: time(0), finishedAt: time(8000) };
function stepsOf(tools: string[], pending = false) {
  const steps: RunStep[] = [];
  for (const [i, name] of tools.entries()) {
    const toolUseId = String(i);
    steps.push({ seq: steps.length, kind: "tool_call", data: { name, toolUseId }, createdAt: time(i) });
    if (!pending || i !== tools.length - 1)
      steps.push({ seq: steps.length, kind: "tool_result", data: { toolUseId }, createdAt: time(i + 1) });
  }
  return steps;
}

test("da394b293a legacy web replies load on demand and disappear only after an empty result", () => {
  const screens: ScreenKind[][] = [[], ["browser"], ["desktop"], ["desktop", "browser"]];
  for (const meta of [undefined, {}, { work: { calls: [] } }, { work: { steps: "1" } }])
    for (const skip of screens) {
      expect(savedToolBlock(meta, undefined, skip, "web")?.calls).toBe(0);
      expect(savedToolBlock(meta, undefined, skip, "mobile")).toBeNull();
      for (let n = 0; n <= 6; n++) {
        const tools = ["react", "browser_open", "desktop_do", "create_issue", "create_issue", "find_tools"].slice(0, n);
        const shown = tools.filter(
          (name) => name !== "react" && name !== "find_tools" && !skip.some((s) => name.startsWith(`${s}_`)),
        );
        const data = { steps: stepsOf(tools), run };
        const block = savedToolBlock(meta, data, skip, "web");
        expect(block === null).toBe(!shown.length);
        expect(block?.calls ?? 0).toBe(shown.length);
        expect(savedToolBlock(meta, data, skip, "mobile")).toBeNull();
      }
    }
});

test("a71a1389a9 hidden screens leave the lone read's own result, even after the run loads", () => {
  for (const screen of ["browser", "desktop"] as const)
    for (const ms of [undefined, 0, 3999, 4000, 4001])
      for (const failed of [false, true])
        for (const n of [1, 3, 12]) {
          const name = `${screen}_open`;
          const calls = [
            { name, n },
            { name: "list_issues", n: 1, ms, failed },
          ];
          const meta = { work: { steps: n + 1, durationMs: 20000, calls } };
          const shown = failed || ms === undefined || ms >= 4000;
          expect(replyHasWork({ meta, skipScreens: [screen] })).toBe(shown);
          for (const platform of ["web", "mobile"] as const)
            for (const count of [0, 1, 2]) {
              const data = {
                steps: stepsOf([...Array<string>(n).fill(name), ...Array<string>(count).fill("list_issues")]),
                run,
              };
              const block = savedToolBlock(meta, data, [screen], platform);
              expect(!!block).toBe(shown);
              if (!block) continue;
              expect(block.calls).toBe(count);
              expect(!!block.lone).toBe(count <= 1);
              expect(block.durationMs).toBe(8000);
              if (block.lone) expect(block.lone).toMatchObject({ ms: ms ?? null, state: failed ? "fail" : "done" });
            }
        }
});

test("only the last pending task call can become live, without mutating a previous snapshot", () => {
  for (const pending of [false, true])
    for (const n of [1, 2, 7, 30]) {
      const steps = stepsOf(Array<string>(n).fill("create_issue"), pending);
      const closed = taskToolItems(steps, run, false);
      const live = taskToolItems(steps, run, true);
      expect(toolNow(closed)?.state).toBe(pending ? "stop" : "done");
      expect(toolNow(live)?.state).toBe(pending ? "run" : "done");
      expect(toolCalls(live)).toBe(n);
      expect(live.slice(0, -1)).toEqual(closed.slice(0, -1));
    }
});

test("964a713da2 tool lookups stay internal and 6a82d72884 unbranded mailbox calls use the envelope", () => {
  for (const slug of ["a", "inbox", "inbox2", "abc123"]) {
    for (const verb of ["list", "read", "send"]) {
      const name = `mail_${slug}_${verb}`;
      const activity = toolActivity(name);
      expect(callLogo(activity, [])).toEqual({ kind: "mail" });
      for (const tool of ["find_tools", `${slug}_find_tools`]) {
        expect(toolActivity(tool, slug).kind).toBe("findingTools");
        expect(toolIcons("findingTools")).toEqual(["search", "search"]);
        const work = [tool, name, tool, name].map((tool, i) => ({
          kind: "call" as const,
          id: String(i),
          tool,
          connector: null,
          detail: null,
          code: null,
          output: [],
          running: false,
        }));
        const items = toolItemsLive(work, true);
        expect(toolCalls(items)).toBe(2);
        expect(toolApps(items)).toEqual([activity]);
      }
    }
  }
});

test("dcc28f2e28 raw error text stays out of failure captions, including missing translations", () => {
  const t = ((key: string, options: { defaultValue: string }) =>
    key === "chat.work.refusal.known" ? "translated" : options.defaultValue) as unknown as TFunction;
  for (const raw of ["failure", "  error \n other  ", "! ".repeat(500), "\n\n\t", "🧪\r\nmore"]) {
    const start = raw.trim().split("\n")[0]?.trim() ?? "";
    expect(firstLine(raw)).toBe(start.length > 160 ? `${start.slice(0, 159)}…` : start || null);
    for (const personal of [true, false])
      for (const refusal of [undefined, "unknown", "known"])
        expect(toolWhy(t, { why: raw, refusal }, personal)).toBe(refusal === "known" ? "translated" : null);
  }
});

test("1a2a97f450 step and header preserve language-specific capitals and acronyms", () => {
  for (const word of ["Invoice", "GitHub", "API", "Import"])
    for (const locale of ["de", "de-AT", "en", "tr", "pt-BR"]) {
      const t = ((key: string, opts?: { tool?: string }) =>
        key.startsWith("toolNames.label.") ? word : (opts?.tool ?? key)) as unknown as TFunction;
      const items = taskToolItems(stepsOf(["custom_action"]), run, false);
      const line = toolNow(items);
      if (!line) throw new Error("Missing step");
      const expected =
        locale.startsWith("de") || ["GitHub", "API"].includes(word) ? word : word.toLocaleLowerCase(locale);
      expect(toolLineLabel(t, locale, line, false)).toBe(expected);
      expect(toolHead(t, locale, items, 1, line, false).text).toBe(expected);
    }
});

test("code labels count empty lines and UTF-8 output per stream chunk, including split surrogate pairs", () => {
  const t = ((key: string, o?: unknown) =>
    key === "code.ranSummary" ? JSON.stringify(o) : key) as unknown as TFunction;
  const line = toolNow(taskToolItems(stepsOf(["run_code"]), run, false));
  if (!line) throw new Error("Missing code");
  for (const source of ["", "a", "\n", "\r\n", "x\n".repeat(4096)])
    for (const chunks of [[], ["a", "ê", "📦"], ["\ud83d", "\udce6"], ["\ud800"], ["x".repeat(65535)]]) {
      const output = chunks.map((text) => ({ text, stream: "stdout" as const }));
      const step = { ...line, code: { language: "js", source }, output };
      const bytes = chunks.reduce((n, text) => n + Buffer.byteLength(text), 0);
      expect(JSON.parse(toolLineLabel(t, "en", step, false))).toEqual({
        count: source.split("\n").length,
        language: "js",
        size: formatBytes("en", bytes),
      });
      expect(toolLineLabel(t, "en", step, true)).toBe(toolLineLabel(t, "en", line, true));
    }
});
