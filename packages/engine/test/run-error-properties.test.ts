import { expect, test } from "bun:test";
import { and, eq, schema, sql } from "@dougbot/db";
import { drainOutbox, postPersonMessage } from "../src";
import { codedErrorMessage, dataExceptionMessage, ForbiddenError } from "../src/errors";
import { OUR_ERROR } from "../src/runs";
import { setup } from "./fixtures";

// 3cee9e88b1: a retry used to publish the outer error, including Drizzle's SQL and bound values.
test("the run exposes only the first coded cause and keeps raw errors in the diagnostic step", async () => {
  let turnError: Error;
  const f = await setup({ reply: () => turnError });
  try {
    const privateText = "only-for-the-error-step";
    const cases: { error: Error; detail: string | null; data?: boolean }[] = [
      { error: new TypeError(privateText), detail: null },
      { error: Object.assign(new Error(privateText), { code: -32603 }), detail: null },
      { error: new ForbiddenError(""), detail: "forbidden" },
    ];
    for (const [query, code, data] of [
      [sql`select ${privateText}::text, 1 / 0`, "22012", true],
      [sql`select ${privateText}::text, missing_run_column`, "42703", false],
    ] as const) {
      const error: unknown = await f.db.execute(query).catch((e) => e);
      if (!(error instanceof Error && error.cause instanceof Error)) throw new Error("Missing driver error");
      expect(error.message).toContain(privateText);
      expect(error.cause).toMatchObject({ code });
      cases.push({ error, detail: error.cause.message, data });
    }

    for (const { error, detail, data } of cases) {
      const wrapped = new TypeError(privateText, { cause: error });
      for (const failure of [
        error,
        wrapped,
        Object.assign(new Error(privateText, { cause: wrapped }), { code: 500 }),
      ]) {
        expect(codedErrorMessage(failure)).toBe(detail);
        expect(dataExceptionMessage(failure)).toBe(data ? detail : null);
        const denied = Object.assign(new ForbiddenError(), { cause: failure });
        expect(codedErrorMessage(denied)).toBe(denied.message);
        expect(dataExceptionMessage(denied)).toBeNull();
      }

      turnError = error;
      const asked = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "@dev veja o relatório" });
      // Class 22 is permanent even on the first attempt. Give the other failures their last try.
      if (!data)
        await f.db.execute(
          sql`update outbox set max_attempts = 1 where kind = 'agent_run.execute' and status = 'pending'`,
        );
      await drainOutbox(f.db, f.handlers);
      const { agentRuns, agentRunSteps } = schema;
      const [run] = await f.db.select().from(agentRuns).where(eq(agentRuns.triggerMessageId, asked.id));
      if (!run) throw new Error("Missing failed run");
      expect(run.status).toBe("failed");
      expect(run.error).toBe(detail ? `${OUR_ERROR}: ${detail}` : `${OUR_ERROR} that kept repeating.`);
      const steps = await f.db
        .select()
        .from(agentRunSteps)
        .where(and(eq(agentRunSteps.runId, run.id), eq(agentRunSteps.kind, "error")));
      const raw = steps.filter((s) => s.data.reason === "gave_up").map((s) => s.data.message);
      expect(raw).toEqual(data ? [] : [String(error)]);
    }
  } finally {
    await f.close();
  }
}, 30_000);
