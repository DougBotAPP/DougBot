import { expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { Message } from "../src/api/types";
import {
  liveCalmSummary,
  liveToolCalls,
  quietLine,
  reasoningHeadline,
  savedOneLine,
  statusReplyTime,
  toolCalls,
  toolItemsLive,
  toolNow,
  waitStep,
} from "../src/lib/work";
import type { LiveWork } from "../src/realtime/streams";

const t = ((key: string, options?: { n: number }) => (options?.n ? String(options.n) : key)) as unknown as TFunction;
const call = (id: number, tool = "browser_navigate"): Extract<LiveWork, { kind: "call" }> => ({
  kind: "call",
  id: String(id),
  tool,
  detail: `page-${id}.example`,
  connector: null,
  code: null,
  output: [],
  running: false,
});

test("bdbd43efff e593a6b10b folded browser steps count every call and the wait names only the current target", () => {
  for (const size of [1, 2, 3, 17, 100]) {
    const prior = Array.from({ length: size - 1 }, (_, i) => call(i));
    for (const state of [{ running: true }, { failed: true, slip: true }, { failed: true }, { held: true }, {}]) {
      const last = { ...call(size), ...state };
      const work = [...prior, last];
      const items = toolItemsLive(work);
      const now = toolNow(items);
      expect(items.reduce((n, i) => n + (i.kind === "call" ? i.line.count : 0), 0)).toBe(size);
      if (last.running) expect(now?.count).toBe(size);
      const line = waitStep(t, work);
      expect(line.includes(last.detail ?? "")).toBe(now?.state === "run");
      if (last.held) expect(line).toBe("chat.wait.held");
      expect(waitStep(t, work, { said: "secret" }, true)).not.toMatch(/secret|page-/);
      if (!last.held)
        for (const tool of ["say_now", "find_tools", "mcp__agentes__say_now"])
          expect(waitStep(t, [...work, call(1000, tool), { kind: "steer", messageId: "s" }])).toBe(line);
    }
  }
});

test("63aa11c4a1 3d2f3c4291 688c6ede71 only a quick successful internal read can disappear", () => {
  for (const tool of ["list_issues", "mcp__agentes__list_issues", "mcp__linear__list_issues"])
    for (const service of [undefined, "linear"])
      for (const count of [1, 2])
        for (const state of ["run", "done", "fail", "stop"] as const)
          for (const ms of [null, 0, 3999, 4000, 4001])
            for (const extra of [
              {},
              { code: { language: "js", source: "1" } },
              { output: [{ stream: "stdout" as const, text: "1" }] },
            ]) {
              const own = !service && !tool.includes("linear");
              const lone = count === 1 && state === "done";
              const l = { tool, service, count, state, ms, ...extra };
              expect(quietLine({ ...l, kind: "readingIssues" })).toBe(
                own && lone && !Object.keys(extra).length && (ms === null || ms < 4000),
              );
              expect(quietLine({ ...l, kind: "creatingImage" })).toBe(lone);
            }
});

test("a71a1389a9 a saved read beside browser steps keeps its own duration and outcome", () => {
  for (const n of [1, 2, 50])
    for (const ms of [0, 3999, 4000, 41000])
      for (const failed of [false, true]) {
        const calls = [
          { name: "browser_navigate", n },
          { name: "get_my_usage", n: 1, ms, failed },
        ];
        for (const order of [calls, [...calls].reverse()]) {
          const line = savedOneLine({ work: { steps: n + 1, calls: order, durationMs: 43000 } }, (name) =>
            name.startsWith("browser_"),
          );
          expect(line).toMatchObject({ ms, state: failed ? "fail" : "done", count: 1 });
          expect(line && quietLine(line)).toBe(!failed && ms < 4000);
        }
      }
});

test("8dee6c4cd8 only an agent's finite nonnegative status time gets a receipt", () => {
  for (const type of ["person", "agent", "app"] as const)
    for (const workStatusMs of [null, undefined, "1", Number.NaN, Infinity, -1, 0, 0.5, 999, 1000, 1500]) {
      const message: Message = {
        id: "m",
        channelId: "c",
        threadId: null,
        author: { type, id: "a" },
        body: "",
        mentionedAgentIds: [],
        agentRunId: null,
        meta: { workStatusMs },
        createdAt: new Date(0).toISOString(),
      };
      const line = statusReplyTime(t, message);
      const valid =
        type === "agent" && typeof workStatusMs === "number" && Number.isFinite(workStatusMs) && workStatusMs >= 0;
      expect(line !== null).toBe(valid);
      if (valid)
        expect(line).toBe(`receipts.status.handled · ${workStatusMs < 1000 ? "< 1" : Math.round(workStatusMs / 1000)}`);
    }
});

test("collapsing the work panel only skips the steps, and the count includes every listed call once", () => {
  for (const tool of ["browser_navigate", "shell", "find_tools", "say_now", "react", "mcp__agentes__react"])
    for (const state of [{ running: true }, { failed: true, slip: true }, { failed: true }, { held: true }, {}])
      for (const n of [0, 1, 5]) {
        const work: LiveWork[] = Array.from({ length: n }, (_, i) => call(i));
        work.push({ ...call(n, tool), ...state }, { kind: "steer", messageId: "s" });
        expect(liveToolCalls(work)).toBe(toolCalls(toolItemsLive(work)));
        for (const simple of [true, false]) {
          const run = { status: "running" as const, work, reasoning: n ? "### Next step" : "" };
          const open = liveCalmSummary(t, run, "en", simple, 1000);
          expect(liveCalmSummary(t, run, "en", simple, 1000, false)).toEqual({ ...open, steps: [] });
        }
      }
});

test("the latest useful thought wins independently of line endings, formatting and ignored trailing lines", () => {
  for (const newline of ["\n", "\r\n"])
    for (const text of ["### Next step", "* **Next** step", "> Next  `step`"])
      for (const tail of ["", "  ", "* ", "# x", "ab", newline.repeat(50)]) {
        const reasoning = ["Earlier", text, tail].join(newline);
        expect(reasoningHeadline(reasoning)).toBe("Next step");
        expect(reasoningHeadline(reasoning, 6)).toBe("Next…");
      }
});
