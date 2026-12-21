import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ModelMessage } from "@dougbot/providers";
import {
  CHARS_PER_TOKEN,
  compactToolResults,
  contextBudgetTokens,
  cutOldToolSteps,
  cutResultIds,
  dropOldImages,
  estimateRequestTokens,
  fitContextWindow,
  removableToolResults,
} from "../src/context-budget";
import type { Judge, JudgeRequest } from "../src/judge";

const guide = readFileSync(new URL("../../../SELF_HOSTING.md", import.meta.url), "utf8");
const icon = readFileSync(new URL("../../../apps/web/public/apple-touch-icon.png", import.meta.url), "base64");
const picture = { mediaType: "image/png", data: icon };
const tools = [{ name: "expand" }];
function read(id: string, start: number, length: number, illustrated = false): ModelMessage[] {
  return [
    {
      role: "assistant",
      content: [{ type: "tool_use", id, name: "read_file", input: { path: "SELF_HOSTING.md", start, length } }],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          toolUseId: id,
          content: guide.slice(start, start + length),
          ...(illustrated ? { images: [picture] } : {}),
        },
      ],
    },
  ];
}
const size = (messages: ModelMessage[]) => estimateRequestTokens({ messages, system: [] });
function fit(messages: ModelMessage[], budget: number, judge: Judge | null = null) {
  const windowTokens = 100_000;
  return fitContextWindow(judge, {
    agentId: "agent",
    runId: "run",
    orgId: "budget",
    model: "gemini-3.5-flash-lite",
    system: [],
    messages,
    windowTokens,
    maxOutputTokens: contextBudgetTokens(windowTokens, 0) - budget,
  });
}

// 24b2c81a59. Without a judge only the smallest sufficient prefix of old results gives way.
test("every token rounding boundary keeps the next result when a single removal fits", async () => {
  for (let a = 1000; a < 1000 + CHARS_PER_TOKEN * 3; a++) {
    for (let b = 2000; b < 2000 + CHARS_PER_TOKEN; b++) {
      const messages = [...read("a", 0, a), ...read("b", a, b), ...read("c", a + b, 3000)];
      const target = compactToolResults(messages, new Set(["a"]));
      const budget = size(target);
      expect(await fit(messages, size(messages))).toBeNull();
      for (const delta of [-1, 0, 1]) {
        const result = await fit(messages, budget + delta);
        expect([...(result?.removed ?? [])]).toEqual(delta < 0 ? ["a", "b"] : ["a"]);
        expect(result?.report.fits).toBe(true);
        expect(result?.messages.at(-1)).toBe(messages.at(-1));
        if (delta >= 0) expect(result?.messages).toEqual(target);
      }
    }
  }
});

test("a reused call id cannot erase the latest result or an unrelated short one", async () => {
  for (const id of ["a", "constructor", "__proto__"]) {
    for (const n of [10, 1000, 2048]) {
      const earlier = read(id, 0, 2000);
      const other = read("other", 2500, 3200);
      const repeated = read(id, 6000, n);
      for (const messages of [
        [...earlier, ...other, ...repeated],
        [...earlier, ...repeated, ...other, ...read("last", 9000, 2000)],
      ]) {
        const result = await fit(messages, 0);
        expect([...(result?.removed ?? [])]).toEqual(["other"]);
        expect(result?.messages.at(-1)).toBe(messages.at(-1));
        expect(result?.messages[1]).toBe(earlier[1]);
      }
    }
  }
});

// 192b5cf5f4, 3a2bef736f, f15f0ab05d. A cut result can shed its images, but expand still needs the original text.
test("the reported size equals the model view rebuilt from the stored transcript after compaction", async () => {
  for (const count of [8, 9, 11, 12, 16]) {
    const run = Array.from({ length: count }, (_, i) => read(String(i), i * 2000, 2000, i === 0)).flat();
    const view = cutOldToolSteps(run, tools);
    const clipped = cutResultIds(view);
    expect(clipped.has("0")).toBe(true);
    const justImage = compactToolResults(view, new Set(["0"]), clipped);
    const budget = size(justImage);
    for (const delta of [-1, 0, 1]) {
      const fitted = await fit(view, budget + delta);
      if (!fitted) throw new Error("expected compaction");
      expect(fitted.removed.size).toBe(delta < 0 ? 2 : 1);
      const stored = compactToolResults(run, fitted.removed, clipped);
      const rebuilt = cutOldToolSteps(stored, tools);
      expect(fitted.report.afterTokens).toBe(size(rebuilt));
      expect(fitted.report.fits).toBe(size(rebuilt) <= budget + delta);
      expect(fitted.messages).toEqual(rebuilt);
      expect(removableToolResults(rebuilt).some((c) => clipped.has(c.toolUseId))).toBe(false);
      expect(await fit(rebuilt, budget + delta)).toBeNull();
    }
  }
});

// 75bd86b310. The raw base64 limit and the model's token estimate are independent.
test("each image budget keeps exactly the newest complete results and a second pass is a no-op", () => {
  for (let count = 1; count <= 8; count++) {
    const run = Array.from({ length: count }, (_, i) => read(String(i), i * 2000, 2000, true)).flat();
    for (let keep = 0; keep <= count; keep++)
      for (const offset of [0, 1, icon.length - 1]) {
        const limit = keep * icon.length + offset;
        const out = dropOldImages(run, limit);
        expect(dropOldImages(out, limit)).toBe(out);
        for (let i = 0; i < count; i++) {
          const block = out[i * 2 + 1]?.content;
          if (!Array.isArray(block) || block[0]?.type !== "tool_result") throw new Error("missing tool result");
          expect(Boolean(block[0].images?.length)).toBe(i >= count - keep);
          if (i >= count - keep) expect(out[i * 2 + 1]).toBe(run[i * 2 + 1]);
        }
      }
  }
});

// 4de5c465c8, 2880ae31bf. No score is a reason to keep a result, even if its id names an object property.
test("every unanswered judgment keeps priority over a lower score and the request records the run", async () => {
  const ids = ["__proto__", "constructor", "toString", "article"];
  const messages = [...ids.flatMap((id, i) => read(id, i * 2000, 2000)), ...read("last", 9000, 2000)];
  for (const [index, id] of ids.entries()) {
    for (const noul of [0, 0.5, 0.999]) {
      const seen: JudgeRequest[] = [];
      const judge: Judge = {
        name: "partial",
        ask: async (request) => {
          seen.push(request);
          return { [`r${index}`]: { noul } };
        },
      };
      const fitted = await fit(messages, size(messages) - 1, judge);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        orgId: "budget",
        agentId: "agent",
        runId: "run",
        kind: "context_budget",
        calibrated: true,
      });
      expect([...(fitted?.removed ?? [])]).toEqual([id]);
      expect(fitted?.report.scores?.[id]).toBe(noul);
    }
  }
});
