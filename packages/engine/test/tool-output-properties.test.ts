import { expect, test } from "bun:test";
import { str, withToolErrors } from "../src/tools/output";
import type { ToolContext, ToolOutput } from "../src/tools/types";

test("built-in handlers receive the original arguments once and preserve successful and refused results", async () => {
  for (const value of [null, undefined, 0, false, "", " hello\n", "ação", { ok: true }, [1, 2]]) {
    const input = { value };
    const ctx = { runId: "test" } as ToolContext;
    expect(str(value)).toBe(typeof value === "string" ? value : "");
    for (const isError of [false, true]) {
      const answer: ToolOutput = { content: "answer", isError, data: { value }, shownContent: "shown" };
      let calls = 0;
      const run = withToolErrors(async (actual, context) => {
        calls++;
        expect(actual).toBe(input);
        expect(context).toBe(ctx);
        return answer;
      });
      expect(await run(input, ctx)).toBe(answer);
      expect(calls).toBe(1);
    }
    for (const error of [value, new Error(String(value))]) {
      for (const delayed of [false, true]) {
        const run = withToolErrors(async () => {
          if (delayed) await Promise.resolve();
          throw error;
        });
        expect(await run(input, ctx)).toEqual({ content: `Failed: ${String(value)}`, isError: true });
      }
    }
  }
});
