import { describe, expect, test } from "bun:test";
import { type CaptchaTask, createCapMonsterSolver } from "../src/captcha";

/** The provider behind a site's check (docs/adr/doug-0221-captcha-on-chosen-sites.md), against its API's shapes. */

const turnstile: CaptchaTask = {
  kind: "turnstile",
  url: "https://example.com/contato?cpf=12345678900#x",
  siteKey: "site-key",
  action: "contact",
};
const KEY = "the-key";

/** Answers each request with the next of `answers`: JSON, a Response, or an error to throw. */
function solverWith(answers: unknown[]) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const http = (async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)) });
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  }) as unknown as typeof fetch;
  return { sent, solver: createCapMonsterSolver({ apiKey: KEY, fetch: http, readEveryMs: 1 }) };
}
const made = { errorId: 0, taskId: 7 };
const working = { errorId: 0, status: "processing" };

describe("CapMonster", () => {
  test("Turnstile: asked with the site and path alone, read until ready, at the cost it says", async () => {
    const { sent, solver } = solverWith([
      made,
      working,
      { errorId: 0, status: "ready", solution: { token: "0.abc_-D" }, cost: 0.0013 },
    ]);
    expect(await solver.solve(turnstile)).toEqual({ status: "solved", token: "0.abc_-D", costNanoUsd: 1_300_000 });
    expect(sent.map((s) => s.url.split("/").pop())).toEqual(["createTask", "getTaskResult", "getTaskResult"]);
    expect(sent[0]?.body).toEqual({
      clientKey: KEY,
      task: {
        type: "TurnstileTask",
        websiteURL: "https://example.com/contato",
        websiteKey: "site-key",
        pageAction: "contact",
      },
    });
    expect(sent[1]?.body).toEqual({ clientKey: KEY, taskId: 7 });
  });

  test("reCAPTCHA v2 has its own task and token; with no cost said, the most it may cost counts", async () => {
    const { sent, solver } = solverWith([
      made,
      { errorId: 0, status: "ready", solution: { gRecaptchaResponse: "03A" } },
    ]);
    const answer = await solver.solve({ ...turnstile, kind: "recaptcha_v2", invisible: true });
    expect(answer).toEqual({ status: "solved", token: "03A", costNanoUsd: solver.maxCostNanoUsd("recaptcha_v2") });
    expect(sent[0]?.body.task).toMatchObject({ type: "NoCaptchaTask", isInvisible: true });
  });

  test.each([
    ["ERROR_KEY_DOES_NOT_EXIST", "key"],
    ["ERROR_ZERO_BALANCE", "balance"],
    ["ERROR_DOMAIN_NOT_ALLOWED", "site"],
    ["ERROR_NO_SLOT_AVAILABLE", "busy"],
    [`ERROR_NEW ${KEY}`, "other"],
  ] as const)("%s at the door costs nothing and is never asked again", async (errorCode, reason) => {
    const { sent, solver } = solverWith([{ errorId: 1, errorCode, errorDescription: KEY }]);
    expect(await solver.solve(turnstile)).toEqual({ status: "failed", reason, costNanoUsd: 0 });
    expect(sent).toHaveLength(1);
  });

  test("a task it took and gave up on counts in full", async () => {
    const { solver } = solverWith([made, { errorId: 1, errorCode: "ERROR_CAPTCHA_UNSOLVABLE" }]);
    expect(await solver.solve(turnstile)).toEqual({ status: "failed", reason: "unsolved", costNanoUsd: 2_600_000 });
  });

  test("a token that isn't one never reaches a page", async () => {
    const token = '"><script>';
    const { solver } = solverWith([made, { errorId: 0, status: "ready", solution: { token }, cost: 0.001 }]);
    expect(await solver.solve(turnstile)).toEqual({ status: "failed", reason: "other", costNanoUsd: 1_000_000 });
  });

  test("no answer to the request is unknown, and it isn't sent twice", async () => {
    for (const answer of [new Error("reset"), new Response("<html>", { status: 502 }), new Response("null")]) {
      const { sent, solver } = solverWith([answer]);
      expect(await solver.solve(turnstile)).toEqual({ status: "unknown", reason: "unanswered" });
      expect(sent).toHaveLength(1);
    }
  });

  test("a read lost on the way is read again, and reads stay under the service's 40", async () => {
    const lost = solverWith([
      made,
      new Error("reset"),
      { errorId: 0, status: "ready", solution: { token: "t" }, cost: 0 },
    ]);
    expect(await lost.solver.solve(turnstile)).toEqual({ status: "solved", token: "t", costNanoUsd: 0 });
    const never = solverWith([made, working]);
    expect(await never.solver.solve(turnstile)).toEqual({ status: "unknown", reason: "timeout" });
    expect(never.sent.length).toBeLessThanOrEqual(41);
  });

  test("stopped before: nothing sent; stopped while it works: unknown", async () => {
    const before = solverWith([made]);
    expect(await before.solver.solve(turnstile, { signal: AbortSignal.abort() })).toEqual({ status: "canceled" });
    expect(before.sent).toHaveLength(0);
    const { solver } = solverWith([made, working]);
    expect(await solver.solve(turnstile, { signal: AbortSignal.timeout(5) })).toEqual({
      status: "unknown",
      reason: "stopped",
    });
  });
});
