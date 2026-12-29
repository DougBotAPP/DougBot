import { expect, test } from "bun:test";
import { and, eq, rowsOf, schema, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { drainOutbox, postPersonMessage } from "../src";
import {
  BRAIN_KINDS,
  BRAIN_NAMES,
  BRAIN_PLAN_NAMES,
  type ComputerBrainKind,
  isComputerBrain,
} from "../src/brains/types";
import { codedErrorMessage, dataExceptionMessage, ForbiddenError } from "../src/errors";
import {
  brainFailureText,
  canceledBy,
  canceledBySql,
  cliFailureText,
  cliRefusedStart,
  cliWords,
  OUR_ERROR,
  runErrorDetail,
  SYSTEM_STOP_REASONS,
  stopError,
  stopOf,
} from "../src/runs";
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

test("7172339b58 9281b13303: stored stops attribute the same person in SQL, tasks, receipts and the operator", async () => {
  const cases: { error: string | null; userId: string | null; agentId: string | null }[] = [];
  for (const id of ["user_ana", "user-2", "missionary", "a:b", "名", Bun.randomUUIDv7()])
    for (const agentId of [undefined, "agent-lodi", Bun.randomUUIDv7()]) {
      const error = stopError({ type: "person", id, agentId });
      cases.push({ error, userId: id, agentId: agentId ?? null });
      for (const delimiter of ["-", "X", " ", "%", "字"])
        cases.push({ error: error.replace("_", delimiter), userId: null, agentId: null });
    }
  for (const error of [...SYSTEM_STOP_REASONS, "canceled_by:mission", "canceled_by:", "canceled_by:|agent:x", "", null])
    cases.push({ error, userId: null, agentId: null });
  const { db, close } = await createTestDatabase();
  try {
    const rows = rowsOf<{ i: number; person: string | null }>(
      await db.execute(sql`select i, ${canceledBySql(sql`error`)} as person
        from jsonb_array_elements_text(${JSON.stringify(cases.map((c) => c.error))}::jsonb)
        with ordinality as records(error, i) order by i`),
    );
    expect(rows).toHaveLength(cases.length);
    for (const [i, { error, userId, agentId }] of cases.entries()) {
      const stop = stopOf(error);
      expect(stop?.by ?? null).toBe(!error ? null : agentId ? "agent" : userId ? "person" : "system");
      expect(stop?.agentId ?? null).toBe(agentId);
      expect(stop?.userId ?? null).toBe(userId);
      expect([error, rows[i]?.person, canceledBy(error), runErrorDetail(error)?.errorParams?.byUserId ?? null]).toEqual(
        [error, userId, userId, userId],
      );
    }
  } finally {
    await close();
  }
});

const computers = BRAIN_KINDS.filter(isComputerBrain);
const cliCode = (kind: ComputerBrainKind) => `${kind === "claude_code" ? "claude" : kind}_failed`;

// 4c09fa0935 f399e60f83 64fb3c7be4. An exit message belongs to the runner only when it names this CLI.
test("every CLI reports its own failure, exit status, or sanitized explanation in both live and stored errors", () => {
  for (const kind of computers) {
    const brain = BRAIN_NAMES[kind];
    const code = cliCode(kind);
    expect(runErrorDetail(code)).toEqual({ errorCode: "run.cli_stopped", errorParams: { brain } });
    for (const prefix of [brain, `The ${brain}`])
      for (const [description, ended] of [
        ["exited with code 137", "exit 137"],
        ["exited with code ?", "exit ?"],
        ["ended without an answer (exit 1)", "exit 1"],
        ["ended without an answer (signal SIGKILL)", "signal SIGKILL"],
      ] as const) {
        const bare = { code, message: `${prefix} ${description}` };
        expect(cliWords(bare)).toBe(ended);
        expect(runErrorDetail(cliFailureText(bare))).toEqual({ errorCode: "run.cli_closed", errorParams: { brain } });
        for (const path of ["/home/ana/work/file.txt", "C:\\Users\\ana\\work\\file.txt", "~/work/file.txt"]) {
          const failure = { code, message: `${bare.message}: Error: cannot read ${path}` };
          const detail = "cannot read file.txt";
          expect(cliWords(failure)).toBe(detail);
          expect(runErrorDetail(cliFailureText(failure))).toEqual({
            errorCode: "run.cli_failed",
            errorParams: { brain, detail },
          });
        }
      }
    for (const other of computers.filter((k) => k !== kind)) {
      const message = `${BRAIN_NAMES[other]} exited with code 1`;
      expect(cliWords({ code, message })).toBe(message);
    }
  }
});

// 7d5685cf18 d6c455b7bd. A local startup refusal cannot be cured by restarting the same turn.
test("every CLI recognizes refusal and sandbox diagnostics and leaves unrelated runner failures alone", () => {
  for (const kind of computers) {
    const brain = BRAIN_NAMES[kind];
    const code = cliCode(kind);
    for (const reason of [
      "refuse to start",
      "REFUSES TO START",
      "Refusing to start",
      "bwrap: failed to create directory",
    ]) {
      const message = `${brain} exited with code 1: ${reason}`;
      expect(cliRefusedStart({ code, message })).toBe(true);
      expect(cliRefusedStart({ code: "runner_error", message })).toBe(false);
      if (reason.startsWith("bwrap:"))
        expect(runErrorDetail(cliFailureText({ code, message }))).toEqual({
          errorCode: "run.cli_sandbox",
          errorParams: { brain },
        });
    }
    for (const message of ["bwrap exec failed", "refusing to restart", "refuse to startle", "not running"])
      expect(cliRefusedStart({ code, message })).toBe(false);
  }
});

// 3113b94c6f 4c09fa0935. Explicit status, then API status, then runner cause.
test("all CLI provider failures keep the plan and the most specific available status across retries", () => {
  for (const kind of computers)
    for (const [cause, fallback] of [
      ["network", "down"],
      ["timeout", "timeout"],
      ["quota", "rate_limit"],
      ["billing", "no_credit"],
      ["provider_transient", "down"],
    ] as const)
      for (const httpStatus of [undefined, 402])
        for (const message of ["request failed", "API Error: 429"])
          for (const stage of ["provider_error", "gave_up"] as const) {
            const failure = { code: cliCode(kind), message, provider: { cause, httpStatus } };
            const expected = httpStatus ? "no_credit" : message.startsWith("API") ? "rate_limit" : fallback;
            expect(runErrorDetail(cliFailureText(failure, {}, stage))).toMatchObject({
              errorCode: `run.provider_${expected}`,
              errorParams: { provider: BRAIN_PLAN_NAMES[kind] },
            });
          }
});

// bfcd68915a e5503d51b0 3d736e8ce4 d455754e70
test("machine and interrupted-turn codes keep their dedicated messages across programs and stored causes", () => {
  for (const kind of computers) {
    for (const code of ["disk_full", "windows_sandbox"]) {
      expect(brainFailureText({ code, message: BRAIN_NAMES[kind] }, kind)).toBeNull();
      expect(runErrorDetail(code)).toEqual({ errorCode: `run.${code}` });
    }
    for (const reason of ["brain_interrupted", "brain_unavailable"])
      for (const detail of [BRAIN_NAMES[kind], `${BRAIN_NAMES[kind]}: offline`, "max_tokens"])
        for (const separator of [":", ": "])
          expect(runErrorDetail(reason + separator + detail)).toEqual({
            errorCode: `run.${reason}`,
            errorParams: { detail },
          });
  }
  expect(runErrorDetail("max_tokens")).toEqual(runErrorDetail("brain_interrupted: max_tokens"));
});
